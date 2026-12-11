'use strict';
/**
 * OpenCode 内置桥。
 *
 * OpenCode 的免费模型池只对「OpenCode 自己」开放，外部客户端直连 Zen 一律 403。
 * 所以这里在本机拉起一个 opencode serve，用它的会话接口取免费池 —— 对上游来说
 * 请求就是 OpenCode 发的，免费额度可用。
 *
 * 三种来源，按优先级：
 *   1. 已有 OC Ferry 在跑（127.0.0.1:41980）→ 直接复用它的 OpenAI 兼容口，不重复起运行时
 *   2. 已有 opencode serve 在跑（默认 4096）→ 复用
 *   3. 自己起：找运行时（找不到可下载）→ 隔离目录启动 → 走它的 /session 接口
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { findBinary, installRuntime } = require('./runtime');
const T = require('./tools');

const FERRY_PORT = 41980;
const OPENCODE_DEFAULT_PORT = 4096;

/**
 * 桥里的 opencode 是拿来做「模型通道」的，不是拿来当 agent 干活的。
 * 所以把它自带的本地工具全关掉：否则免费模型一旦决定跑 bash / 改文件，
 * 就会在我们写不了、也管不着的地方动用户机器。工具调用改由信封协议交给调用方执行。
 *
 * 注意：只能等服务起来后走 PATCH /config 下发。
 * 把同样的内容塞进 OPENCODE_CONFIG_CONTENT 会让会话接口直接卡死（实测），
 * 而逐个请求传 tools 全 false 也会卡。
 */
const BRIDGE_CONFIG = {
  tools: {
    invalid: false,
    question: false,
    bash: false,
    read: false,
    glob: false,
    grep: false,
    edit: false,
    write: false,
    task: false,
    webfetch: false,
    websearch: false,
    todowrite: false,
    skill: false,
    apply_patch: false
  },
  permission: {
    bash: 'deny',
    edit: 'deny',
    read: 'deny',
    glob: 'deny',
    grep: 'deny',
    external_directory: 'deny',
    task: 'deny',
    webfetch: 'deny',
    todowrite: 'deny',
    question: 'deny'
  }
};

/** 复用别人已经跑着的 opencode 时不能改人家的配置，只能在请求级别关掉危险工具 */
const SAFE_MSG_TOOLS = { bash: false, edit: false, write: false, apply_patch: false };


function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function getJSON(url, { timeout = 4000, headers } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ac.signal, headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function collectImages(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((c) => c && c.type === 'image_url' && c.image_url && c.image_url.url)
    .map((c) => ({ type: 'file', mime: 'image/*', url: c.image_url.url }));
}

/** 图片只从最后一条用户消息里取（工具轮次插在中间时别把图弄丢） */
function lastUserImages(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return collectImages(m.content);
  }
  return [];
}

class Semaphore {
  constructor(n) { this.n = n; this.q = []; }
  async run(fn) {
    if (this.n <= 0) await new Promise((r) => this.q.push(r));
    this.n -= 1;
    try { return await fn(); } finally { this.n += 1; const next = this.q.shift(); if (next) next(); }
  }
}

class OpencodeBridge {
  constructor({ dataDir, log = () => {}, pollMs = 600 } = {}) {
    this.dataDir = dataDir;
    this.log = log;
    this.pollMs = pollMs;
    this.child = null;
    this.baseUrl = '';        // 我们自己起的服务：http://127.0.0.1:<port>
    this.ferryBase = '';      // OC Ferry：http://127.0.0.1:41980/v1
    this.ferryKey = '';
    this.mode = 'stopped';    // stopped | ferry | external | managed | error
    this.state = 'stopped';   // stopped | starting | running | error
    this.error = '';
    this.version = '';
    this.binPath = '';
    this.port = 0;
    this.hardened = false;    // 是否已关掉 opencode 自带的本地工具
    this.workspace = path.join(dataDir, 'opencode', 'workspace');
    this.cache = { at: 0, models: [] };
    this.sem = new Semaphore(3);
    this.starting = null;
    this.installing = null;
    this.installProgress = null;
  }

  status() {
    return {
      state: this.state,
      mode: this.mode,
      error: this.error,
      version: this.version,
      port: this.port,
      baseUrl: this.ferryBase || this.baseUrl,
      models: this.cache.models.length,
      installed: Boolean(this.binPath || this.ferryBase || this.baseUrl),
      // ferry 是 OpenAI 兼容直通（原生 tools）；自起 opencode 走信封协议
      toolMode: this.mode === 'ferry' ? 'native' : 'envelope',
      hardened: this.hardened,
      install: this.installProgress
    };
  }

  /* --------------------------- 复用已有服务 --------------------------- */
  async _detect() {
    // 0) 显式指定的地址（测试或自建服务）
    const pinned = (process.env.MODELPORT_OPENCODE_URL || '').trim().replace(/\/+$/, '');
    if (pinned) {
      const providers = await getJSON(`${pinned}/provider`, { timeout: 2000 });
      if (providers && Array.isArray(providers.all)) {
        this.baseUrl = pinned;
        this.mode = 'external';
        this.state = 'running';
        this.error = '';
        await this.refreshModels();
        return true;
      }
    }

    // 1) OC Ferry 的 OpenAI 兼容口
    const health = await getJSON(`http://127.0.0.1:${FERRY_PORT}/health`, { timeout: 1200 });
    if (health && (health.ok || health.status)) {
      this.ferryKey = readFerryKey();
      this.ferryBase = `http://127.0.0.1:${FERRY_PORT}/v1`;
      this.mode = 'ferry';
      this.state = 'running';
      this.version = String(health.version || '');
      this.error = '';
      this.log(`OpenCode 桥：复用本机 OC Ferry（:${FERRY_PORT}）`, 'info');
      await this._refreshFromFerry();
      return true;
    }

    // 2) 已有 opencode serve
    for (const port of [OPENCODE_DEFAULT_PORT]) {
      const providers = await getJSON(`http://127.0.0.1:${port}/provider`, { timeout: 1200 });
      if (providers && Array.isArray(providers.all)) {
        this.baseUrl = `http://127.0.0.1:${port}`;
        this.mode = 'external';
        this.state = 'running';
        this.port = port;
        this.error = '';
        this.log(`OpenCode 桥：复用已在运行的 opencode serve（:${port}）`, 'info');
        await this.refreshModels();
        return true;
      }
    }
    return false;
  }

  async _refreshFromFerry() {
    const models = await getJSON(`${this.ferryBase}/models`, {
      timeout: 4000,
      headers: this.ferryKey ? { Authorization: `Bearer ${this.ferryKey}` } : undefined
    });
    const list = Array.isArray(models?.data) ? models.data : [];
    this.cache = {
      at: Date.now(),
      models: list.map((m) => ({
        id: String(m.id || '').replace(/^OC\s*·\s*/, ''),
        rawId: String(m.id || ''),
        label: String(m.id || ''),
        ctx: 0,
        tags: [],
        providerID: 'ferry',
        modelID: String(m.id || '')
      }))
    };
  }

  /* ----------------------------- 启动 ----------------------------- */
  async start({ allowInstall = false } = {}) {
    if (this.state === 'running') return this.status();
    if (this.starting) return this.starting;

    this.starting = (async () => {
      this.state = 'starting';
      this.error = '';
      try {
        if (await this._detect()) return this.status();

        const found = findBinary(this.dataDir);
        if (!found && !allowInstall) {
          this.state = 'error';
          this.mode = 'stopped';
          this.error = 'NO_RUNTIME';
          return this.status();
        }
        if (!found) {
          this.log('OpenCode 运行时不存在，开始下载…', 'info');
          const got = await this.install();
          this.binPath = got.path;
        } else {
          this.binPath = found.path;
        }

        await this._spawn(this.binPath);
        await this.refreshModels();
        return this.status();
      } catch (e) {
        this.state = 'error';
        this.error = e.message || String(e);
        this.log(`OpenCode 桥启动失败：${this.error}`, 'error');
        return this.status();
      } finally {
        this.starting = null;
      }
    })();

    return this.starting;
  }

  async install() {
    if (this.installing) return this.installing;
    this.installing = (async () => {
      try {
        const out = await installRuntime(this.dataDir, {
          onProgress: (p) => {
            const pct = p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : null;
            this.installProgress = { ...p, pct };
          }
        });
        this.installProgress = { phase: 'ready', version: out.version, pct: 100 };
        this.log(`OpenCode 运行时就绪：${out.version}`, 'info');
        return out;
      } finally {
        this.installing = null;
      }
    })();
    return this.installing;
  }

  async _spawn(binPath) {
    const port = await freePort();
    await fsp.mkdir(this.workspace, { recursive: true, mode: 0o700 });
    const iso = path.join(this.dataDir, 'opencode');
    const env = {
      ...process.env,
      XDG_DATA_HOME: path.join(iso, 'data'),
      XDG_CONFIG_HOME: path.join(iso, 'config'),
      XDG_CACHE_HOME: path.join(iso, 'cache'),
      XDG_STATE_HOME: path.join(iso, 'state'),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG_CONTENT: '{}'
    };

    this.log(`OpenCode 桥：启动 ${path.basename(binPath)} 于 :${port}`, 'info');
    const child = spawn(binPath, ['serve', '--hostname=127.0.0.1', `--port=${port}`], {
      cwd: this.workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;
    this.port = port;

    const tail = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode 启动超时（30s）。输出：${tail.join(' ').slice(-300)}`)), 30000);
      const onData = (chunk) => {
        const text = chunk.toString();
        tail.push(text);
        if (tail.length > 40) tail.shift();
        if (/opencode server listening/i.test(text)) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', (e) => { clearTimeout(timer); reject(e); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`OpenCode 进程退出（code ${code}）。${tail.join(' ').slice(-300)}`));
      });
    }).catch((e) => {
      try { child.kill('SIGKILL'); } catch { /* noop */ }
      throw e;
    });

    // 等到接口真的可用
    const deadline = Date.now() + 15000;
    for (;;) {
      const providers = await getJSON(`http://127.0.0.1:${port}/provider`, { timeout: 2000 });
      if (providers && Array.isArray(providers.all)) break;
      if (Date.now() > deadline) throw new Error('OpenCode 服务已启动但接口无响应');
      await new Promise((r) => setTimeout(r, this.pollMs));
    }

    this.baseUrl = `http://127.0.0.1:${port}`;
    this.mode = 'managed';
    this.state = 'running';
    this.version = this.version || '';
    await this._harden();
    return port;
  }

  /**
   * 关掉 opencode 自带的本地工具。只对自己拉起的实例做 —— 复用用户已经在跑的
   * opencode 时不能改人家配置，那种情况只能靠请求级工具开关 + 提示词约束。
   */
  async _harden() {
    if (!this.baseUrl || this.mode !== 'managed') return false;
    const dir = encodeURIComponent(this.workspace);
    try {
      const res = await fetch(`${this.baseUrl}/config?directory=${dir}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(BRIDGE_CONFIG),
        signal: AbortSignal.timeout(8000)
      });
      this.hardened = res.ok;
      if (!res.ok) {
        this.log(`OpenCode 桥：关闭本地工具失败（HTTP ${res.status}），改为仅靠提示词约束`, 'warn');
      } else {
        this.log('OpenCode 桥：已关闭自带的本地工具，工具调用交给信封协议', 'info');
      }
      return this.hardened;
    } catch (e) {
      this.hardened = false;
      this.log(`OpenCode 桥：关闭本地工具失败（${e.message}），改为仅靠提示词约束`, 'warn');
      return false;
    }
  }

  stop() {
    if (this.child) {
      try { this.child.kill('SIGTERM'); } catch { /* noop */ }
      setTimeout(() => { try { this.child?.kill('SIGKILL'); } catch { /* noop */ } }, 2000).unref?.();
      this.child = null;
    }
    // 自己起的服务被关掉后地址就没了；复用别人的保留地址，下次 start() 会重新探测
    if (this.mode === 'managed' || this.mode === 'stopped') {
      this.baseUrl = '';
      this.mode = 'stopped';
    }
    this.state = 'stopped';
    this.error = '';
    this.cache = { at: 0, models: [] };
  }

  /* ----------------------------- 模型 ----------------------------- */
  async refreshModels() {
    if (this.mode === 'ferry') { await this._refreshFromFerry(); return this.cache.models; }
    if (!this.baseUrl) return this.cache.models;
    const providers = await getJSON(`${this.baseUrl}/provider`, { timeout: 6000 });
    if (!providers || !Array.isArray(providers.all)) return this.cache.models;

    // 只有「已连接」的 provider 真能出请求；未连接的即使 cost 为 0 也只是目录里的空壳
    const connected = new Set(Array.isArray(providers.connected) ? providers.connected : []);
    const seen = new Map();
    const out = [];
    for (const p of providers.all) {
      if (connected.size && !connected.has(p.id)) continue;
      for (const [modelID, m] of Object.entries(p.models || {})) {
        const c = m.cost || {};
        // 价格判定：输入/输出/缓存读写任一不为 0 就算付费
        const paid = Number(c.input || 0) > 0
          || Number(c.output || 0) > 0
          || Number(c.cache?.read || 0) > 0
          || Number(c.cache?.write || 0) > 0;
        if (paid) continue;
        if (m.status === 'deprecated' || m.deprecated === true) continue;
        if (!m.tool_call && !m.attachment && !m.reasoning && !m.id) continue;
        let id = m.id || modelID;
        if (seen.has(id)) id = `${p.id}:${id}`;
        seen.set(id, true);
        out.push({
          id,
          label: m.name || id,
          ctx: Number(m.limit?.context || 0),
          tags: [
            // 方案 B：不需要模型原生支持 function calling，工具调用走信封协议
            'tools',
            m.tool_call ? 'native-tools' : null,
            m.reasoning ? 'reasoning' : null,
            m.attachment ? 'vision' : null
          ].filter(Boolean),
          providerID: p.id,
          modelID: m.id || modelID
        });
      }
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    this.cache = { at: Date.now(), models: out };
    return out;
  }

  models() {
    return this.cache.models;
  }

  _resolve(modelId) {
    const hit = this.cache.models.find((m) => m.id === modelId || m.modelID === modelId);
    if (hit) return hit;
    // 未在缓存里：形如 provider/model 直接拆
    if (modelId && modelId.includes('/')) {
      const idx = modelId.indexOf('/');
      return { providerID: modelId.slice(0, idx), modelID: modelId.slice(idx + 1) };
    }
    if (this.cache.models.length) return this.cache.models[0];
    throw Object.assign(new Error(`桥里没有可用的免费模型（请求 ${modelId}）`), { kind: 'model' });
  }

  /* ----------------------------- 对话 ----------------------------- */
  async chat(canonicalReq, timeoutMs = 120000) {
    if (this.state !== 'running') {
      await this.start();
      if (this.state !== 'running') {
        throw Object.assign(new Error(this.error === 'NO_RUNTIME' ? '尚未准备 OpenCode 运行时' : this.error || 'OpenCode 桥不可用'), { kind: 'config' });
      }
    }
    if (this.mode === 'ferry') return this._chatFerry(canonicalReq, timeoutMs);

    const model = this._resolve(canonicalReq.model);
    const messages = canonicalReq.messages || [];
    const { sys, body } = T.renderTranscript(messages);

    // 有工具定义就走信封模式：模型不支持原生 function calling，
    // 于是把工具编进系统提示，再把正文里的信封解析回 tool_calls
    const tools = Array.isArray(canonicalReq.tools) ? canonicalReq.tools : [];
    const toolChoice = canonicalReq.tool_choice;
    const wantTools = tools.length > 0 && toolChoice !== 'none';
    const system = [sys, wantTools ? T.buildToolSection(tools, toolChoice) : '']
      .filter(Boolean)
      .join('\n\n');
    const parts = [{ type: 'text', text: body || '(空)' }, ...lastUserImages(messages)];

    return this.sem.run(async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      const dir = encodeURIComponent(this.workspace);
      let sessionID = '';
      try {
        const created = await fetch(`${this.baseUrl}/session?directory=${dir}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `modelport-${Date.now()}` }),
          signal: ac.signal
        });
        if (!created.ok) throw await httpError(created, 'opencode.session');
        const session = await created.json();
        sessionID = session.id;

        const res = await fetch(`${this.baseUrl}/session/${sessionID}/message?directory=${dir}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: { providerID: model.providerID, modelID: model.modelID },
            system: system || undefined,
            parts,
            // 复用别人跑着的 opencode 时改不了配置，只能在这次请求里把危险工具关掉
            ...(this.mode === 'external' ? { tools: SAFE_MSG_TOOLS } : {})
          }),
          signal: ac.signal
        });
        if (!res.ok) throw await httpError(res, 'opencode.chat');
        const out = await res.json();

        const text = (out.parts || [])
          .filter((p) => p.type === 'text' && !p.synthetic)
          .map((p) => p.text || '')
          .join('');
        const info = out.info || {};
        const parsed = wantTools ? T.parseToolCalls(text) : { text, calls: [] };

        const resp = T.buildResponse({
          text: parsed.text,
          calls: parsed.calls,
          model: canonicalReq.model,
          usage: info.tokens,
          finish: info.finish,
          id: `chatcmpl-oc-${info.id || Date.now()}`
        });

        // 免费池里有「能连上但回空」的模型（例如 beam-free）。
        // 不在这里报错的话，路由器会把它当成成功，客户端拿到的就是一片空白。
        const msg = resp.choices[0].message;
        if (!msg.content && !(msg.tool_calls || []).length) {
          throw Object.assign(new Error('OpenCode 免费模型返回了空内容'), { kind: 'empty', status: 200 });
        }
        return resp;
      } catch (e) {
        if (e.name === 'AbortError') {
          throw Object.assign(new Error(`OpenCode 超时（${Math.round(timeoutMs / 1000)}s）`), { kind: 'timeout' });
        }
        throw e;
      } finally {
        clearTimeout(timer);
        if (sessionID) {
          fetch(`${this.baseUrl}/session/${sessionID}`, { method: 'DELETE' }).catch(() => {});
        }
      }
    });
  }

  /** 复用 OC Ferry 时它本身就是 OpenAI 兼容口，直接透传 */
  async _chatFerry(canonicalReq, timeoutMs) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.ferryBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.ferryKey ? { Authorization: `Bearer ${this.ferryKey}` } : {})
        },
        body: JSON.stringify({ ...canonicalReq, stream: false }),
        signal: ac.signal
      });
      if (!res.ok) throw await httpError(res, 'ferry.chat');
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 探测：免费池里偶尔有“能连上但回空”的模型（例如占位模型），
   * 所以最多试 4 个，拿到非空正文才算通过，并把能用的那个排到最前面。
   */
  async probe(modelId) {
    const models = this.cache.models.length ? this.cache.models : await this.refreshModels();
    if (!models.length) throw Object.assign(new Error('桥里没有免费模型'), { kind: 'model' });
    const first = modelId ? (models.find((m) => m.id === modelId) || models[0]) : models[0];
    const order = [first, ...models.filter((m) => m !== first)].slice(0, 4);
    let lastErr = null;
    for (const m of order) {
      try {
        const r = await this.chat({
          model: m.id,
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
          max_tokens: 16,
          temperature: 0
        }, 60000);
        const text = r.choices?.[0]?.message?.content || '';
        if (String(text).trim()) {
          // 验证成功的模型提到最前，auto 路由优先用它
          this.cache.models = [m, ...this.cache.models.filter((x) => x !== m)];
          return r;
        }
        lastErr = Object.assign(new Error(`${m.id} 返回空内容`), { kind: 'model' });
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || Object.assign(new Error('免费模型均未返回内容'), { kind: 'model' });
  }
}

async function httpError(res, tag) {
  const text = await res.text().catch(() => '');
  let body = text;
  try { body = JSON.parse(text); } catch { /* / */ }
  const msg = (body && (body.message || body.error?.message || body.error)) || text.slice(0, 200);
  const err = new Error(`${tag} HTTP ${res.status}${msg ? `：${msg}` : ''}`);
  err.status = res.status;
  const s = res.status;
  err.kind = s === 429 ? 'rate'
    : s === 401 || s === 403 ? 'auth'
    : s === 404 ? 'model'
    : s === 402 ? 'quota'
    : s >= 500 ? 'upstream'
    : 'error';
  return err;
}

function readFerryKey() {
  const home = os.homedir();
  const dirs = [
    path.join(home, 'Library', 'Application Support', 'OC Ferry'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'OC Ferry'),
    path.join(home, '.config', 'OC Ferry')
  ];
  for (const d of dirs) {
    try {
      const k = fs.readFileSync(path.join(d, 'api-key'), 'utf8').trim();
      if (k) return k;
    } catch { /* 下一个 */ }
  }
  return '';
}

module.exports = { OpencodeBridge, FERRY_PORT };
