'use strict';
/** 本地网关：一个端口同时提供 OpenAI / Anthropic / Gemini 三种协议 + 管理面板。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROVIDERS, getProvider, allModels } = require('./catalog');
const { Store } = require('./store');
const { Runtime } = require('./runtime');
const { Router } = require('./router');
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

function openAIErrorBody(message, type = 'modelport_error', code = null) {
  return { error: { message, type, code, param: null } };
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
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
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
      if (method === 'GET' && (p === '/style.css' || p === '/app.js')) {
        const file = path.join(__dirname, '..', 'renderer', p.slice(1));
        const type = p.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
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
            aggregate: { chat: 'modelport/auto', fast: 'modelport/fast', smart: 'modelport/smart' },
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
        if (method === 'POST' && p === '/api/playground') {
          const body = await readBody(req);
          const model = body.model || 'modelport/auto';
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

      /* ----------------------- OpenAI 兼容协议 ----------------------- */
      if (method === 'GET' && (p === '/v1/models' || p === '/v1/models/')) {
        const data = [
          { id: 'modelport/auto', object: 'model', owned_by: 'modelport', created: 0, description: '自动选最可用的模型并自动降级' },
          { id: 'modelport/fast', object: 'model', owned_by: 'modelport', created: 0 },
          { id: 'modelport/smart', object: 'model', owned_by: 'modelport', created: 0 },
          { id: 'modelport/code', object: 'model', owned_by: 'modelport', created: 0 }
        ];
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
        const canonical = { ...body, model: body.model || 'modelport/auto' };

        if (wantStream) {
          try {
            const out = await router.dispatchStream(canonical, { timeoutMs: Number(body.timeout) || 120000 });
            const headers = {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-ModelPort-Provider': out.provider,
              'X-ModelPort-Model': out.model,
              'X-ModelPort-Attempts': String(out.attempts.length),
              'Access-Control-Allow-Origin': '*'
            };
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
          return json(res, 200, resp, {
            'X-ModelPort-Provider': out.provider,
            'X-ModelPort-Model': out.model,
            'X-ModelPort-Attempts': String(out.attempts.length)
          });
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
        const wantStream = Boolean(body.stream);
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          const anthropic = T.openAIToAnthropic(out.response, out.model);
          if (wantStream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              'X-ModelPort-Provider': out.provider,
              'X-ModelPort-Model': out.model,
              'Access-Control-Allow-Origin': '*'
            });
            return res.end(T.anthropicStreamEvents(out.response, out.model).join(''));
          }
          return json(res, 200, anthropic, {
            'X-ModelPort-Provider': out.provider,
            'X-ModelPort-Model': out.model
          });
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
        const canonical = T.geminiRequestToOpenAI(body, model || 'modelport/auto');
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          return json(res, 200, T.openAIToGemini(out.response, out.model), {
            'X-ModelPort-Provider': out.provider,
            'X-ModelPort-Model': out.model
          });
        } catch (e) {
          return json(res, e.status || 502, { error: { code: e.status || 502, message: e.message, status: 'UNAVAILABLE' } });
        }
      }

      if (method === 'POST' && /^\/v1beta\/models\/.+:streamGenerateContent$/.test(p)) {
        const model = decodeURIComponent(p.replace('/v1beta/models/', '').replace(':streamGenerateContent', ''));
        const body = await readBody(req);
        const canonical = T.geminiRequestToOpenAI(body, model || 'modelport/auto');
        try {
          const out = await router.dispatch(canonical, { timeoutMs: 120000 });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-ModelPort-Provider': out.provider,
            'X-ModelPort-Model': out.model,
            'Access-Control-Allow-Origin': '*'
          });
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
          runtime.log(`ModelPort 已启动：http://${listenHost}:${actual}`);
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
