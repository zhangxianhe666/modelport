'use strict';
const electron = require('electron');
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, clipboard, safeStorage } = electron;
const path = require('path');
const { createApp } = require('../server/server');

if (!app) {
  console.error('[ModelPort] 未检测到 Electron 运行时。请用 `npm start` 或打包后的应用启动；');
  console.error('[ModelPort] 若在终端里看到本提示，检查是否设置了 ELECTRON_RUN_AS_NODE=1。');
  process.exit(1);
}

app.setName('ModelPort');
if (process.platform === 'darwin') app.dock?.setIcon?.(nativeImage.createEmpty());

let win = null;
let tray = null;
let appServer = null;
let basePort = 0;
let quitting = false;

async function startServer() {
  const dataDir = app.getPath('userData');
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
    width: 1240,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: 'ModelPort 模型港',
    backgroundColor: '#000510',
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
  tray.setToolTip('ModelPort 模型港');
  if (process.platform === 'darwin') tray.setTitle('MP');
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
