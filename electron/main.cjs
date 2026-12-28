'use strict';
const electron = require('electron');
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, clipboard, safeStorage } = electron;
const fs = require('fs');
const path = require('path');
const { createApp } = require('../server/server');

if (!app) {
  console.error('[Fremix] 未检测到 Electron 运行时。请用 `npm start` 或打包后的应用启动；');
  console.error('[Fremix] 若在终端里看到本提示，检查是否设置了 ELECTRON_RUN_AS_NODE=1。');
  process.exit(1);
}

app.setName('Fremix');
if (process.platform === 'darwin') app.dock?.setIcon?.(nativeImage.createEmpty());

let win = null;
let tray = null;
let appServer = null;
let basePort = 0;
let quitting = false;

/** 从旧版 ModelPort 数据目录迁一份核心配置（密钥 / 状态），不动大体积的运行时目录 */
function migrateLegacyData(dataDir) {
  try {
    const legacy = path.join(app.getPath('appData'), 'ModelPort');
    if (path.resolve(legacy) === path.resolve(dataDir)) return;
    if (fs.existsSync(path.join(dataDir, 'config.json')) || !fs.existsSync(legacy)) return;
    fs.mkdirSync(dataDir, { recursive: true });
    for (const f of ['config.json', 'config.json.bak', 'master.key', 'status.json']) {
      const src = path.join(legacy, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dataDir, f));
    }
  } catch { /* 迁移失败不阻塞启动 */ }
}

async function startServer() {
  const dataDir = app.getPath('userData');
  migrateLegacyData(dataDir);
  appServer = createApp({ dataDir, safeStorage, host: '127.0.0.1' });
  try {
    basePort = await appServer.listen();
  } catch (e) {
    // 端口被占用时让系统挑一个空闲端口
    basePort = await appServer.listen(0);
  }
  return basePort;
}

function openPanel() {
  if (win) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1020,
    minHeight: 640,
    title: 'Fremix — 免费用全球高质量大模型',
    backgroundColor: '#080B14',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.loadURL(`http://127.0.0.1:${basePort}/`);

  // 外部链接交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${basePort}`)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  win.on('close', (e) => {
    if (!quitting && process.platform === 'darwin') {
      e.preventDefault();
      win.hide();
    }
  });
}

function buildTray() {
  // macOS 支持纯文字托盘项；Windows/Linux 用空图标 + tooltip
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('Fremix — 免费用全球高质量大模型');
  if (process.platform === 'darwin') tray.setTitle('FM');
  tray.on('click', openPanel);

  const menu = Menu.buildFromTemplate([
    { label: '打开控制面板', click: openPanel },
    { type: 'separator' },
    {
      label: `复制 OpenAI BaseURL`,
      click: () => clipboard.writeText(`http://127.0.0.1:${basePort}/v1`)
    },
    {
      label: `复制 Anthropic BaseURL`,
      click: () => clipboard.writeText(`http://127.0.0.1:${basePort}`)
    },
    { type: 'separator' },
    {
      label: '检测全部供应商',
      click: async () => {
        await appServer.runtime.probeAll({ concurrency: 3 }).catch(() => {});
        if (win) win.webContents.send('mp:refresh');
      }
    },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

app.whenReady().then(async () => {
  await startServer();
  buildTray();
  openPanel();

  app.on('activate', () => {
    if (!win) openPanel();
    else win.show();
  });
});

app.on('window-all-closed', () => {
  // 常驻托盘：不自动退出，保证网关一直在线
});

app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { appServer?.close(); });
