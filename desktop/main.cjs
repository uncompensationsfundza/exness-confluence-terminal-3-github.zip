const { app, BrowserWindow, dialog } = require('electron');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');

let bridgeProcess = null;
let bridgeManagedByThisApp = false;
let serverProcess = null;
let mainWindow = null;
let startupPromise = null;

const SERVER_PORT = 3000;
const BRIDGE_PORT = 8765;

function getAppDataDir() {
  const base = process.env.LOCALAPPDATA || app.getPath('userData');
  const dir = path.join(base, 'ExnessConfluenceTerminal');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getBridgePidPath() {
  return path.join(getAppDataDir(), 'bridge.pid');
}

function getBridgeLogPath() {
  const logsDir = path.join(getAppDataDir(), 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  return path.join(logsDir, 'bridge.log');
}

function appendBridgeLog(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(getBridgeLogPath(), line, 'utf-8');
  } catch {
    // Best-effort diagnostic log
  }
}

function readLogTail(filePath, maxLines = 12) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const lines = fs.readFileSync(filePath, 'utf-8').trim().split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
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

function readTrackedBridgePid() {
  try {
    const pidPath = getBridgePidPath();
    if (!fs.existsSync(pidPath)) return null;
    const raw = fs.readFileSync(pidPath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    return Number.isInteger(pid) && pid > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeTrackedBridgePid(pid, exePath) {
  try {
    fs.writeFileSync(
      getBridgePidPath(),
      JSON.stringify({
        pid,
        port: BRIDGE_PORT,
        executable: exePath,
        startedAtMs: Date.now(),
      }),
      'utf-8'
    );
  } catch {
    // Non-fatal
  }
}

function clearTrackedBridgePid(expectedPid) {
  try {
    const pidPath = getBridgePidPath();
    if (!fs.existsSync(pidPath)) return;
    if (expectedPid !== undefined) {
      const tracked = readTrackedBridgePid();
      if (tracked && tracked.pid !== expectedPid) return;
    }
    fs.unlinkSync(pidPath);
  } catch {
    // Non-fatal
  }
}

function isConfirmedTrackedMt5BridgePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (process.platform === 'win32') {
    try {
      const res = spawnSync(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf-8', windowsHide: true, timeout: 3000 }
      );
      const out = (res.stdout || '').toLowerCase();
      return out.includes(`"${pid}"`) && (out.includes('mt5_bridge') || out.includes('python'));
    } catch {
      return false;
    }
  }
  return false;
}

function terminateOwnedPidSync(pid, label) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    appendBridgeLog(`Stopped owned ${label} process PID=${pid}`);
  } catch (err) {
    appendBridgeLog(`Notice stopping ${label} PID=${pid}: ${err.message}`);
  }
}

function probeBridgeHealth(port, bridgeToken, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/health?allow_offline=1',
        method: 'GET',
        headers: {
          'X-Bridge-Token': bridgeToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const parsed = JSON.parse(body);
              if (
                parsed &&
                (parsed.bridgeReady === true ||
                  parsed.status === 'CONNECTED' ||
                  parsed.status === 'BRIDGE_READY_MT5_OFFLINE')
              ) {
                resolve({
                  state: 'HEALTHY_AUTHENTICATED',
                  httpStatus: 200,
                  status: parsed.status,
                  terminalConnected: Boolean(parsed.terminalConnected),
                });
                return;
              }
            } catch {
              // Non-JSON response -> not our bridge
            }
            resolve({
              state: 'UNHEALTHY_OR_OTHER',
              httpStatus: 200,
              detail: 'Port responded 200 but payload is not a valid Exness MT5 bridge health response.',
            });
            return;
          }
          if (res.statusCode === 401 || res.statusCode === 403) {
            resolve({
              state: 'AUTH_MISMATCH',
              httpStatus: res.statusCode,
              detail: `HTTP ${res.statusCode} authentication mismatch on port ${port}`,
            });
            return;
          }
          resolve({
            state: 'UNHEALTHY_OR_OTHER',
            httpStatus: res.statusCode || 0,
            detail: `Port ${port} returned unexpected HTTP ${res.statusCode}`,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Health probe timed out'));
    });

    req.on('error', (err) => {
      const code = err && err.code ? String(err.code) : '';
      if (code === 'ECONNREFUSED') {
        resolve({ state: 'PORT_FREE', detail: 'Port is free (ECONNREFUSED)' });
      } else {
        resolve({
          state: 'UNHEALTHY_OR_OTHER',
          detail: err.message || 'Bridge probe failed',
        });
      }
    });

    req.end();
  });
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
  if (serverProcess && serverProcess.pid) {
    const srvPid = serverProcess.pid;
    serverProcess = null;
    terminateOwnedPidSync(srvPid, 'backend server');
  }
  if (bridgeManagedByThisApp && bridgeProcess && bridgeProcess.pid) {
    const brgPid = bridgeProcess.pid;
    bridgeProcess = null;
    bridgeManagedByThisApp = false;
    terminateOwnedPidSync(brgPid, 'MT5 bridge');
    clearTrackedBridgePid(brgPid);
  }
}

async function ensureSingleMt5Bridge(bridgeToken) {
  const bridgeLogPath = getBridgeLogPath();

  // 1. Reuse if an already-running, authenticated MT5 bridge is healthy on 127.0.0.1:8765
  const initialProbe = await probeBridgeHealth(BRIDGE_PORT, bridgeToken, 2000);
  if (initialProbe.state === 'HEALTHY_AUTHENTICATED') {
    bridgeProcess = null;
    bridgeManagedByThisApp = false;
    appendBridgeLog(
      `Startup check: reusing existing healthy authenticated MT5 bridge on 127.0.0.1:${BRIDGE_PORT} (status=${initialProbe.status}, terminalConnected=${initialProbe.terminalConnected}).`
    );
    return;
  }

  // 2. If port 8765 is occupied, only clean up if bridge.pid proves it is our own stale mt5_bridge process.
  //    NEVER kill unrelated user or system processes that happen to use port 8765.
  if (initialProbe.state !== 'PORT_FREE') {
    const tracked = readTrackedBridgePid();
    if (tracked && isConfirmedTrackedMt5BridgePid(tracked.pid)) {
      appendBridgeLog(
        `Detected stale tracked MT5 bridge PID=${tracked.pid} (${initialProbe.detail}). Terminating stale bridge instance safely.`
      );
      terminateOwnedPidSync(tracked.pid, 'stale MT5 bridge');
      clearTrackedBridgePid(tracked.pid);

      let freed = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const recheck = await probeBridgeHealth(BRIDGE_PORT, bridgeToken, 1000);
        if (recheck.state === 'PORT_FREE') {
          freed = true;
          break;
        }
      }
      if (!freed) {
        const msg = `Port 127.0.0.1:${BRIDGE_PORT} remained occupied after stopping stale bridge PID=${tracked.pid}.`;
        appendBridgeLog(`Startup FAILED: ${msg}`);
        throw new Error(msg);
      }
    } else {
      const msg =
        `Port 127.0.0.1:${BRIDGE_PORT} is already in use (${initialProbe.detail}). ` +
        `Refusing to terminate an unrelated or externally launched process. Stop the conflicting process and retry.`;
      appendBridgeLog(`Startup BLOCKED: ${msg}`);
      throw new Error(msg);
    }
  } else {
    // Port is free; clean up any stale PID file from a crashed prior session
    const tracked = readTrackedBridgePid();
    if (tracked) {
      clearTrackedBridgePid(tracked.pid);
    }
  }

  // 3. Spawn exactly one standalone mt5_bridge process
  const isPackaged = app.isPackaged;
  const resourcesDir = isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  const bridgeExe = isPackaged ? path.join(resourcesDir, 'bridge', 'mt5_bridge.exe') : 'python';
  const bridgeArgs = isPackaged ? [] : [path.join(resourcesDir, 'bridge', 'mt5_bridge.py')];

  if (isPackaged && !fs.existsSync(bridgeExe)) {
    const msg = `Bundled MT5 bridge binary not found at: ${bridgeExe}`;
    appendBridgeLog(`Startup FAILED: ${msg}`);
    throw new Error(msg);
  }

  const bridgeLogFd = fs.openSync(bridgeLogPath, 'a');
  let child;
  try {
    child = spawn(bridgeExe, bridgeArgs, {
      env: {
        ...process.env,
        MT5_BRIDGE_TOKEN: bridgeToken,
        MT5_BRIDGE_PORT: String(BRIDGE_PORT),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
      },
      windowsHide: true,
      stdio: ['ignore', bridgeLogFd, bridgeLogFd],
    });
  } finally {
    fs.closeSync(bridgeLogFd);
  }

  const spawnedPid = child.pid || 0;
  bridgeProcess = child;
  bridgeManagedByThisApp = true;
  if (spawnedPid > 0) {
    writeTrackedBridgePid(spawnedPid, bridgeExe);
  }
  appendBridgeLog(`Launching MT5 bridge PID=${spawnedPid} exe="${bridgeExe}" on 127.0.0.1:${BRIDGE_PORT}`);

  let earlyExitInfo = null;
  child.on('error', (err) => {
    earlyExitInfo = `spawn error: ${err.message}`;
    appendBridgeLog(`MT5 bridge PID=${spawnedPid} spawn error: ${err.message}`);
    clearTrackedBridgePid(spawnedPid);
  });
  child.on('exit', (code, signal) => {
    earlyExitInfo = `exited prematurely with code=${code}, signal=${signal}`;
    appendBridgeLog(`MT5 bridge PID=${spawnedPid} exited (code=${code}, signal=${signal})`);
    clearTrackedBridgePid(spawnedPid);
    if (bridgeProcess === child) {
      bridgeProcess = null;
      bridgeManagedByThisApp = false;
    }
  });

  // Wait up to 15 seconds for the spawned bridge to bind and answer /health?allow_offline=1
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (earlyExitInfo) {
      const tail = readLogTail(bridgeLogPath, 10);
      const detail = tail ? `\nRecent bridge.log output:\n${tail}` : '';
      const msg = `MT5 bridge PID=${spawnedPid} failed on startup (${earlyExitInfo}).${detail}`;
      appendBridgeLog(`Startup FAILED for PID=${spawnedPid}: ${earlyExitInfo}`);
      throw new Error(msg);
    }
    const probe = await probeBridgeHealth(BRIDGE_PORT, bridgeToken, 1200);
    if (probe.state === 'HEALTHY_AUTHENTICATED') {
      appendBridgeLog(
        `Startup SUCCESS: MT5 bridge PID=${spawnedPid} listening and authenticated on 127.0.0.1:${BRIDGE_PORT} (status=${probe.status}).`
      );
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  const tail = readLogTail(bridgeLogPath, 10);
  const timeoutMsg = `MT5 bridge PID=${spawnedPid} did not become healthy on 127.0.0.1:${BRIDGE_PORT} within 15s.${tail ? `\n${tail}` : ''}`;
  appendBridgeLog(`Startup TIMEOUT for PID=${spawnedPid}`);
  throw new Error(timeoutMsg);
}

async function startBundledServices(bridgeToken) {
  if (startupPromise) {
    return startupPromise;
  }

  startupPromise = (async () => {
    const isPackaged = app.isPackaged;
    const resourcesDir = isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
    const logsDir = path.join(getAppDataDir(), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    // 1. Start (or reuse) exactly one local MT5 bridge
    await ensureSingleMt5Bridge(bridgeToken);

    // 2. Spawn bundled Node.js + standalone Express server.cjs (zero Node install required)
    const nodeExe = isPackaged
      ? path.join(resourcesDir, 'runtime', 'node.exe')
      : process.execPath;
    const serverDir = isPackaged ? path.join(resourcesDir, 'server') : resourcesDir;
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
    const serverLogFd = fs.openSync(serverLogPath, 'a');

    try {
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
        stdio: ['ignore', serverLogFd, serverLogFd],
      });
    } finally {
      fs.closeSync(serverLogFd);
    }

    const serverPid = serverProcess.pid || 0;
    fs.appendFileSync(
      serverLogPath,
      `[${new Date().toISOString()}] Spawned backend server PID=${serverPid} entry="${serverEntry}"\n`
    );

    serverProcess.on('error', (err) => {
      fs.appendFileSync(
        serverLogPath,
        `[${new Date().toISOString()}] server PID=${serverPid} spawn error: ${err.message}\n`
      );
    });
    serverProcess.on('exit', (code, signal) => {
      fs.appendFileSync(
        serverLogPath,
        `[${new Date().toISOString()}] server PID=${serverPid} exited (code=${code}, signal=${signal})\n`
      );
    });
  })();

  try {
    await startupPromise;
  } finally {
    startupPromise = null;
  }
}

async function createWindow() {
  const bridgeToken = loadOrCreatePersistentBridgeToken();
  try {
    await startBundledServices(bridgeToken);
    await waitForServer(`http://127.0.0.1:${SERVER_PORT}/api/health`);
  } catch (err) {
    dialog.showErrorBox(
      'Exness Confluence Startup Error',
      `${err.message}\n\nLogs directory: ${path.join(getAppDataDir(), 'logs')}`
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

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${SERVER_PORT}`);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(createWindow);
  app.on('before-quit', stopChildProcesses);
  app.on('will-quit', stopChildProcesses);
  app.on('window-all-closed', () => {
    stopChildProcesses();
    if (process.platform !== 'darwin') app.quit();
  });
}
