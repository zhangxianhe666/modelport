'use strict';
/**
 * 路由容错回归测试（不需要外网）
 *  1) 上游错误信息要保留 metadata.raw（OpenRouter 的 "Provider returned error" 只是外壳）
 *  2) 错误分类：地区封锁 / 上游限流 / 账号配额 / 模型能力 各自归类
 *  3) 单个模型失败只冷却这个模型，不能把同家其它模型一起判死
 *  4) 账号级问题（余额不足 / Key 失效）才冷却整家
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createApp } = require('../server/server');
const { classify, errorMessage } = require('../server/adapters');
const { PROVIDERS } = require('../server/catalog');

const PARTICLE = 'particle-ai/particle-1:free';
const SECOND = 'nvidia/nemotron-3.5-lightning:free';

let checks = 0;
let failed = 0;
function check(name, fn) {
  checks++;
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

/* ------------------------------ mock 上游 ------------------------------ */
const mode = { particle: 'ok', second: 'ok', all: 'ok' };
// 记录上游真实收到过哪些模型，用来验证能力预筛与尝试预算
const hits = [];

function startMock() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      const m = payload.model;
      hits.push(m);

      if (mode.all === 'server') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'internal server error', code: 500 } }));
      }
      if (mode.all === 'gone') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'This model is unavailable for free.', code: 404 } }));
      }

      if (m === PARTICLE && mode.particle === 'region') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: {
            message: 'Provider returned error',
            code: 403,
            metadata: { raw: 'This model is not available in your region.', provider_name: 'Meta', is_byok: false }
          }
        }));
      }
      if (m === PARTICLE && mode.particle === 'rate') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: {
            message: 'Provider returned error',
            code: 429,
            metadata: {
              raw: `${PARTICLE} is temporarily rate-limited upstream. Please retry shortly, or add your own provider key to use your own limits`,
              provider_name: 'Particle AI'
            }
          }
        }));
      }
      if (m === PARTICLE && mode.particle === 'quota') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Sorry, your account balance is insufficient', code: 402 } }));
      }
      if (m === PARTICLE && mode.particle === 'gone') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'This model is unavailable for free.', code: 404 } }));
      }
      if (m === PARTICLE && mode.particle === 'context') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: { message: "This model's maximum context length is 8192 tokens, however you requested 12000 tokens.", code: 400 }
        }));
      }
      if (m === PARTICLE && mode.particle === 'empty') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: m,
          choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 }
        }));
      }
      if (m === SECOND && mode.second === 'rate') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: { message: 'Provider returned error', code: 429, metadata: { raw: 'temporarily rate-limited upstream', provider_name: 'Nvidia' } }
        }));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model: m,
        choices: [{ index: 0, message: { role: 'assistant', content: `来自 ${m}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  /* ----------------------------- 纯函数部分 ----------------------------- */
  console.log('\n[1] 错误信息与分类');

  const body403 = {
    error: {
      message: 'Provider returned error',
      code: 403,
      metadata: { raw: 'This model is not available in your region.', provider_name: 'Meta', is_byok: false }
    }
  };
  const msg403 = errorMessage(body403);

  check('保留 metadata.raw（不再只剩 "Provider returned error"）', () => {
    assert.ok(msg403.includes('not available in your region'), msg403);
  });
  check('补上中文提示', () => assert.ok(msg403.includes('地区不可用'), msg403));
  check('带上上游供应商名', () => assert.ok(msg403.includes('上游 Meta'), msg403));
  check('403 地区封锁归为 region（不再误判 auth）', () => assert.equal(classify(403, msg403), 'region'));

  const msgRate = errorMessage({
    error: {
      message: 'Provider returned error',
      code: 429,
      metadata: { raw: 'particle-ai/particle-1:free is temporarily rate-limited upstream. Please retry shortly', provider_name: 'Particle AI' }
    }
  });
  check('429 上游免费池限流归为 rate', () => assert.equal(classify(429, msgRate), 'rate'));

  const msgQuota = errorMessage({ error: { message: 'You exceeded your current quota, free tier limit reached', code: 429 } });
  check('429 账号配额用尽仍归为 quota', () => assert.equal(classify(429, msgQuota), 'quota'));

  const msgReasoning = errorMessage({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.', code: 400 } });
  check('模型强制推理的 400 归为 model（换模型即可）', () => assert.equal(classify(400, msgReasoning), 'model'));

  check('真正的请求写错仍是 bad_request', () => assert.equal(classify(400, 'messages 不能为空'), 'bad_request'));
  check('下架模型仍是 model', () => assert.equal(classify(404, 'This model is unavailable for free.'), 'model'));

  /* ------------------------------ 集成部分 ------------------------------ */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-routing-'));
  const mock = await startMock();
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const app = createApp({ dataDir: dir, host: '127.0.0.1' });

  app.store.settings({ probeOnStart: false });
  for (const p of PROVIDERS) app.store.setProvider(p.id, { enabled: false });
  app.store.setProvider('openrouter', { enabled: true, key: 'test-key', baseUrl: mockBase, order: 1 });

  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;

  const chat = async (model, extra = {}) => {
    const payload = typeof model === 'string'
      ? { model, messages: [{ role: 'user', content: 'hi' }], ...extra }
      : model;
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return {
      status: res.status,
      provider: res.headers.get('x-modelport-provider'),
      model: res.headers.get('x-modelport-model'),
      json: await res.json().catch(() => ({}))
    };
  };
  const reset = () => {
    for (const st of app.runtime.map.values()) {
      st.cooldownUntil = 0;
      st.modelCool = {};
      st.hits = {};
      st.empties = {};
    }
    mode.particle = 'ok';
    mode.second = 'ok';
    mode.all = 'ok';
    hits.length = 0;
  };

  const OR = 'openrouter';
  const cooledModel = (m) => app.runtime.get(OR).modelCool[m] || null;
  const lastWarn = () => [...app.runtime.logs].reverse().find((l) => l.level === 'warn') || { line: '' };

  console.log('\n[2] 单个模型地区封锁 → 换同家下一个模型');

  reset();
  mode.particle = 'region';
  const r1 = await chat('modelport/auto');
  check('请求最终成功', () => assert.equal(r1.status, 200));
  check('没有回落到别家（仍用 openrouter）', () => assert.equal(r1.provider, OR));
  check('换到了同家另一个模型', () => assert.notEqual(r1.model, PARTICLE));
  check('整家没有被冷却', () => assert.equal(app.runtime.isCooling(OR), false));
  check('只冷却了出问题的那个模型', () => assert.ok(app.runtime.isModelCooling(OR, PARTICLE)));
  check('日志带上了 HTTP 状态码与作用域', () => {
    const line = lastWarn().line;
    assert.ok(line.includes('region') && line.includes('403') && line.includes('仅冷却该模型'), line);
  });
  check('日志里能看到真实原因', () => assert.ok(lastWarn().line.includes('not available in your region'), lastWarn().line));

  console.log('\n[3] 上游免费池限流 → 也只冷却该模型');

  reset();
  mode.particle = 'rate';
  const r2 = await chat('modelport/auto');
  check('请求成功', () => assert.equal(r2.status, 200));
  check('整家没有被冷却', () => assert.equal(app.runtime.isCooling(OR), false));
  check('该模型进入冷却', () => assert.ok(app.runtime.isModelCooling(OR, PARTICLE)));
  check('冷却原因写的是上游限流', () => {
    const rec = cooledModel(PARTICLE);
    assert.ok(rec && /rate-limited upstream/i.test(rec.reason), JSON.stringify(rec));
  });
  check('冷却时间在 10 分钟以内（不是 30 分钟）', () => {
    const rec = cooledModel(PARTICLE);
    const mins = (rec.until - Date.now()) / 60000;
    assert.ok(mins > 0 && mins <= 11, String(mins));
  });

  console.log('\n[4] 两个模型接连被限流 → 升级为整家冷却');

  reset();
  mode.particle = 'rate';
  mode.second = 'rate';
  const r3 = await chat('modelport/auto');
  check('没有可用模型时报错而不是假成功', () => assert.ok(r3.status >= 400, String(r3.status)));
  check('整家已冷却（避免把每个模型都撞一遍）', () => assert.equal(app.runtime.isCooling(OR), true));

  console.log('\n[5] 账号级问题仍然冷却整家');

  reset();
  mode.particle = 'quota';
  await chat('modelport/auto');
  check('余额不足 → 整家冷却', () => assert.equal(app.runtime.isCooling(OR), true));

  console.log('\n[6] 显式指定被冷却的模型仍会尝试（用户手动点它）');

  reset();
  mode.particle = 'region';
  await chat('modelport/auto');           // 先把 particle 冷却掉
  mode.particle = 'ok';
  const r4 = await chat(`openrouter/${PARTICLE}`);
  check('显式请求成功', () => assert.equal(r4.status, 200));
  check('命中的就是显式指定的模型', () => assert.equal(r4.model, PARTICLE));

  /* ------------------------- 批次 A：能力预筛 ------------------------- */
  console.log('\n[7] 能力预筛：带图请求不打到非视觉模型');

  const orModels = PROVIDERS.find((p) => p.id === OR).models;
  const visionIds = new Set(orModels.filter((m) => (m.tags || []).includes('vision')).map((m) => m.id));
  const toolIds = new Set(orModels.filter((m) => (m.tags || []).includes('tools')).map((m) => m.id));

  reset();
  const rImg = await chat({
    model: 'modelport/auto',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }
      ]
    }]
  });
  check('带图请求成功', () => assert.equal(rImg.status, 200));
  check('上游只收到支持视觉的模型', () => {
    assert.ok(hits.length > 0, '一次都没打到上游');
    for (const h of hits) assert.ok(visionIds.has(h), `打到了非视觉模型 ${h}`);
  });

  console.log('\n[8] 能力预筛：带 tools 请求不打到无 tools 模型');

  reset();
  const rTools = await chat('modelport/auto', {
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't', parameters: {} } }]
  });
  check('带 tools 请求成功', () => assert.equal(rTools.status, 200));
  check('上游只收到支持工具调用的模型', () => {
    assert.ok(hits.length > 0, '一次都没打到上游');
    for (const h of hits) assert.ok(toolIds.has(h), `打到了无 tools 模型 ${h}`);
  });

  console.log('\n[8b] 显式指定的模型不做能力预筛');

  reset();
  const nonVision = orModels.find((m) => !(m.tags || []).includes('vision'));
  const rExplicit = await chat({
    model: `openrouter/${nonVision.id}`,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }
      ]
    }]
  });
  check('显式点名的非视觉模型仍会被真实请求', () => {
    assert.ok(hits.includes(nonVision.id), `上游没收到 ${nonVision.id}，实际：${JSON.stringify(hits)}`);
  });
  check('显式请求正常返回', () => assert.equal(rExplicit.status, 200));

  /* ------------------------- 批次 A：尝试预算 ------------------------- */
  console.log('\n[9] 尝试预算：真实尝试次数被上限拦住');

  reset();
  app.store.settings({ maxAttempts: 3 });
  mode.all = 'gone';
  const rBudget = await chat('modelport/auto');
  check('全部失败时返回错误', () => assert.ok(rBudget.status >= 400, String(rBudget.status)));
  check('真实尝试次数不超过上限', () => assert.ok(hits.length <= 3, `实际打了 ${hits.length} 次`));
  check('错误信息说明了超出尝试上限', () => {
    const msg = rBudget.json?.error?.message || '';
    assert.ok(msg.includes('超出尝试上限'), msg);
  });
  app.store.settings({ maxAttempts: 0 });

  /* ------------------------- 批次 A：冷却阶梯 ------------------------- */
  console.log('\n[10] 冷却阶梯：命中数递增 + 本地端点封顶');

  // 注意：mock 跑在 127.0.0.1，会被判定为本地端点，冷却按设计封顶 5s。
  // 所以这里只断言「阶梯命中数递增」与「本地封顶生效」，阶梯时长由下面的单元断言覆盖。
  reset();
  mode.particle = 'gone';
  const hitCounts = [];
  const localDurs = [];
  for (let i = 0; i < 3; i++) {
    const before = Date.now();
    await chat(`openrouter/${PARTICLE}`);
    const rec = cooledModel(PARTICLE);
    hitCounts.push(rec ? rec.hits : -1);
    localDurs.push(rec ? rec.until - before : -1);
  }
  check('阶梯命中数逐次递增', () => {
    assert.deepEqual(hitCounts, [1, 2, 3], JSON.stringify(hitCounts));
  });
  check('本地端点冷却被封顶在 5 秒左右', () => {
    for (const d of localDurs) assert.ok(d > 0 && d <= 8000, JSON.stringify(localDurs));
  });

  check('阶梯时长：2min → 10min → 1h → 24h', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-ladder-'));
    const { Runtime } = require('../server/runtime');
    const { Store } = require('../server/store');
    const rt = new Runtime(new Store(dir), dir);
    const mins = [];
    for (let i = 0; i < 4; i++) {
      const r = rt.coolModelLadder('p', 'm', '测试');
      mins.push(Math.round(r.ms / 60000));
    }
    assert.deepEqual(mins, [2, 10, 60, 1440], JSON.stringify(mins));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  check('瞬时 429 不累计阶梯', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-ladder2-'));
    const { Runtime } = require('../server/runtime');
    const { Store } = require('../server/store');
    const rt = new Runtime(new Store(dir), dir);
    for (let i = 0; i < 3; i++) {
      const r = rt.coolModelLadder('p', 'm', '限流', { transient: true });
      assert.equal(r.ms, 90000, `第 ${i + 1} 次应恒为 90s，实际 ${r.ms}`);
      assert.equal(r.hits, 0, '瞬时限流不应累计命中数');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  check('Retry-After 优先于本地阶梯', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-ladder3-'));
    const { Runtime } = require('../server/runtime');
    const { Store } = require('../server/store');
    const rt = new Runtime(new Store(dir), dir);
    const r = rt.coolModelLadder('p', 'm', 'x', { retryAfter: 30 * 60 * 1000 });
    assert.equal(r.ms, 30 * 60 * 1000);
    assert.equal(r.source, 'authoritative');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  check('成功后阶梯计数清零', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-ladder4-'));
    const { Runtime } = require('../server/runtime');
    const { Store } = require('../server/store');
    const rt = new Runtime(new Store(dir), dir);
    rt.coolModelLadder('p', 'm', 'x');
    rt.coolModelLadder('p', 'm', 'x');
    rt.markOk('p', 100, 'm', 'ok');
    assert.equal(rt.get('p').hits.m, undefined, '成功后应清空命中记录');
    assert.equal(rt.isModelCooling('p', 'm'), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log('\n[11] 瞬时 429 不计入阶梯');

  reset();
  mode.particle = 'rate';
  const beforeRate = Date.now();
  await chat(`openrouter/${PARTICLE}`);
  const rateRec = cooledModel(PARTICLE);
  const rateMins = rateRec ? (rateRec.until - beforeRate) / 60000 : -1;
  check('瞬时限流只冷 90 秒左右', () => assert.ok(rateMins > 0 && rateMins <= 2, String(rateMins)));
  check('瞬时限流不累计阶梯命中数', () => {
    assert.equal(rateRec && rateRec.hits, 0, JSON.stringify(rateRec));
  });

  /* ------------------------- 批次 A：失败分类 ------------------------- */
  console.log('\n[12] 空补全：前两次豁免，第三次才冷却');

  reset();
  mode.particle = 'empty';
  await chat(`openrouter/${PARTICLE}`);
  check('第 1 次空补全不冷却', () => assert.equal(app.runtime.isModelCooling(OR, PARTICLE), false));
  await chat(`openrouter/${PARTICLE}`);
  check('第 2 次空补全仍不冷却', () => assert.equal(app.runtime.isModelCooling(OR, PARTICLE), false));
  await chat(`openrouter/${PARTICLE}`);
  check('第 3 次空补全才冷却', () => assert.equal(app.runtime.isModelCooling(OR, PARTICLE), true));

  console.log('\n[13] 上下文超出：本轮跳过但不冷却');

  reset();
  mode.particle = 'context';
  const rCtx = await chat(`openrouter/${PARTICLE}`);
  check('请求最终成功（换到了别的模型）', () => assert.equal(rCtx.status, 200));
  check('上下文超出不写冷却', () => assert.equal(app.runtime.isModelCooling(OR, PARTICLE), false));

  console.log('\n[14] 5xx：冷却整家，不再逐个撞完');

  reset();
  mode.all = 'server';
  const r5xx = await chat('modelport/auto');
  check('返回错误', () => assert.ok(r5xx.status >= 400, String(r5xx.status)));
  check('整家进入冷却', () => assert.equal(app.runtime.isCooling(OR), true));
  check('只真实尝试了一次（其余被冷却拦下）', () => assert.equal(hits.length, 1, `实际打了 ${hits.length} 次`));

  /* ------------------------- 批次 A：耗尽诊断 ------------------------- */
  console.log('\n[15] 耗尽诊断：说清原因与恢复时间');

  reset();
  mode.all = 'gone';
  const rDiag = await chat('modelport/auto');
  const diagMsg = rDiag.json?.error?.message || '';
  check('错误信息是中文分桶汇总', () => assert.ok(diagMsg.includes('所有候选模型均不可用'), diagMsg));
  check('带上了最早恢复时间', () => assert.ok(/最早约 \d+ 分钟后恢复/.test(diagMsg), diagMsg));
  check('保留了最后一次真实错误', () => assert.ok(diagMsg.includes('unavailable for free'), diagMsg));

  mock.close();
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });

  console.log(`\n${failed ? '✗' : '✓'} 路由容错 ${checks - failed}/${checks} 项通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试崩溃：', e);
  process.exit(1);
});
