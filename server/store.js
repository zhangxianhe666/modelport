'use strict';
/** 配置存取：密钥加密落盘，其余明文；写入原子替换 + 备份。 */
const fs = require('fs');
const path = require('path');
const { loadMasterKey, encrypt, decrypt } = require('./secure');

const DEFAULTS = {
  port: 4310,
  providers: {},
  settings: {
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
        providers: raw.providers || {}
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
      const allowed = ['autoFallback', 'onlyVerified', 'cooldownSec', 'probeTimeoutSec', 'probeOnStart', 'maxAttempts', 'budgetMs'];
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
