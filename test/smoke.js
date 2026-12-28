'use strict';
/**
 * 冒烟测试：不需要外网，用本地 mock 上游验证
 *  1) OpenAI 协议入站 + 配额耗尽自动降级
 *  2) Anthropic Messages 入站转 OpenAI 上游
 *  3) Gemini generateContent 入站转 OpenAI 上游
 *  4) 流式 SSE
 *  5) 密钥加密落盘
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createApp } = require('../server/server');

const MOCK_TEXT = '你好，我是 mock 上游模型。';

function startMock() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};

      if (url.pathname.startsWith('/quota/')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'You exceeded your current quota, free tier limit reached', type: 'insufficient_quota' } }));
      }

      if (url.pathname.startsWith('/boom/')) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }));
      }

      if (!url.pathname.endsWith('/chat/completions')) {
        res.writeHead(404).end('{}');
        return;
      }

      if (payload.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const id = 'chatcmpl-mock';
        const chunks = ['你好', '，我是 ', 'mock 流式上游。'];
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'mock', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
        for (const c of chunks) {
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'mock', choices: [{ index: 0, delta: { content: c } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model: payload.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: `${MOCK_TEXT}（入站角色数 ${payload.messages?.length ?? 0}）` },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 }
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function main() {
  const mock = await startMock();
  const base = `http://127.0.0.1:${mock.port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelport-test-'));

  const app = createApp({ dataDir, port: 0 });
  const port = await app.listen(0);
  const gw = `http://127.0.0.1:${port}`;

  // 两家供应商都指向本地 mock：groq 走配额耗尽，cerebras 正常
  app.store.setProvider('groq', { key: 'test-key-groq', baseUrl: `${base}/quota` });
  app.store.setProvider('cerebras', { key: 'test-key-cerebras', baseUrl: `${base}/ok` });

  const admin = (p, body) => fetch(gw + p, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'x-mp-token': app.adminToken },
    body: body ? JSON.stringify(body) : undefined
  }).then((r) => r.json());

  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push(`  ✓ ${name}`); }
    catch (e) { results.push(`  ✗ ${name}\n      ${e.message}`); process.exitCode = 1; }
  };

  /* 1. OpenAI 入站 + 自动降级 */
  let r = await fetch(`${gw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'modelport/auto', messages: [{ role: 'user', content: 'hi' }] })
  });
  const j1 = await r.json();
  check('OpenAI 入站返回 200', () => assert.equal(r.status, 200));
  check('配额耗尽后自动换到下一家', () => assert.equal(r.headers.get('x-modelport-provider'), 'cerebras'));
  check('返回内容来自 mock 上游', () => assert.ok(j1.choices[0].message.content.includes('mock 上游')));

  /* 2. 显式指定挂着配额的模型，也应降级成功 */
  r = await fetch(`${gw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'groq/llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'hi' }] })
  });
  const j2 = await r.json();
  check('显式模型配额耗尽仍能降级', () => assert.equal(r.headers.get('x-modelport-provider'), 'cerebras'));
  check('降级后仍是完整响应', () => assert.ok(j2.choices?.length === 1));

  /* 3. Anthropic Messages 入站 */
  r = await fetch(`${gw}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'modelport/auto',
      max_tokens: 128,
      system: '你是助手',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }]
    })
  });
  const j3 = await r.json();
  check('Anthropic 入站返回 message 结构', () => {
    assert.equal(j3.type, 'message');
    assert.equal(j3.role, 'assistant');
    assert.equal(j3.content[0].type, 'text');
    assert.ok(j3.content[0].text.includes('mock'));
  });
  check('Anthropic usage 字段正确', () => assert.equal(j3.usage.input_tokens, 12));
  check('system 被转成 system 消息（角色数 2）', () => assert.ok(j3.content[0].text.includes('入站角色数 2')));

  /* 4. Gemini generateContent 入站 */
  r = await fetch(`${gw}/v1beta/models/modelport/auto:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: '你好' }] }],
      generationConfig: { maxOutputTokens: 128 }
    })
  });
  const j4 = await r.json();
  check('Gemini 入站返回 candidates', () => {
    assert.ok(Array.isArray(j4.candidates));
    assert.equal(j4.candidates[0].content.parts[0].text.includes('mock'), true);
    assert.ok(j4.usageMetadata.totalTokenCount >= 0);
  });

  /* 5. 流式 SSE（OpenAI 上游真流式直通） */
  const streamRes = await fetch(`${gw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'modelport/auto', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  });
  const sseText = await streamRes.text();
  check('流式返回 text/event-stream', () => assert.ok((streamRes.headers.get('content-type') || '').includes('text/event-stream')));
  check('流式内容包含增量与结束标记', () => {
    assert.ok(sseText.includes('mock 流式上游'));
    assert.ok(sseText.includes('[DONE]'));
  });

  /* 6. Anthropic 流式事件格式 */
  const aStream = await fetch(`${gw}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'modelport/auto', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  });
  const aText = await aStream.text();
  check('Anthropic 流式事件齐全', () => {
    assert.ok(aText.includes('event: message_start'));
    assert.ok(aText.includes('content_block_delta'));
    assert.ok(aText.includes('message_stop'));
  });

  /* 7. 检测：一家失败一家成功 */
  const probe = await admin('/api/probe-all', { concurrency: 2 });
  check('检测结果区分可用与不可用', () => {
    assert.equal(probe.results.cerebras.ok, true);
    assert.equal(probe.results.groq.ok, false);
  });
  const snap = await admin('/api/state');
  check('可用供应商在面板中为绿色状态(ok)', () => {
    assert.equal(snap.providers.find((p) => p.id === 'cerebras').status, 'ok');
  });
  check('未配置的供应商为 nokey 灰色状态', () => {
    assert.equal(snap.providers.find((p) => p.id === 'openrouter').status, 'nokey');
  });
  check('三家 BaseURL 均已生成', () => {
    assert.ok(snap.urls.openai.endsWith('/v1'));
    assert.ok(snap.urls.anthropic.startsWith('http://127.0.0.1'));
    assert.ok(snap.urls.gemini.startsWith('http://127.0.0.1'));
  });

  /* 8. 密钥加密落盘 */
  const rawCfg = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  check('config.json 不含明文密钥', () => {
    assert.ok(!rawCfg.includes('test-key-cerebras'));
    assert.ok(rawCfg.includes('v1.'));
  });

  /* 9. /v1/models 聚合别名 */
  const models = await fetch(`${gw}/v1/models`).then((x) => x.json());
  check('/v1/models 暴露聚合别名', () => {
    assert.ok(models.data.some((m) => m.id === 'modelport/auto'));
    assert.ok(models.data.some((m) => m.id === 'cerebras/llama3.1-8b'));
  });

  /* 10. fremix 模型别名 */
  const rAlias = await fetch(`${gw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fremix/auto', messages: [{ role: 'user', content: 'hi' }] })
  });
  check('fremix/auto 与旧名 modelport/auto 等价', () => {
    assert.equal(rAlias.status, 200);
    assert.equal(rAlias.headers.get('x-fremix-provider'), 'cerebras');
  });
  const models2 = await fetch(`${gw}/v1/models`).then((x) => x.json());
  check('/v1/models 同时列出 fremix/* 与旧别名', () => {
    assert.ok(models2.data.some((m) => m.id === 'fremix/auto'));
    assert.ok(models2.data.some((m) => m.id === 'modelport/auto'));
  });

  /* 11. 访问密钥：生成 / 校验 / 停用 / 删除 */
  const created = await admin('/api/keys', { name: '测试 Key' });
  check('可生成 fmx- 前缀的访问密钥', () => {
    assert.ok(created.ok && /^fmx-[A-Za-z0-9_-]{16,}$/.test(created.key));
    assert.equal(created.keys.length, 1);
    assert.ok(created.keys[0].mask && !created.keys[0].mask.includes(created.key.slice(10)));
  });
  check('密钥列表不落明文', () => {
    const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    assert.ok(!raw.includes(created.key));
  });
  const snapKeys = await admin('/api/state');
  check('面板状态暴露密钥列表与鉴权开关', () => {
    assert.ok(Array.isArray(snapKeys.keys));
    assert.equal(snapKeys.auth.requireKey, false);
  });

  await admin('/api/settings', { requireKey: true });
  const noKey = await fetch(`${gw}/v1/models`);
  check('开启校验后不带 Key 的请求被拒绝(401)', () => assert.equal(noKey.status, 401));
  const badKey = await fetch(`${gw}/v1/models`, { headers: { Authorization: 'Bearer fmx-wrong' } });
  check('错误 Key 被拒绝(401)', () => assert.equal(badKey.status, 401));

  const withBearer = await fetch(`${gw}/v1/models`, { headers: { Authorization: `Bearer ${created.key}` } });
  check('OpenAI 方式 Bearer 携带正确 Key 放行', () => assert.equal(withBearer.status, 200));
  const withXApiKey = await fetch(`${gw}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': created.key },
    body: JSON.stringify({ model: 'fremix/auto', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] })
  });
  check('Anthropic 方式 x-api-key 携带正确 Key 放行', () => assert.equal(withXApiKey.status, 200));
  const withGoog = await fetch(`${gw}/v1beta/models`, { headers: { 'x-goog-api-key': created.key } });
  check('Gemini 方式 x-goog-api-key 携带正确 Key 放行', () => assert.equal(withGoog.status, 200));
  const withQuery = await fetch(`${gw}/v1beta/models?key=${created.key}`);
  check('Gemini 方式 ?key= 携带正确 Key 放行', () => assert.equal(withQuery.status, 200));

  const unauthAnthropic = await fetch(`${gw}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fremix/auto', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] })
  });
  const unauthBody = await unauthAnthropic.json();
  check('Anthropic 401 返回 authentication_error 结构', () => {
    assert.equal(unauthAnthropic.status, 401);
    assert.equal(unauthBody.error.type, 'authentication_error');
  });

  const revealed = await admin(`/api/keys/${created.item.id}/reveal`, {});
  check('面板可重新取出完整 Key', () => assert.equal(revealed.key, created.key));

  await admin(`/api/keys/${created.item.id}`, { enabled: false });
  const disabledUse = await fetch(`${gw}/v1/models`, { headers: { Authorization: `Bearer ${created.key}` } });
  check('停用后的 Key 不再放行', () => assert.equal(disabledUse.status, 401));

  const delRes = await fetch(`${gw}/api/keys/${created.item.id}`, {
    method: 'DELETE',
    headers: { 'x-mp-token': app.adminToken }
  }).then((x) => x.json());
  check('可删除访问密钥', () => assert.equal(delRes.keys.length, 0));
  await admin('/api/settings', { requireKey: false });
  const offAgain = await fetch(`${gw}/v1/models`);
  check('关闭校验后恢复免 Key 调用', () => assert.equal(offAgain.status, 200));

  await app.close();
  mock.server.close();

  console.log('Fremix 冒烟测试\n');
  console.log(results.join('\n'));
  const failed = results.filter((x) => x.startsWith('  ✗')).length;
  console.log(`\n${failed ? '失败 ' + failed + ' 项' : '全部通过'}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
