'use strict';
/** 独立运行入口（不依赖 Electron，便于调试与自托管）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('./server');

// 数据目录：优先新版 ~/.fremix；老用户的 ~/.modelport 仍沿用，避免配置丢失
function pickDataDir() {
  if (process.env.FREMIX_DATA_DIR) return process.env.FREMIX_DATA_DIR;
  if (process.env.MODELPORT_DATA_DIR) return process.env.MODELPORT_DATA_DIR;
  const modern = path.join(os.homedir(), '.fremix');
  const legacy = path.join(os.homedir(), '.modelport');
  if (fs.existsSync(modern) || !fs.existsSync(legacy)) return modern;
  return legacy;
}

const dataDir = pickDataDir();
const wantPort = Number(process.env.FREMIX_PORT || process.env.MODELPORT_PORT) || undefined;

const app = createApp({ dataDir, port: wantPort, host: process.env.FREMIX_HOST || process.env.MODELPORT_HOST || '127.0.0.1' });

app.listen()
  .then((port) => {
    console.log('Fremix 已启动 — 免费用全球高质量大模型');
    console.log(`  控制面板  http://127.0.0.1:${port}/`);
    console.log(`  OpenAI    http://127.0.0.1:${port}/v1`);
    console.log(`  Anthropic http://127.0.0.1:${port}`);
    console.log(`  Gemini    http://127.0.0.1:${port}`);
    console.log(`  数据目录  ${dataDir}`);
  })
  .catch((err) => {
    console.error('启动失败：', err.message);
    process.exit(1);
  });

const shutdown = () => { app.close().finally(() => process.exit(0)); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
