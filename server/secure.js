'use strict';
/**
 * 密钥落盘加密：AES-256-GCM。
 * 主密钥存于数据目录 master.key（权限 0600）；Electron 下会再用 safeStorage 包一层。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function loadMasterKey(dataDir, safeStorage) {
  ensureDir(dataDir);
  const keyFile = path.join(dataDir, 'master.key');

  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    if (raw.startsWith('ss:')) {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
        throw new Error('主密钥由系统钥匙串保护，但当前环境无法解密 safeStorage');
      }
      const b64 = safeStorage.decryptString(Buffer.from(raw.slice(3), 'base64'));
      return Buffer.from(b64, 'base64');
    }
    return Buffer.from(raw, 'base64');
  }

  const key = crypto.randomBytes(32);
  let stored = key.toString('base64');
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    stored = 'ss:' + safeStorage.encryptString(stored).toString('base64');
  }
  fs.writeFileSync(keyFile, stored, { mode: 0o600 });
  return key;
}

function encrypt(plain, key) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

function decrypt(payload, key) {
  if (!payload) return '';
  try {
    const [v, iv, tag, ct] = payload.split('.');
    if (v !== 'v1') return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 10) return key.slice(0, 2) + '••••';
  return key.slice(0, 6) + '••••' + key.slice(-4);
}

module.exports = { loadMasterKey, encrypt, decrypt, maskKey };
