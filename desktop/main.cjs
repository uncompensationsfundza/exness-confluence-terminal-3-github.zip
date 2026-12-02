const { app, BrowserWindow, dialog } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');

let bridgeProcess = null;
let serverProcess = null;
let mainWindow = null;

const SERVER_PORT = 3000;
const BRIDGE_PORT = 8765;

function getAppDataDir() {
  const base = process.env.LOCALAPPDATA || app.getPath('userData');
  const dir = path.join(base, 'ExnessConfluenceTerminal');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function loadOrCreatePersistentBridgeToken() {
  const tokenPath = path.join(getAppDataDir(), 'bridge_token.key');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf-8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, generated, { encoding: 'utf-8', mode: 0o600 });
  return generated;
}

function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const ping = () => {
      http
        .get(url, (res) => {
          res.resume();
          resolve();
        })
        .on('error', () => {
          if (Date.now() - start > timeoutMs) {
            reject(new Error('Local workstation backend timed out on port 3000'));
          } else {
            setTimeout(ping, 250);
          }
        });
    };
    ping();
  });
}

function stopChildProcesses() {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
    serverProcess = null;
  }
  if (bridgeProcess && !bridgeProcess.killed) {
    bridgeProcess.kill();
    bridgeProcess = null;
  }
}

function startBundledServices(bridgeToken) {
  const isPackaged = app.isPackaged;
  const resourcesDir = isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  const logsDir = path.join(getAppDataDir(), 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  // 1. Spawn standalone mt5_bridge.exe (PyInstaller bundle, zero Python install required)
  const bridgeExe = isPackaged
    ? path.join(resourcesDir, 'bridge', 'mt5_bridge.exe')
    : 'python';
  const bridgeArgs = isPackaged
    ? []
    : [path.join(resourcesDir, 'bridge', 'mt5_bridge.py')];

  const bridgeLogPath = path.join(logsDir, 'bridge.log');
  if (isPackaged && !fs.existsSync(bridgeExe)) {
    throw new Error(`Bundled MT5 bridge binary not found at: ${bridgeExe}`);
  }
  const bridgeLog = fs.openSync(bridgeLogPath, 'a');
  bridgeProcess = spawn(bridgeExe, bridgeArgs, {
    env: {
      ...process.env,
      MT5_BRIDGE_TOKEN: bridgeToken,
      MT5_BRIDGE_PORT: String(BRIDGE_PORT),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
    windowsHide: true,
    stdio: ['ignore', bridgeLog, bridgeLog],
  });
  fs.closeSync(bridgeLog);
  bridgeProcess.on('error', (err) => {
    fs.appendFileSync(bridgeLogPath, `[${new Date().toISOString()}] bridge spawn error: ${err.message}\n`);
  });
  bridgeProcess.on('exit', (code, signal) => {
    fs.appendFileSync(bridgeLogPath, `[${new Date().toISOString()}] mt5_bridge exited (code=${code}, signal=${signal})\n`);
  });

  // 2. Spawn bundled Node.js + standalone Express server.cjs (zero Node install required)
  const nodeExe = isPackaged
    ? path.join(resourcesDir, 'runtime', 'node.exe')
    : process.execPath;
  const serverDir = isPackaged
    ? path.join(resourcesDir, 'server')
    : resourcesDir;
  const serverEntry = isPackaged
    ? path.join(serverDir, 'server.cjs')
    : path.join(serverDir, 'server.ts');

  if (isPackaged && !fs.existsSync(nodeExe)) {
    throw new Error(`Bundled Node runtime not found at: ${nodeExe}`);
  }
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Bundled server entry not found at: ${serverEntry}`);
  }

  const serverArgs = isPackaged ? [serverEntry] : ['--import', 'tsx', serverEntry];
  const serverLogPath = path.join(logsDir, 'server.log');
  const serverLog = fs.openSync(serverLogPath, 'a');

  serverProcess = spawn(nodeExe, serverArgs, {
    cwd: serverDir,
    env: {
      ...process.env,
      NODE_ENV: isPackaged ? 'production' : 'development',
      PORT: String(SERVER_PORT),
      MT5_BRIDGE_URL: `http://127.0.0.1:${BRIDGE_PORT}`,
      MT5_BRIDGE_TOKEN: bridgeToken,
    },
    windowsHide: true,
    stdio: ['ignore', serverLog, serverLog],
  });
  fs.closeSync(serverLog);
  serverProcess.on('error', (err) => {
    fs.appendFileSync(serverLogPath, `[${new Date().toISOString()}] server spawn error: ${err.message}\n`);
  });
  serverProcess.on('exit', (code, signal) => {
    fs.appendFileSync(serverLogPath, `[${new Date().toISOString()}] server exited (code=${code}, signal=${signal})\n`);
  });
}

async function createWindow() {
  const bridgeToken = loadOrCreatePersistentBridgeToken();
  try {
    startBundledServices(bridgeToken);
    await waitForServer(`http://127.0.0.1:${SERVER_PORT}/api/health`);
  } catch (err) {
    dialog.showErrorBox(
      'Exness Confluence Startup Error',
      `${err.message}\nCheck logs at ${path.join(getAppDataDir(), 'logs')}`
    );
    stopChildProcesses();
    app.quit();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'Exness Confluence Terminal',
    backgroundColor: '#0B0F17',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadURL(`http://127.0.0.1:${SERVER_PORT}`);
}

app.whenReady().then(createWindow);

app.on('before-quit', stopChildProcesses);

app.on('window-all-closed', () => {
  stopChildProcesses();
  if (process.platform !== 'darwin') app.quit();
});
