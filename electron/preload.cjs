'use strict';
const { contextBridge, ipcRenderer, shell } = require('electron');

contextBridge.exposeInMainWorld('modelportDesktop', {
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
  },
  onRefresh: (cb) => ipcRenderer.on('mp:refresh', () => cb()),
  platform: process.platform
});
