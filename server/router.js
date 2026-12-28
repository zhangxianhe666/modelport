'use strict';
/**
 * 路由与降级。
 * 目标：配额耗尽 / 限流 / 模型下线时自动切换下一个可用模型，调用方无感。
 *
 * 批次 A 引入的四道闸门：
 *  1) 能力预筛 —— 按请求需要（视觉 / 工具 / 上下文）先排除必败候选，不浪费真实配额
 *  2) 尝试预算 —— 次数上限 + 总挂钟预算，避免断网时串行撞完整条链
 *  3) 冷却阶梯 —— 越撞越久，瞬时 429 不升级，Retry-After 优先
 *  4) 耗尽诊断 —— 说清每个候选为什么不能用，以及最早什么时候恢复
 */
const { PROVIDERS, getProvider } = require('./catalog');
const { callProvider, callOpenAIStream, ProviderError } = require('./adapters');
const { UNKNOWN_LIMIT_MAX_MS, LOCAL_MAX_MS, DAY_MS } = require('./runtime');

const AUTO_NAMES = new Set(['auto', 'modelport', 'modelport/auto', 'mp/auto', 'free', 'modelport-auto', 'default']);
/** 新品牌名 fremix/* 与旧名 modelport/* 等价，统一归一化到旧名，老客户端不用改配置 */
function normalizeModelName(name) {
  if (typeof name !== 'string') return name;
  return name.replace(/^fremix\//i, 'modelport/');
}
const PROFILE_TAGS = { fast: 'fast', smart: 'reasoning', code: 'code', vision: 'vision' };

/* ------------------------------ 预算默认值 ------------------------------ */
const DEFAULT_MAX_ATTEMPTS = 12;
const DEFAULT_BUDGET_MS = 45000;
// 连续这么多次网络错误就认定本机出网有问题，不再逐个撞候选
const NETWORK_ABORT_AFTER = 2;
// 空补全连续这么多次才取消豁免（推理型模型偶尔只产出 reasoning 是正常的）
const EMPTY_EXEMPT_LIMIT = 3;
const MIN_ATTEMPT_TIMEOUT_MS = 5000;

const SKIP_LABEL = {
  'no-key': '未配置 Key',
  disabled: '已禁用',
  'capability-vision': '不支持视觉',
  'capability-tools': '不支持工具调用',
  'capability-ctx': '上下文不足',
  cooling: '整家冷却中',
  'model-cooling': '模型冷却中',
  'budget-attempts': '超出尝试上限',
  'budget-time': '超出时间预算',
  repeat: '本轮已排除'
};

const KIND_LABEL = {
  auth: '鉴权失败',
  quota: '额度耗尽',
  rate: '被限流',
  region: '地区限制',
  model: '模型不可用',
  context: '上下文超出',
  empty: '空补全',
  server: '上游 5xx',
  network: '网络错误',
  config: '配置问题',
  error: '未知错误'
};

function detectProfile(name) {
  if (!name) return null;
  const clean = name.replace(/^(modelport|fremix|mp)\//, '');
  return PROFILE_TAGS[clean] ? clean : null;
}

/* ------------------------------ 能力需求推导 ------------------------------ */

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** 粗略 token 估算：CJK 字符按 1 token，其余按 4 字符 1 token。刻意偏保守，避免误杀 */
function estimateTokens(text) {
  let cjk = 0;
  for (const ch of text) if (CJK.test(ch)) cjk++;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

/** 从 canonical 请求推导能力需求 */
function needsOf(req) {
  const needs = { vision: false, tools: false, tokens: 0 };
  if (!req || typeof req !== 'object') return needs;

  if (Array.isArray(req.tools) && req.tools.length) needs.tools = true;

  let text = '';
  const walk = (content) => {
    if (typeof content === 'string') { text += content; return; }
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'image_url' || part.type === 'image' || part.image_url || part.source) {
        needs.vision = true;
        continue;
      }
      if (typeof part.text === 'string') text += part.text;
      else if (typeof part.content === 'string') text += part.content;
    }
  };

  for (const m of req.messages || []) {
    if (!m) continue;
    walk(m.content);
    if (typeof m.name === 'string') text += m.name;
  }
  if (Array.isArray(req.tools)) text += JSON.stringify(req.tools);

  needs.tokens = estimateTokens(text);
  return needs;
}

/**
 * 能力闸：返回空串表示放行，否则返回跳过原因。
 * 关键原则：没有标签 = 能力未知 = 无意见，绝不当成「不支持」误杀。
 */
function capabilitySkip(model, needs) {
  if (!needs || !model) return '';
  const tags = model.tags || [];
  if (tags.length) {
    if (needs.vision && !tags.includes('vision')) return 'capability-vision';
    if (needs.tools && !tags.includes('tools')) return 'capability-tools';
  }
  // ctx 未知（0 / null）时不做判断；只有明显超出才排除
  if (needs.tokens && model.ctx && needs.tokens > model.ctx) return 'capability-ctx';
  return '';
}

function isLocalEndpoint(provider, cfg) {
  const base = (cfg && cfg.baseUrl) || provider.baseUrl || '';
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(base);
}

class Router {
  constructor(store, runtime) {
    this.store = store;
    this.runtime = runtime;
  }

  /** 按请求里的 model 字段收集候选；needs 用于能力预筛 */
  _collect(requestedModel, needs) {
    const store = this.store;
    const raw = String(requestedModel || 'auto').trim();
    const lower = raw.toLowerCase();
    const skipped = [];

    const build = (provider, model, extra = {}) => {
      const cfg = store.providerConfig(provider.id);
      if (!cfg.enabled) {
        skipped.push({ provider: provider.id, model: model ? model.id : String(model), skipped: 'disabled' });
        return null;
      }
      if (!cfg.key && !provider.keyOptional) {
        skipped.push({ provider: provider.id, model: model ? model.id : String(model), skipped: 'no-key' });
        return null;
      }
      const m = typeof model === 'string' ? null : model;
      const modelId = m ? m.id : model;
      // 显式指定的模型是用户的明确意图，不做能力预筛
      if (needs && !extra.explicit) {
        const why = capabilitySkip(m, needs);
        if (why) {
          skipped.push({ provider: provider.id, model: modelId, skipped: why });
          return null;
        }
      }
      return { provider, modelId, model: m, cfg, key: cfg.key, ...extra };
    };

    const list = [];

    if (AUTO_NAMES.has(lower) || !raw) {
      for (const p of PROVIDERS) {
        for (const m of p.models) {
          const c = build(p, m);
          if (c) list.push(c);
        }
      }
    } else {
      const profile = detectProfile(lower);
      if (profile) {
        const tag = PROFILE_TAGS[profile];
        for (const p of PROVIDERS) {
          for (const m of p.models) {
            if ((m.tags || []).includes(tag)) {
              const c = build(p, m);
              if (c) list.push(c);
            }
          }
        }
      } else if (raw.includes('/')) {
        const idx = raw.indexOf('/');
        const pid = raw.slice(0, idx);
        const mid = raw.slice(idx + 1);
        const p = getProvider(pid);
        if (p) {
          // 目录里有就用目录条目（带 ctx/tags），没有也允许直接指定上游模型 ID
          const known = p.models.find((m) => m.id === mid);
          const c = build(p, known || mid, { explicit: true });
          if (c) list.push(c);
        }
      } else {
        // 裸模型 ID：跨供应商匹配
        for (const p of PROVIDERS) {
          const known = p.models.find((m) => m.id === raw);
          if (known) {
            const c = build(p, known, { explicit: true });
            if (c) list.push(c);
          }
        }
      }
    }

    return { list, skipped };
  }

  /**
   * 解析请求里的 model 字段，得出候选 (provider, model) 列表。
   * 能力预筛筛空时回退到不过滤的列表，避免给用户一个「没有候选」的假错误。
   */
  candidates(requestedModel, needs = null) {
    const settings = this.store.settings();
    let { list, skipped } = this._collect(requestedModel, needs);

    if (!list.length && needs) {
      const fallback = this._collect(requestedModel, null);
      if (fallback.list.length) {
        list = fallback.list;
        skipped = [
          ...skipped,
          { provider: '*', model: '*', skipped: 'capability-fallback', note: '能力预筛筛空，已回退到完整候选' }
        ];
      }
    }

    if (!list.length) {
      const empty = [];
      empty.skipped = skipped;
      return empty;
    }

    // 排序：已验证且未冷却 > 用户顺序 > 延迟；显式指定的第一个优先
    const total = list.length;
    list = list.map((c, i) => {
      const st = this.runtime.get(c.provider.id);
      const cooling = this.runtime.isCooling(c.provider.id);
      const modelCooling = this.runtime.isModelCooling(c.provider.id, c.modelId);
      let score = 0;
      if (c.explicit) score += 10000;
      if (st.status === 'ok') score += 1000;
      if (cooling) score -= 5000;
      // 只是这一个模型在冷却时，同家其它模型照常排在前面
      if (modelCooling) score -= 4000;
      score -= Number.isFinite(c.cfg.order) ? c.cfg.order : 500;
      if (st.latency) score -= Math.min(300, st.latency / 10);
      score -= i / Math.max(1, total) * 0.001;
      return { ...c, _score: score };
    });

    list.sort((a, b) => b._score - a._score);

    if (settings.onlyVerified) {
      const verified = list.filter((c) => this.runtime.get(c.provider.id).status === 'ok');
      if (verified.length) list = verified;
    }

    list.skipped = skipped;
    return list;
  }

  /** 候选取序：显式模型排首位，其后接全局 auto 链，保证配额耗尽也能继续 */
  _ordered(requested, needs = null) {
    let list = this.candidates(normalizeModelName(requested), needs);
    // 只要首位是显式指定的模型且开了自动降级，就把全局 auto 链拼在后面。
    // 原来只在候选恰好 1 个时才拼，裸模型 ID 命中多家时反而没有降级链。
    if (this.store.settings().autoFallback && list.length && list[0].explicit) {
      const auto = this.candidates('auto', needs);
      const rest = auto.filter(
        (c) => !list.some((x) => x.provider.id === c.provider.id && x.modelId === c.modelId)
      );
      const merged = [...list, ...rest];
      merged.skipped = [...(list.skipped || []), ...(auto.skipped || [])];
      list = merged;
    }
    return list;
  }

  /**
   * 记冷却，返回作用域：
   *  - 'provider' 整家下线（Key 失效 / 账号欠费 / 整家限流 / 5xx）
   *  - 'model'    只有这个模型有问题（地区封锁、下架、上游免费池限流）
   *  - 'skip'     本轮跳过该模型但不冷却（上下文超出）
   *  - ''         临时故障，不冷却
   */
  _punish(c, e, rateHits) {
    const id = c.provider.id;
    const kind = e.kind || 'error';
    const retryAfter = e.retryAfter || 0;
    const local = isLocalEndpoint(c.provider, c.cfg);
    const limits = c.provider.limits || {};
    const declaresLimits = Boolean(limits.rpm || limits.rpd || limits.tpm);
    // 本地端点封顶 5s；上游没公布限额时封顶 10min，防止每请求都 429 的家陷入死循环
    const capMs = local ? LOCAL_MAX_MS : (declaresLimits ? 0 : UNKNOWN_LIMIT_MAX_MS);

    switch (kind) {
      case 'auth':
        // Key 本身失效，换模型也没用
        this.runtime.coolProviderLadder(id, e.message, { fixedMs: 30 * 60 * 1000, capMs });
        return 'provider';

      case 'quota':
        if (e.status === 402) {
          // 欠费 / 额度用光：充值前不会恢复，不探测
          this.runtime.coolProviderLadder(id, e.message, { fixedMs: DAY_MS, capMs, source: 'credit' });
        } else {
          // 429 形式的每日耗尽：优先听上游的 Retry-After
          this.runtime.coolProviderLadder(id, e.message, { retryAfter, capMs, source: 'authoritative' });
        }
        return 'provider';

      case 'rate': {
        // 429 多数是某个免费模型的上游池被限流，只冷却这个模型，且按瞬时处理不升级阶梯
        this.runtime.coolModelLadder(id, c.modelId, e.message, { transient: true, retryAfter, capMs });
        // 同一家连着两个模型都撞 429 → 是整家的 RPM/配额，升级成整家冷却，别逐个撞一遍
        const n = (rateHits.get(id) || 0) + 1;
        rateHits.set(id, n);
        if (n >= 2) {
          this.runtime.coolProviderLadder(id, e.message, { retryAfter, capMs });
          return 'provider';
        }
        return 'model';
      }

      case 'region':
        // 地区封锁是确定性问题，不会自己好
        this.runtime.coolModelLadder(id, c.modelId, e.message, { fixedMs: 30 * 60 * 1000, capMs });
        return 'model';

      case 'model':
        // 403「模型被禁」是档位问题，24h；其余走阶梯
        if (e.status === 403) {
          this.runtime.coolModelLadder(id, c.modelId, e.message, { fixedMs: DAY_MS, capMs, source: 'tier' });
        } else {
          this.runtime.coolModelLadder(id, c.modelId, e.message, { retryAfter, capMs });
        }
        return 'model';

      case 'context':
        // 上下文超出只对这次请求成立，不冷却，但要避免本轮重复撞它
        return 'skip';

      case 'empty': {
        // 空补全先豁免，连续 3 次才认定这个模型不行
        const n = this.runtime.noteEmpty(id, c.modelId);
        if (n < EMPTY_EXEMPT_LIMIT) return '';
        this.runtime.coolModelLadder(id, c.modelId, e.message, { capMs });
        return 'model';
      }

      case 'server':
      case 'network':
        // 原来这两类完全不冷却，断网时会老老实实串行撞完所有候选
        this.runtime.coolProviderLadder(id, e.message, { transient: true, capMs });
        return 'provider';

      default:
        return '';
    }
  }

  /** 候选是否在冷却中；返回跳过的原因 */
  _skipReason(c) {
    if (c.explicit) return '';
    if (this.runtime.isCooling(c.provider.id)) return 'cooling';
    if (this.runtime.isModelCooling(c.provider.id, c.modelId)) return 'model-cooling';
    return '';
  }

  /** 把尝试记录汇总成一句人话，说明每个候选为什么不能用 */
  _summarize(attempts, lastErr, list) {
    const buckets = new Map();
    const add = (k) => buckets.set(k, (buckets.get(k) || 0) + 1);

    for (const s of (list && list.skipped) || []) {
      if (s.skipped === 'capability-fallback') continue;
      add(s.skipped);
    }
    for (const a of attempts) {
      if (a.skipped) add(a.skipped);
      else if (a.ok === false) add(a.kind || 'error');
    }

    const parts = [];
    for (const [k, n] of buckets) {
      parts.push(`${SKIP_LABEL[k] || KIND_LABEL[k] || k} ${n}`);
    }

    const ids = [...new Set((list || []).map((c) => c.provider.id))];
    const soonest = this.runtime.soonestReset(ids);
    let tail = '';
    if (soonest) {
      const mins = Math.max(1, Math.round((soonest - Date.now()) / 60000));
      tail = `，最早约 ${mins} 分钟后恢复`;
    }

    const head = parts.length
      ? `所有候选模型均不可用（${parts.join('、')}）`
      : '所有候选模型均不可用';
    return `${head}${tail}。最后一次错误：${lastErr?.message || '未知'}`;
  }

  /**
   * 依次尝试候选，遇到可重试错误就换下一个。
   * @returns {Promise<{response:object, provider:string, model:string, attempts:Array}>}
   */
  async dispatch(canonicalReq, { timeoutMs = 120000, maxAttempts, budgetMs } = {}) {
    const settings = this.store.settings();
    const limit = Number(maxAttempts) || Number(settings.maxAttempts) || DEFAULT_MAX_ATTEMPTS;
    const budget = Number(budgetMs) || Number(settings.budgetMs) || DEFAULT_BUDGET_MS;
    const deadline = Date.now() + budget;

    const needs = needsOf(canonicalReq);
    const list = this._ordered(canonicalReq.model, needs);
    const attempts = [];

    if (!list.length) {
      const err = new ProviderError(
        this._summarize(attempts, null, list) || '没有可用的模型：请先在面板里为至少一个供应商填写 API Key 并完成检测',
        { status: 503, kind: 'no_candidate' }
      );
      err.attempts = attempts;
      throw err;
    }

    const rateHits = new Map();
    const skipModels = new Set();
    let lastErr = null;
    let networkFails = 0;
    let tried = 0;

    for (const c of list) {
      const pid = c.provider.id;
      const modelKey = `${pid}::${c.modelId}`;

      if (skipModels.has(modelKey)) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'repeat' });
        continue;
      }
      const skip = this._skipReason(c);
      if (skip) {
        attempts.push({ provider: pid, model: c.modelId, skipped: skip });
        continue;
      }
      if (tried >= limit) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'budget-attempts' });
        continue;
      }
      // 第一次尝试总是放行，之后才受总挂钟预算约束
      if (tried > 0 && Date.now() >= deadline) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'budget-time' });
        continue;
      }

      tried++;
      const left = deadline - Date.now();
      const perTimeout = tried === 1
        ? timeoutMs
        : Math.max(MIN_ATTEMPT_TIMEOUT_MS, Math.min(timeoutMs, left));

      const started = Date.now();
      try {
        const resp = await callProvider(
          c.provider, c.cfg, c.key,
          { ...canonicalReq, model: c.modelId },
          perTimeout
        );
        const latency = Date.now() - started;
        this.runtime.markOk(pid, latency, c.modelId, '请求成功');
        this.runtime.log(`→ ${c.provider.name} · ${c.modelId} · ${latency}ms`);
        attempts.push({ provider: pid, model: c.modelId, ok: true, latency });
        return { response: resp, provider: pid, model: c.modelId, providerName: c.provider.name, attempts };
      } catch (e) {
        const latency = Date.now() - started;
        const kind = e.kind || 'error';
        attempts.push({ provider: pid, model: c.modelId, ok: false, kind, status: e.status, message: e.message, latency });
        lastErr = e;

        // 客户端请求本身写错了，换模型也没意义
        if (kind === 'bad_request') throw e;

        networkFails = kind === 'network' ? networkFails + 1 : 0;

        const scope = this._punish(c, e, rateHits);
        if (scope === 'skip') skipModels.add(modelKey);
        const scopeNote = scope === 'model' ? '（仅冷却该模型）' : scope === 'provider' ? '（冷却整家）' : '';
        this.runtime.log(
          `× ${c.provider.name} · ${c.modelId} · ${kind}${e.status ? ` ${e.status}` : ''} · ${e.message}${scopeNote}`,
          'warn'
        );

        if (!settings.autoFallback) break;
        if (kind === 'network' && networkFails >= NETWORK_ABORT_AFTER) {
          this.runtime.log('连续两次网络错误，终止降级链（本机出网可能有问题）', 'warn');
          break;
        }
      }
    }

    const err = new ProviderError(
      this._summarize(attempts, lastErr, list),
      { status: lastErr?.status || 502, kind: lastErr?.kind || 'exhausted' }
    );
    err.attempts = attempts;
    throw err;
  }

  /**
   * 流式分发：
   *  - OpenAI 兼容上游 → mode:'raw'，返回上游原始 SSE Response（真流式，首字节前仍可降级）
   *  - 其它协议上游 → mode:'translate'，返回已缓冲的 canonical 响应，由调用方合成 SSE
   */
  async dispatchStream(canonicalReq, { timeoutMs = 120000, maxAttempts, budgetMs } = {}) {
    const settings = this.store.settings();
    const limit = Number(maxAttempts) || Number(settings.maxAttempts) || DEFAULT_MAX_ATTEMPTS;
    const budget = Number(budgetMs) || Number(settings.budgetMs) || DEFAULT_BUDGET_MS;
    const deadline = Date.now() + budget;

    const needs = needsOf(canonicalReq);
    const list = this._ordered(canonicalReq.model, needs);
    const attempts = [];

    if (!list.length) {
      const err = new ProviderError(
        this._summarize(attempts, null, list) || '没有可用的模型：请先在面板里填写 API Key 并检测',
        { status: 503, kind: 'no_candidate' }
      );
      err.attempts = attempts;
      throw err;
    }

    const rateHits = new Map();
    const skipModels = new Set();
    let lastErr = null;
    let networkFails = 0;
    let tried = 0;

    for (const c of list) {
      const pid = c.provider.id;
      const modelKey = `${pid}::${c.modelId}`;

      if (skipModels.has(modelKey)) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'repeat' });
        continue;
      }
      const skip = this._skipReason(c);
      if (skip) {
        attempts.push({ provider: pid, model: c.modelId, skipped: skip });
        continue;
      }
      if (tried >= limit) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'budget-attempts' });
        continue;
      }
      if (tried > 0 && Date.now() >= deadline) {
        attempts.push({ provider: pid, model: c.modelId, skipped: 'budget-time' });
        continue;
      }

      tried++;
      const left = deadline - Date.now();
      const perTimeout = tried === 1
        ? timeoutMs
        : Math.max(MIN_ATTEMPT_TIMEOUT_MS, Math.min(timeoutMs, left));

      const started = Date.now();
      try {
        if (c.provider.protocol === 'openai') {
          const upstream = await callOpenAIStream(c.provider, c.cfg, c.key, { ...canonicalReq, model: c.modelId }, perTimeout);
          this.runtime.markOk(pid, Date.now() - started, c.modelId, '流式请求成功');
          this.runtime.log(`⇢ ${c.provider.name} · ${c.modelId} · 流式直通`);
          attempts.push({ provider: pid, model: c.modelId, ok: true, stream: true });
          return {
            mode: 'raw',
            provider: pid,
            providerName: c.provider.name,
            model: c.modelId,
            attempts,
            pipe: async (res) => {
              const reader = upstream.body.getReader();
              res.on('close', () => { try { reader.cancel(); } catch { /* noop */ } });
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  res.write(Buffer.from(value));
                }
              } catch { /* 上游中断，直接收尾 */ }
              res.end();
            }
          };
        }

        const resp = await callProvider(c.provider, c.cfg, c.key, { ...canonicalReq, model: c.modelId }, perTimeout);
        this.runtime.markOk(pid, Date.now() - started, c.modelId, '请求成功');
        this.runtime.log(`⇢ ${c.provider.name} · ${c.modelId} · 缓冲后转流`);
        attempts.push({ provider: pid, model: c.modelId, ok: true, buffered: true });
        return { mode: 'translate', provider: pid, providerName: c.provider.name, model: c.modelId, response: resp, attempts };
      } catch (e) {
        const kind = e.kind || 'error';
        attempts.push({ provider: pid, model: c.modelId, ok: false, kind, status: e.status, message: e.message });
        lastErr = e;
        if (kind === 'bad_request') throw e;

        networkFails = kind === 'network' ? networkFails + 1 : 0;

        const scope = this._punish(c, e, rateHits);
        if (scope === 'skip') skipModels.add(modelKey);
        const scopeNote = scope === 'model' ? '（仅冷却该模型）' : scope === 'provider' ? '（冷却整家）' : '';
        this.runtime.log(
          `× ${c.provider.name} · ${c.modelId} · ${kind}${e.status ? ` ${e.status}` : ''} · ${e.message}${scopeNote}`,
          'warn'
        );

        if (!settings.autoFallback) break;
        if (kind === 'network' && networkFails >= NETWORK_ABORT_AFTER) {
          this.runtime.log('连续两次网络错误，终止降级链（本机出网可能有问题）', 'warn');
          break;
        }
      }
    }

    const err = new ProviderError(
      this._summarize(attempts, lastErr, list),
      { status: lastErr?.status || 502, kind: lastErr?.kind || 'exhausted' }
    );
    err.attempts = attempts;
    throw err;
  }
}

module.exports = { Router, AUTO_NAMES, normalizeModelName, needsOf, capabilitySkip, estimateTokens };
