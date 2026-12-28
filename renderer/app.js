'use strict';

const boot = window.__MP__ || { token: '', port: 0, version: '' };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let state = null;
let filter = 'all';
let probing = false;
const expanded = new Set();

/* ------------------------------ 基础工具 ------------------------------ */
async function api(path, body, method) {
  const opt = {
    method: method || (body === undefined ? 'GET' : 'POST'),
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
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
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

/* ------------------------------ 视图切换 ------------------------------ */
const VIEW_META = {
  dashboard: { title: '仪表盘', hint: '实时可用度 · 供应商矩阵 · 协议通道' },
  models: { title: '模型卡片', hint: '点卡片直达该平台的 Key 页 · 绿色=实测可用 · 灰色=未配置或检测失败' },
  api: { title: '统一 API', hint: '三套协议同一个端口 · 模型名用 fremix/auto 自动降级 · 可生成访问 Key' },
  routing: { title: '路由策略', hint: '额度耗尽自动换模型、冷却阶梯与尝试预算' },
  playground: { title: '试跑', hint: '用一句话验证自动路由与降级' },
  logs: { title: '运行日志', hint: '网关启动、供应商检测与路由切换记录' }
};
let currentView = 'dashboard';

function viewFromHash() {
  const m = /^#\/([a-z]+)/.exec(location.hash);
  return m && VIEW_META[m[1]] ? m[1] : null;
}

function setView(name, { silent = false } = {}) {
  if (!VIEW_META[name]) name = 'dashboard';
  if (name === currentView && !silent) return;
  currentView = name;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === name));
  // 横向菜单（窄屏）下选中项可能滚出视野，滚回最近位置
  $('.nav-item.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('#viewTitle').textContent = VIEW_META[name].title;
  $('#viewHint').textContent = VIEW_META[name].hint;
  const content = $('#content');
  if (content) content.scrollTop = 0;
  if (name === 'logs') renderLogs(true);
  snapNavPill();
  if (!silent) {
    const next = name === 'dashboard' ? location.pathname + location.search : `#/${name}`;
    if (location.hash !== `#/${name}`) history.replaceState(null, '', next);
  }
  clearGlow();
}

/* ------------------------------ 主题切换 ------------------------------ */
function applyTheme(t) {
  if (t !== 'light' && t !== 'dark') t = 'dark';
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('fremix-theme', t); } catch { /* noop */ }
  $$('.theme-seg [data-theme-pick]').forEach((b) => b.classList.toggle('active', b.dataset.themePick === t));
}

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

/* ------------------------------ 访问密钥 ------------------------------ */
let keySig = '';
let newKey = null;          // 刚生成的 Key：{ id, key }，列表里只展示掩码，完整的只展示这一次
let confirmDeleteId = null;
let confirmDeleteTimer = null;

function fmtKeyTime(k) {
  const created = k.createdAt
    ? new Date(k.createdAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
    : '';
  const used = k.lastUsedAt
    ? `最近使用 ${new Date(k.lastUsedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`
    : '尚未使用';
  return `创建 ${created} · ${used}`;
}

function renderKeys() {
  const keys = (state && state.keys) || [];
  const sig = JSON.stringify([
    keys.map((k) => [k.id, k.name, k.mask, k.enabled, k.lastUsedAt ? Math.round(k.lastUsedAt / 60000) : 0]),
    newKey && newKey.id,
    confirmDeleteId
  ]);
  if (sig === keySig) return;
  keySig = sig;

  $('#newKey').innerHTML = newKey ? `
    <div class="key-new">
      <span class="key-new-label">已生成，复制后保存到客户端</span>
      <code>${esc(newKey.key)}</code>
      <button class="btn small primary" data-kact="copy-new">复制</button>
      <button class="btn small ghost" data-kact="close-new">关闭</button>
    </div>` : '';

  const list = $('#keyList');
  if (!keys.length) {
    list.innerHTML = '<div class="key-empty">还没有生成访问密钥。生成一个后，在客户端请求头里带上它（打开上面的开关后才会强制校验）。</div>';
    return;
  }
  list.innerHTML = keys.map((k) => `
    <div class="key-row ${k.enabled ? '' : 'off'}" data-key-id="${esc(k.id)}">
      <div class="key-main">
        <div class="key-name">${esc(k.name)}${k.enabled ? '' : '<span class="key-tag off">已停用</span>'}</div>
        <div class="key-mask">${esc(k.mask)}</div>
        <div class="key-time">${esc(fmtKeyTime(k))}</div>
      </div>
      <div class="key-actions">
        <button class="btn small" data-kact="copy">复制</button>
        <button class="btn small ghost" data-kact="toggle">${k.enabled ? '停用' : '启用'}</button>
        <button class="btn small ghost${confirmDeleteId === k.id ? ' danger' : ''}" data-kact="del">${confirmDeleteId === k.id ? '再点确认' : '删除'}</button>
      </div>
    </div>`).join('');
}

async function createKey() {
  const btn = $('#keyCreate');
  const name = $('#keyName').value.trim();
  btn.disabled = true;
  btn.textContent = '生成中…';
  try {
    const r = await api('/api/keys', { name });
    newKey = { id: r.item.id, key: r.key };
    confirmDeleteId = null;
    $('#keyName').value = '';
    await refresh();
    toast('已生成访问密钥，记得复制保存');
  } catch (e) {
    toast(`生成失败：${e.message}`);
  }
  btn.disabled = false;
  btn.textContent = '生成 Key';
}

async function handleKeyAction(el) {
  const act = el.dataset.kact;
  if (act === 'close-new') { newKey = null; renderKeys(); return; }
  if (act === 'copy-new') { el.textContent = '已复制 ✓'; return copy(newKey?.key || '', '已复制 Key'); }

  const id = el.closest('.key-row')?.dataset.keyId;
  const k = ((state && state.keys) || []).find((x) => x.id === id);
  if (!id) return;

  if (act === 'copy') {
    try {
      const r = await api(`/api/keys/${id}/reveal`, {});
      el.textContent = '已复制 ✓';
      el.classList.add('done');
      setTimeout(() => { el.textContent = '复制'; el.classList.remove('done'); }, 1300);
      return copy(r.key, '已复制 Key');
    } catch (err) {
      return toast(`读取失败：${err.message}`);
    }
  }
  if (act === 'toggle') {
    try {
      await api(`/api/keys/${id}`, { enabled: !(k && k.enabled) });
      confirmDeleteId = null;
      await refresh();
    } catch (err) { toast(`更新失败：${err.message}`); }
    return;
  }
  if (act === 'del') {
    if (confirmDeleteId !== id) {
      confirmDeleteId = id;
      clearTimeout(confirmDeleteTimer);
      confirmDeleteTimer = setTimeout(() => { confirmDeleteId = null; renderKeys(); }, 4000);
      renderKeys();
      return;
    }
    clearTimeout(confirmDeleteTimer);
    confirmDeleteId = null;
    try {
      await api(`/api/keys/${id}`, undefined, 'DELETE');
      if (newKey && newKey.id === id) newKey = null;
      toast('已删除访问密钥');
      await refresh();
    } catch (err) { toast(`删除失败：${err.message}`); }
  }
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
    : b.mode === 'managed' ? 'Fremix 内置托管'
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
    ${b.error && b.error !== 'NO_RUNTIME' ? `<div class="tip danger">${esc(String(b.error).slice(0, 160))}</div>` : ''}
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
  // 内置桥：只有真的缺运行时才算警告，其余是免 Key 的说明文字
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
      <div class="tip">接入模型名：<b>opencode/&lt;模型 ID&gt;</b>，或统一用 <b>fremix/auto</b> 交给路由器。</div>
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
    <div class="tip">接入模型名：<b>${p.id}/&lt;模型 ID&gt;</b>，或统一用 <b>fremix/auto</b> 交给路由器。${p.limits?.rpm ? `限速参考：${p.limits.rpm} RPM${p.limits.rpd ? ` / ${p.limits.rpd} RPD` : ''}` : ''}</div>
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

/* ------------------------------ 仪表盘数据可视化 ------------------------------ */
const reduceMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
const GAUGE_C = 2 * Math.PI * 88;   // svg 圆环 r=88 的周长

/** 数字滚动到位（首次直接写入；变化时 600ms 缓动） */
const numNow = new WeakMap();
function setNum(el, value, dur = 620) {
  if (!el) return;
  const prev = numNow.get(el);
  if (prev === value) return;
  numNow.set(el, value);
  if (prev === undefined || reduceMotion) { el.textContent = String(value); return; }
  const from = Number(el.textContent) || 0;
  const t0 = performance.now();
  cancelAnimationFrame(el.__numRaf || 0);
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = String(Math.round(from + (value - from) * e));
    if (k < 1) el.__numRaf = requestAnimationFrame(step);
  };
  el.__numRaf = requestAnimationFrame(step);
}

/* 核心指标磁贴 + 环形可用度 + 顶部小指标：内容不变就不动 DOM */
let statSig = '';
function renderStats() {
  const ps = state.providers;
  const total = ps.length;
  const ready = ps.filter((p) => p.status === 'ok').length;
  const configured = ps.filter((p) => p.hasKey || p.keyOptional).length;
  const nokey = total - configured;
  const models = ps.reduce((n, p) => n + (p.models?.length || 0), 0);
  const readyModels = ps.filter((p) => p.status === 'ok').reduce((n, p) => n + (p.models?.length || 0), 0);
  const ratio = total ? ready / total : 0;
  const sig = [ready, total, configured, nokey, models, readyModels].join('|');
  if (sig !== statSig) {
    statSig = sig;
    const set = (k, v) => setNum($(`[data-stat="${k}"]`), v);
    set('ready', ready);
    set('configured', configured);
    set('nokey', nokey);
    set('models', models);
    const sub = $('#statReadySub');
    if (sub) sub.textContent = `共 ${total} 家`;
    const bars = $$('#stats .stat-bar u');
    const widths = [
      total ? ready / total * 100 : 0,
      total ? configured / total * 100 : 0,
      total ? nokey / total * 100 : 0,
      models ? readyModels / models * 100 : 0
    ];
    bars.forEach((u, i) => u.style.setProperty('--w', `${Math.round(widths[i] || 0)}%`));
  }
  // 环形可用度
  const arc = $('#gaugeArc');
  if (arc) arc.style.strokeDashoffset = String(GAUGE_C * (1 - ratio));
  setNum($('#gaugePct'), Math.round(ratio * 100));
  const gsub = $('#gaugeSub');
  if (gsub) gsub.textContent = `${ready} / ${total} 家在线`;
  const hp = $('#heroPort');
  if (hp) hp.textContent = state.port ? `:${state.port}` : '--';
  const hm = $('#heroModels');
  if (hm) setNum(hm, models);
}

/* 供应商矩阵 */
function providerCellClass(p) {
  if (p.status === 'ok') return 'ok';
  if (p.status === 'error' && p.hasKey) return 'red';
  if (p.hasKey || p.keyOptional) return 'blue';
  return 'gray';
}
let matrixSig = '';
function renderMatrix() {
  const ps = state.providers;
  const sig = ps.map((p) => `${p.id}:${providerCellClass(p)}:${p.name}`).join('|');
  if (sig === matrixSig) return;
  matrixSig = sig;
  const grid = $('#pmGrid');
  if (!grid) return;
  grid.innerHTML = ps.map((p, i) => `
    <span class="pm-cell ${providerCellClass(p)}" style="--i:${Math.min(i, 24)}" title="${esc(p.name)} · ${esc(p.vendor || '')}">
      <i></i><span>${esc(p.name)}</span>
    </span>`).join('');
}

/* 状态分布条 */
let distSig = '';
function renderDist() {
  const ps = state.providers;
  const total = ps.length;
  let ok = 0, error = 0, keyed = 0, nokey = 0;
  for (const p of ps) {
    const cfg = p.hasKey || p.keyOptional;
    if (p.status === 'ok') ok++;
    else if (p.status === 'error' && cfg) error++;
    else if (cfg) keyed++;
    else nokey++;
  }
  const sig = [total, ok, error, keyed, nokey].join('|');
  if (sig === distSig) return;
  distSig = sig;
  const totalEl = $('#distTotal');
  if (totalEl) totalEl.textContent = `${total} 家`;
  const seg = (name, n) => {
    const el = $(`#distBar [data-seg="${name}"]`);
    if (el) el.style.setProperty('--w', `${total ? (n / total * 100).toFixed(2) : 0}%`);
  };
  seg('ok', ok); seg('keyed', keyed); seg('error', error); seg('nokey', nokey);
  const rows = $('#distRows');
  if (!rows) return;
  const pct = (n) => (total ? Math.round(n / total * 100) : 0);
  rows.innerHTML = [
    ['ok', '可用', ok],
    ['keyed', '已配待检测', keyed],
    ['error', '检测异常', error],
    ['nokey', '待配置', nokey]
  ].map(([cls, label, n]) => `<div class="dist-row"><i class="${cls}"></i><span>${label}</span><small>${pct(n)}%</small><b>${n}</b></div>`).join('');
}

/* 协议通道 */
let protoSig = '';
function renderProto() {
  const u = state.urls || {};
  const items = [
    ['openai', 'OpenAI', u.openai],
    ['anthropic', 'Anthropic', u.anthropic],
    ['gemini', 'Gemini', u.gemini]
  ];
  const sig = items.map((x) => x[2]).join('|') + '|' + state.port;
  if (sig === protoSig) return;
  protoSig = sig;
  const portEl = $('#protoPort');
  if (portEl) portEl.textContent = `:${state.port}`;
  const rows = $('#protoRows');
  if (!rows) return;
  rows.innerHTML = items.map(([cls, name, url]) => `
    <div class="proto-row">
      <span class="badge ${cls}">${name}</span>
      <code title="${esc(url || '')}">${esc(url || '—')}</code>
      <span class="signal" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
      <span class="proto-state">就绪</span>
    </div>`).join('');
}

function renderDashboard() {
  renderStats();
  renderMatrix();
  renderDist();
  renderProto();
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
/* 侧栏「N 个可用」：数字滚动到位，比直接跳变更容易注意到 */
let readyShown = null;
function renderPill(ready) {
  const pill = $('#runPill');
  const em = pill.querySelector('em');
  pill.classList.add('on');
  pill.title = `网关运行中：http://127.0.0.1:${state.port}`;
  const sub = `127.0.0.1:${state.port}${state.version ? ` · v${state.version}` : ''}`;
  const subEl = $('#runSub');
  if (subEl.textContent !== sub) subEl.textContent = sub;

  const nav = $('#navReady');
  if (nav.textContent !== String(ready)) {
    nav.textContent = String(ready);
    nav.classList.toggle('zero', !ready);
  }

  const label = (n) => `运行中 · ${n} 个可用`;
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
  renderDashboard();
  renderUrls();
  renderGrid();
  renderSettings();
  renderKeys();
  renderPlaygroundModels();
  if (currentView === 'logs') renderLogs();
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
    ['自动路由（推荐）', ['<option value="fremix/auto">fremix/auto（自动降级）</option>',
      '<option value="fremix/fast">fremix/fast（低延迟优先）</option>',
      '<option value="fremix/smart">fremix/smart（推理更强）</option>'].join('')],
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
  sel.value = stillThere ? prev : 'fremix/auto';
}

function renderSettings() {
  const s = state.settings;
  $('#setFallback').checked = Boolean(s.autoFallback);
  $('#setVerified').checked = Boolean(s.onlyVerified);
  $('#setProbeOnStart').checked = Boolean(s.probeOnStart);
  $('#setRequireKey').checked = Boolean(s.requireKey);
  if (document.activeElement !== $('#setCooldown')) $('#setCooldown').value = s.cooldownSec;
  if (document.activeElement !== $('#setMaxAttempts')) $('#setMaxAttempts').value = s.maxAttempts || 0;
  if (document.activeElement !== $('#setBudgetMs')) $('#setBudgetMs').value = s.budgetMs || 0;
}

/* 日志：只在内容变化时重写，新追加的行滑入 */
let logSig = '';
function renderLogs(force = false) {
  if (currentView !== 'logs') return;
  const logs = (state && state.logs) || [];
  const last = logs[logs.length - 1];
  const sig = `${logs.length}:${last ? last.t : 0}:${last ? last.line : ''}`;
  if (!force && sig === logSig) return;
  const prevLen = logSig && !force ? Number(logSig.split(':')[0]) : logs.length;
  logSig = sig;
  const el = $('#logs');
  el.innerHTML = logs.map((l, i) => {
    const t = new Date(l.t).toLocaleTimeString('zh-CN', { hour12: false });
    return `<div class="${esc(l.level)}${i >= prevLen ? ' new' : ''}"><span class="time">${t}</span>${esc(l.line)}</div>`;
  }).join('') || '<div class="time">暂无日志</div>';
  el.scrollTop = el.scrollHeight;
}

/* ------------------------------- 交互 ------------------------------- */
function keepFocus() {
  const active = document.activeElement;
  return Boolean(active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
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
    toast(r.ok ? `可用：${id} · ${r.result.latency}ms` : `不可用：${id} · ${r.result.message?.slice(0, 80) || ''}`);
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
  const themeBtn = e.target.closest('[data-theme-pick]');
  if (themeBtn) return applyTheme(themeBtn.dataset.themePick);

  const navBtn = e.target.closest('.nav-item[data-view]');
  if (navBtn) return setView(navBtn.dataset.view);

  const kactEl = e.target.closest('[data-kact]');
  if (kactEl) { e.stopPropagation(); return handleKeyAction(kactEl); }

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

$('#setRequireKey').addEventListener('change', async (e) => {
  const on = e.target.checked;
  try {
    await api('/api/settings', { requireKey: on });
    state.settings.requireKey = on;
    if (state.auth) state.auth.requireKey = on;
    toast(on ? '已开启：请求必须携带访问 Key' : '已关闭：本机可直接调用');
  } catch (err) {
    e.target.checked = !on;
    toast(`更新失败：${err.message}`);
  }
});

$('#setCooldown').addEventListener('change', async (e) => {
  const v = Math.max(10, Math.min(3600, Number(e.target.value) || 60));
  e.target.value = v;
  await api('/api/settings', { cooldownSec: v }).catch((err) => toast(err.message));
  state.settings.cooldownSec = v;
});

$('#setMaxAttempts').addEventListener('change', async (e) => {
  const v = Math.max(0, Math.min(64, Math.round(Number(e.target.value) || 0)));
  e.target.value = v;
  await api('/api/settings', { maxAttempts: v }).catch((err) => toast(err.message));
  state.settings.maxAttempts = v;
  toast(v ? `最多尝试 ${v} 个候选` : '尝试次数恢复默认（12）');
});

$('#setBudgetMs').addEventListener('change', async (e) => {
  const v = Math.max(0, Math.min(300000, Math.round(Number(e.target.value) || 0)));
  e.target.value = v;
  await api('/api/settings', { budgetMs: v }).catch((err) => toast(err.message));
  state.settings.budgetMs = v;
  toast(v ? `单次时间预算 ${Math.round(v / 1000)} 秒` : '时间预算恢复默认（45 秒）');
});

$('#keyCreate').addEventListener('click', createKey);
$('#keyName').addEventListener('keydown', (e) => { if (e.key === 'Enter') createKey(); });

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
const contentEl = $('#content');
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
// 内容滚动 / 窗口缩放后布局变了，重新算一次
contentEl.addEventListener('scroll', scheduleGlow, { passive: true });
addEventListener('resize', scheduleGlow);

/* ------------------------------ 侧栏磁吸菜单 ------------------------------ */
/* 选中滑块：弹簧式跟随当前项，指针靠近时被「吸」过去，切换时带一点回弹；
   每个菜单项也朝指针方向轻微吸附最多 5px。offsetLeft/Top 取布局坐标，不受 transform 影响。 */
const navEl = $('#nav');
const navPill = $('#navPill');
const navItems = $$('.nav-item', navEl);
let navPointer = null;
let pillCur = null;
let pillVel = { x: 0, y: 0, w: 0, h: 0 };
let pillRaf = 0;
const magState = new WeakMap();
let magRaf = 0;

function navActiveItem() {
  return navEl.querySelector('.nav-item.active') || navItems[0];
}

function pillBase() {
  const a = navActiveItem();
  if (!a) return null;
  return { x: a.offsetLeft, y: a.offsetTop, w: a.offsetWidth, h: a.offsetHeight };
}

function pillTarget() {
  const base = pillBase();
  if (!base) return null;
  if (!navPointer || reduceMotion) return base;
  const dx = navPointer.x - (base.x + base.w / 2);
  const dy = navPointer.y - (base.y + base.h / 2);
  const dist = Math.hypot(dx, dy);
  const pull = Math.max(0, 1 - dist / 260) * 0.42;
  // 磁吸偏移上限 14 / 16px：指针悬在相邻菜单上时滑块会先被吸过去一半
  return {
    x: base.x + Math.max(-14, Math.min(14, dx * pull * 0.55)),
    y: base.y + Math.max(-16, Math.min(16, dy * pull)),
    w: base.w,
    h: base.h
  };
}

function applyPill() {
  if (!pillCur || !navPill) return;
  navPill.style.width = `${pillCur.w}px`;
  navPill.style.height = `${pillCur.h}px`;
  navPill.style.transform = `translate3d(${pillCur.x.toFixed(2)}px, ${pillCur.y.toFixed(2)}px, 0)`;
}

function stepPill() {
  const t = pillTarget();
  if (!t) { pillRaf = 0; return; }
  if (!pillCur || reduceMotion) {
    pillCur = { ...t };
    applyPill();
    pillRaf = 0;
    return;
  }
  // 弹簧积分：快速吸过去 + 轻微回弹（阻尼比约 0.63）
  const K = 0.2, D = 0.58;
  let moving = false;
  for (const k of ['x', 'y', 'w', 'h']) {
    pillVel[k] = (pillVel[k] + (t[k] - pillCur[k]) * K) * D;
    pillCur[k] += pillVel[k];
    if (Math.abs(pillVel[k]) > 0.03 || Math.abs(t[k] - pillCur[k]) > 0.15) moving = true;
  }
  if (!moving) { pillCur = { ...t }; pillVel = { x: 0, y: 0, w: 0, h: 0 }; }
  applyPill();
  pillRaf = moving ? requestAnimationFrame(stepPill) : 0;
}

function kickPill() {
  if (!pillRaf) pillRaf = requestAnimationFrame(stepPill);
}

/** 切换视图后让滑块弹向新的选中项（中途再次切换会从当前位置继续弹） */
function snapNavPill() {
  if (!navPill) return;
  if (!pillCur) { pillCur = pillBase(); applyPill(); }
  kickPill();
}

function stepMagnet() {
  let moving = false;
  for (const it of navItems) {
    const st = magState.get(it) || { x: 0, y: 0, tx: 0, ty: 0 };
    magState.set(it, st);
    st.x += (st.tx - st.x) * 0.22;
    st.y += (st.ty - st.y) * 0.22;
    if (Math.abs(st.tx - st.x) < 0.04) st.x = st.tx;
    if (Math.abs(st.ty - st.y) < 0.04) st.y = st.ty;
    if (st.x !== st.tx || st.y !== st.ty) moving = true;
    const tr = (st.x === 0 && st.y === 0) ? '' : `translate3d(${st.x.toFixed(2)}px, ${st.y.toFixed(2)}px, 0)`;
    if (it.style.transform !== tr) it.style.transform = tr;
  }
  magRaf = moving ? requestAnimationFrame(stepMagnet) : 0;
}
function kickMagnet() { if (!magRaf) magRaf = requestAnimationFrame(stepMagnet); }

function aimMagnet() {
  if (!navPointer) return;
  for (const it of navItems) {
    const cx = it.offsetLeft + it.offsetWidth / 2;
    const cy = it.offsetTop + it.offsetHeight / 2;
    const dx = navPointer.x - cx;
    const dy = navPointer.y - cy;
    const dist = Math.hypot(dx, dy);
    const pull = Math.max(0, 1 - dist / 150);
    const st = magState.get(it) || { x: 0, y: 0, tx: 0, ty: 0 };
    st.tx = Math.max(-5, Math.min(5, dx * 0.14 * pull));
    st.ty = Math.max(-4, Math.min(4, dy * 0.16 * pull));
    magState.set(it, st);
  }
  kickMagnet();
}

function initNavMagnet() {
  if (!navEl || !navPill) return;
  pillCur = pillBase();
  applyPill();
  if (reduceMotion) return;
  navEl.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const r = navEl.getBoundingClientRect();
    navPointer = {
      x: e.clientX - r.left + navEl.scrollLeft,
      y: e.clientY - r.top + navEl.scrollTop
    };
    aimMagnet();
    kickPill();
  });
  navEl.addEventListener('pointerleave', () => {
    navPointer = null;
    for (const it of navItems) {
      const st = magState.get(it) || { x: 0, y: 0, tx: 0, ty: 0 };
      st.tx = 0; st.ty = 0;
      magState.set(it, st);
    }
    kickMagnet();
    kickPill();
  });
  addEventListener('resize', () => { kickPill(); kickMagnet(); });
  // 字体 / 布局稳定后再校准一次
  requestAnimationFrame(() => { if (!navPointer) { pillCur = pillBase(); applyPill(); } });
}

/* 启动 */
(async function init() {
  applyTheme(document.documentElement.dataset.theme);
  initNavMagnet();
  // 支持 #expand=groq 直接展开某个供应商，方便分享定位
  const m = /^#expand=(.+)$/.exec(location.hash);
  if (m) expanded.add(m[1]);
  const hv = viewFromHash();
  if (hv) setView(hv, { silent: true });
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
