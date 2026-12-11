'use strict';
/**
 * 内置桥测试：用 mock 的 opencode serve 验证
 *  1) 只保留价格全 0 的模型，付费 / deprecated 都被筛掉
 *  2) 模型会同步进目录，能被路由选中
 *  3) 对话走 /session → /session/:id/message，usage 正确映射
 *  4) 探测通过后供应商变绿
 * 不联网、不需要真实运行时。
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const seen = { prompt: null, sessions: [], prompts: [] };

function startMockOpencode() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = () => (body ? JSON.parse(body) : {});
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (url.pathname === '/provider') {
        return send(200, {
          all: [{
            id: 'opencode-zen',
            name: 'OpenCode Zen',
            models: {
              'free-fast': { id: 'free-fast', name: 'Free Fast', cost: { input: 0, output: 0 }, tool_call: true, status: 'active', limit: { context: 131072 } },
              'paid-model': { id: 'paid-model', name: 'Paid', cost: { input: 3, output: 15 }, tool_call: true },
              'free-dead': { id: 'free-dead', name: 'Dead', cost: { input: 0, output: 0 }, status: 'deprecated' }
            }
          }]
        });
      }

      if (url.pathname === '/session' && req.method === 'POST') {
        seen.sessions.push(json());
        return send(200, { id: 'ses_test_1' });
      }

      if (/^\/session\/[^/]+\/message$/.test(url.pathname) && req.method === 'POST') {
        const payload = json();
        seen.prompt = payload;
        seen.prompts.push(payload);
        // 请求里带了工具说明时，模拟模型按信封格式回一个工具调用
        if (String(payload.system || '').includes('工具调用约定')) {
          return send(200, {
            info: { id: 'msg_tool', role: 'assistant', tokens: { input: 40, output: 12 }, finish: 'stop' },
            parts: [
              { type: 'step-start' },
              { type: 'text', text: '<modelport_tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</modelport_tool_call>' }
            ]
          });
        }
        return send(200, {
          info: { id: 'msg_1', role: 'assistant', tokens: { input: 21, output: 5 }, finish: 'stop' },
          parts: [
            { type: 'step-start' },
            { type: 'text', text: 'ok' }
          ]
        });
      }

      if (/^\/session\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
        return send(200, { ok: true });
      }

      return send(404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function main() {
  const mock = await startMockOpencode();
  process.env.MODELPORT_OPENCODE_URL = `http://127.0.0.1:${mock.port}`;

  const { createApp } = require('../server/server');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-oc-test-'));
  const app = createApp({ dataDir, port: 0 });
  const port = await app.listen(0);
  const gw = `http://127.0.0.1:${port}`;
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

  /* 1. 启动桥（复用显式地址，不下载运行时） */
  const started = await admin('/api/opencode/start', { install: false });
  check('桥启动成功并识别为复用模式', () => {
    assert.equal(started.ok, true);
    assert.equal(started.bridge.state, 'running');
    assert.equal(started.bridge.mode, 'external');
  });

  /* 2. 免费筛选 */
  check('只保留价格全 0 的模型（付费/deprecated 被筛掉）', () => {
    const ids = started.models.map((m) => m.id);
    assert.deepEqual(ids, ['free-fast']);
  });

  /* 3. 同步进目录 */
  const snap = await admin('/api/state');
  const oc = snap.providers.find((p) => p.id === 'opencode');
  check('模型同步进目录并可被路由使用', () => {
    assert.equal(oc.models.length, 1);
    assert.equal(oc.models[0].id, 'free-fast');
    assert.equal(oc.protocol, 'bridge');
  });

  /* 4. 探测 */
  const probe = await admin('/api/provider/opencode/probe', {});
  check('探测通过后变绿', () => {
    assert.equal(probe.ok, true);
    assert.equal(probe.provider.status, 'ok');
  });

  /* 5. 对话 */
  const r = await fetch(`${gw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'opencode/free-fast',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' }
      ]
    })
  });
  const j = await r.json();
  check('OpenAI 入站经桥返回内容', () => {
    assert.equal(r.status, 200);
    assert.equal(j.choices[0].message.content, 'ok');
  });
  check('usage 从 opencode tokens 映射', () => {
    assert.equal(j.usage.prompt_tokens, 21);
    assert.equal(j.usage.completion_tokens, 5);
  });
  check('请求体带上了 model / parts / system', () => {
    assert.equal(seen.prompt.model.providerID, 'opencode-zen');
    assert.equal(seen.prompt.model.modelID, 'free-fast');
    assert.equal(seen.prompt.system, '你是助手');
    assert.ok(String(seen.prompt.parts[0].text).includes('USER: 你好'));
  });
  check('会话是新建的（history 通过文本转录）', () => {
    assert.equal(seen.sessions.length >= 1, true);
  });

  /* 5b. 工具调用（方案 B：信封协议） */
  console.log('\n[5b] 工具调用');

  const weatherTool = {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询城市天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
    }
  };
  const postJSON = (p, body) => fetch(gw + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const firstTool = await postJSON('/v1/chat/completions', {
    model: 'opencode/free-fast',
    messages: [{ role: 'user', content: '北京天气怎么样？' }],
    tools: [weatherTool]
  });
  const firstToolJSON = await firstTool.json();

  check('OpenAI 入站带 tools → 返回 tool_calls', () => {
    assert.equal(firstTool.status, 200);
    const msg = firstToolJSON.choices[0].message;
    assert.equal(msg.tool_calls.length, 1);
    assert.equal(msg.tool_calls[0].type, 'function');
    assert.equal(msg.tool_calls[0].function.name, 'get_weather');
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { city: '北京' });
    assert.equal(firstToolJSON.choices[0].finish_reason, 'tool_calls');
  });

  check('工具定义编进系统提示；客户端的 tools 不透传，只关掉危险工具', () => {
    const sys = String(seen.prompt.system || '');
    assert.ok(sys.includes('<modelport_tool_call>'), '系统提示里应有信封格式');
    assert.ok(sys.includes('get_weather'), '系统提示里应有工具名');
    assert.equal(Array.isArray(seen.prompt.tools), false, '不该把客户端的 tools 数组透传给 opencode');
    // 复用别人跑着的 opencode 时改不了它的配置，只能在请求里关掉会动本地文件的工具
    assert.deepEqual(seen.prompt.tools, { bash: false, edit: false, write: false, apply_patch: false });
  });

  const secondRound = await postJSON('/v1/chat/completions', {
    model: 'opencode/free-fast',
    messages: [
      { role: 'user', content: '北京天气怎么样？' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"temp":26,"text":"晴"}' },
      { role: 'user', content: '那上海呢？' }
    ],
    tools: [weatherTool]
  });
  await secondRound.json();

  check('第二轮把历史工具调用与执行结果带进转录', () => {
    const text = String(seen.prompt.parts[0].text || '');
    assert.ok(text.includes('TOOL_CALL call_1 get_weather'), '应保留上一轮的调用');
    assert.ok(text.includes('TOOL_RESULT call_1: {"temp":26,"text":"晴"}'), '应保留工具结果');
    assert.ok(text.includes('USER: 那上海呢？'));
  });

  const noTool = await postJSON('/v1/chat/completions', {
    model: 'opencode/free-fast',
    messages: [{ role: 'user', content: '随便聊聊' }],
    tools: [weatherTool],
    tool_choice: 'none'
  });
  const noToolJSON = await noTool.json();

  check('tool_choice=none 时不注入信封，按普通回答返回', () => {
    assert.equal(noToolJSON.choices[0].message.content, 'ok');
    assert.equal(noToolJSON.choices[0].message.tool_calls, undefined);
    assert.ok(!String(seen.prompt.system || '').includes('工具调用约定'));
  });

  const anthropicTool = await postJSON('/v1/messages', {
    model: 'opencode/free-fast',
    max_tokens: 128,
    tools: [{
      name: 'get_weather',
      description: '查询城市天气',
      input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
    }],
    messages: [{ role: 'user', content: '北京天气怎么样？' }]
  });
  const anthropicToolJSON = await anthropicTool.json();

  check('Anthropic 入站带 tools → content 里出现 tool_use', () => {
    assert.equal(anthropicTool.status, 200);
    const block = (anthropicToolJSON.content || []).find((b) => b.type === 'tool_use');
    assert.ok(block, '应有 tool_use 块');
    assert.equal(block.name, 'get_weather');
    assert.deepEqual(block.input, { city: '北京' });
    assert.equal(anthropicToolJSON.stop_reason, 'tool_use');
  });

  const streamRes = await postJSON('/v1/chat/completions', {
    model: 'opencode/free-fast',
    messages: [{ role: 'user', content: '北京天气怎么样？' }],
    tools: [weatherTool],
    stream: true
  });
  const streamText = await streamRes.text();

  check('流式也能把 tool_calls 增量吐出来', () => {
    assert.equal(streamRes.status, 200);
    assert.ok(streamText.includes('tool_calls'));
    assert.ok(streamText.includes('get_weather'));
    assert.ok(streamText.includes('[DONE]'));
  });

  /* 6. 停止 */
  const stopped = await admin('/api/opencode/stop', {});
  check('可以停止桥', () => assert.equal(stopped.bridge.state, 'stopped'));

  await app.close();
  mock.server.close();

  console.log(results.join('\n'));
  console.log(process.exitCode ? '\n有失败项' : '\n全部通过');
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
