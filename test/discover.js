'use strict';
/**
 * 免费模型清单失效的回归测试。
 *
 * 复现的真实故障：供应商把 `:free` 模型下架，目录里写死的 slug 还在，
 * 用户填了正确的 key 也会看到「This model is unavailable for free」。
 * 这个测试要求：清单能自动同步、探测能跳过死 slug 落到可用的那个。
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PROVIDERS, getProvider } = require('../server/catalog');
const { clearCache } = require('../server/discover');
const { Store } = require('../server/store');
const { Runtime } = require('../server/runtime');

const results = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r instanceof Promise) throw new Error('请用 await');
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e.message]);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e.message]);
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url.startsWith('/amd/models')) {
        if (req.headers.authorization !== 'Bearer rc-test') {
          return send(401, { detail: 'Login required' });
        }
        return send(200, {
          data: [
            { id: 'DeepSeek-V4-Flash', name: 'DeepSeek-V4-Flash-0731' },
            { id: 'MinerU2.5-Pro', name: 'MinerU 2.5 Pro' }
          ]
        });
      }
      if (req.url.startsWith('/models')) {
        return send(200, {
          data: [
            { id: 'gone/model-v1:free', name: 'Gone V1 (free)', context_length: 4096, architecture: { input_modalities: ['text'] } },
            { id: 'alive/model-fast:free', name: 'Alive Fast (free)', context_length: 32768, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'] },
            { id: 'paid/model-pro', name: 'Paid Pro', context_length: 200000 }
          ]
        });
      }
      if (req.url.startsWith('/chat/completions')) {
        const payload = JSON.parse(body || '{}');
        if (payload.model === 'gone/model-v1:free') {
          return send(404, { error: { message: 'This model is unavailable for free. The paid version is available now - use this slug instead: gone/model-v1' } });
        }
        if (payload.model === 'alive/model-fast:free') {
          return send(200, {
            id: 'cmpl-1',
            object: 'chat.completion',
            model: payload.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 }
          });
        }
        return send(400, { error: { message: 'unknown model' } });
      }
      send(404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-disc-'));
  const store = new Store(dataDir);
  store.setProvider('openrouter', { key: 'sk-or-v1-test-key', baseUrl: base });

  const provider = getProvider('openrouter');
  const original = { baseUrl: provider.baseUrl, discoverUrl: provider.discoverUrl, models: provider.models.map((m) => m.id) };
  provider.baseUrl = base;
  provider.discoverUrl = `${base}/models`;
  provider.models = [
    { id: 'gone/model-v1:free', label: 'stale', ctx: 4096, tags: [] },
    { id: 'other/model-x:free', label: 'stale', ctx: 4096, tags: [] }
  ];
  clearCache();

  const runtime = new Runtime(store, dataDir);

  await checkAsync('同步上游清单时只保留 :free 且过滤掉付费模型', async () => {
    await runtime.syncDynamic(provider);
    const ids = provider.models.map((m) => m.id);
    assert.deepStrictEqual(ids.sort(), ['alive/model-fast:free', 'gone/model-v1:free']);
    const alive = provider.models.find((m) => m.id === 'alive/model-fast:free');
    assert.strictEqual(alive.ctx, 32768, '上下文应来自上游');
    assert.ok(alive.tags.includes('tools'), '应识别出 tools 能力');
    assert.ok(alive.tags.includes('vision'), '应识别出图片能力');
  });

  await checkAsync('死 slug 会让探测自动换到下一个模型并判为可用', async () => {
    const r = await runtime.probe('openrouter', { timeoutMs: 5000 });
    assert.strictEqual(r.ok, true, `探测应成功，实际：${r.message}`);
    assert.strictEqual(r.model, 'alive/model-fast:free');
    assert.strictEqual(runtime.get('openrouter').status, 'ok');
  });

  await checkAsync('探测成功的模型会记进模型级状态，供路由排序参考', async () => {
    const st = runtime.get('openrouter');
    assert.ok(st.models['alive/model-fast:free']?.ok, '成功后应写入模型状态');
  });

  check('目录里旧的 :free slug 已全部替换为当前在架的模型', () => {
    const stale = ['deepseek/deepseek-chat-v3-0324:free', 'meta-llama/llama-3.3-70b-instruct:free'];
    const ids = original.models;
    for (const s of stale) assert.ok(!ids.includes(s), `静态目录不应再包含 ${s}`);
  });

  // AMD Radeon 云：/models 需要 Bearer，且只保留 chat 模型、保留本地目录里的上下文长度
  const amd = getProvider('amd');
  const amdOriginal = { baseUrl: amd.baseUrl, discoverUrl: amd.discoverUrl, models: amd.models.map((m) => m.id) };
  amd.baseUrl = base;
  amd.discoverUrl = `${base}/amd/models`;
  store.setProvider('amd', { key: 'rc-test', baseUrl: base });
  clearCache();

  await checkAsync('需要鉴权的清单接口会带上 Bearer', async () => {
    const models = await runtime.syncDynamic(amd);
    const ids = amd.models.map((m) => m.id);
    assert.deepStrictEqual(ids, ['DeepSeek-V4-Flash'], '应只剩 chat 模型，决策/OCR/语音模型被过滤');
    assert.strictEqual(amd.models[0].ctx, 1048576, '上游不返回上下文时沿用本地目录的值');
    assert.ok(models.includes('amd'), '应记录为已同步');
  });

  await checkAsync('鉴权失败时退回本地静态清单，不把列表清空', async () => {
    store.setProvider('amd', { key: 'wrong-key', baseUrl: base });
    clearCache();
    amd.models = amdOriginal.models.map((id) => ({ id, label: id, ctx: 0, tags: [] }));
    await runtime.syncDynamic(amd, { force: true });
    assert.ok(amd.models.length > 1, '拉不到就保持原样');
  });
  amd.baseUrl = amdOriginal.baseUrl;
  amd.discoverUrl = amdOriginal.discoverUrl;
  amd.models = amdOriginal.models.map((id) => ({ id, label: id, ctx: 0, tags: [] }));

  // 收尾
  provider.baseUrl = original.baseUrl;
  provider.discoverUrl = original.discoverUrl;
  clearCache();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  const failed = results.filter(([ok]) => !ok);
  for (const [ok, name, msg] of results) {
    console.log(ok ? `  ✓ ${name}` : `  ✗ ${name} —— ${msg}`);
  }
  console.log(failed.length ? `\n${failed.length} 项失败` : '\n全部通过');
  process.exit(failed.length ? 1 : 0);
})();
