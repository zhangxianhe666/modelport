'use strict';

const boot = window.__MP__ || { token: '', port: 0, version: '' };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let state = null;
let filter = 'all';
let probing = false;
const expanded = new Set();

/* ------------------------------ 基础工具 ------------------------------ */
async function api(path, body, method = 'POST') {
  const opt = {
    method: body === undefined ? 'GET' : method,
    headers: { 'x-mp-token': boot.token, 'Content-Type': 'application/json' }
  };
  if (body !== undefined) opt.body = JSON.stringify(body);
  const res = await fetch(path, opt);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1900);
}

async function copy(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}：${text}`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(label);
  }
}

function openExternal(url) {
  if (!url) return;
  if (window.modelportDesktop?.openExternal) window.modelportDesktop.openExternal(url);
  else window.open(url, '_blank', 'noopener');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------ 接入地址 ------------------------------ */
let urlSig = '';
function renderUrls() {
  const u = state.urls;
  const items = [
    { proto: 'OpenAI', title: 'OpenAI 兼容', url: u.openai, hint: 'WorkBuddy / Cursor / Cline / 任意 SDK' },
    { proto: 'Anthropic', title: 'Anthropic 原生', url: u.anthropic, hint: 'Claude Code / Anthropic SDK 填根路径' },
    { proto: 'Gemini', title: 'Gemini 原生', url: u.gemini, hint: 'Gemini CLI / SDK 走 /v1beta' }
  ];
  const html = items.map((it) => `
    <div class="url-card">
      <div class="proto"><b>${it.title}</b><span class="badge ${it.proto.toLowerCase()}" style="text-transform:none">${it.proto}</span></div>
      <code title="${esc(it.url)}">${esc(it.url)}</code>
      <div class="url-foot">
        <span>${esc(it.hint)}</span>
        <button class="copy" data-act="copy" data-url="${esc(it.url)}">复制</button>
      </div>
    </div>`).join('');
  // 内容没变就不重写 DOM，避免打断入场动画和 hover 状态
  if (html === urlSig) return;
  urlSig = html;
  $('#urls').innerHTML = html;
}

/* -------------------------------- 卡片 -------------------------------- */
function statusMeta(p) {
  if (p.bridge) {
    const b = p.bridge;
    if (p.status === 'ok') return { cls: 'ok', text: `可用 · ${b.models} 个免费模型`, dot: 'ok' };
    if (b.state === 'starting') return { cls: '', text: '桥启动中…', dot: '' };
    if (b.error === 'NO_RUNTIME') return { cls: '', text: '缺运行时', dot: '' };
    if (b.state === 'error') return { cls: '', text: '桥异常', dot: '' };
    if (b.state === 'running') return { cls: '', text: '桥已就绪 · 待检测', dot: '' };
    return { cls: '', text: '未启动', dot: '' };
  }
  if (p.status === 'ok') {
    // 供应商能通，但可能有个别模型被单独冷却（地区限制 / 上游限流）
    const cooled = (p.coolingModels || []).length;
    const total = (p.models || []).length;
    if (total && cooled >= total) return { cls: '', text: '模型全部冷却中', dot: '' };
    return { cls: 'ok', text: `可用 · ${p.latency ?? '--'}ms`, dot: 'ok' };
  }
  if (p.cooldownUntil > Date.now()) return { cls: '', text: '配额冷却中', dot: '' };
  // 本地模型（Ollama / LM Studio）：没填地址就算没配置，检测失败也不判红
  if (p.keyOptional && !p.hasKey) return { cls: '', text: '未配置', dot: '' };
  if (p.hasKey && p.status !== 'error') return { cls: '', text: '已配置 · 待检测', dot: '' };
  if (p.status === 'nokey') return { cls: '', text: '未配置 Key', dot: '' };
  if (p.status === 'error') return { cls: 'err', text: '检测失败', dot: 'err' };
  return { cls: '', text: '未检测', dot: '' };
}

function bridgeHTML(p) {
  const b = p.bridge;
  const modeText = b.mode === 'ferry' ? '复用本机 OC Ferry'
    : b.mode === 'external' ? '复用已运行的 opencode'
    : b.mode === 'managed' ? 'ModelPort 托管'
    : '未启动';
  const stateText = b.state === 'running' ? `运行中 · ${modeText}` : b.state === 'starting' ? '启动中…' : b.state === 'error' ? '异常' : '已停止';
  const inst = b.install;
  const showBar = inst && inst.phase !== 'ready' && inst.phase !== 'meta';
  const pct = inst && inst.pct != null ? inst.pct : 0;
  const needRuntime = b.error === 'NO_RUNTIME';
  return `
  <div class="bridge-box">
    <div class="bridge-head">
      <b>内置桥</b>
      <span class="bridge-state ${b.state}">${esc(stateText)}</span>
      ${b.baseUrl ? `<code>${esc(b.baseUrl)}</code>` : ''}
    </div>
    ${b.error && b.error !== 'NO_RUNTIME' ? `<div class="tip" style="color:#b42318">${esc(String(b.error).slice(0, 160))}</div>` : ''}
    ${showBar ? `
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="tip">${inst.phase === 'download' ? `下载中 ${pct}%` : '解包中…'}</div>` : ''}
    <div class="row">
      <button class="btn primary" data-act="oc-start" ${needRuntime ? 'disabled' : ''}>${b.state === 'running' ? '重新发现' : '启动桥'}</button>
      <button class="btn" data-act="oc-install">${needRuntime ? '准备运行时' : '重装运行时'}</button>
      ${b.state === 'running' ? '<button class="btn ghost" data-act="oc-stop">停止</button>' : ''}
      <button class="btn ghost" data-act="docs">文档 ↗</button>
    </div>
    <div class="tip">${esc(p.caveat)}${needRuntime ? ' 点「准备运行时」开始。' : ''}</div>
    ${b.state === 'running' ? `<div class="tip">工具调用：${b.toolMode === 'native' ? '原生透传' : '信封协议（提示词模拟）'}${b.hardened ? ' · 已关闭自带本地工具' : ''}</div>` : ''}
  </div>`;
}

function cardHTML(p, i = 0) {
  const meta = statusMeta(p);
  const isOpen = expanded.has(p.id);
  const protoLabel = p.protocol === 'gemini' ? 'Gemini'
    : p.protocol === 'anthropic' ? 'Anthropic'
    : p.protocol === 'bridge' ? '内置桥'
    : 'OpenAI';
  // 本地模型（Ollama / LM Studio）没配置时，网络错误用灰色弱提示，不报红
  const localUnset = Boolean(p.keyOptional) && !p.hasKey;
  const faceMsg = localUnset && /fetch failed|网络错误|ECONNREFUSED|ETIMEDOUT/i.test(p.message || '')
    ? '未检测到本地服务，启动后点「检测这个」'
    : p.message;
  const errLine = p.status === 'error' && faceMsg && !(p.bridge && p.bridge.error === 'NO_RUNTIME')
    ? `<div class="tip ${localUnset ? 'muted' : 'danger'}">${esc(String(faceMsg).slice(0, 160))}</div>` : '';
  // 内置桥：只有真的缺运行时才算警告，其余是免 Key 的灰字说明，不占黄底
  const bridgeFace = p.bridge
    ? (p.bridge.error === 'NO_RUNTIME'
      ? { cls: 'caveat', text: '⚠ 需准备运行时（约 60–170MB），免 Key' }
      : { cls: 'note', text: p.bridge.state === 'running' && p.models.length
        ? `免 Key · 已发现 ${p.models.length} 个模型`
        : '免 Key · 启动桥后实时发现模型' })
    : null;

  return `
  <article class="card ${meta.cls} ${isOpen ? 'expanded' : ''}" data-id="${p.id}" data-key-url="${esc(p.keyUrl)}" style="--i:${Math.min(i, 24)}">
    <div class="card-top">
      <span class="dot ${meta.dot}"></span>
      <div class="card-title">
        <h3>${esc(p.name)}</h3>
        <span>${esc(p.vendor)}</span>
      </div>
      <span class="badge ${p.protocol}">${protoLabel}</span>
    </div>
    ${p.status === 'error' && faceMsg
      ? `<p class="caveat ${localUnset ? 'muted' : 'err'}" title="${esc(faceMsg)}">${esc(faceMsg)}</p>`
      : bridgeFace
        ? `<p class="${bridgeFace.cls}" title="${esc(p.caveat)}">${esc(bridgeFace.text)}</p>`
        : p.caveatShort
          ? `<p class="caveat" title="${esc(p.caveat)}">⚠ ${esc(p.caveatShort)}</p>`
          : `<p class="note" title="${esc(p.freeNote)}">${esc(p.freeNote)}</p>`}
    <div class="card-meta">
      <span class="tier">${esc(p.tier)}</span>
      <span class="sep"></span>
      <span>${p.models.length} 个模型</span>
    </div>
    <div class="card-foot">
      <span class="state ${meta.cls}">${esc(meta.text)}</span>
      <div class="actions">
        ${p.bridge
          ? '<button class="link" data-act="docs">说明 ↗</button>'
          : p.keyOptional
            ? `<button class="link" data-act="${p.hasKey ? 'docs' : 'getkey'}">${p.hasKey ? '文档' : '下载'} ↗</button>`
            : '<button class="link" data-act="getkey">获取 Key ↗</button>'}
        <button class="icon-btn" data-act="toggle" title="配置">${isOpen ? '×' : '⋯'}</button>
      </div>
    </div>
    ${isOpen ? detailHTML(p, errLine) : ''}
  </article>`;
}

/** 被单独冷却的模型（地区限制 / 上游限流），点开卡片就能看到为什么某个模型不能用 */
function coolingHTML(p) {
  const list = p.coolingModels || [];
  if (!list.length) return '';
  const hm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const shown = list.slice(0, 3).map((c) => `${esc(c.model)}（至 ${hm(c.until)}）`).join('、');
  const more = list.length > 3 ? ` 等 ${list.length} 个` : '';
  return `<div class="tip muted">冷却中：${shown}${more}</div>`;
}

function detailHTML(p, errLine) {
  const coolSet = new Set((p.coolingModels || []).map((c) => c.model));
  const models = p.models.map((m, j) => {
    const cool = coolSet.has(m.id);
    return `<span class="model-tag${cool ? ' cool' : ''}" style="--j:${Math.min(j, 40)}" title="${cool ? '冷却中，暂不参与自动路由' : `上下文 ${m.ctx}`}">${esc(m.id)}</span>`;
  }).join('');
  const caveat = p.caveat ? `<div class="tip warn">${esc(p.caveat)}</div>` : '';
  if (p.bridge) {
    return `
    <div class="detail">
      ${errLine}
      ${coolingHTML(p)}
      ${bridgeHTML(p)}
      <div class="model-list">${models || '<span class="model-tag">启动桥后自动发现免费模型</span>'}</div>
      <div class="tip">接入模型名：<b>opencode/&lt;模型 ID&gt;</b>，或统一用 <b>modelport/auto</b> 交给路由器。</div>
    </div>`;
  }
  return `
  <div class="detail">
    ${errLine}
    ${coolingHTML(p)}
    ${caveat}
    <div class="field">
      <label>API Key ${p.keyOptional ? '（本地模型可留空）' : ''}${p.hasKey ? ` · 已保存 ${esc(p.maskedKey)}` : ''}</label>
      <input type="password" id="key-${p.id}" placeholder="${esc(p.keyHint || '粘贴 API Key')}" autocomplete="off" spellcheck="false" />
    </div>
    ${p.needsAccountId ? `
    <div class="field">
      <label>Account ID</label>
      <input id="acct-${p.id}" value="${esc(p.accountId)}" placeholder="Cloudflare 账户 ID" autocomplete="off" />
    </div>` : ''}
    <div class="field">
      <label>上游 Base URL（留空用默认）</label>
      <input id="base-${p.id}" value="${esc(p.baseUrl === p.defaultBaseUrl ? '' : p.baseUrl)}" placeholder="${esc(p.defaultBaseUrl)}" autocomplete="off" spellcheck="false" />
    </div>
    <div class="row">
      <button class="btn primary" data-act="save">保存</button>
      <button class="btn" data-act="probe">检测这个</button>
      ${p.hasKey ? '<button class="btn ghost" data-act="clearkey">清除</button>' : ''}
      <button class="btn ghost" data-act="docs">文档 ↗</button>
    </div>
    <div class="model-list">${models}</div>
    <div class="tip">接入模型名：<b>${p.id}/&lt;模型 ID&gt;</b>，或统一用 <b>modelport/auto</b> 交给路由器。${p.limits?.rpm ? `限速参考：${p.limits.rpm} RPM${p.limits.rpd ? ` / ${p.limits.rpd} RPD` : ''}` : ''}</div>
  </div>`;
}

/* 计数徽标：数值变化时跳一下 */
let countPrev = '';
function setCount(text) {
  if (text === countPrev) return;
  const el = $('#count');
  const first = countPrev === '';
  countPrev = text;
  el.textContent = text;
  if (first) return;
  el.classList.remove('tick');
  void el.offsetWidth;
  el.classList.add('tick');
}

/* 网格渲染：
   - 内容没变就不重写 DOM（否则每 5 秒轮询会把 hover / 动画全部打断）
   - animate: 'swap' 换筛选时卡片错峰入场；'detail' 展开详情时抽屉滑入
   - 状态变化的卡片补一次闪光反馈（转绿 / 转红） */
let gridSig = '';
const prevStatus = new Map();
function renderGrid({ animate = false } = {}) {
  const list = state.providers.filter((p) => {
    if (filter === 'ready') return p.status === 'ok';
    if (filter === 'configured') return p.hasKey || p.keyOptional;
    if (filter === 'nokey') return !p.hasKey && !p.keyOptional;
    return true;
  });
  setCount(`${list.length} / ${state.providers.length}`);

  const html = list.map((p, i) => cardHTML(p, i)).join('');
  const grid = $('#grid');
  if (!animate && html === gridSig) return;
  gridSig = html;
  grid.innerHTML = html;
  // 首屏入场由 html.boot 负责，这里只标交互触发的重播
  if (animate) grid.dataset.anim = animate; else delete grid.dataset.anim;

  for (const p of list) {
    const key = `${p.status}|${p.cooldownUntil > Date.now() ? 1 : 0}|${p.hasKey ? 1 : 0}`;
    const prev = prevStatus.get(p.id);
    prevStatus.set(p.id, key);
    if (prev === undefined || prev === key) continue;
    const el = $(`.card[data-id="${p.id}"]`, grid);
    if (!el) continue;
    if (p.status === 'ok') el.classList.add('flash-ok');
    else if (p.status === 'error') el.classList.add('flash-err');
  }
}

/* ------------------------------- 渲染整体 ------------------------------- */
/* 顶栏「N 个可用」：数字滚动到位，比直接跳变更容易注意到 */
let readyShown = null;
function renderPill(ready) {
  const pill = $('#runPill');
  const em = pill.querySelector('em');
  pill.classList.add('on');
  const label = (n) => `运行中 · 127.0.0.1:${state.port} · ${n} 个可用`;
  if (readyShown === null || readyShown === ready) {
    readyShown = ready;
    em.textContent = label(ready);
    return;
  }
  const from = readyShown;
  const t0 = performance.now();
  const dur = 520;
  readyShown = ready;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    const eased = 1 - Math.pow(1 - k, 3);
    em.textContent = label(Math.round(from + (ready - from) * eased));
    if (k < 1 && readyShown === ready) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function render() {
  const ready = state.providers.filter((p) => p.status === 'ok').length;
  renderPill(ready);

  renderUrls();
  renderGrid();
  renderSettings();

  renderPlaygroundModels();
  renderLogs();
}

/* 试跑下拉：随配置变化实时重建（保留当前选中），按可用/已配置分组 */
let pgSig = '';
function renderPlaygroundModels() {
  const sel = $('#pgModel');
  if (!sel) return;

  const ready = [];
  const configured = [];
  for (const p of state.providers) {
    if (!p.hasKey && !p.keyOptional) continue;
    if (!p.models?.length) continue;
    (p.status === 'ok' ? ready : configured).push(p);
  }
  const optFor = (p) => p.models.map((m) => `<option value="${p.id}/${esc(m.id)}">${esc(p.name)} · ${esc(m.label)}</option>`).join('');

  const groups = [
    ['自动路由（推荐）', ['<option value="modelport/auto">modelport/auto（自动降级）</option>',
      '<option value="modelport/fast">modelport/fast（低延迟优先）</option>',
      '<option value="modelport/smart">modelport/smart（推理更强）</option>'].join('')],
    ['已检测可用', ready.map(optFor).join('')],
    ['已配置 · 未检测', configured.map(optFor).join('')]
  ];
  const html = groups.filter(([, body]) => body).map(([label, body]) => `<optgroup label="${esc(label)}">${body}</optgroup>`).join('');

  // 只在内容真的变化时改写，避免每 5 秒刷新打断用户选择
  if (html === pgSig) return;
  pgSig = html;

  const prev = sel.value;
  sel.innerHTML = html;
  const stillThere = prev && [...sel.options].some((o) => o.value === prev);
  sel.value = stillThere ? prev : 'modelport/auto';
}

function renderSettings() {
  const s = state.settings;
  $('#setFallback').checked = Boolean(s.autoFallback);
  $('#setVerified').checked = Boolean(s.onlyVerified);
  $('#setProbeOnStart').checked = Boolean(s.probeOnStart);
  if (document.activeElement !== $('#setCooldown')) $('#setCooldown').value = s.cooldownSec;
}

/* 日志：只在内容变化时重写，新追加的行滑入 */
let logSig = '';
function renderLogs() {
  if ($('#logPanel').classList.contains('hidden')) return;
  const logs = state.logs || [];
  const last = logs[logs.length - 1];
  const sig = `${logs.length}:${last ? last.t : 0}:${last ? last.line : ''}`;
  if (sig === logSig) return;
  const prevLen = logSig ? Number(logSig.split(':')[0]) : logs.length;
  logSig = sig;
  $('#logs').innerHTML = logs.map((l, i) => {
    const t = new Date(l.t).toLocaleTimeString('zh-CN', { hour12: false });
    return `<div class="${l.level}${i >= prevLen ? ' new' : ''}"><span class="time">${t}</span>${esc(l.line)}</div>`;
  }).join('') || '<div class="time">暂无日志</div>';
  const el = $('#logs');
  el.scrollTop = el.scrollHeight;
}

/* ------------------------------- 交互 ------------------------------- */
function keepFocus(action) {
  const active = document.activeElement;
  if (active && active.tagName === 'INPUT' && active.closest('.card')) {
    // 输入中不打断用户
    if (action !== 'save') return true;
  }
  return false;
}

async function refresh({ silent = true } = {}) {
  try {
    const next = await api('/api/state');
    state = next;
    render();
  } catch (e) {
    if (!silent) toast(`面板数据读取失败：${e.message}`);
  }
}

let bridgeTimer = null;
function startBridgePoll() {
  stopBridgePoll();
  bridgeTimer = setInterval(() => { refresh({ silent: true }).catch(() => {}); }, 1500);
}
function stopBridgePoll() {
  if (bridgeTimer) { clearInterval(bridgeTimer); bridgeTimer = null; }
}

async function ocStart(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '启动中…'; }
  startBridgePoll();
  try {
    // 不在这里自动下载运行时：缺运行时由「准备运行时」按钮显式触发
    const r = await api('/api/opencode/start', { install: false });
    if (r.ok) toast(`桥已就绪 · ${r.models.length} 个免费模型`);
    else toast(r.bridge.error === 'NO_RUNTIME' ? '本机没有 OpenCode 运行时，点「准备运行时」' : `桥未就绪：${r.bridge.error || '未知'}`);
  } catch (e) {
    toast(`启动失败：${e.message}`);
  }
  stopBridgePoll();
  await refresh();
}

async function ocInstall(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '准备中…'; }
  startBridgePoll();
  try {
    const r = await api('/api/opencode/install', {});
    toast(r.ok ? `运行时就绪 ${r.version || ''} · 桥已启动` : `安装失败：${r.error || '未知'}`);
  } catch (e) {
    toast(`安装失败：${e.message}`);
  }
  stopBridgePoll();
  await refresh();
}

async function ocStop(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '停止中…'; }
  try {
    await api('/api/opencode/stop', {});
    toast('桥已停止');
  } catch (e) {
    toast(`停止失败：${e.message}`);
  }
  await refresh();
}

async function probeOne(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
  try {
    const r = await api(`/api/provider/${id}/probe`, {});
    toast(r.ok ? `✅ ${id} 可用 · ${r.result.latency}ms` : `❌ ${id}：${r.result.message?.slice(0, 80) || '不可用'}`);
  } catch (e) {
    toast(`检测失败：${e.message}`);
  }
  await refresh();
}

async function probeAll() {
  if (probing) return;
  probing = true;
  const btn = $('#probeAll');
  btn.disabled = true;
  btn.textContent = '检测中…';
  try {
    const r = await api('/api/probe-all', { concurrency: 4 });
    const okCount = Object.values(r.results || {}).filter((x) => x.ok).length;
    toast(`检测完成：${okCount} 个可用`);
  } catch (e) {
    toast(`检测失败：${e.message}`);
  }
  probing = false;
  btn.disabled = false;
  btn.textContent = '检测全部';
  await refresh();
}

async function saveProvider(card, btn) {
  const id = card.dataset.id;
  const p = state.providers.find((x) => x.id === id);
  const keyEl = $(`#key-${id}`);
  const baseEl = $(`#base-${id}`);
  const acctEl = $(`#acct-${id}`);
  const payload = {};
  if (keyEl && keyEl.value.trim()) payload.key = keyEl.value.trim();
  if (baseEl) payload.baseUrl = baseEl.value.trim();
  if (acctEl) payload.accountId = acctEl.value.trim();

  if (!Object.keys(payload).length) {
    toast('先填写 Key 再保存');
    return;
  }
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    await api(`/api/provider/${id}`, payload);
    toast('已加密保存');
    expanded.delete(id);
    await refresh();
  } catch (e) {
    toast(`保存失败：${e.message}`);
    btn.disabled = false;
    btn.textContent = '保存';
  }
}

/* 事件委托 */
document.addEventListener('click', async (e) => {
  const actEl = e.target.closest('[data-act]');
  if (actEl) {
    const card = actEl.closest('.card');
    const id = card?.dataset.id;
    const act = actEl.dataset.act;

    if (act === 'copy') {
      e.stopPropagation();
      actEl.textContent = '已复制 ✓';
      actEl.classList.add('done');
      setTimeout(() => { actEl.textContent = '复制'; actEl.classList.remove('done'); }, 1300);
      return copy(actEl.dataset.url);
    }

    if (act === 'toggle') {
      e.stopPropagation();
      expanded.has(id) ? expanded.delete(id) : expanded.add(id);
      return renderGrid({ animate: 'detail' });
    }
    if (act === 'getkey') { e.stopPropagation(); return openExternal(card.dataset.keyUrl); }
    if (act === 'docs') { e.stopPropagation(); return openExternal(state.providers.find((p) => p.id === id)?.docsUrl); }
    if (act === 'probe') { e.stopPropagation(); return probeOne(id, actEl); }
    if (act === 'oc-start') { e.stopPropagation(); return ocStart(actEl); }
    if (act === 'oc-install') { e.stopPropagation(); return ocInstall(actEl); }
    if (act === 'oc-stop') { e.stopPropagation(); return ocStop(actEl); }
    if (act === 'save') { e.stopPropagation(); return saveProvider(card, actEl); }
    if (act === 'clearkey') {
      e.stopPropagation();
      await api(`/api/provider/${id}`, { key: '' });
      toast('已清除 Key');
      await refresh();
      return;
    }
    return;
  }

  const card = e.target.closest('.card');
  if (card && !e.target.closest('.detail') && !e.target.closest('input')) {
    openExternal(card.dataset.keyUrl);
  }
});

$('#probeAll').addEventListener('click', probeAll);

$('#toggleLogs').addEventListener('click', () => {
  $('#logPanel').classList.toggle('hidden');
  renderLogs();
});

$('#logRefresh').addEventListener('click', () => refresh());

$('#filters').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  if (filter === btn.dataset.f) return;
  filter = btn.dataset.f;
  $$('#filters .chip').forEach((c) => c.classList.toggle('active', c === btn));
  renderGrid({ animate: 'swap' });
});

for (const [id, key] of [['#setFallback', 'autoFallback'], ['#setVerified', 'onlyVerified'], ['#setProbeOnStart', 'probeOnStart']]) {
  $(id).addEventListener('change', async (e) => {
    try {
      await api('/api/settings', { [key]: e.target.checked });
      state.settings[key] = e.target.checked;
      toast('策略已更新');
    } catch (err) { toast(`更新失败：${err.message}`); }
  });
}

$('#setCooldown').addEventListener('change', async (e) => {
  const v = Math.max(10, Math.min(3600, Number(e.target.value) || 60));
  e.target.value = v;
  await api('/api/settings', { cooldownSec: v }).catch((err) => toast(err.message));
  state.settings.cooldownSec = v;
});

$('#pgRun').addEventListener('click', async () => {
  const btn = $('#pgRun');
  const out = $('#pgOut');
  const panel = btn.closest('.panel');
  btn.disabled = true;
  btn.textContent = '请求中…';
  out.classList.remove('fresh');
  out.classList.add('busy');
  out.textContent = '正在通过网关请求…';
  panel?.classList.add('running');
  try {
    const r = await api('/api/playground', {
      model: $('#pgModel').value,
      prompt: $('#pgPrompt').value.trim() || '你好',
      max_tokens: 512
    });
    if (r.ok) {
      out.textContent = `${r.text}\n\n— 实际路由：${r.provider} / ${r.model}\n— 尝试链：${(r.attempts || []).map((a) => `${a.provider}${a.ok ? '✓' : '✗(' + (a.kind || '') + ')'}`).join(' → ')}\n— 用量：${JSON.stringify(r.usage || {})}`;
    } else {
      out.textContent = `请求失败：${r.error}\n\n尝试链：${(r.attempts || []).map((a) => `${a.provider}:${a.model} ${a.ok ? '✓' : '✗ ' + (a.kind || '') + ' ' + (a.message || '')}`).join('\n')}`;
    }
  } catch (e) {
    out.textContent = `请求失败：${e.message}`;
  }
  out.classList.remove('busy');
  out.classList.add('fresh');
  panel?.classList.remove('running');
  btn.disabled = false;
  btn.textContent = '发送';
  refresh();
});

/* ------------------------------ 光标聚光 + 悬停 ------------------------------ */
/* 为什么不用 CSS :hover：
   卡片悬停会抬起 3px，指针如果正好在底边内侧 3px 内，抬起后指针就掉出命中区，
   :hover 取消 → 卡片落回 → 又命中，于是无限抖动（实测 enter/leave 反复翻转）。
   所以这里用「未位移的布局矩形」判断命中，自己写 .hover 类，命中区恒定不变。
   聚光亮度也在 JS 里逐帧缓动，不依赖 CSS transition（否则每帧改值会让过渡反复重启）。 */
let glowRaf = 0;
let glowEvt = null;
const gridEl = $('#grid');
const urlsEl = $('#urls');
const glowNow = new WeakMap();   // 卡片 → 当前亮度（用于缓动）
const HOVER_PAD = 4;             // 命中区外扩，容忍抬起位移

function layoutBox(el, host) {
  // 用 offsetLeft/offsetTop 拿未位移的布局矩形，避免 transform 干扰
  const h = host.getBoundingClientRect();
  return {
    left: h.left + el.offsetLeft,
    top: h.top + el.offsetTop,
    right: h.left + el.offsetLeft + el.offsetWidth,
    bottom: h.top + el.offsetTop + el.offsetHeight
  };
}

function applyGlow() {
  glowRaf = 0;
  const e = glowEvt;
  let moving = false;

  for (const c of $$('.card', gridEl)) {
    const b = layoutBox(c, gridEl);
    let target = 0;
    let mx = b.right - b.left;
    let my = 0;
    if (e) {
      mx = e.clientX - b.left;
      my = e.clientY - b.top;
      const dx = Math.max(b.left - e.clientX, 0, e.clientX - b.right);
      const dy = Math.max(b.top - e.clientY, 0, e.clientY - b.bottom);
      target = Math.max(0, 1 - Math.hypot(dx, dy) / 230);
    }

    // 逐帧缓动：亮度向目标靠拢，差值很小就吸附，避免长时间亚像素抖动
    const cur = glowNow.get(c) ?? 0;
    let next = cur + (target - cur) * 0.22;
    if (Math.abs(target - next) < 0.004) next = target;
    else moving = true;
    glowNow.set(c, next);

    const g = next.toFixed(3);
    if (c.style.getPropertyValue('--glow') !== g) c.style.setProperty('--glow', g);
    if (next > 0) {
      const sx = `${Math.round(mx)}px`;
      const sy = `${Math.round(my)}px`;
      if (c.style.getPropertyValue('--mx') !== sx) c.style.setProperty('--mx', sx);
      if (c.style.getPropertyValue('--my') !== sy) c.style.setProperty('--my', sy);
    }

    // 命中判断基于布局矩形（不含位移），因此抬起后不会掉出
    const inside = e
      && e.clientX >= b.left - HOVER_PAD && e.clientX <= b.right + HOVER_PAD
      && e.clientY >= b.top - HOVER_PAD && e.clientY <= b.bottom + HOVER_PAD;
    if (inside !== c.classList.contains('hover')) c.classList.toggle('hover', inside);
  }

  for (const u of $$('.url-card', urlsEl)) {
    const b = layoutBox(u, urlsEl);
    const inside = e
      && e.clientX >= b.left - HOVER_PAD && e.clientX <= b.right + HOVER_PAD
      && e.clientY >= b.top - HOVER_PAD && e.clientY <= b.bottom + HOVER_PAD;
    if (inside !== u.classList.contains('hover')) u.classList.toggle('hover', inside);
  }

  if (moving) glowRaf = requestAnimationFrame(applyGlow);
}

function scheduleGlow() {
  if (!glowRaf) glowRaf = requestAnimationFrame(applyGlow);
}

function clearGlow() {
  glowEvt = null;
  scheduleGlow();   // 目标归零，由缓动淡出，而不是瞬间熄灭
}

gridEl.addEventListener('mousemove', (e) => { glowEvt = e; scheduleGlow(); });
gridEl.addEventListener('mouseleave', clearGlow);
urlsEl.addEventListener('mousemove', (e) => { glowEvt = e; scheduleGlow(); });
urlsEl.addEventListener('mouseleave', clearGlow);
// 页面滚动 / 窗口缩放后布局变了，重新算一次
addEventListener('scroll', scheduleGlow, { passive: true });
addEventListener('resize', scheduleGlow);

/* 启动 */
(async function init() {
  // 支持 #expand=groq 直接展开某个供应商，方便分享定位
  const m = /^#expand=(.+)$/.exec(location.hash);
  if (m) expanded.add(m[1]);
  await refresh({ silent: false });
  // 入场动画播完就摘掉 boot，之后的刷新不再重播
  setTimeout(() => document.documentElement.classList.remove('boot'), 1800);
  setInterval(() => {
    if (document.hidden) return;
    if (probing) return;
    if (keepFocus()) return;
    refresh();
  }, 5000);
  window.modelportDesktop?.onRefresh?.(() => refresh({ silent: false }));
})();
