'use strict';
/**
 * 协议互转。内部统一使用 OpenAI Chat Completions 结构作为「canonical」，
 * 入站三种协议先转 canonical，出站时再转成上游需要的格式。
 */

const uuid = () => 'msg_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
      .map((b) => b.text || '')
      .join('');
  }
  return '';
};

const safeJson = (v) => {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return { raw: v }; }
  }
  return v ?? {};
};

/* ------------------------------------------------------------------ */
/* Anthropic 入站 → canonical(OpenAI)                                  */
/* ------------------------------------------------------------------ */
function anthropicRequestToOpenAI(body) {
  const messages = [];

  if (body.system) {
    messages.push({ role: 'system', content: textOf(body.system) });
  }

  for (const m of body.messages || []) {
    if (typeof m.content === 'string') {
      messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    const texts = [];
    const images = [];
    const toolCalls = [];
    const toolResults = [];

    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'text') texts.push(b.text || '');
      else if (b.type === 'image' && b.source) {
        if (b.source.type === 'base64') {
          images.push({
            type: 'image_url',
            image_url: { url: `data:${b.source.media_type || 'image/png'};base64,${b.source.data}` }
          });
        } else if (b.source.type === 'url') {
          images.push({ type: 'image_url', image_url: { url: b.source.url } });
        }
      } else if (b.type === 'tool_use') {
        toolCalls.push({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
        });
      } else if (b.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: b.tool_use_id,
          content: textOf(b.content) || JSON.stringify(b.content ?? '')
        });
      }
    }

    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: texts.join('') || (toolCalls.length ? null : '') };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      if (texts.length || images.length) {
        messages.push({
          role: 'user',
          content: images.length ? [...texts.map((t) => ({ type: 'text', text: t })), ...images] : texts.join('')
        });
      }
      for (const tr of toolResults) messages.push(tr);
    }
  }

  const out = {
    model: body.model,
    messages,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    stop: body.stop_sequences,
    stream: Boolean(body.stream)
  };

  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } }
    }));
    const tc = body.tool_choice;
    if (tc) {
      if (tc.type === 'auto') out.tool_choice = 'auto';
      else if (tc.type === 'any') out.tool_choice = 'required';
      else if (tc.type === 'tool') out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* canonical → Anthropic 响应                                          */
/* ------------------------------------------------------------------ */
function openAIToAnthropic(resp, fallbackModel) {
  const choice = (resp.choices && resp.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];

  if (msg.content) content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : textOf(msg.content) });
  for (const tc of msg.tool_calls || []) {
    content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input: safeJson(tc.function?.arguments) });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  const finish = choice.finish_reason;
  const stopReason =
    finish === 'length' ? 'max_tokens'
      : finish === 'tool_calls' ? 'tool_use'
        : finish === 'content_filter' ? 'refusal'
          : 'end_turn';

  return {
    id: resp.id || uuid(),
    type: 'message',
    role: 'assistant',
    model: resp.model || fallbackModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: resp.usage?.prompt_tokens ?? 0,
      output_tokens: resp.usage?.completion_tokens ?? 0
    }
  };
}

/* ------------------------------------------------------------------ */
/* Gemini 入站 → canonical                                             */
/* ------------------------------------------------------------------ */
function geminiRequestToOpenAI(body, model) {
  const messages = [];
  const sys = body.systemInstruction || body.system_instruction;
  if (sys) messages.push({ role: 'system', content: textOf(sys.parts || sys) });

  for (const c of body.contents || []) {
    const role = c.role === 'model' ? 'assistant' : 'user';
    const parts = c.parts || [];
    const texts = [];
    const images = [];
    const toolCalls = [];
    const toolResults = [];

    for (const p of parts) {
      if (p.text !== undefined) texts.push(p.text);
      else if (p.inlineData || p.inline_data) {
        const d = p.inlineData || p.inline_data;
        images.push({ type: 'image_url', image_url: { url: `data:${d.mimeType || d.mime_type || 'image/png'};base64,${d.data}` } });
      } else if (p.functionCall) {
        toolCalls.push({
          id: p.functionCall.id || 'call_' + Math.random().toString(36).slice(2, 8),
          type: 'function',
          function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) }
        });
      } else if (p.functionResponse) {
        toolResults.push({
          role: 'tool',
          tool_call_id: p.functionResponse.id || p.functionResponse.name,
          content: JSON.stringify(p.functionResponse.response || {})
        });
      }
    }

    if (role === 'assistant') {
      const msg = { role: 'assistant', content: texts.join('') || (toolCalls.length ? null : '') };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      if (texts.length || images.length) {
        messages.push({
          role: 'user',
          content: images.length ? [...texts.map((t) => ({ type: 'text', text: t })), ...images] : texts.join('')
        });
      }
      for (const tr of toolResults) messages.push(tr);
    }
  }

  const gc = body.generationConfig || body.generation_config || {};
  const out = {
    model,
    messages,
    max_tokens: gc.maxOutputTokens ?? gc.max_output_tokens,
    temperature: gc.temperature,
    top_p: gc.topP ?? gc.top_p,
    stop: gc.stopSequences ?? gc.stop_sequences,
    stream: Boolean(body.stream)
  };

  const decls = (body.tools || []).flatMap((t) => t.functionDeclarations || t.function_declarations || []);
  if (decls.length) {
    out.tools = decls.map((d) => ({
      type: 'function',
      function: { name: d.name, description: d.description || '', parameters: d.parameters || { type: 'object', properties: {} } }
    }));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* canonical → Gemini 响应                                             */
/* ------------------------------------------------------------------ */
function openAIToGemini(resp, model) {
  const choice = (resp.choices && resp.choices[0]) || {};
  const msg = choice.message || {};
  const parts = [];
  const text = typeof msg.content === 'string' ? msg.content : textOf(msg.content);
  if (text) parts.push({ text });
  for (const tc of msg.tool_calls || []) {
    parts.push({ functionCall: { name: tc.function?.name, args: safeJson(tc.function?.arguments) } });
  }
  if (!parts.length) parts.push({ text: '' });

  const finish = choice.finish_reason;
  const finishReason =
    finish === 'length' ? 'MAX_TOKENS'
      : finish === 'tool_calls' ? 'STOP'
        : finish === 'content_filter' ? 'SAFETY'
          : 'STOP';

  return {
    candidates: [{
      content: { role: 'model', parts },
      finishReason,
      index: 0
    }],
    usageMetadata: {
      promptTokenCount: resp.usage?.prompt_tokens ?? 0,
      candidatesTokenCount: resp.usage?.completion_tokens ?? 0,
      totalTokenCount: resp.usage?.total_tokens ?? 0
    },
    modelVersion: resp.model || model
  };
}

/* ------------------------------------------------------------------ */
/* canonical 请求 → 上游原生请求                                        */
/* ------------------------------------------------------------------ */
function toGeminiRequest(req, model) {
  const sys = req.messages.filter((m) => m.role === 'system').map((m) => ({ text: textOf(m.content) }));
  const contents = [];

  for (const m of req.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name: m.tool_call_id || 'tool', response: safeJson(m.content) } }]
      });
      continue;
    }
    if (m.role === 'assistant') {
      const parts = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      for (const tc of m.tool_calls || []) {
        parts.push({ functionCall: { name: tc.function?.name, args: safeJson(tc.function?.arguments) } });
      }
      contents.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
      continue;
    }
    const parts = [];
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') parts.push({ text: p.text });
        else if (p.type === 'image_url') {
          const url = p.image_url?.url || '';
          const m2 = /^data:([^;]+);base64,(.*)$/.exec(url);
          if (m2) parts.push({ inlineData: { mimeType: m2[1], data: m2[2] } });
        }
      }
    } else if (m.content) parts.push({ text: String(m.content) });
    contents.push({ role: 'user', parts: parts.length ? parts : [{ text: '' }] });
  }

  const body = {
    contents,
    generationConfig: {
      temperature: req.temperature,
      topP: req.top_p,
      maxOutputTokens: req.max_tokens,
      stopSequences: req.stop || undefined
    }
  };
  if (sys.length) body.systemInstruction = { parts: sys };
  if (req.tools?.length) {
    body.tools = [{
      functionDeclarations: req.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters
      }))
    }];
  }
  for (const k of Object.keys(body.generationConfig)) {
    if (body.generationConfig[k] === undefined) delete body.generationConfig[k];
  }
  return body;
}

function toAnthropicRequest(req, model) {
  const system = req.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n');
  const messages = [];

  for (const m of req.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOf(m.content) || String(m.content ?? '') }]
      });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = [];
      const t = textOf(m.content);
      if (t) blocks.push({ type: 'text', text: t });
      for (const tc of m.tool_calls || []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input: safeJson(tc.function?.arguments) });
      }
      messages.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }] });
      continue;
    }
    const blocks = [];
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') blocks.push({ type: 'text', text: p.text });
        else if (p.type === 'image_url') {
          const mm = /^data:([^;]+);base64,(.*)$/.exec(p.image_url?.url || '');
          if (mm) blocks.push({ type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } });
        }
      }
    } else if (m.content) blocks.push({ type: 'text', text: String(m.content) });
    messages.push({ role: 'user', content: blocks.length ? blocks : [{ type: 'text', text: '' }] });
  }

  const body = {
    model,
    messages,
    max_tokens: req.max_tokens || 4096,
    temperature: req.temperature,
    top_p: req.top_p,
    stop_sequences: req.stop
  };
  if (system) body.system = system;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters
    }));
    if (req.tool_choice === 'auto') body.tool_choice = { type: 'auto' };
    else if (req.tool_choice === 'required') body.tool_choice = { type: 'any' };
    else if (req.tool_choice?.type === 'function') body.tool_choice = { type: 'tool', name: req.tool_choice.function.name };
  }
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

/* ------------------------------------------------------------------ */
/* 上游原生响应 → canonical                                            */
/* ------------------------------------------------------------------ */
function fromGeminiResponse(g) {
  const cand = (g.candidates && g.candidates[0]) || {};
  const parts = cand.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('');
  const toolCalls = parts.filter((p) => p.functionCall).map((p, i) => ({
    id: p.functionCall.id || `call_${i}`,
    type: 'function',
    function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) }
  }));
  const finish =
    cand.finishReason === 'MAX_TOKENS' ? 'length'
      : toolCalls.length ? 'tool_calls'
        : cand.finishReason === 'SAFETY' ? 'content_filter'
          : 'stop';
  return {
    id: uuid(),
    object: 'chat.completion',
    model: g.modelVersion,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: finish
    }],
    usage: {
      prompt_tokens: g.usageMetadata?.promptTokenCount ?? 0,
      completion_tokens: g.usageMetadata?.candidatesTokenCount ?? 0,
      total_tokens: g.usageMetadata?.totalTokenCount ?? 0
    }
  };
}

function fromAnthropicResponse(a) {
  const blocks = a.content || [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const toolCalls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
    id: b.id,
    type: 'function',
    function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
  }));
  const finish =
    a.stop_reason === 'max_tokens' ? 'length'
      : a.stop_reason === 'tool_use' ? 'tool_calls'
        : a.stop_reason === 'refusal' ? 'content_filter'
          : 'stop';
  return {
    id: a.id || uuid(),
    object: 'chat.completion',
    model: a.model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: finish
    }],
    usage: {
      prompt_tokens: a.usage?.input_tokens ?? 0,
      completion_tokens: a.usage?.output_tokens ?? 0,
      total_tokens: (a.usage?.input_tokens ?? 0) + (a.usage?.output_tokens ?? 0)
    }
  };
}

/* ------------------------------------------------------------------ */
/* 把 canonical 响应「伪流式」成三种协议的 SSE                             */
/* ------------------------------------------------------------------ */
const sse = (event, data) => (event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : `data: ${JSON.stringify(data)}\n\n`);

function openAIStreamChunks(resp, model) {
  const text = resp.choices?.[0]?.message?.content || '';
  const id = resp.id || uuid();
  const base = { id, object: 'chat.completion.chunk', model: model || resp.model };
  const out = [
    sse(null, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
  ];
  // 按 40 字符切片，模拟自然流式
  for (let i = 0; i < text.length; i += 40) {
    out.push(sse(null, { ...base, choices: [{ index: 0, delta: { content: text.slice(i, i + 40) }, finish_reason: null }] }));
  }
  const toolCalls = resp.choices?.[0]?.message?.tool_calls;
  if (toolCalls) {
    out.push(sse(null, {
      ...base,
      choices: [{ index: 0, delta: { tool_calls: toolCalls.map((t, i) => ({ index: i, ...t })) }, finish_reason: null }]
    }));
  }
  out.push(sse(null, {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: resp.choices?.[0]?.finish_reason || 'stop' }],
    usage: resp.usage
  }));
  out.push('data: [DONE]\n\n');
  return out;
}

function anthropicStreamEvents(resp, model) {
  const msg = openAIToAnthropic(resp, model);
  const out = [];
  out.push(sse('message_start', {
    type: 'message_start',
    message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: msg.usage.input_tokens, output_tokens: 0 } }
  }));
  msg.content.forEach((block, i) => {
    if (block.type === 'text') {
      out.push(sse('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }));
      for (let p = 0; p < block.text.length; p += 40) {
        out.push(sse('content_block_delta', {
          type: 'content_block_delta', index: i,
          delta: { type: 'text_delta', text: block.text.slice(p, p + 40) }
        }));
      }
      out.push(sse('content_block_stop', { type: 'content_block_stop', index: i }));
    } else if (block.type === 'tool_use') {
      out.push(sse('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } }));
      out.push(sse('content_block_delta', {
        type: 'content_block_delta', index: i,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) }
      }));
      out.push(sse('content_block_stop', { type: 'content_block_stop', index: i }));
    }
  });
  out.push(sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: msg.stop_reason, stop_sequence: null },
    usage: { output_tokens: msg.usage.output_tokens }
  }));
  out.push(sse('message_stop', { type: 'message_stop' }));
  return out;
}

function geminiStreamChunks(resp, model) {
  const g = openAIToGemini(resp, model);
  const text = g.candidates[0].content.parts.map((p) => p.text || '').join('');
  const out = [];
  for (let i = 0; i < text.length; i += 40) {
    out.push(sse(null, {
      candidates: [{ content: { role: 'model', parts: [{ text: text.slice(i, i + 40) }] }, index: 0 }],
      modelVersion: model
    }));
  }
  const fn = g.candidates[0].content.parts.find((p) => p.functionCall);
  if (fn) out.push(sse(null, { candidates: [{ content: { role: 'model', parts: [fn] }, index: 0 }] }));
  out.push(sse(null, {
    candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: g.candidates[0].finishReason, index: 0 }],
    usageMetadata: g.usageMetadata,
    modelVersion: model
  }));
  return out;
}

module.exports = {
  uuid,
  textOf,
  anthropicRequestToOpenAI,
  geminiRequestToOpenAI,
  openAIToAnthropic,
  openAIToGemini,
  toGeminiRequest,
  toAnthropicRequest,
  fromGeminiResponse,
  fromAnthropicResponse,
  openAIStreamChunks,
  anthropicStreamEvents,
  geminiStreamChunks,
  sse
};
