// Bridge between the page and the desktop shell. The page sees only window.lazDesktop.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('lazDesktop', {
  fs: {
    readFile: (p, enc) => ipcRenderer.invoke('fs:readFile', p, enc),
    writeFile: (p, data) => ipcRenderer.invoke('fs:writeFile', p, data),
    mkdir: (p) => ipcRenderer.invoke('fs:mkdir', p),
    exists: (p) => ipcRenderer.invoke('fs:exists', p),
  },
  os: { tmpdir: () => ipcRenderer.invoke('os:tmpdir'), homedir: () => ipcRenderer.invoke('os:homedir'), platform: () => ipcRenderer.invoke('os:platform') },
  clipboardText: () => ipcRenderer.invoke('clipboard:text'),
  version: () => ipcRenderer.invoke('app:version'),
  download: (url, p) => ipcRenderer.invoke('download', url, p),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, cmd, payload) => cb(cmd, payload)),
});
