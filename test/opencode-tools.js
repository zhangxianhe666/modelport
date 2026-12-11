'use strict';
/**
 * 信封工具调用（B 方案）单元测试。
 * 这一层是纯函数：工具说明生成、转录渲染、信封解析、响应组装，
 * 不需要 opencode 运行时，也不需要联网。
 */
const assert = require('assert');
const T = require('../server/opencode/tools');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(`  ✓ ${name}`); }
  catch (e) { results.push(`  ✗ ${name}\n      ${e.message}`); process.exitCode = 1; }
};

const WEATHER = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询城市天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
  }
};
const SEARCH = {
  type: 'function',
  function: { name: 'search', description: '搜索', parameters: { type: 'object', properties: { q: { type: 'string' } } } }
};

/* --------------------------- 1. 归一化与提示词 --------------------------- */
console.log('\n[1] 工具说明');

check('Anthropic 形态（无 type/function 包装）也能归一化', () => {
  const list = T.normalizeTools([{ name: 'a', description: 'd', parameters: { type: 'object' } }]);
  assert.deepEqual(list.map((x) => x.name), ['a']);
});

check('没有名字的工具被丢掉', () => {
  assert.equal(T.normalizeTools([{ description: 'x' }, null, WEATHER]).length, 1);
});

check('说明里带固定信封与全部工具名', () => {
  const s = T.buildToolSection([WEATHER, SEARCH], 'auto');
  assert.ok(s.includes('<modelport_tool_call>'));
  assert.ok(s.includes('get_weather'));
  assert.ok(s.includes('search'));
  assert.ok(s.includes('不能执行命令'));
});

check('tool_choice=required 会加硬约束', () => {
  assert.ok(T.buildToolSection([WEATHER], 'required').includes('必须调用至少一个工具'));
});

check('tool_choice 指定具体工具时点名它', () => {
  assert.ok(T.buildToolSection([WEATHER], { type: 'function', function: { name: 'get_weather' } }).includes('必须调用工具 `get_weather`'));
});

check('没有工具时返回空串（不污染系统提示）', () => {
  assert.equal(T.buildToolSection([], 'auto'), '');
});

/* ------------------------------ 2. 转录 ------------------------------ */
console.log('\n[2] 会话转录');

check('工具轮次不会凭空消失', () => {
  const { body } = T.renderTranscript([
    { role: 'user', content: '北京天气？' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '{"temp":26}' },
    { role: 'assistant', content: '晴，26 度' }
  ]);
  assert.ok(body.includes('TOOL_CALL call_1 get_weather'));
  assert.ok(body.includes('TOOL_RESULT call_1: {"temp":26}'));
  assert.ok(body.includes('ASSISTANT: 晴，26 度'));
});

check('system 单独收集，不进正文', () => {
  const { sys, body } = T.renderTranscript([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' }
  ]);
  assert.equal(sys, '你是助手');
  assert.ok(!body.includes('你是助手'));
});

check('多段 content 只取 text 段', () => {
  const { body } = T.renderTranscript([
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:x' } }] }
  ]);
  assert.equal(body, 'USER: 看图');
});

check('超长工具结果会被截断，避免撑爆上下文', () => {
  const { body } = T.renderTranscript([
    { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(20000) }
  ]);
  assert.ok(body.length < 7000);
  assert.ok(body.includes('已截断'));
});

/* ------------------------------ 3. 解析 ------------------------------ */
console.log('\n[3] 信封解析');

check('标准信封', () => {
  const r = T.parseToolCalls('<modelport_tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</modelport_tool_call>');
  assert.deepEqual(r.calls.map((c) => c.name), ['get_weather']);
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { city: '北京' });
});

check('正文与信封分开：正文保留，信封剥掉', () => {
  const r = T.parseToolCalls('我先查一下。\n<modelport_tool_call>{"name":"get_weather","arguments":{}}</modelport_tool_call>');
  assert.equal(r.text, '我先查一下。');
  assert.equal(r.calls.length, 1);
});

check('一次多个工具（并行调用）', () => {
  const r = T.parseToolCalls(
    '<modelport_tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</modelport_tool_call>\n' +
    '<modelport_tool_call>{"name":"search","arguments":{"q":"天气"}}</modelport_tool_call>'
  );
  assert.deepEqual(r.calls.map((c) => c.name), ['get_weather', 'search']);
});

check('宽容：<tool_call> 标签、尾逗号、单行破损 JSON', () => {
  const r = T.parseToolCalls('<tool_call>{"name": "get_weather", "arguments": {"city": "广州",},}</tool_call>');
  assert.equal(r.calls.length, 1);
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { city: '广州' });
});

check('宽容：缺右括号也能抠出参数', () => {
  const r = T.parseToolCalls('<modelport_tool_call>{"name": "get_weather", "arguments": {"city": "杭州"}</modelport_tool_call>');
  assert.equal(r.calls.length, 1);
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { city: '杭州' });
});

check('宽容：裸 JSON（整段就是一个调用）', () => {
  const r = T.parseToolCalls('{"name":"get_weather","arguments":{"city":"上海"}}');
  assert.equal(r.calls.length, 1);
  assert.equal(r.text, '');
});

check('宽容：function 包装 / parameters 键名', () => {
  const r = T.parseToolCalls('<modelport_tool_call>{"function":{"name":"search","parameters":{"q":"x"}}}</modelport_tool_call>');
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { q: 'x' });
});

check('普通回答原样返回，不产生调用', () => {
  const r = T.parseToolCalls('北京今天晴，26 度。');
  assert.deepEqual(r.calls, []);
  assert.equal(r.text, '北京今天晴，26 度。');
});

check('回答里的 JSON 例子不会被误判成调用', () => {
  const text = '接口返回长这样：\n```json\n{"name":"foo","value":1}\n```\n就是这样。';
  assert.deepEqual(T.parseToolCalls(text).calls, []);
});

check('重复的调用会被去重', () => {
  const one = '<modelport_tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</modelport_tool_call>';
  assert.equal(T.parseToolCalls(one + one).calls.length, 1);
});

/* ---------------------------- 4. 响应组装 ---------------------------- */
console.log('\n[4] 响应组装');

check('有调用 → finish_reason=tool_calls，content=null', () => {
  const r = T.buildResponse({ text: '', calls: [{ name: 'get_weather', arguments: '{"city":"北京"}' }], model: 'opencode/x', usage: { input: 21, output: 5 } });
  const msg = r.choices[0].message;
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(msg.content, null);
  assert.equal(msg.tool_calls.length, 1);
  assert.ok(msg.tool_calls[0].id.startsWith('call_oc_'));
  assert.equal(msg.tool_calls[0].type, 'function');
});

check('无调用 → 普通文本回答', () => {
  const r = T.buildResponse({ text: '好的', calls: [], model: 'opencode/x', usage: { input: 1, output: 2 } });
  assert.equal(r.choices[0].message.content, '好的');
  assert.equal(r.choices[0].finish_reason, 'stop');
});

check('usage 从 opencode tokens 映射', () => {
  const r = T.buildResponse({ text: 'x', calls: [], usage: { input: 21, output: 5 }, model: 'm' });
  assert.deepEqual(r.usage, { prompt_tokens: 21, completion_tokens: 5, total_tokens: 26 });
});

check('被截断的回答映射成 length', () => {
  const r = T.buildResponse({ text: 'x', calls: [], usage: {}, finish: 'length', model: 'm' });
  assert.equal(r.choices[0].finish_reason, 'length');
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\n有失败项' : '\n全部通过');
