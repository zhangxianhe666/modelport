'use strict';
/**
 * OpenCode 运行时托管。
 *
 * 目标：用户不需要自己装 opencode。优先复用机器上已有的（系统 PATH、~/.opencode、
 * OC Ferry 自带的那份），找不到才从 npm 拉对应平台的二进制包，解包到数据目录。
 *
 * 统一放在 <dataDir>/runtime/opencode，只动这一处，不碰用户已有的安装。
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');

const BIN_NAME = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
const REGISTRY = 'https://registry.npmjs.org';

/** 平台包名：opencode-darwin-arm64 / opencode-linux-x64-musl / opencode-windows-x64 … */
function platformPackage() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'darwin') return `opencode-darwin-${arch}`;
  if (process.platform === 'win32') return `opencode-windows-${arch}`;
  const musl = process.report?.getReport?.().header?.glibcVersionRuntime ? false : true;
  return `opencode-linux-${arch}${musl ? '-musl' : ''}`;
}

function isExecutable(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size < 1024 * 1024) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在某个目录下浅层找 opencode 二进制（OC Ferry 的 runtime 目录是嵌套的） */
function scanDir(root, depth = 2) {
  if (depth < 0) return null;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && (e.name === 'opencode' || e.name === 'opencode.exe')) {
      const p = path.join(root, e.name);
      if (isExecutable(p)) return p;
    }
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (['node_modules', '.git'].includes(e.name)) continue;
    const hit = scanDir(path.join(root, e.name), depth - 1);
    if (hit) return hit;
  }
  return null;
}

function which(bin) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const first = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return first && isExecutable(first) ? first : null;
}

/** 候选路径按可信度排序：显式指定 > 自托管 > 用户已装 > OC Ferry > PATH */
function candidates(dataDir) {
  const home = os.homedir();
  const list = [];
  if (process.env.MODELPORT_OPENCODE_BIN) list.push(process.env.MODELPORT_OPENCODE_BIN);
  list.push(path.join(dataDir, 'runtime', BIN_NAME));
  list.push(path.join(home, '.opencode', 'bin', BIN_NAME));
  list.push(path.join(home, '.local', 'bin', BIN_NAME));
  if (process.platform === 'darwin') {
    list.push(path.join(home, 'Library', 'Application Support', 'OC Ferry', 'runtime'));
  } else if (process.platform === 'win32') {
    list.push(path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'OC Ferry', 'runtime'));
  } else {
    list.push(path.join(home, '.config', 'OC Ferry', 'runtime'));
  }
  return list;
}

/** @returns {{path:string, origin:string}|null} */
function findBinary(dataDir) {
  for (const c of candidates(dataDir)) {
    if (!c) continue;
    if (isExecutable(c)) return { path: c, origin: c.startsWith(dataDir) ? 'managed' : 'found' };
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) {
      const hit = scanDir(c, 3);
      if (hit) return { path: hit, origin: 'found' };
    }
  }
  const viaPath = which('opencode');
  if (viaPath) return { path: viaPath, origin: 'path' };
  return null;
}

function version(binPath) {
  try {
    const r = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 15000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r?\n/)[0];
    return r.status === 0 && out ? out.slice(0, 40) : null;
  } catch {
    return null;
  }
}

/* ----------------------------- tar.gz 解包 ----------------------------- */
/**
 * 解包只取 bin/opencode。
 * 先把 gzip 解到临时 tar（顺序写），再按偏移读 header 定位条目，
 * 最后按区间拷贝出二进制 —— 全程流式，不把 170MB 塞进内存。
 */
async function extractBinaryFromTgz(tgzPath, outPath, onProgress) {
  const tarPath = `${outPath}.tar`;
  try {
    await pipeline(
      fs.createReadStream(tgzPath),
      zlib.createGunzip(),
      fs.createWriteStream(tarPath)
    );
    if (onProgress) onProgress({ phase: 'extract' });

    const fd = await fsp.open(tarPath, 'r');
    let offset = 0;
    let found = null;
    try {
      const header = Buffer.alloc(512);
      for (;;) {
        const { bytesRead } = await fd.read(header, 0, 512, offset);
        if (bytesRead < 512) break;
        const nameRaw = header.toString('utf8', 0, 100).replace(/\0.*$/s, '');
        if (!nameRaw) break; // 连续空块 = 结束
        const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/s, '');
        const name = prefix ? `${prefix}/${nameRaw}` : nameRaw;
        const size = parseInt(header.toString('utf8', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8) || 0;
        const type = String.fromCharCode(header[156] || 48);
        const dataStart = offset + 512;
        if (/(^|\/)bin\/opencode(\.exe)?$/.test(name) && (type === '0' || type === '\0' || type === '7') && size > 0) {
          found = { size, start: dataStart };
          break;
        }
        offset = dataStart + Math.ceil(size / 512) * 512;
      }
    } finally {
      await fd.close();
    }

    if (!found) throw new Error('运行时包里没有 bin/opencode');

    await pipeline(
      fs.createReadStream(tarPath, { start: found.start, end: found.start + found.size - 1 }),
      fs.createWriteStream(outPath, { mode: 0o755 })
    );
    try { fs.chmodSync(outPath, 0o755); } catch { /* Windows 上忽略 */ }
    return { bytes: found.size };
  } finally {
    try { await fsp.unlink(tarPath); } catch { /* noop */ }
  }
}

async function download(url, dest, onProgress) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let received = 0;
  let lastTick = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    out.write(Buffer.from(value));
    const now = Date.now();
    if (onProgress && now - lastTick > 250) {
      lastTick = now;
      onProgress({ phase: 'download', received, total });
    }
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  if (onProgress) onProgress({ phase: 'download', received, total: total || received });
  return received;
}

/**
 * 下载并安装运行时。返回 {path, version}。
 * onProgress({phase, received, total, pct})
 */
async function installRuntime(dataDir, { onProgress, version: pinned } = {}) {
  const pkg = platformPackage();
  const infoRes = await fetch(`${REGISTRY}/opencode-ai/latest`);
  if (!infoRes.ok) throw new Error(`查询版本失败 HTTP ${infoRes.status}`);
  const info = await infoRes.json();
  const ver = pinned || info.version;
  if (onProgress) onProgress({ phase: 'meta', version: ver, package: pkg });

  const tarball = `${REGISTRY}/${pkg}/-/${pkg}-${ver}.tgz`;
  const tmpDir = path.join(dataDir, 'runtime');
  await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const tgz = path.join(tmpDir, `.${pkg}-${ver}.tgz`);
  const target = path.join(tmpDir, BIN_NAME);
  const staging = `${target}.tmp`;

  try {
    await download(tarball, tgz, onProgress);
    await extractBinaryFromTgz(tgz, staging, onProgress);
    await fsp.rename(staging, target);
  } finally {
    try { await fsp.unlink(tgz); } catch { /* noop */ }
    try { await fsp.unlink(staging); } catch { /* noop */ }
    try { await fsp.unlink(`${staging}.tar`); } catch { /* noop */ }
  }

  const v = version(target);
  if (!v) throw new Error('运行时解包后无法执行，可能是平台包不匹配');
  if (onProgress) onProgress({ phase: 'ready', version: v, path: target });
  return { path: target, version: v };
}

module.exports = { findBinary, installRuntime, platformPackage, version, extractBinaryFromTgz, BIN_NAME };
