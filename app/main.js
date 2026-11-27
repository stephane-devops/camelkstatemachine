import { app, BrowserWindow, ipcMain } from 'electron';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ui = new URL('./ui/dist/index.html', import.meta.url);
const icone = fileURLToPath(new URL('./assets/icone.png', import.meta.url));
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const kubeconfig = fileURLToPath(new URL('../.kube/config', import.meta.url));
const dev = /^http:\/\/127\.0\.0\.1:5173\/?$/.test(process.env.ATELIER_UI_URL ?? '')
  ? process.env.ATELIER_UI_URL
  : null;
const page = dev ?? ui.href;
const graphPage = `${page.split('#')[0]}#/graph`;
let portForward, mainWindow, graphWindow;

const alive = w => w && !w.isDestroyed();
// Only the top frame of one of the studio windows, showing the studio page itself, may use IPC.
function origin(event) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || frame.url.split('#')[0] !== page.split('#')[0]) return null;
  if (event.sender === mainWindow?.webContents) return 'main';
  if (event.sender === graphWindow?.webContents) return 'graph';
  return null;
}

ipcMain.handle('api:request', async (event, path, options = {}) => {
  if (origin(event) !== 'main') throw new Error('Request origin not allowed.');
  if (typeof path !== 'string' || !/^\/api\/executions(?:\/[A-Za-z0-9_-]+)?$/.test(path)) {
    throw new Error('API route not allowed.');
  }
  const method = options.method ?? 'GET';
  if (!['GET', 'POST'].includes(method)
      || (method === 'POST' && (typeof options.body !== 'string' || options.body.length > 250_000))) {
    throw new Error('Invalid API request.');
  }
  const response = await fetch(`http://127.0.0.1:8080${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? options.body : undefined,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.message ?? `API ${response.status}`);
  return body;
});

// Detachable diagram: the studio window keeps polling the API and relays its state to the graph window.
// One sender and one receiver per direction, so messages stay in order.
ipcMain.handle('graph:detach', event => {
  if (origin(event) !== 'main') throw new Error('Request origin not allowed.');
  if (alive(graphWindow)) {
    if (graphWindow.isMinimized()) graphWindow.restore();
    graphWindow.focus();
    return;
  }
  graphWindow = createBrowserWindow({ title: 'State machine · Camel K State Machine', width: 1100, height: 780, minWidth: 560, minHeight: 420 });
  graphWindow.on('closed', () => {
    graphWindow = undefined;
    if (alive(mainWindow)) mainWindow.webContents.send('graph:attached');
  });
  void graphWindow.loadURL(graphPage);
});
ipcMain.handle('graph:attach', event => {
  if (!origin(event)) throw new Error('Request origin not allowed.');
  if (alive(graphWindow)) graphWindow.close();
});
ipcMain.on('graph:sync', (event, message) => {
  const source = origin(event);
  const target = source === 'main' ? graphWindow : source === 'graph' ? mainWindow : null;
  if (alive(target)) target.webContents.send('graph:sync', message);
});

function openPortForward() {
  if (!existsSync(kubeconfig)) return;
  portForward = spawn('kubectl', [
    '--kubeconfig', kubeconfig,
    '--context', 'kind-camelkstatemachine',
    '-n', 'asl',
    'port-forward', 'svc/asl-orchestrator', '8080:80',
    '--address', '127.0.0.1',
  ], {
    cwd: projectRoot,
    stdio: 'ignore',
    env: { ...process.env, KUBECONFIG: kubeconfig },
  });
  portForward.on('error', () => {});
}

function createBrowserWindow(options) {
  const window = new BrowserWindow({
    ...options,
    backgroundColor: '#0f0c24',
    icon: icone,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  return window;
}

function createWindow() {
  mainWindow = createBrowserWindow({ width: 1440, height: 900, minWidth: 1050, minHeight: 680 });
  mainWindow.on('closed', () => {
    mainWindow = undefined;
    if (alive(graphWindow)) graphWindow.close();
  });
  void mainWindow.loadURL(page);
}

app.whenReady().then(() => {
  app.dock?.setIcon(icone);
  openPortForward();
  createWindow();
  app.on('activate', () => {
    if (!alive(mainWindow)) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => portForward?.kill());
