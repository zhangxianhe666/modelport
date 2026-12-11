'use strict';
/** 出站适配器：把 canonical 请求发给上游，并把响应统一回 canonical。 */
const T = require('./translate');

class ProviderError extends Error {
  constructor(message, { status = 0, kind = 'error', retryAfter = 0 } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

const QUOTA_WORDS = /quota|exceed|insufficient|balance|credit|billing|payment|free.?tier|daily.?limit|resource[_ ]?exhausted|too many requests|rate.?limit|limit reached|额度|余额|欠费/i;

// 地区/合规封锁：换 Key 也没用，只能换模型（OpenRouter 会把它包成 403 "Provider returned error"，
// 真正原因在 metadata.raw 里，例如 "This model is not available in your region."）
const REGION_WORDS = /not available in your region|location is not supported|region\s+(is\s+)?not\s+supported|unsupported\s+(country|region)|permission_denied|地区限制|该地区不可用/i;

// 模型自身能力/状态问题：换下一个模型就好，别当成请求本身写错了
const MODEL_WORDS = /model[\s_-]*(disabled|retired|decommission|offline)|model\s+(is\s+)?(not\s+(available|supported|found)|unavailable)|unavailable for free|does not exist|no endpoints found|reasoning is mandatory|not supported for this (model|endpoint)|(model|endpoint)\s+(does not|doesn't)\s+support|模型已停用|不支持该模型/i;

// 上下文装不下：换上下文更大的模型即可，不是请求写错。判定要保守，只认明确表述
const CONTEXT_WORDS = /context[\s_-]?(length|window)?[\s_-]*(exceeded|overflow|is too long|too small)|maximum context|reduce the length of the messages|prompt is too long|input is too long|too many tokens|上下文(长度|窗口)?(超出|过长|超限|不够)|超出上下文/i;

function classify(status, text) {
  const t = String(text || '');

  // 地区限制优先：403 / 400 都出现过，按鉴权或坏请求处理都会误导用户
  if (REGION_WORDS.test(t)) return 'region';

  // 上下文超限：413 / 400 都可能出现，且常和「请求写错」长得像，优先拦下来
  if (CONTEXT_WORDS.test(t)) return 'context';

  if (status === 429) {
    // 429 有两种：账号配额用尽（换模型也没用）和某个免费池被上游限流（换模型就好）
    if (/temporarily rate-?limited upstream|rate-?limited upstream|add your own provider key/i.test(t)) return 'rate';
    return QUOTA_WORDS.test(t) ? 'quota' : 'rate';
  }
  if (status === 402) return 'quota';
  if (status === 401) return 'auth';
  if (status === 403) {
    // 403 不一定是鉴权问题：硅基流动下架模型时也回 403 + "Model disabled."
    if (MODEL_WORDS.test(t)) return 'model';
    if (QUOTA_WORDS.test(t)) return 'quota';
    // 只有明确在说 Key / 权限 才归鉴权（会冷却整家）；纯 403 一般是"这个模型你这个 Key 用不了"
    return /api[\s_-]?key|invalid[^.]{0,20}token|unauthor|forbidden|鉴权/i.test(t) ? 'auth' : 'model';
  }
  if (status === 400 || status === 404 || status === 422) {
    // 400 里也可能藏着配额/模型下线信息
    if (QUOTA_WORDS.test(t)) return 'quota';
    if (MODEL_WORDS.test(t)) return 'model';
    return 'bad_request';
  }
  if (status >= 500) return 'server';
  return 'error';
}

/** 常见上游错误的中文提示：原始信息保留在后面，方便排查 */
const HINTS = [
  [/not available in your region|location is not supported|permission_denied|地区限制/i, '该模型对当前地区不可用（地区限制），换一个模型'],
  [/temporarily rate-limited upstream|add your own provider key/i, '该模型的上游免费池已限流，稍后重试或换一个模型'],
  [/reasoning is mandatory/i, '该模型强制开启推理，不能关闭 reasoning'],
  [/account balance is insufficient|insufficient[^.]{0,24}balance|余额不足|账户余额/i, '账户余额不足：到平台控制台充值或领取赠额后再试'],
  [/model[\s_-]*disabled|model.*has been (disabled|retired)|unavailable for free|模型已停用/i, '该模型已被平台停用或不再免费，换一个模型'],
  [/invalid[^.]{0,20}(api[\s_-]?key|token)|incorrect api key|invalid authentication|鉴权失败/i, 'API Key 无效或已过期，重新复制一次'],
  [/no available channel|无可用渠道/i, '上游暂时没有可用通道，稍后再试'],
  [/context[\s_-]?(length|window)?[\s_-]*(exceeded|overflow|is too long)|maximum context|prompt is too long|上下文(长度|窗口)?(超出|过长|超限)/i, '输入超出该模型的上下文窗口，换一个上下文更大的模型'],
  [/空补全/i, '该模型这次没产出任何内容（正文、推理、工具调用都为空），换一个模型']
];

function hintOf(text) {
  for (const [re, zh] of HINTS) if (re.test(text)) return zh;
  return '';
}

/**
 * 把上游错误压成一行人话。
 * OpenRouter 之类的网关会把真正原因藏在 error.metadata.raw（有时还是一层 JSON 字符串），
 * 只取 error.message 的话所有失败都长成同一句 "Provider returned error"，没法排查。
 */
function unwrapRaw(raw) {
  const s = String(raw || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return s;
  try {
    const j = JSON.parse(s);
    const m = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : '');
    return typeof m === 'string' && m ? m : s;
  } catch { return s; }
}

function errorMessage(body) {
  if (!body) return '';
  if (typeof body === 'string') {
    const hint = hintOf(body);
    return (hint ? `${hint}｜${body}` : body).slice(0, 900);
  }
  const err = body.error && typeof body.error === 'object' ? body.error : {};
  const meta = err.metadata || {};
  const head = String(
    err.message || body.message || body.detail || (typeof body.error === 'string' ? body.error : '')
  );
  const inner = unwrapRaw(meta.raw || meta.provider_raw || '');
  const parts = [];
  if (head) parts.push(head);
  if (inner && inner !== head && !head.includes(inner)) parts.push(inner);
  if (meta.provider_name) parts.push(`上游 ${meta.provider_name}`);
  let text = parts.filter(Boolean).join('｜');
  if (!text) text = JSON.stringify(body);
  const code = err.code || meta.provider_error_code;
  if (code && !/\bHTTP\b/.test(text)) text += `（HTTP ${code}）`;
  const hint = hintOf(text);
  return (hint ? `${hint}｜${text}` : text).slice(0, 900);
}

function retryAfterOf(headers) {
  const ra = headers.get('retry-after');
  if (!ra) return 0;
  const n = Number(ra);
  if (Number.isFinite(n)) return n * 1000;
  const d = Date.parse(ra);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : 0;
}

/**
 * 空补全判定：正文、推理、工具调用全都没有，才算空。
 * 推理型模型小额度下只产出 reasoning 是正常的，不能误判；
 * 带 tool_calls 的空正文也是正常形态。
 */
function isEmptyCompletion(json) {
  const ch = json && Array.isArray(json.choices) ? json.choices[0] : null;
  if (!ch || !ch.message) return false;
  const m = ch.message;
  const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
  if (hasText(m.content)) return false;
  if (hasText(m.reasoning) || hasText(m.reasoning_content)) return false;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length) return false;
  if (m.function_call) return false;
  return true;
}

function emptyCompletionError() {
  return new ProviderError('上游返回了空补全（正文、推理与工具调用均为空）', { status: 200, kind: 'empty' });
}

function resolveBase(provider, cfg) {
  let base = (cfg.baseUrl || provider.baseUrl || '').trim();
  if (base.includes('{accountId}')) {
    base = base.replace('{accountId}', cfg.accountId || '');
  }
  return base.replace(/\/+$/, '');
}

async function readError(res) {
  const txt = await res.text().catch(() => '');
  let body = txt;
  try { body = JSON.parse(txt); } catch { /* 保留原文 */ }
  return { body, text: errorMessage(body) || txt.slice(0, 300) };
}

/* --------------------------- OpenAI 兼容 --------------------------- */
async function callOpenAI(provider, cfg, key, req, timeoutMs) {
  const url = `${resolveBase(provider, cfg)}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (provider.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/modelport';
    headers['X-Title'] = 'ModelPort';
  }

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...req, stream: false }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new ProviderError(`网络错误：${e.message}`, { kind: 'network' });
  }

  if (!res.ok) {
    const { text } = await readError(res);
    throw new ProviderError(text || `HTTP ${res.status}`, {
      status: res.status,
      kind: classify(res.status, text),
      retryAfter: retryAfterOf(res.headers)
    });
  }

  const json = await res.json().catch(() => null);
  if (!json) throw new ProviderError('上游返回了非 JSON 响应', { status: res.status, kind: 'server' });
  if (json.error) {
    const text = errorMessage(json);
    throw new ProviderError(text, { status: res.status, kind: classify(res.status, text) });
  }
  if (!json.choices) throw new ProviderError('上游响应缺少 choices 字段', { kind: 'server' });
  if (isEmptyCompletion(json)) throw emptyCompletionError();
  json.model = json.model || req.model;
  return json;
}

/* ----------------------------- Gemini ----------------------------- */
async function callGemini(provider, cfg, key, req, timeoutMs) {
  const base = resolveBase(provider, cfg);
  const url = `${base}/models/${encodeURIComponent(req.model)}:generateContent`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(T.toGeminiRequest(req, req.model)),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new ProviderError(`网络错误：${e.message}`, { kind: 'network' });
  }

  if (!res.ok) {
    const { text } = await readError(res);
    throw new ProviderError(text || `HTTP ${res.status}`, {
      status: res.status,
      kind: classify(res.status, text),
      retryAfter: retryAfterOf(res.headers)
    });
  }
  const json = await res.json().catch(() => null);
  if (!json) throw new ProviderError('Gemini 返回了非 JSON 响应', { kind: 'server' });
  if (json.error) {
    const text = errorMessage(json);
    throw new ProviderError(text, { status: json.error.code || res.status, kind: classify(json.error.code || res.status, text) });
  }
  if (!json.candidates) throw new ProviderError('Gemini 响应缺少 candidates', { kind: 'server' });
  const geminiOut = T.fromGeminiResponse(json);
  if (isEmptyCompletion(geminiOut)) throw emptyCompletionError();
  return geminiOut;
}

/* ---------------------------- Anthropic --------------------------- */
async function callAnthropic(provider, cfg, key, req, timeoutMs) {
  const url = `${resolveBase(provider, cfg)}/messages`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(T.toAnthropicRequest(req, req.model)),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new ProviderError(`网络错误：${e.message}`, { kind: 'network' });
  }

  if (!res.ok) {
    const { text } = await readError(res);
    throw new ProviderError(text || `HTTP ${res.status}`, {
      status: res.status,
      kind: classify(res.status, text),
      retryAfter: retryAfterOf(res.headers)
    });
  }
  const json = await res.json().catch(() => null);
  if (!json) throw new ProviderError('Anthropic 返回了非 JSON 响应', { kind: 'server' });
  if (json.type === 'error') {
    const text = errorMessage(json);
    throw new ProviderError(text, { status: res.status, kind: classify(res.status, text) });
  }
  const anthropicOut = T.fromAnthropicResponse(json);
  if (isEmptyCompletion(anthropicOut)) throw emptyCompletionError();
  return anthropicOut;
}

/** 真流式：返回上游原始 Response（仅 OpenAI 兼容上游），供网关直通 SSE。 */
async function callOpenAIStream(provider, cfg, key, req, timeoutMs) {
  const url = `${resolveBase(provider, cfg)}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (provider.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/modelport';
    headers['X-Title'] = 'ModelPort';
  }
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...req, stream: true }),
      // 流式请求用宽松超时，避免长回答被截断
      signal: AbortSignal.timeout(Math.max(timeoutMs, 600000))
    });
  } catch (e) {
    throw new ProviderError(`网络错误：${e.message}`, { kind: 'network' });
  }
  if (!res.ok) {
    const { text } = await readError(res);
    throw new ProviderError(text || `HTTP ${res.status}`, {
      status: res.status,
      kind: classify(res.status, text),
      retryAfter: retryAfterOf(res.headers)
    });
  }
  if (!res.body) throw new ProviderError('上游未返回流式响应体', { kind: 'server' });
  return res;
}

async function callProvider(provider, cfg, key, req, timeoutMs) {
  // 内置桥（OpenCode 免费池）：不走 HTTP 上游，交给桥接层
  if (provider.bridge) {
    const { bridge } = require('./opencode');
    const b = bridge();
    if (!b) throw new ProviderError('内置桥未初始化', { kind: 'config' });
    try {
      return await b.chat(req, timeoutMs);
    } catch (e) {
      throw new ProviderError(e.message || '内置桥调用失败', {
        status: e.status || 502,
        kind: e.kind || 'server'
      });
    }
  }
  if (!key && !provider.keyOptional) {
    throw new ProviderError('未配置 API Key', { kind: 'auth' });
  }
  switch (provider.protocol) {
    case 'gemini': return callGemini(provider, cfg, key, req, timeoutMs);
    case 'anthropic': return callAnthropic(provider, cfg, key, req, timeoutMs);
    default: return callOpenAI(provider, cfg, key, req, timeoutMs);
  }
}

module.exports = {
  callProvider,
  callOpenAIStream,
  ProviderError,
  classify,
  errorMessage,
  resolveBase,
  isEmptyCompletion
};
