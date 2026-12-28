'use strict';
/** 本地网关：一个端口同时提供 OpenAI / Anthropic / Gemini 三种协议 + 管理面板。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROVIDERS, getProvider, allModels } = require('./catalog');
const { Store } = require('./store');
const { Runtime } = require('./runtime');
const { Router, normalizeModelName } = require('./router');
const T = require('./translate');

const APP_VERSION = require('../package.json').version;

function json(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    ...headers
  });
  res.end(body);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function openAIErrorBody(message, type = 'fremix_error', code = null) {
  return { error: { message, type, code, param: null } };
}

/** 客户端带来的访问密钥：OpenAI 用 Bearer，Anthropic 用 x-api-key，Gemini 用 x-goog-api-key 或 ?key= */
function clientKeyFrom(req, url) {
  const auth = String(req.headers.authorization || '');
  const bearer = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
  return bearer
    || String(req.headers['x-api-key'] || '').trim()
    || String(req.headers['x-goog-api-key'] || '').trim()
    || String(url.searchParams.get('key') || '').trim();
}

function authFailBody(p, message) {
  if (p === '/v1/messages') return { type: 'error', error: { type: 'authentication_error', message } };
  if (p.startsWith('/v1beta')) return { error: { code: 401, message, status: 'UNAUTHENTICATED' } };
  return openAIErrorBody(message, 'authentication_error', 'invalid_api_key');
}

function routeHeaders(out, extra = {}) {
  const n = String(out.attempts?.length ?? 0);
  return {
    'X-Fremix-Provider': out.provider,
    'X-Fremix-Model': out.model,
    'X-Fremix-Attempts': n,
    'X-ModelPort-Provider': out.provider,
    'X-ModelPort-Model': out.model,
    'X-ModelPort-Attempts': n,
    ...extra
  };
}

function createApp({ dataDir, port, safeStorage, host = '127.0.0.1' } = {}) {
  const store = new Store(dataDir, { safeStorage });
  // 显式传入的端口要落到配置里，否则 listen() 会退回默认 4310
  if (port) store.setPort(port);
  const runtime = new Runtime(store, dataDir);
  const ocBridge = require('./opencode').initBridge({
    dataDir,
    log: (line, level) => runtime.log(line, level || 'info')
  });
  const router = new Router(store, runtime);
  const adminToken = crypto.randomBytes(16).toString('base64url');
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-goog-api-key, anthropic-version',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
      });
      return res.end();
    }

    try {
      /* ------------------------- 面板静态资源 ------------------------- */
      if (method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8')
          .replace('__MP_BOOTSTRAP__', JSON.stringify({ token: adminToken, port: server.address()?.port || port, version: APP_VERSION }));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }
      if (method === 'GET' && /^\/(style\.css|app\.js|logo\.png|favicon\.png)$/.test(p)) {
        const file = path.join(__dirname, '..', 'renderer', p.slice(1));
        const type = p.endsWith('.css') ? 'text/css; charset=utf-8'
          : p.endsWith('.js') ? 'text/javascript; charset=utf-8'
          : p.endsWith('.svg') ? 'image/svg+xml'
          : 'image/png';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(file));
      }

      /* --------------------------- 健康检查 --------------------------- */
      if (method === 'GET' && p === '/health') {
        const snap = runtime.snapshot();
        return json(res, 200, {
          ok: true,
          version: APP_VERSION,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          port: server.address()?.port || port,
          providers: {
            total: snap.length,
            ready: snap.filter((s) => s.status === 'ok').length,
            configured: snap.filter((s) => s.hasKey || s.keyOptional).length
          }
        });
      }

      /* ------------------------- 面板管理 API ------------------------- */
      if (p.startsWith('/api/')) {
        if (req.headers['x-mp-token'] !== adminToken) {
          return json(res, 401, { error: '无效的面板令牌' });
        }
        if (method === 'GET' && p === '/api/state') {
          const realPort = server.address()?.port || port;
          return json(res, 200, {
            version: APP_VERSION,
            port: realPort,
            providers: runtime.snapshot(),
            settings: store.settings(),
            urls: {
              openai: `http://127.0.0.1:${realPort}/v1`,
              anthropic: `http://127.0.0.1:${realPort}`,
              gemini: `http://127.0.0.1:${realPort}`,
              local: `http://127.0.0.1:${realPort}`
            },
            aggregate: { chat: 'fremix/auto', fast: 'fremix/fast', smart: 'fremix/smart' },
            keys: store.listKeys(),
            auth: { requireKey: Boolean(store.settings().requireKey) },
            models: allModels(),
            logs: runtime.logs.slice(-80)
          });
        }
        if (method === 'GET' && p === '/api/opencode') {
          return json(res, 200, { ok: true, bridge: ocBridge.status() });
        }
        if (method === 'POST' && p === '/api/opencode/start') {
          const body = await readBody(req).catch(() => ({}));
          const st = await ocBridge.start({ allowInstall: Boolean(body.install) });
          if (body.install && st.state !== 'running' && st.error === 'NO_RUNTIME') {
            ocBridge.installProgress = { phase: 'meta', pct: 0 };
          }
          runtime.syncBridge();
          return json(res, 200, { ok: st.state === 'running', bridge: st, models: ocBridge.models() });
        }
        if (method === 'POST' && p === '/api/opencode/install') {
          try {
            const out = await ocBridge.install();
            const st = await ocBridge.start();
            runtime.syncBridge();
            return json(res, 200, { ok: st.state === 'running', version: out.version, bridge: st });
          } catch (e) {
            return json(res, 500, { ok: false, error: e.message });
          }
        }
        if (method === 'POST' && p === '/api/opencode/stop') {
          ocBridge.stop();
          runtime.syncBridge();
          return json(res, 200, { ok: true, bridge: ocBridge.status() });
        }
        if (method === 'POST' && p.match(/^\/api\/provider\/[^/]+$/)) {
          const id = p.split('/')[3];
          const provider = getProvider(id);
          if (!provider) return json(res, 404, { error: '未知供应商' });
          const body = await readBody(req);
          store.setProvider(id, body);
          if ('key' in body) {
            const st = runtime.get(id);
            st.status = body.key ? 'unverified' : 'nokey';
            st.message = body.key ? '已保存，待检测' : '未填写 API Key';
            st.checkedAt = Date.now();
            runtime._persist();
          }
          return json(res, 200, { ok: true, provider: runtime.snapshot().find((x) => x.id === id) });
        }
        if (method === 'POST' && p.match(/^\/api\/provider\/[^/]+\/probe$/)) {
          const id = p.split('/')[3];
          const result = await runtime.probe(id);
          return json(res, 200, { ok: result.ok, result, provider: runtime.snapshot().find((x) => x.id === id) });
        }
        if (method === 'POST' && p === '/api/probe-all') {
          const body = await readBody(req).catch(() => ({}));
          // 手动检测全部时强制重新拉一次上游清单
          await runtime.syncDynamic(null, { force: true }).catch(() => {});
          const results = await runtime.probeAll({ concurrency: Number(body.concurrency) || 4 });
          return json(res, 200, { ok: true, results });
        }
        if (method === 'POST' && p === '/api/settings') {
          const body = await readBody(req);
          return json(res, 200, { ok: true, settings: store.settings(body) });
        }
        /* ------------------------- 访问密钥管理 ------------------------- */
        if (method === 'POST' && p === '/api/keys') {
          const body = await readBody(req).catch(() => ({}));
          const made = store.createKey(body.name);
          runtime.log(`已生成访问密钥「${made.item.name}」（${made.item.mask}）`);
          return json(res, 200, { ok: true, key: made.key, item: made.item, keys: store.listKeys() });
        }
        if (method === 'POST' && /^\/api\/keys\/[^/]+\/reveal$/.test(p)) {
          const id = p.split('/')[3];
          const key = store.revealKey(id);
          if (!key) return json(res, 404, { error: '密钥不存在' });
          return json(res, 200, { ok: true, key });
        }
        if (method === 'POST' && /^\/api\/keys\/[^/]+$/.test(p)) {
          const id = p.split('/')[3];
          const body = await readBody(req).catch(() => ({}));
          const item = store.setKeyEnabled(id, body.enabled !== false);
          if (!item) return json(res, 404, { error: '密钥不存在' });
          return json(res, 200, { ok: true, item, keys: store.listKeys() });
        }
        if (method === 'DELETE' && /^\/api\/keys\/[^/]+$/.test(p)) {
          const id = p.split('/')[3];
          if (!store.removeKey(id)) return json(res, 404, { error: '密钥不存在' });
          return json(res, 200, { ok: true, keys: store.listKeys() });
        }
        if (method === 'POST' && p === '/api/playground') {
          const body = await readBody(req);
          const model = normalizeModelName(body.model || 'fremix/auto');
          try {
            const out = await router.dispatch({
              model,
              messages: [{ role: 'user', content: body.prompt || '用一句话介绍你自己' }],
              max_tokens: Number(body.max_tokens) || 256
            }, { timeoutMs: 90000 });
            return json(res, 200, {
              ok: true,
              provider: out.provider,
              model: out.model,
              text: out.response.choices?.[0]?.message?.content || '',
              usage: out.response.usage,
              attempts: out.attempts
            });
          } catch (e) {
            return json(res, 200, { ok: false, error: e.message, attempts: e.attempts || [] });
          }
        }
        if (method === 'GET' && p === '/api/logs') {
          return json(res, 200, { logs: runtime.logs.slice(-200) });
        }
        return json(res, 404, { error: '未知接口' });
      }

      /* ----------------------- 客户端访问密钥校验 ----------------------- */
      /* 面板只把 requireKey 打开后才校验；关闭时本机任何程序可直接调用 */
      if (store.settings().requireKey && (p.startsWith('/v1') || p.startsWith('/v1beta'))) {
        const plain = clientKeyFrom(req, url);
        const hit = plain ? store.matchKey(plain) : null;
        if (!hit) {
          const msg = '访问密钥无效或已停用：请到 Fremix 面板「统一 API → 访问密钥」复制正确的 Key';
          return json(res, 401, authFailBody(p, msg));
        }
        store.touchKey(hit.id);
      }

      /* ----------------------- OpenAI 兼容协议 ----------------------- */
      if (method === 'GET' && (p === '/v1/models' || p === '/v1/models/')) {
        const aliases = [
          ['auto', '自动选最可用的模型并自动降级'],
          ['fast', '低延迟优先'],
          ['smart', '推理更强'],
          ['code', '代码任务优先']
        ];
        const data = [];
        for (const [name, description] of aliases) {
          data.push({ id: `fremix/${name}`, object: 'model', owned_by: 'fremix', created: 0, description });
        }
        // 兼容旧客户端里写着的 modelport/* 名字
        for (const [name, description] of aliases) {
          data.push({ id: `modelport/${name}`, object: 'model', owned_by: 'fremix', created: 0, description });
        }
        for (const m of allModels()) {
          data.push({ id: m.full, object: 'model', owned_by: m.provider, created: 0, label: m.label, context_length: m.ctx });
        }
        return json(res, 200, { object: 'list', data });
      }

      if (method === 'POST' && p === '/v1/chat/completions') {
        const body = await readBody(req);
        if (!Array.isArray(body.messages) || !body.messages.length) {
          return json(res, 400, openAIErrorBody('messages 不能为空', 'invalid_request_error'));
        }
        const wantStream = Boolean(body.stream);
        const canonical = { ...body, model: normalizeModelName(body.model || 'fremix/auto') };

        if (wantStream) {
          try {
            const out = await router.dispatchStream(canonical, { timeoutMs: Number(body.timeout) || 120000 });
            const headers = routeHeaders(out, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'Access-Control-Allow-Origin': '*'
            });
            if (out.mode === 'raw') {
              res.writeHead(200, headers);
              await out.pipe(res);
              return;
            }
            res.writeHead(200, headers);
            return res.end(T.openAIStreamChunks(out.response, out.model).join(''));
          } catch (e) {
            return json(res, e.status || 502, {
              ...openAIErrorBody(e.message || '上游不可用', 'upstream_error'),
              attempts: e.attempts || []
            });
          }
        }

        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          const resp = { ...out.response, model: out.model };
          return json(res, 200, resp, routeHeaders(out));
        } catch (e) {
          return json(res, e.status || 502, {
            ...openAIErrorBody(e.message, 'upstream_error'),
            attempts: e.attempts || []
          });
        }
      }

      /* ---------------------- Anthropic Messages ---------------------- */
      if (method === 'POST' && p === '/v1/messages') {
        const body = await readBody(req);
        const canonical = T.anthropicRequestToOpenAI(body);
        canonical.model = normalizeModelName(canonical.model || body.model || 'fremix/auto');
        const wantStream = Boolean(body.stream);
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          const anthropic = T.openAIToAnthropic(out.response, out.model);
          if (wantStream) {
            res.writeHead(200, routeHeaders(out, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              'Access-Control-Allow-Origin': '*'
            }));
            return res.end(T.anthropicStreamEvents(out.response, out.model).join(''));
          }
          return json(res, 200, anthropic, routeHeaders(out));
        } catch (e) {
          return json(res, e.status || 502, {
            type: 'error',
            error: { type: 'api_error', message: e.message }
          });
        }
      }

      /* ------------------------- Gemini 协议 ------------------------- */
      if (method === 'POST' && /^\/v1beta\/models\/.+:generateContent$/.test(p)) {
        const model = decodeURIComponent(p.replace('/v1beta/models/', '').replace(':generateContent', ''));
        const body = await readBody(req);
        const canonical = T.geminiRequestToOpenAI(body, normalizeModelName(model || 'fremix/auto'));
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          return json(res, 200, T.openAIToGemini(out.response, out.model), routeHeaders(out));
        } catch (e) {
          return json(res, e.status || 502, { error: { code: e.status || 502, message: e.message, status: 'UNAVAILABLE' } });
        }
      }

      if (method === 'POST' && /^\/v1beta\/models\/.+:streamGenerateContent$/.test(p)) {
        const model = decodeURIComponent(p.replace('/v1beta/models/', '').replace(':streamGenerateContent', ''));
        const body = await readBody(req);
        const canonical = T.geminiRequestToOpenAI(body, normalizeModelName(model || 'fremix/auto'));
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          res.writeHead(200, routeHeaders(out, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Access-Control-Allow-Origin': '*'
          }));
          return res.end(T.geminiStreamChunks(out.response, out.model).join(''));
        } catch (e) {
          return json(res, e.status || 502, { error: { code: e.status || 502, message: e.message } });
        }
      }

      if (method === 'GET' && p === '/v1beta/models') {
        return json(res, 200, {
          models: allModels().map((m) => ({
            name: `models/${m.full}`,
            displayName: m.label,
            inputTokenLimit: m.ctx
          }))
        });
      }

      return json(res, 404, { error: '未找到该接口', path: p });
    } catch (err) {
      const status = err.status || 500;
      if (!res.headersSent) json(res, status, openAIErrorBody(err.message || '服务器内部错误'));
      else res.end();
    }
  });

  return {
    server,
    store,
    runtime,
    router,
    adminToken,
    listen(listenPort = store.data.port, listenHost = host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, listenHost, () => {
          const actual = server.address().port;
          runtime.log(`Fremix 已启动：http://${listenHost}:${actual}`);
          // 先对齐上游免费清单，再自动探测
          (async () => {
            try { await runtime.syncDynamic(); } catch { /* 拉不到就用静态目录 */ }
            if (store.settings().probeOnStart) {
              runtime.probeAll({ concurrency: 3 }).catch(() => {});
            }
          })();
          resolve(actual);
        });
      });
    },
    close() {
      try { ocBridge.stop(); } catch { /* noop */ }
      return new Promise((r) => server.close(() => r()));
    }
  };
}

module.exports = { createApp };
