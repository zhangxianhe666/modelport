'use strict';
/** 独立运行入口（不依赖 Electron，便于调试与自托管）。 */
const os = require('os');
const path = require('path');
const { createApp } = require('./server');

const dataDir = process.env.MODELPORT_DATA_DIR || path.join(os.homedir(), '.modelport');
const wantPort = Number(process.env.MODELPORT_PORT) || undefined;

const app = createApp({ dataDir, port: wantPort, host: process.env.MODELPORT_HOST || '127.0.0.1' });

app.listen()
  .then((port) => {
    console.log(`ModelPort 已启动`);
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
