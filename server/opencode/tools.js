'use strict';
/**
 * 信封式工具调用（B 方案）。
 *
 * 背景：OpenCode 免费池里的模型 `tool_call` 全是 false，而且桥走的是 opencode 自己的
 * agent 会话，客户端的 `tools` 定义根本无法传进 provider。所以这里换一种做法：
 *
 *   1. 把客户端的工具定义（name / description / JSON Schema）编进系统提示
 *   2. 要求模型用固定信封输出工具调用：
 *        <modelport_tool_call>{"name":"x","arguments":{...}}</modelport_tool_call>
 *   3. 把模型正文里的信封解析回 OpenAI 的 `tool_calls`
 *   4. 下一轮把历史的 tool_calls 和 role:"tool" 结果渲染成可读转录，模型才能接着推理
 *
 * 这一层是纯文本协议，模型不需要原生支持 function calling，代价是稳定性取决于
 * 模型对格式的遵循程度，所以解析器要尽量宽容（标签 / 代码围栏 / 裸 JSON 都能认）。
 */

const TAG = 'modelport_tool_call';
const MAX_TOOL_CHARS = 24000;
const MAX_RESULT_CHARS = 6000;

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
    .map((p) => p.text || '')
    .join('');
};

const trim = (s, n) => {
  const t = String(s == null ? '' : s);
  return t.length > n ? `${t.slice(0, n)}…（已截断）` : t;
};

/* ------------------------------ 工具定义 ------------------------------ */

/** 把 OpenAI 风格的 tools 归一成 { name, description, parameters } */
function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t) continue;
    const fn = t.function || t;              // 兼容 Anthropic 已转换后的形态
    const name = String(fn.name || '').trim();
    if (!name) continue;
    out.push({
      name,
      description: String(fn.description || '').trim(),
      parameters: fn.parameters || fn.input_schema || { type: 'object', properties: {} }
    });
  }
  return out;
}

function schemaText(parameters) {
  try {
    return JSON.stringify(parameters || {});
  } catch {
    return '{"type":"object"}';
  }
}

/**
 * 生成系统提示里的工具说明。
 * 预算有限：整体超过 MAX_TOOL_CHARS 时先压缩描述、再截断参数 schema。
 */
function buildToolSection(tools, toolChoice) {
  const list = normalizeTools(tools);
  if (!list.length) return '';

  const choice = toolChoice;
  let force = '';
  if (typeof choice === 'string' && choice === 'required') {
    force = '本轮必须调用至少一个工具，不要只用文字回答。';
  } else if (choice && typeof choice === 'object' && choice.type === 'function' && choice.function?.name) {
    force = `本轮必须调用工具 \`${choice.function.name}\`。`;
  }

  const head = [
    '## 工具调用约定（最高优先级，必须遵守）',
    '你没有本地工具：不能读写文件、不能执行命令、不能访问网络、不能查看工作目录。',
    '需要外部信息或动作时，只能把工具调用交给调用方执行，格式如下（标签外不要写任何文字，也不要用代码围栏）：',
    `<${TAG}>{"name": "工具名", "arguments": {"参数名": "参数值"}}</${TAG}>`,
    '一次需要多个工具就连续输出多个这样的块，每块一行；',
    '历史里 `TOOL_CALL <id> <name> <arguments>` 表示你之前发起的调用，`TOOL_RESULT <id>: ...` 是调用方返回的结果，读到结果后继续完成任务；',
    '不需要工具时直接回答，不要输出上述标签；arguments 必须严格符合对应的 JSON Schema，不要添加 schema 里没有的字段。',
    force
  ].filter(Boolean);

  const lines = [];
  let budget = MAX_TOOL_CHARS;
  for (const t of list) {
    const params = schemaText(t.parameters);
    const desc = t.description || '（无描述）';
    let block = `- ${t.name}：${desc}\n  arguments: ${params}`;
    if (block.length > budget) {
      block = `- ${t.name}：${trim(desc, 160)}\n  arguments: ${trim(params, 600)}`;
    }
    if (block.length > budget) break;
    budget -= block.length;
    lines.push(block);
  }

  return `${head.join('\n')}\n\n### 可用工具\n${lines.join('\n')}`;
}

/* ------------------------------ 会话转录 ------------------------------ */

function stringifyArgs(args) {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return '{}';
  }
}

/**
 * 把 canonical 消息渲染成一段文本转录。
 * 与旧的 transcript 相比，补上了工具调用与工具结果 —— 否则历史里的
 * 工具轮次会整段消失，模型看到的就是「用户说了句莫名其妙的话 / 突然出现一个 TOOL」。
 */
function renderTranscript(messages) {
  const sysParts = [];
  const blocks = [];

  for (const m of messages || []) {
    if (!m || !m.role) continue;

    if (m.role === 'system') {
      const t = textOf(m.content);
      if (t.trim()) sysParts.push(t);
      continue;
    }

    if (m.role === 'tool') {
      const body = textOf(m.content) || stringifyArgs(m.content);
      blocks.push(`TOOL_RESULT ${m.tool_call_id || ''}: ${trim(body, MAX_RESULT_CHARS)}`.replace('TOOL_RESULT :', 'TOOL_RESULT:'));
      continue;
    }

    if (m.role === 'assistant') {
      const t = textOf(m.content);
      const calls = Array.isArray(m.tool_calls) && m.tool_calls.length
        ? m.tool_calls
        : (m.function_call ? [{ id: '', function: m.function_call }] : []);
      const lines = [];
      if (t.trim()) lines.push(`ASSISTANT: ${t}`);
      else if (calls.length) lines.push('ASSISTANT:');
      for (const c of calls) {
        const fn = c.function || {};
        lines.push(`TOOL_CALL ${c.id || ''} ${fn.name || ''} ${stringifyArgs(fn.arguments)}`.replace(/\s+/g, ' '));
      }
      if (lines.length) blocks.push(lines.join('\n'));
      continue;
    }

    const body = textOf(m.content);
    if (body.trim()) blocks.push(`USER: ${body}`);
  }

  return { sys: sysParts.join('\n\n'), body: blocks.join('\n\n') };
}

/* ------------------------------ 信封解析 ------------------------------ */

const TAG_RE = new RegExp(`<${TAG}\\s*>([\\s\\S]*?)<\\/${TAG}\\s*>`, 'gi');
const LOOSE_TAG_RE = /<tool[_-]?call\s*>([\s\S]*?)<\/tool[_-]?call\s*>/gi;
const FENCE_RE = /```(?:json|JSON)?\s*([\s\S]*?)```/g;

/** 常见的模型手滑：尾逗号、中文引号、单引号 */
function looseJson(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* 继续修 */ }

  s = s
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, '$1');

  try { return JSON.parse(s); } catch { /* 继续修 */ }

  // 单引号包着的键/值（只在没有双引号时尝试，避免误伤）
  if (!s.includes('"')) {
    try { return JSON.parse(s.replace(/'/g, '"')); } catch { /* 放弃 */ }
  }
  return null;
}

/** 从一段不可解析的文本里抠出 name 和 arguments */
function scrapeCall(raw) {
  const s = String(raw || '');
  const nameM = /"(?:name|tool|tool_name)"\s*:\s*"([^"]+)"/i.exec(s);
  if (!nameM) return null;
  const name = nameM[1];
  let args = '{}';

  const argM = /"(?:arguments|args|parameters|input)"\s*:\s*/i.exec(s);
  if (argM) {
    const rest = s.slice(argM.index + argM[0].length);
    if (rest[0] === '{' || rest[0] === '[') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth === 0) {
            args = rest.slice(0, i + 1).replace(/,\s*([}\]])/g, '$1');
            break;
          }
        }
      }
    } else {
      const strM = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
      if (strM) args = strM[1];
    }
  }
  return { name, arguments: typeof args === 'string' ? args : stringifyArgs(args) };
}

function toCall(obj) {
  if (!obj || typeof obj !== 'object') return null;
  // {"tool_calls":[{...}]} 形态
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) return null;
  const fn = obj.function && typeof obj.function === 'object' ? obj.function : obj;
  const name = fn.name || obj.tool || obj.tool_name;
  if (!name) return null;
  // function_call 形态是 {name, arguments}；普通形态可能把参数放在 parameters
  const args = fn.arguments ?? obj.arguments ?? fn.parameters ?? obj.parameters ?? obj.args ?? obj.input ?? {};
  return { name: String(name), arguments: stringifyArgs(args) };
}

function fromParsed(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const many = [];
  if (Array.isArray(obj)) {
    for (const x of obj) {
      const c = toCall(x);
      if (c) many.push(c);
    }
    return many;
  }
  if (Array.isArray(obj.tool_calls) || Array.isArray(obj.calls)) {
    for (const x of obj.tool_calls || obj.calls) {
      const c = toCall(x);
      if (c) many.push(c);
    }
    return many;
  }
  const one = toCall(obj);
  return one ? [one] : [];
}

/**
 * 没有标签时（代码围栏 / 裸 JSON）要求对象里明确带参数键，
 * 否则「回答里恰好举个例子 {"name":"foo"}」会被误判成工具调用。
 */
function hasArgsField(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj.tool_calls) || Array.isArray(obj.calls)) return true;
  const fn = obj.function && typeof obj.function === 'object' ? obj.function : obj;
  return ['arguments', 'args', 'parameters', 'input'].some((k) => k in fn);
}

/**
 * 解析模型正文里的工具调用信封。
 * @returns {{text: string, calls: Array<{id:string,name:string,arguments:string}>}}
 */
function parseToolCalls(rawText) {
  let text = String(rawText || '');
  const calls = [];

  const eat = (re) => {
    text = text.replace(re, (all, inner) => {
      const parsed = looseJson(inner);
      let got = parsed ? fromParsed(parsed) : [];
      if (!got.length) {
        const scraped = scrapeCall(inner);
        if (scraped) got = [{ name: scraped.name, arguments: scraped.arguments }];
      }
      if (!got.length) return all;
      for (const c of got) calls.push(c);
      return '';
    });
    re.lastIndex = 0;
  };

  if (!calls.length) eat(TAG_RE);
  if (!calls.length) eat(LOOSE_TAG_RE);

  // 没有标签时，看有没有围栏包着的调用，或者整段就是一个裸 JSON
  if (!calls.length) {
    let m;
    FENCE_RE.lastIndex = 0;
    while ((m = FENCE_RE.exec(text)) !== null) {
      const parsed = looseJson(m[1]);
      const got = parsed && hasArgsField(parsed) ? fromParsed(parsed) : [];
      if (!got.length) continue;
      calls.push(...got);
      text = text.replace(m[0], '');
    }
  }

  if (!calls.length) {
    const trimmedText = text.trim();
    if (trimmedText.startsWith('{') || trimmedText.startsWith('[')) {
      const parsed = looseJson(trimmedText);
      const got = parsed && hasArgsField(parsed) ? fromParsed(parsed) : [];
      if (got.length) {
        calls.push(...got);
        text = '';
      }
    }
  }

  const out = [];
  const seen = new Set();
  for (const c of calls) {
    if (!c || !c.name) continue;
    const clean = c.name.trim().replace(/^functions\./, '');
    if (!clean) continue;
    const key = `${clean}::${c.arguments}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: clean, arguments: c.arguments || '{}' });
  }

  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), calls: out };
}

/** 给每个调用补 OpenAI 风格的 id / type */
function withIds(calls) {
  const stamp = Date.now().toString(36);
  return (calls || []).map((c, i) => ({
    id: `call_oc_${stamp}_${i}`,
    type: 'function',
    function: { name: c.name, arguments: c.arguments || '{}' }
  }));
}

/**
 * 组装 canonical（OpenAI）响应。
 * 有工具调用时 finish_reason = tool_calls，正文为空则 content = null
 * （Anthropic 那边才会只吐 tool_use，不会多一个空 text block）。
 */
function buildResponse({ text, calls, model, usage, finish, id }) {
  const toolCalls = withIds(calls);
  const body = String(text || '').trim();
  const message = {
    role: 'assistant',
    content: body || (toolCalls.length ? null : '')
  };
  if (toolCalls.length) message.tool_calls = toolCalls;

  const finishReason = toolCalls.length
    ? 'tool_calls'
    : (finish === 'length' || finish === 'max_tokens') ? 'length' : 'stop';

  const prompt = Number(usage?.input || 0);
  const completion = Number(usage?.output || 0);
  return {
    id: id || `chatcmpl-oc-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion
    }
  };
}

module.exports = {
  TAG,
  normalizeTools,
  buildToolSection,
  renderTranscript,
  parseToolCalls,
  buildResponse,
  withIds,
  looseJson
};
