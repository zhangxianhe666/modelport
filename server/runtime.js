'use strict';
/** 运行时状态：每个供应商的可用性、延迟、冷却、模型级结论。 */
const fs = require('fs');
const path = require('path');
const { PROVIDERS, getProvider } = require('./catalog');
const { callProvider, ProviderError } = require('./adapters');
const { discoverModels } = require('./discover');

const STATUS_FILE = 'status.json';

/* ------------------------------ 冷却阶梯 ------------------------------ */
// 命中数按 24h 滚动窗口累计，越撞越久，避免「冷却 → 试探 → 再撞」的振荡
const LADDER_MS = [2 * 60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const HIT_WINDOW_MS = 24 * 60 * 60 * 1000;
// 瞬时 RPM/TPM 429：分钟窗口滚过就恢复，短冷却即可，且不计入阶梯
const TRANSIENT_MS = 90 * 1000;
// 上游没公布限额时，别让它一路升到 24h
const UNKNOWN_LIMIT_MAX_MS = 10 * 60 * 1000;
// 本地端点（Ollama / LM Studio）重启即恢复，冷却只是防抖
const LOCAL_MAX_MS = 5 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 整家冷却在状态里用的命中键
const PROVIDER_KEY = '*';

class Runtime {
  constructor(store, dataDir) {
    this.store = store;
    this.file = path.join(dataDir, STATUS_FILE);
    this.map = new Map();
    this.logs = [];
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [id, st] of Object.entries(raw)) {
        this.map.set(id, {
          status: st.status || 'unverified',
          latency: st.latency || null,
          checkedAt: st.checkedAt || null,
          message: st.message || '',
          cooldownUntil: st.cooldownUntil || 0,
          cooldownSource: st.cooldownSource || 'heuristic',
          modelCool: st.modelCool || {},
          models: st.models || {},
          // 旧版 status.json 没有这两个字段，缺省即可
          hits: st.hits || {},
          empties: st.empties || {}
        });
      }
    } catch { /* 首次运行 */ }
  }

  _persist() {
    try {
      const out = {};
      const now = Date.now();
      for (const [id, st] of this.map) {
        // 顺手清掉过期的模型级冷却，别让 status.json 无限长
        if (st.modelCool) {
          for (const [m, v] of Object.entries(st.modelCool)) {
            if (!v || !(v.until > now)) delete st.modelCool[m];
          }
        }
        // 命中数只留 24h 窗口内的
        if (st.hits) {
          for (const [k, arr] of Object.entries(st.hits)) {
            const kept = Array.isArray(arr) ? arr.filter((t) => now - t < HIT_WINDOW_MS) : [];
            if (kept.length) st.hits[k] = kept;
            else delete st.hits[k];
          }
        }
        out[id] = st;
      }
      fs.writeFileSync(this.file, JSON.stringify(out, null, 2));
    } catch { /* 忽略落盘失败 */ }
  }

  get(id) {
    if (!this.map.has(id)) {
      this.map.set(id, {
        status: 'unverified', latency: null, checkedAt: null, message: '',
        cooldownUntil: 0, cooldownSource: 'heuristic', modelCool: {}, models: {}, hits: {}, empties: {}
      });
    }
    const st = this.map.get(id);
    if (!st.modelCool) st.modelCool = {};
    if (!st.hits) st.hits = {};
    if (!st.empties) st.empties = {};
    return st;
  }

  log(line, level = 'info') {
    const entry = { t: Date.now(), level, line: String(line).slice(0, 500) };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
    return entry;
  }

  markOk(id, latency, model, note = '') {
    const st = this.get(id);
    st.status = 'ok';
    st.latency = latency;
    st.checkedAt = Date.now();
    st.message = note || '验证通过';
    st.cooldownUntil = 0;
    // 这个模型刚刚成功过，之前记的模型级冷却就该撤掉
    if (model && st.modelCool[model]) delete st.modelCool[model];
    // 成功即证明它现在可用，阶梯计数与空补全连击都清零
    if (model) {
      delete st.hits[model];
      delete st.empties[model];
    }
    if (model) st.models[model] = { ok: true, at: Date.now(), latency, message: note };
    this._persist();
  }

  markError(id, err, model) {
    const st = this.get(id);
    st.status = 'error';
    st.checkedAt = Date.now();
    st.message = err.message || String(err);
    st.latency = null;
    if (model) st.models[model] = { ok: false, at: Date.now(), message: st.message };
    this._persist();
  }

  /** 整家冷却：只在「这家彻底不可用」时用（Key 失效、账号欠费） */
  cool(id, ms, reason) {
    const st = this.get(id);
    st.cooldownUntil = Math.max(st.cooldownUntil || 0, Date.now() + ms);
    st.message = reason || st.message;
    this._persist();
  }

  /** 模型级冷却：单个模型地区封锁 / 下架 / 被上游限流时，别拖累同家其它模型 */
  coolModel(id, model, ms, reason) {
    if (!model) return;
    const st = this.get(id);
    const until = Math.max((st.modelCool[model] && st.modelCool[model].until) || 0, Date.now() + ms);
    st.modelCool[model] = { until, reason: String(reason || '').slice(0, 200) };
    this._persist();
  }

  /* ---------------------------- 阶梯冷却 ---------------------------- */

  /** 24h 滚动窗口内的命中时间戳 */
  _hits(id, key) {
    const st = this.get(id);
    const now = Date.now();
    const arr = (st.hits[key] || []).filter((t) => now - t < HIT_WINDOW_MS);
    st.hits[key] = arr;
    return arr;
  }

  _bumpHit(id, key) {
    const arr = this._hits(id, key);
    arr.push(Date.now());
    this.get(id).hits[key] = arr;
    return arr.length;
  }

  /**
   * 模型级冷却（带阶梯）。
   * @param {object} opts
   *   transient  瞬时 RPM/TPM 429：只冷 90s，不计入阶梯
   *   retryAfter 上游明确给的重置时间，优先于本地阶梯
   *   capMs      冷却上限（未知限额 / 本地端点）
   *   fixedMs    确定性问题直接给时长，不走阶梯
   *   source     heuristic | authoritative | credit | tier
   * @returns {{ms:number, source:string, hits:number}}
   */
  coolModelLadder(id, model, reason, opts = {}) {
    if (!model) return null;
    const { transient = false, retryAfter = 0, capMs = 0, source = 'heuristic', fixedMs = 0 } = opts;
    const st = this.get(id);
    const now = Date.now();

    let ms;
    let hits;
    if (fixedMs) {
      // 确定性问题（地区封锁 / 模型被禁）：直接给时长，不走阶梯
      ms = fixedMs;
      hits = this._hits(id, model).length;
    } else if (transient) {
      ms = TRANSIENT_MS;
      hits = this._hits(id, model).length;
    } else {
      hits = this._bumpHit(id, model);
      ms = LADDER_MS[Math.min(hits, LADDER_MS.length) - 1];
    }
    if (capMs) ms = Math.min(ms, capMs);

    let src = source;
    // 上游给的重置时间胜出；超过它的部分才是我们猜的
    if (retryAfter > ms) {
      ms = Math.min(retryAfter, DAY_MS);
      src = 'authoritative';
    }

    const prev = st.modelCool[model];
    const until = Math.max((prev && prev.until) || 0, now + ms);
    st.modelCool[model] = { until, reason: String(reason || '').slice(0, 200), source: src, hits };
    this._persist();
    return { ms, source: src, hits };
  }

  /**
   * 整家冷却（带阶梯）。Key 失效 / 欠费这类确定性问题用 fixedMs 直接给时长。
   */
  coolProviderLadder(id, reason, opts = {}) {
    const { transient = false, retryAfter = 0, capMs = 0, source = 'heuristic', fixedMs = 0 } = opts;
    const st = this.get(id);
    const now = Date.now();

    let ms;
    let hits;
    if (fixedMs) {
      ms = fixedMs;
      hits = this._hits(id, PROVIDER_KEY).length;
    } else if (transient) {
      ms = TRANSIENT_MS;
      hits = this._hits(id, PROVIDER_KEY).length;
    } else {
      hits = this._bumpHit(id, PROVIDER_KEY);
      ms = LADDER_MS[Math.min(hits, LADDER_MS.length) - 1];
    }
    if (capMs) ms = Math.min(ms, capMs);

    let src = source;
    if (retryAfter > ms) {
      ms = Math.min(retryAfter, DAY_MS);
      src = 'authoritative';
    }

    st.cooldownUntil = Math.max(st.cooldownUntil || 0, now + ms);
    st.cooldownSource = src;
    st.message = reason || st.message;
    this._persist();
    return { ms, source: src, hits };
  }

  /** 空补全连击计数：连续 3 次才取消豁免 */
  noteEmpty(id, model) {
    if (!model) return 0;
    const st = this.get(id);
    st.empties[model] = (st.empties[model] || 0) + 1;
    return st.empties[model];
  }

  clearEmpty(id, model) {
    if (!model) return;
    const st = this.get(id);
    if (st.empties[model]) delete st.empties[model];
  }

  /** 候选里最早恢复的时间（给耗尽诊断用），没有冷却中的返回 0 */
  soonestReset(ids) {
    const now = Date.now();
    let best = 0;
    for (const id of ids) {
      const st = this.get(id);
      const consider = (until) => {
        if (until > now && (!best || until < best)) best = until;
      };
      consider(st.cooldownUntil || 0);
      for (const v of Object.values(st.modelCool || {})) {
        if (v && v.until) consider(v.until);
      }
    }
    return best;
  }

  isCooling(id) {
    const st = this.get(id);
    return (st.cooldownUntil || 0) > Date.now();
  }

  isModelCooling(id, model) {
    const st = this.get(id);
    const rec = st.modelCool[model];
    return Boolean(rec && rec.until > Date.now());
  }

  /** 当前还在冷却的模型（给面板展示"为什么这个模型不能用"） */
  coolingModels(id) {
    const st = this.get(id);
    const now = Date.now();
    return Object.entries(st.modelCool || {})
      .filter(([, v]) => v && v.until > now)
      .map(([model, v]) => ({
        model,
        until: v.until,
        reason: v.reason || '',
        source: v.source || 'heuristic',
        hits: v.hits || 0
      }))
      .sort((a, b) => b.until - a.until);
  }

  /** 选一个"轻"模型做探测，尽量用 fast 标签 */
  probeModelOf(provider) {
    if (provider.probeModel) return provider.probeModel;
    if (!provider.models.length) return '';
    const fast = provider.models.find((m) => (m.tags || []).includes('fast'));
    return (fast || provider.models[0]).id;
  }

  /** 探测候补：模型下架时按顺序往后试，避免一个死 slug 拖垮整家 */
  probeModelsOf(provider, max = 4) {
    if (provider.probeModel) return [provider.probeModel];
    const fastFirst = [...provider.models].sort(
      (a, b) => Number((b.tags || []).includes('fast')) - Number((a.tags || []).includes('fast'))
    );
    const out = [];
    for (const m of fastFirst) {
      if (out.length >= max) break;
      if (!out.includes(m.id)) out.push(m.id);
    }
    return out;
  }

  /**
   * 用上游当前清单覆盖静态目录（目前只有 OpenRouter 这类免费池频繁变动的家在用）。
   * 拉不到就保持原样，不影响已有配置。
   */
  async syncDynamic(provider = null, { force = false } = {}) {
    const targets = provider ? [provider] : PROVIDERS.filter((p) => p.discoverUrl);
    const changed = [];
    for (const p of targets) {
      if (!p.discoverUrl) continue;
      const key = this.store.providerConfig(p.id).key;
      const models = await discoverModels(p, { force, key });
      if (!models.length) continue;
      const known = new Map(p.models.map((m) => [m.id, m]));
      const before = p.models.map((m) => m.id).join(',');
      // 上游给的清单决定「有哪些模型」，本地目录补充「上下文 / 能力」这类上游不返回的信息
      p.models = models.map((m) => {
        const k = known.get(m.id);
        return {
          id: m.id,
          label: m.label || k?.label || m.id,
          ctx: m.ctx || k?.ctx || 0,
          tags: (m.tags && m.tags.length ? m.tags : k?.tags) || []
        };
      });
      if (p.models.map((m) => m.id).join(',') !== before) {
        changed.push(p.id);
        this.log(`${p.name}：已同步上游模型清单 ${models.length} 个`);
      }
    }
    return changed;
  }

  /** 把桥里发现的免费模型同步进目录，路由与面板都从这里取 */
  syncBridge() {
    const b = require('./opencode').bridge();
    if (!b) return [];
    const provider = getProvider('opencode');
    if (!provider) return [];
    const models = b.models();
    if (models.length) {
      provider.models = models.map((m) => ({
        id: m.id,
        label: m.label,
        ctx: m.ctx || 0,
        tags: m.tags || []
      }));
    }
    return provider.models;
  }

  async probe(id, { timeoutMs } = {}) {
    const provider = getProvider(id);
    if (!provider) return { ok: false, message: '未知供应商' };
    const cfg = this.store.providerConfig(id);
    const key = cfg.key;
    const st = this.get(id);

    // 先用上游当前清单覆盖目录里的静态条目，防止拿已下线的 slug 去探测
    if (provider.discoverUrl) await this.syncDynamic(provider).catch(() => {});

    if (!key && !provider.keyOptional) {
      st.status = 'nokey';
      st.message = '未填写 API Key';
      st.checkedAt = Date.now();
      this._persist();
      return { ok: false, status: 'nokey', message: st.message };
    }
    if (!cfg.enabled) {
      st.status = 'unverified';
      st.message = '已禁用';
      this._persist();
      return { ok: false, status: 'disabled', message: st.message };
    }

    // 内置桥：先确保桥起来（含运行时准备），再真发一次请求
    if (provider.bridge) return this._probeBridge(provider, { timeoutMs });

    const models = this.probeModelsOf(provider);
    const timeout = timeoutMs || this.store.settings().probeTimeoutSec * 1000;
    // 只换模型、不换供应商就能解决的错误：换下一个候选再试
    const MODEL_LEVEL = new Set(['model', 'quota', 'rate', 'region', 'bad_request']);
    let lastErr = null;
    let lastModel = models[0] || '';
    let sawQuota = false;

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      lastModel = model;
      const started = Date.now();
      try {
        const resp = await callProvider(provider, cfg, key, {
          model,
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
          max_tokens: 64,
          temperature: 0
        }, timeout);

        const latency = Date.now() - started;
        const msg = resp.choices?.[0]?.message || {};
        // 推理型模型（Nemotron / R1 系）小额度下可能只产出 reasoning，正文为 null，也算通
        const text = msg.content || msg.reasoning || '';
        const note = msg.content ? '验证通过' : (msg.reasoning ? '验证通过（仅推理输出）' : '验证通过（无正文）');
        this.markOk(id, latency, model, note);
        this.log(`✓ ${provider.name} · ${model} · ${latency}ms`);
        return { ok: true, status: 'ok', latency, model, note, sample: String(text).slice(0, 80) };
      } catch (e) {
        lastErr = e;
        if (e.kind === 'quota') sawQuota = true;
        // 单个模型的问题（下架 / 被限流 / 参数不兼容）：换下一个候选；鉴权、网络、5xx 立即停
        if (MODEL_LEVEL.has(e.kind) && i < models.length - 1) {
          const why = e.kind === 'rate' ? '被上游限流' : e.kind === 'region' ? '当前地区不可用' : '不可用';
          this.log(`${provider.name} · ${model} ${why}，换下一个模型再试`, 'warn');
          continue;
        }
        const latency = Date.now() - started;
        this.markError(id, e, model);
        // 余额/欠费是账号级，冷却整家；单个模型的问题只冷却这个模型
        if (e.kind === 'quota') this.cool(id, 10 * 60 * 1000, e.message);
        else if (e.kind === 'region' || e.kind === 'model') this.coolModel(id, model, 30 * 60 * 1000, e.message);
        else if (e.kind === 'rate') this.coolModel(id, model, 10 * 60 * 1000, e.message);
        this.log(`✗ ${provider.name} · ${model} · ${e.kind || 'error'}${e.status ? ` ${e.status}` : ''} · ${e.message}`, 'error');
        return { ok: false, status: 'error', kind: e.kind, latency, message: e.message, model };
      }
    }

    const e = lastErr || new ProviderError('没有可探测的模型', { kind: 'config' });
    this.markError(id, e, lastModel);
    if (sawQuota) this.cool(id, 10 * 60 * 1000, e.message);
    return { ok: false, status: 'error', kind: e.kind, message: e.message, model: lastModel };
  }

  /** 内置桥的探测：启动桥（必要时准备运行时）→ 同步模型 → 真发一次请求 */
  async _probeBridge(provider, { timeoutMs } = {}) {
    const { bridge } = require('./opencode');
    const b = bridge();
    if (!b) return { ok: false, status: 'error', message: '内置桥未初始化' };
    const id = provider.id;
    const started = Date.now();
    const st = this.get(id);
    try {
      await b.start();
      if (b.state !== 'running') {
        const msg = b.error === 'NO_RUNTIME'
          ? '还没有 OpenCode 运行时，点「准备运行时」下载后重试'
          : (b.error || '内置桥未就绪');
        st.status = 'error';
        st.checkedAt = Date.now();
        st.message = msg;
        this._persist();
        return { ok: false, status: 'error', kind: 'config', message: msg };
      }

      const models = await b.refreshModels();
      this.syncBridge();
      if (!models.length) {
        st.status = 'error';
        st.checkedAt = Date.now();
        st.message = '桥里没有可用的免费模型';
        this._persist();
        return { ok: false, status: 'error', kind: 'model', message: st.message };
      }

      const pick = models.find((m) => (m.tags || []).includes('fast')) || models[0];
      const resp = await b.probe(pick.id);
      const latency = Date.now() - started;
      const text = resp.choices?.[0]?.message?.content || '';
      this.markOk(id, latency, pick.id, `内置桥 · ${models.length} 个免费模型`);
      this.log(`✓ ${provider.name} · ${pick.id} · ${latency}ms · 桥接就绪`);
      return { ok: true, status: 'ok', latency, model: pick.id, sample: String(text).slice(0, 80) };
    } catch (e) {
      const latency = Date.now() - started;
      this.markError(id, e, '');
      this.log(`✗ ${provider.name} · 内置桥 · ${e.kind || 'error'} · ${e.message}`, 'error');
      return { ok: false, status: 'error', kind: e.kind, latency, message: e.message };
    }
  }

  async probeAll({ concurrency = 4 } = {}) {
    const list = PROVIDERS.filter((p) => {
      const cfg = this.store.providerConfig(p.id);
      return cfg.enabled && (cfg.key || p.keyOptional);
    });
    const results = {};
    const queue = [...list];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length) {
        const p = queue.shift();
        results[p.id] = await this.probe(p.id);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** 给 UI 用的快照 */
  snapshot() {
    this.syncBridge();
    const ocBridge = require('./opencode').bridge();
    return PROVIDERS.map((p) => {
      const cfg = this.store.providerConfig(p.id);
      const st = this.get(p.id);
      // 没填 key 的供应商在面板里统一显示为「未配置」，避免误显示为"未检测"
      let status = st.status;
      if (p.bridge) {
        // 桥的可用状态由 syncBridge 维护
      } else if (!cfg.key && !p.keyOptional) {
        status = 'nokey';
      } else if (status === 'nokey') {
        // 之前因为没有 Key 记下的 nokey，补上 Key 后回到「待检测」
        status = 'unverified';
      }
      return {
        id: p.id,
        name: p.name,
        vendor: p.vendor,
        protocol: p.protocol,
        tier: p.tier,
        freeNote: p.freeNote,
        caveat: p.caveat || '',
        caveatShort: p.caveatShort || '',
        keyUrl: p.keyUrl,
        docsUrl: p.docsUrl,
        keyHint: p.keyHint,
        needsAccountId: Boolean(p.needsAccountId),
        keyOptional: Boolean(p.keyOptional),
        baseUrl: cfg.baseUrl || p.baseUrl,
        defaultBaseUrl: p.baseUrl,
        accountId: cfg.accountId,
        enabled: cfg.enabled,
        hasKey: Boolean(cfg.key),
        maskedKey: cfg.key ? require('./secure').maskKey(cfg.key) : '',
        models: p.models,
        limits: p.limits,
        status,
        latency: st.latency,
        checkedAt: st.checkedAt,
        message: st.message,
        cooldownUntil: st.cooldownUntil,
        coolingModels: this.coolingModels(p.id),
        modelStatus: st.models,
        bridge: p.bridge ? (ocBridge ? ocBridge.status() : null) : null
      };
    });
  }
}

module.exports = {
  Runtime,
  LADDER_MS,
  TRANSIENT_MS,
  UNKNOWN_LIMIT_MAX_MS,
  LOCAL_MAX_MS,
  DAY_MS
};
