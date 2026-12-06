// SW Data Translator (formerly LAZ Viewer) desktop shell. The app itself is the single page in dist/index.html; this file gives it a window,
// menus, and the few things a web page cannot do: save downloads to disk and read files it has saved.
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net, clipboard } = require('electron');
const path = require('path'), fs = require('fs'), fsp = fs.promises, os = require('os');

let win = null;
// Some public data services (OpenStreetMap's Overpass in particular) refuse requests that do not say which app is asking.
const UA = `SW-Data-Translator/${app.getVersion()} (Studio Wainui desktop app)`;
// Keep settings, API keys and saved rule sets where earlier versions (named LAZ Viewer) kept them.
app.setPath('userData', path.join(app.getPath('appData'), 'LAZ Viewer'));
const DATA = path.join(os.homedir(), 'LAZ Viewer');
// The page may only touch files inside the data folder (~/LAZ Viewer, kept under its old name so downloaded tiles are reused) and the temp folder.
function safe(p) {
  const r = path.resolve(String(p)), ok = [DATA, os.tmpdir()].some(root => r === root || r.startsWith(root + path.sep));
  if (!ok) throw new Error('Path is outside the LAZ Viewer data folder: ' + r);
  return r;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 950, minWidth: 1000, minHeight: 650, backgroundColor: '#f3f2ee', title: 'SW Data Translator',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  // Right-click menu in text boxes (Electron has none by default)
  win.webContents.on('context-menu', (_e, p) => { if (p.isEditable) Menu.buildFromTemplate([{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }]).popup({ window: win }); else if (p.selectionText) Menu.buildFromTemplate([{ role: 'copy' }]).popup({ window: win }); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) { e.preventDefault(); if (/^https:\/\//i.test(url)) shell.openExternal(url); } });
  win.on('closed', () => { win = null; });
  win.webContents.on('did-finish-load', () => { if (pendingOpen) { const p = pendingOpen; pendingOpen = null; setTimeout(() => sendFile(p), 1200); } });
}
// A project file opened from Finder or Explorer (double-click, or dropped on the app icon)
let pendingOpen = process.argv.slice(1).find(a => /\.lazproj$/i.test(a)) || null;
async function sendFile(p) { try { send('open-files', [{ name: path.basename(p), data: new Uint8Array(await fsp.readFile(p)) }]); } catch (e) { dialog.showErrorBox('SW Data Translator', 'Could not open ' + p + ': ' + e.message); } }
app.on('open-file', (e, p) => { e.preventDefault(); if (!/\.lazproj$/i.test(p)) return; if (win && !win.webContents.isLoading()) sendFile(p); else { pendingOpen = p; if (app.isReady() && !win) createWindow(); } });
const send = (cmd, payload) => { if (win) win.webContents.send('menu', cmd, payload); };

async function openFiles(filters) {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters });
  if (r.canceled || !r.filePaths.length) return;
  const files = []; for (const p of r.filePaths) files.push({ name: path.basename(p), data: new Uint8Array(await fsp.readFile(p)) });
  send('open-files', files);
}
const ALL = [{ name: 'SW Data Translator files', extensions: ['lazproj', 'dxf', 'laz', 'las', 'shp', 'dbf', 'geojson', 'json', 'obj', 'stl', 'glb', 'tif', 'tiff', 'asc', 'zip'] }, { name: 'All files', extensions: ['*'] }];

function buildMenu() {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'New Project', accelerator: 'CmdOrCtrl+N', click: () => win && win.reload() },
      { label: 'Open Files or Project…', accelerator: 'CmdOrCtrl+O', click: () => openFiles(ALL) },
      { label: 'Save Project…', accelerator: 'CmdOrCtrl+S', click: () => send('save-project') },
      { label: 'Get Data for an Area…', accelerator: 'CmdOrCtrl+G', click: () => send('fetch') },
      { type: 'separator' },
      { label: 'Import Flood Model Results…', click: () => openFiles([{ name: 'Flood rasters', extensions: ['tif', 'tiff', 'asc', 'zip'] }]) },
      { label: 'Add Pipe Network…', click: () => openFiles([{ name: 'Network files', extensions: ['geojson', 'json', 'shp', 'zip'] }]) },
      { type: 'separator' },
      { label: 'Export Image…', accelerator: 'CmdOrCtrl+E', click: () => send('export-png') },
      { label: 'Shadow Study…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('study') },
      { type: 'separator' },
      { label: 'Show Data Folder', click: async () => { await fsp.mkdir(DATA, { recursive: true }); shell.openPath(DATA); } },
      { type: 'separator' }, mac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Show or Hide Panel', accelerator: '\\', click: () => send('toggle-side') },
      { label: 'Plan View (True North Up)', accelerator: 'CmdOrCtrl+P', click: () => send('plan') },
      { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'reload' }, { role: 'toggleDevTools' },
    ] },
    { role: 'windowMenu' },
  ]));
}

ipcMain.handle('fs:readFile', async (_e, p, enc) => { const b = await fsp.readFile(safe(p)); return enc ? b.toString(enc) : new Uint8Array(b); });
ipcMain.handle('fs:writeFile', async (_e, p, data) => { await fsp.mkdir(path.dirname(safe(p)), { recursive: true }); await fsp.writeFile(safe(p), typeof data === 'string' ? data : Buffer.from(data)); });
ipcMain.handle('fs:mkdir', async (_e, p) => { await fsp.mkdir(safe(p), { recursive: true }); });
ipcMain.handle('fs:exists', async (_e, p) => { try { await fsp.access(safe(p)); return true; } catch { return false; } });
ipcMain.handle('os:tmpdir', () => os.tmpdir());
ipcMain.handle('os:homedir', () => os.homedir());
ipcMain.handle('os:platform', () => process.platform);
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('clipboard:text', () => clipboard.readText());
// Downloads run here, not in the page, so they are not blocked by browser cross-origin rules and can stream to disk.
ipcMain.handle('download', async (_e, url, p) => {
  if (!/^https:\/\//i.test(url)) throw new Error('Only https downloads are allowed.');
  const dest = safe(p), tmp = dest + '.part'; await fsp.mkdir(path.dirname(dest), { recursive: true });
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await net.fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA, 'Accept': '*/*' } }); if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const out = fs.createWriteStream(tmp), reader = res.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r)); }
      await new Promise((r, j) => { out.on('error', j); out.end(r); });
      await fsp.rename(tmp, dest); return;
    } catch (e) { last = e; await fsp.rm(tmp, { force: true }); }
  }
  throw new Error(`Download failed (${last && last.message}): ${url.slice(0, 120)}`);
});

app.whenReady().then(() => { buildMenu(); createWindow(); app.on('activate', () => { if (!win) createWindow(); }); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
