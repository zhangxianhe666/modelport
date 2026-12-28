'use strict';
/** 配置存取：密钥加密落盘，其余明文；写入原子替换 + 备份。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadMasterKey, encrypt, decrypt, maskKey } = require('./secure');

const DEFAULTS = {
  port: 4310,
  providers: {},
  // 面板里生成的访问密钥（网关鉴权用，密文落盘）
  apiKeys: [],
  settings: {
    // 是否要求调用方在请求里携带访问密钥（默认关闭，本机免配置即用）
    requireKey: false,
    // 额度耗尽时自动换下一个模型
    autoFallback: true,
    // 未通过检测的供应商是否也参与路由
    onlyVerified: false,
    // 命中限流后的冷却秒数（0 表示按上游 Retry-After 或默认 60s）
    cooldownSec: 60,
    probeTimeoutSec: 25,
    // 启动后自动检测一遍
    probeOnStart: false,
    // 单次请求最多真实尝试几个候选（0 表示用路由默认值 12）
    maxAttempts: 0,
    // 单次请求的总挂钟预算毫秒（0 表示用路由默认值 45000）
    budgetMs: 0
  }
};

class Store {
  constructor(dataDir, { safeStorage } = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.masterKey = loadMasterKey(dataDir, safeStorage);
    this.data = this._read();
  }

  _read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        ...structuredClone(DEFAULTS),
        ...raw,
        settings: { ...DEFAULTS.settings, ...(raw.settings || {}) },
        providers: raw.providers || {},
        apiKeys: Array.isArray(raw.apiKeys) ? raw.apiKeys : []
      };
    } catch {
      return structuredClone(DEFAULTS);
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    if (fs.existsSync(this.file)) {
      fs.copyFileSync(this.file, this.file + '.bak');
    }
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** 单个供应商的用户配置（含明文 key，仅内存内使用） */
  providerConfig(id) {
    const raw = this.data.providers[id] || {};
    return {
      enabled: raw.enabled !== false,
      key: decrypt(raw.key || '', this.masterKey),
      baseUrl: raw.baseUrl || '',
      accountId: raw.accountId || '',
      order: Number.isFinite(raw.order) ? raw.order : 999
    };
  }

  hasKey(id) {
    return Boolean(this.providerConfig(id).key);
  }

  setProvider(id, patch) {
    const cur = this.data.providers[id] || {};
    const next = { ...cur };
    if ('key' in patch) {
      next.key = patch.key ? encrypt(String(patch.key).trim(), this.masterKey) : '';
    }
    if ('baseUrl' in patch) next.baseUrl = String(patch.baseUrl || '').trim();
    if ('accountId' in patch) next.accountId = String(patch.accountId || '').trim();
    if ('enabled' in patch) next.enabled = Boolean(patch.enabled);
    if ('order' in patch) next.order = Number(patch.order) || 0;
    this.data.providers[id] = next;
    this.save();
    return this.providerConfig(id);
  }

  settings(patch) {
    if (patch && typeof patch === 'object') {
      const allowed = ['autoFallback', 'onlyVerified', 'cooldownSec', 'probeTimeoutSec', 'probeOnStart', 'maxAttempts', 'budgetMs', 'requireKey'];
      for (const k of allowed) {
        if (k in patch) {
          this.data.settings[k] = typeof DEFAULTS.settings[k] === 'boolean'
            ? Boolean(patch[k])
            : Number(patch[k]);
        }
      }
      this.save();
    }
    return this.data.settings;
  }

  /* ------------------------------ 访问密钥 ------------------------------ */
  listKeys() {
    return (this.data.apiKeys || []).map((k) => ({
      id: k.id,
      name: k.name || '',
      mask: maskKey(decrypt(k.key, this.masterKey)),
      enabled: k.enabled !== false,
      createdAt: k.createdAt || 0,
      lastUsedAt: k.lastUsedAt || 0
    }));
  }

  createKey(name) {
    const plain = 'fmx-' + crypto.randomBytes(18).toString('base64url');
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      name: String(name || '').trim().slice(0, 40) || '未命名',
      key: encrypt(plain, this.masterKey),
      enabled: true,
      createdAt: Date.now(),
      lastUsedAt: 0
    };
    this.data.apiKeys = [...(this.data.apiKeys || []), item];
    this.save();
    return { key: plain, item: this.listKeys().find((k) => k.id === item.id) };
  }

  removeKey(id) {
    const list = this.data.apiKeys || [];
    const next = list.filter((k) => k.id !== id);
    if (next.length === list.length) return false;
    this.data.apiKeys = next;
    this.save();
    return true;
  }

  setKeyEnabled(id, enabled) {
    const k = (this.data.apiKeys || []).find((x) => x.id === id);
    if (!k) return null;
    k.enabled = Boolean(enabled);
    this.save();
    return this.listKeys().find((x) => x.id === id);
  }

  revealKey(id) {
    const k = (this.data.apiKeys || []).find((x) => x.id === id);
    return k ? decrypt(k.key, this.masterKey) : '';
  }

  /** 校验调用方携带的 Key，返回命中的启用项；未启用/不存在返回 null */
  matchKey(plain) {
    if (!plain) return null;
    for (const k of this.data.apiKeys || []) {
      if (k.enabled === false) continue;
      if (decrypt(k.key, this.masterKey) === plain) return k;
    }
    return null;
  }

  touchKey(id) {
    const k = (this.data.apiKeys || []).find((x) => x.id === id);
    if (!k) return;
    const now = Date.now();
    // 一分钟内只落盘一次，避免每个请求都写 config.json
    if (!k.lastUsedAt || now - k.lastUsedAt > 60000) {
      k.lastUsedAt = now;
      this.save();
    }
  }

  setPort(port) {
    const p = Number(port);
    if (p > 0 && p < 65536) {
      this.data.port = p;
      this.save();
    }
    return this.data.port;
  }
}

module.exports = { Store, DEFAULTS };
