import 'dotenv/config';
import express, { Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import { GoogleGenAI, Type } from '@google/genai';
import {
  AccountInfo,
  AccountMode,
  AiAdvisoryResult,
  AuditTrailEntry,
  BacktestConfig,
  BridgeDiagnostics,
  BridgeRequestLog,
  Candle,
  ClosedTrade,
  DataSourceMode,
  DuplicateSignalStatus,
  EngineLifecyclePhase,
  EngineLifecycleStatus,
  ExnessSymbolSpec,
  NonExecutionDiagnostic,
  OpenPosition,
  PendingOrder,
  RiskConfig,
  SignalEvaluation,
  StrategyConfig,
  Timeframe,
  TradeDirection,
} from './src/types/trading';
import {
  buildSandboxSymbolSpecs,
  generateSandboxCandles,
  timeframeToSeconds,
} from './src/engine/exnessCatalog';
import {
  DEFAULT_RISK_CONFIG,
  DEFAULT_STRATEGY_CONFIG,
  evaluateConfluenceAtBar,
  getRequiredConfluenceScore,
} from './src/engine/strategy';
import {
  computeAccountRiskMetrics,
  computeStrategySignature,
  DuplicateTrackerEntry,
  evaluateDuplicateSignalStatus,
  evaluateRiskAndSize,
} from './src/engine/risk';
import { aggregateCandles, parseMt5CsvCandles, runBacktest } from './src/engine/backtest';

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();

function isPrivateOrMetadataIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === '0.0.0.0' || clean === '169.254.169.254' || clean.startsWith('169.254.')) return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)) return true;
  if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
  return false;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

// Validates MT5_BRIDGE_URL: allows local loopback (Windows desktop) OR public HTTPS tunnel (AI Studio Secrets),
// while blocking insecure non-loopback HTTP and private/metadata IPs (SSRF protection).
function validateBridgeUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';

  if (isLoopback) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Loopback bridge URL must use http or https');
    }
    return parsed.origin;
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Remote tunnel MT5_BRIDGE_URL must use https:// (or use http://127.0.0.1:8765 locally)');
  }
  if (isPrivateOrMetadataIp(host)) {
    throw new Error('Private/metadata IP addresses are not permitted for MT5_BRIDGE_URL');
  }
  return parsed.origin;
}

const DEFAULT_LOCAL_BRIDGE_HOST = '127.0.0.1';
const DEFAULT_LOCAL_BRIDGE_PORT = 8765;
const DEFAULT_LOCAL_BRIDGE_URL = `http://${DEFAULT_LOCAL_BRIDGE_HOST}:${DEFAULT_LOCAL_BRIDGE_PORT}`;

function resolveInitialBridgeUrl(): string {
  const isElectronDesktop = process.env.ELECTRON_DESKTOP_MODE === '1';
  if (isElectronDesktop) {
    // Windows Electron desktop shell manages the local MT5 bridge strictly on 127.0.0.1:8765.
    // Keep desktop isolated from cloud-preview tunnel URLs or stale external port env vars.
    const rawDesktopUrl = (process.env.MT5_BRIDGE_URL || DEFAULT_LOCAL_BRIDGE_URL).trim();
    try {
      const validated = validateBridgeUrl(rawDesktopUrl);
      if (isLoopbackUrl(validated)) {
        return validated;
      }
    } catch {
      // Fallback safely to authoritative desktop loopback URL
    }
    return DEFAULT_LOCAL_BRIDGE_URL;
  }

  const rawEnvUrl = (process.env.MT5_BRIDGE_URL || '').trim();
  if (rawEnvUrl) {
    try {
      return validateBridgeUrl(rawEnvUrl);
    } catch {
      return DEFAULT_LOCAL_BRIDGE_URL;
    }
  }

  const rawEnvPort = (process.env.MT5_BRIDGE_PORT || '').trim();
  if (rawEnvPort) {
    const parsedPort = Number(rawEnvPort);
    if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
      return `http://${DEFAULT_LOCAL_BRIDGE_HOST}:${parsedPort}`;
    }
  }

  return DEFAULT_LOCAL_BRIDGE_URL;
}

let bridgeUrl = resolveInitialBridgeUrl();

let cachedLocalBridgeToken: string | null = null;

function resolveBridgeToken(): string {
  const envToken = (process.env.MT5_BRIDGE_TOKEN || '').trim();
  if (envToken) return envToken;
  if (cachedLocalBridgeToken) return cachedLocalBridgeToken;
  if (!isLoopbackUrl(bridgeUrl)) return '';

  const candidates = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'ExnessConfluenceTerminal', 'bridge_token.key')
      : null,
    process.env.USERPROFILE
      ? path.join(
          process.env.USERPROFILE,
          'AppData',
          'Local',
          'ExnessConfluenceTerminal',
          'bridge_token.key'
        )
      : null,
    path.join(os.homedir(), '.exness_confluence_terminal', 'bridge_token.key'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const value = fs.readFileSync(candidate, 'utf-8').trim();
        if (value.length >= 32) {
          cachedLocalBridgeToken = value;
          return value;
        }
      }
    } catch {
      // Ignore unreadable candidate paths
    }
  }
  return '';
}

function getBridgeHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Bridge-Token': resolveBridgeToken(),
  };
}

class BridgeRequestError extends Error {
  readonly code: 'TIMEOUT' | 'HTTP_ERROR' | 'NETWORK_ERROR' | 'CANCELLED';
  readonly endpoint: string;
  readonly httpStatus: number | null;
  readonly durationMs: number;

  constructor(params: {
    message: string;
    code: 'TIMEOUT' | 'HTTP_ERROR' | 'NETWORK_ERROR' | 'CANCELLED';
    endpoint: string;
    httpStatus: number | null;
    durationMs: number;
  }) {
    super(params.message);
    this.name = 'BridgeRequestError';
    this.code = params.code;
    this.endpoint = params.endpoint;
    this.httpStatus = params.httpStatus;
    this.durationMs = params.durationMs;
  }
}

const bridgeRequestLogs: BridgeRequestLog[] = [];

function recordBridgeLog(entry: Omit<BridgeRequestLog, 'id' | 'timestampMs'>) {
  const full: BridgeRequestLog = {
    id: `brg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestampMs: Date.now(),
    ...entry,
  };

  const isOfflineHealthProbe =
    full.endpoint === '/health' && full.outcome === 'NETWORK_ERROR';
  const prevTop = bridgeRequestLogs[0];
  if (
    isOfflineHealthProbe &&
    prevTop &&
    prevTop.endpoint === '/health' &&
    prevTop.outcome === 'NETWORK_ERROR'
  ) {
    // Refresh the top offline /health probe entry in place so real endpoint errors aren't displaced
    bridgeRequestLogs[0] = full;
  } else {
    bridgeRequestLogs.unshift(full);
    if (bridgeRequestLogs.length > 150) {
      bridgeRequestLogs.length = 150;
    }
  }

  const symInfo = full.symbol
    ? ` symbol=${full.symbol}${full.timeframe ? ` tf=${full.timeframe}` : ''}`
    : '';
  const line = `[MT5-BRIDGE] ${full.method} ${full.endpoint}${symInfo} attempt=${full.attempt}/${full.maxAttempts} duration=${full.durationMs}ms status=${full.httpStatus ?? 'NONE'} outcome=${full.outcome}${full.error ? ` error="${full.error}"` : ''}`;
  if (full.outcome !== 'OK' && !isOfflineHealthProbe) {
    console.warn(line);
  } else if (full.outcome === 'OK' && full.durationMs >= 1000) {
    console.log(line);
  }
}

function extractBridgeErrorDetail(rawText: string): string {
  if (!rawText) return '';
  try {
    const parsed = JSON.parse(rawText) as { detail?: unknown; error?: unknown; message?: unknown };
    if (typeof parsed.detail === 'string') return parsed.detail;
    if (typeof parsed.error === 'string') return parsed.error;
    if (typeof parsed.message === 'string') return parsed.message;
  } catch {
    // Not JSON
  }
  return rawText.slice(0, 300);
}

interface FetchBridgeOptions {
  signal?: AbortSignal;
  retries?: number;
  symbol?: string;
  timeframe?: string;
}

async function fetchFromBridge<T>(
  endpoint: string,
  init?: RequestInit,
  timeoutMs = 15000,
  options?: FetchBridgeOptions
): Promise<T> {
  const method = ((init?.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET') as
    | 'GET'
    | 'POST';
  const maxAttempts = method === 'GET' ? 1 + Math.max(0, options?.retries ?? 1) : 1;

  let lastErr: BridgeRequestError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.signal?.aborted) {
      const cancelErr = new BridgeRequestError({
        message: `Request cancelled before calling ${method} ${endpoint}`,
        code: 'CANCELLED',
        endpoint,
        httpStatus: null,
        durationMs: 0,
      });
      recordBridgeLog({
        method,
        endpoint,
        symbol: options?.symbol,
        timeframe: options?.timeframe,
        attempt,
        maxAttempts,
        durationMs: 0,
        httpStatus: null,
        outcome: 'CANCELLED',
        error: cancelErr.message,
      });
      throw cancelErr;
    }

    const controller = new AbortController();
    let timedOut = false;
    let callerCancelled = false;

    const onCallerAbort = () => {
      callerCancelled = true;
      controller.abort('CALLER_ABORT');
    };
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort('TIMEOUT');
    }, timeoutMs);

    const start = Date.now();
    try {
      const res = await fetch(`${bridgeUrl}${endpoint}`, {
        ...init,
        headers: {
          ...getBridgeHeaders(),
          ...(init?.headers || {}),
        },
        signal: controller.signal,
      });
      const durationMs = Date.now() - start;

      if (!res.ok) {
        const text = await res.text();
        const detail = extractBridgeErrorDetail(text) || `HTTP ${res.status}`;
        const msg = `Bridge HTTP ${res.status} on ${endpoint}: ${detail}`;
        recordBridgeLog({
          method,
          endpoint,
          symbol: options?.symbol,
          timeframe: options?.timeframe,
          attempt,
          maxAttempts,
          durationMs,
          httpStatus: res.status,
          outcome: 'HTTP_ERROR',
          error: detail,
        });
        lastErr = new BridgeRequestError({
          message: msg,
          code: 'HTTP_ERROR',
          endpoint,
          httpStatus: res.status,
          durationMs,
        });
        const retryableHttp = res.status === 502 || res.status === 503 || res.status === 504;
        if (retryableHttp && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
        throw lastErr;
      }

      const data = (await res.json()) as T;
      recordBridgeLog({
        method,
        endpoint,
        symbol: options?.symbol,
        timeframe: options?.timeframe,
        attempt,
        maxAttempts,
        durationMs,
        httpStatus: res.status,
        outcome: 'OK',
        error: null,
      });
      return data;
    } catch (err) {
      if (err instanceof BridgeRequestError) {
        throw err;
      }
      const durationMs = Date.now() - start;
      if (callerCancelled || options?.signal?.aborted) {
        const cancelErr = new BridgeRequestError({
          message: `Request cancelled during ${method} ${endpoint}${options?.symbol ? ` (${options.symbol})` : ''}`,
          code: 'CANCELLED',
          endpoint,
          httpStatus: null,
          durationMs,
        });
        recordBridgeLog({
          method,
          endpoint,
          symbol: options?.symbol,
          timeframe: options?.timeframe,
          attempt,
          maxAttempts,
          durationMs,
          httpStatus: null,
          outcome: 'CANCELLED',
          error: cancelErr.message,
        });
        throw cancelErr;
      }

      const isTimeout =
        timedOut ||
        (err instanceof Error &&
          (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted')));
      const symContext = options?.symbol
        ? ` for ${options.symbol}${options.timeframe ? ` (${options.timeframe})` : ''}`
        : '';

      if (isTimeout) {
        const timeoutErr = new BridgeRequestError({
          message: `MT5 bridge timeout after ${timeoutMs}ms calling ${method} ${endpoint}${symContext} (attempt ${attempt}/${maxAttempts})`,
          code: 'TIMEOUT',
          endpoint,
          httpStatus: null,
          durationMs,
        });
        recordBridgeLog({
          method,
          endpoint,
          symbol: options?.symbol,
          timeframe: options?.timeframe,
          attempt,
          maxAttempts,
          durationMs,
          httpStatus: null,
          outcome: 'TIMEOUT',
          error: timeoutErr.message,
        });
        lastErr = timeoutErr;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
        throw timeoutErr;
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      const causeCode =
        err && typeof err === 'object' && 'cause' in err && err.cause && typeof err.cause === 'object' && 'code' in err.cause
          ? String((err.cause as { code?: unknown }).code || '')
          : '';
      const netMsg = `Bridge connection error on ${method} ${endpoint}${symContext}: ${rawMsg}${causeCode ? ` [${causeCode}]` : ''}`;
      const netErr = new BridgeRequestError({
        message: netMsg,
        code: 'NETWORK_ERROR',
        endpoint,
        httpStatus: null,
        durationMs,
      });
      recordBridgeLog({
        method,
        endpoint,
        symbol: options?.symbol,
        timeframe: options?.timeframe,
        attempt,
        maxAttempts,
        durationMs,
        httpStatus: null,
        outcome: 'NETWORK_ERROR',
        error: netMsg,
      });
      lastErr = netErr;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
        continue;
      }
      throw netErr;
    } finally {
      clearTimeout(timeout);
      options?.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  throw (
    lastErr ||
    new BridgeRequestError({
      message: `MT5 bridge request failed on ${method} ${endpoint}`,
      code: 'NETWORK_ERROR',
      endpoint,
      httpStatus: null,
      durationMs: 0,
    })
  );
}

// Workstation persistent runtime state
interface WorkstationState {
  requestedMode: AccountMode;
  realModeConfirmed: boolean;
  engineRunning: boolean;
  autoTradeArmed: boolean;
  emergencyStopped: boolean;
  allowOfflineSandbox: boolean;
  strategy: StrategyConfig;
  risk: RiskConfig;
  sandboxAccount: AccountInfo;
  openPositions: OpenPosition[];
  pendingOrders: PendingOrder[];
  closedTrades: ClosedTrade[];
  recentExecutions: DuplicateTrackerEntry[];
  auditTrail: AuditTrailEntry[];
  bridge: BridgeDiagnostics;
}

interface LiveAccountBaseline {
  utcDate: string;
  dailyStartEquity: number;
  highWaterEquity: number;
}

const liveAccountBaselines = new Map<string, LiveAccountBaseline>();
let lastKnownLiveAccount: AccountInfo | null = null;

const initialEquity = 10000;
const state: WorkstationState = {
  requestedMode: 'DEMO',
  realModeConfirmed: false,
  engineRunning: true,
  autoTradeArmed: false,
  emergencyStopped: false,
  allowOfflineSandbox: false,
  strategy: { ...DEFAULT_STRATEGY_CONFIG },
  risk: { ...DEFAULT_RISK_CONFIG },
  sandboxAccount: {
    login: 90418277,
    server: 'Exness-MT5Trial7 (Sandbox Replay)',
    name: 'Local Workstation Demo',
    currency: 'USD',
    leverage: 2000,
    balance: initialEquity,
    equity: initialEquity,
    margin: 0,
    freeMargin: initialEquity,
    marginLevel: 0,
    tradeMode: 'DEMO',
    dailyStartEquity: initialEquity,
    highWaterEquity: initialEquity,
    realizedPnlToday: 0,
    floatingPnl: 0,
    baselineSource: 'SANDBOX_PAPER_LEDGER',
    dailyPnl: 0,
    dailyPnlPct: 0,
    drawdownPct: 0,
  },
  openPositions: [],
  pendingOrders: [],
  closedTrades: [],
  recentExecutions: [],
  auditTrail: [],
  bridge: {
    status: 'DISCONNECTED',
    bridgeUrl,
    dataSource: 'MT5_UNAVAILABLE',
    terminalConnected: false,
    terminalPath: null,
    terminalBuild: null,
    lastHeartbeatMs: null,
    roundTripMs: null,
    mt5TradeAllowed: false,
    algoTradingEnabledInMt5: false,
    accountLogin: null,
    accountServer: null,
    accountTradeMode: null,
    lastError: 'Local MT5 bridge not detected on 127.0.0.1:8765.',
    recentLogs: [],
  },
};

function pushAudit(entry: AuditTrailEntry) {
  state.auditTrail.unshift(entry);
  if (state.auditTrail.length > 500) {
    state.auditTrail.length = 500;
  }
}

let inFlightHealthPromise: Promise<BridgeDiagnostics> | null = null;
let activeMarketScanCount = 0;

const SCANNER_INTERVAL_MS = Math.max(100, Number(process.env.SCANNER_INTERVAL_MS) || 2500);
const POSITION_MANAGER_INTERVAL_MS = Math.max(
  100,
  Number(process.env.POSITION_MANAGER_INTERVAL_MS) || 3000
);

interface TrackedLivePosition {
  position: OpenPosition;
  initialStopLoss: number;
  breakEvenApplied: boolean;
  trailingStopActive: boolean;
  symbolDigits: number;
  point: number;
  stopsLevel: number;
  tickSize: number;
  tickValue: number;
  missCount: number;
  lastSeenMs: number;
  baselineBalance: number;
  baselineRealizedPnlToday: number;
}

const trackedLivePositions = new Map<string, TrackedLivePosition>();
const symbolSpecCache = new Map<string, ExnessSymbolSpec>();
let lastLiveAccountSnapshot: { balance: number; realizedPnlToday: number; equity: number } | null =
  null;

const engineLifecycle: {
  phase: EngineLifecyclePhase;
  blockedReason: string | null;
  scannerTickCount: number;
  lastScanStartedAtMs: number | null;
  lastScanCompletedAtMs: number | null;
  lastTradeExecutedAtMs: number | null;
  lastPositionClosedAtMs: number | null;
  lastLifecycleMessage: string;
  lastClosedTradeSummary: string | null;
} = {
  phase: 'ENGINE_RUNNING',
  blockedReason: null,
  scannerTickCount: 0,
  lastScanStartedAtMs: null,
  lastScanCompletedAtMs: null,
  lastTradeExecutedAtMs: null,
  lastPositionClosedAtMs: null,
  lastLifecycleMessage: 'Engine initialized and ready for continuous scanning.',
  lastClosedTradeSummary: null,
};

let triggerImmediateScanCallback: (() => void) | null = null;
let managePositionsRunning = false;

function setEngineLifecyclePhase(
  phase: EngineLifecyclePhase,
  message: string,
  blockedReason: string | null = null
) {
  engineLifecycle.phase = phase;
  engineLifecycle.lastLifecycleMessage = message;
  engineLifecycle.blockedReason = blockedReason;
}

function getEffectiveExecutionBlocker(): string | null {
  if (state.emergencyStopped) {
    return 'Emergency Stop engaged — all execution halted';
  }
  if (!state.engineRunning) {
    return 'Engine manually stopped';
  }
  if (state.requestedMode === 'REAL' && !state.realModeConfirmed) {
    return 'REAL mode execution not confirmed';
  }
  if (
    state.requestedMode === 'REAL' &&
    state.bridge.status !== 'CONNECTED'
  ) {
    return 'REAL mode blocked: MT5 bridge disconnected';
  }
  if (
    state.bridge.status !== 'CONNECTED' &&
    !(state.allowOfflineSandbox && state.requestedMode === 'DEMO')
  ) {
    return state.bridge.lastError || 'MT5 bridge disconnected — live market data unavailable';
  }
  if (!state.autoTradeArmed) {
    return 'Auto-Trade is DISARMED (continuous scanner active; arm Auto-Trade to execute)';
  }
  const activeAcct =
    state.bridge.status === 'CONNECTED' && lastKnownLiveAccount
      ? lastKnownLiveAccount
      : state.sandboxAccount;
  if (activeAcct.dailyPnlPct <= -state.risk.dailyLossLimitPct) {
    return `Daily loss protection triggered (${activeAcct.dailyPnlPct.toFixed(2)}% <= -${state.risk.dailyLossLimitPct.toFixed(1)}%)`;
  }
  if (activeAcct.drawdownPct >= state.risk.maxDrawdownPct) {
    return `Max equity drawdown protection triggered (${activeAcct.drawdownPct.toFixed(2)}% >= ${state.risk.maxDrawdownPct.toFixed(1)}%)`;
  }
  return engineLifecycle.blockedReason;
}

function getEngineLifecycleStatus(): EngineLifecycleStatus {
  const activeOpenCount =
    state.bridge.status === 'CONNECTED' ? trackedLivePositions.size : state.openPositions.length;

  let phase: EngineLifecyclePhase = engineLifecycle.phase;
  let blockedReason: string | null = null;
  let statusLabel = 'ENGINE RUNNING';

  if (state.emergencyStopped) {
    phase = 'BLOCKED';
    blockedReason = 'Emergency Stop engaged — all autonomous execution halted';
    statusLabel = `BLOCKED — ${blockedReason}`;
  } else if (!state.engineRunning) {
    phase = 'STOPPED';
    statusLabel = 'ENGINE STOPPED';
  } else {
    const blocker = getEffectiveExecutionBlocker();
    const transientActivePhases: EngineLifecyclePhase[] = [
      'EVALUATING_MARKETS',
      'TRADE_EXECUTED',
      'POSITION_BEING_MANAGED',
      'POSITION_CLOSED',
      'RESUMING_MARKET_SCAN',
    ];
    if (!transientActivePhases.includes(phase)) {
      if (blocker) {
        phase = 'BLOCKED';
        blockedReason = blocker;
      } else if (activeOpenCount > 0) {
        phase = 'POSITION_BEING_MANAGED';
      } else {
        phase = 'CONTINUOUS_SCANNER_ACTIVE';
      }
    } else if (blocker && phase !== 'POSITION_BEING_MANAGED') {
      phase = 'BLOCKED';
      blockedReason = blocker;
    }

    const phaseLabels: Record<EngineLifecyclePhase, string> = {
      ENGINE_RUNNING: 'ENGINE RUNNING',
      CONTINUOUS_SCANNER_ACTIVE: 'CONTINUOUS SCANNER ACTIVE',
      EVALUATING_MARKETS: 'EVALUATING MARKETS',
      TRADE_EXECUTED: 'TRADE EXECUTED',
      POSITION_BEING_MANAGED: 'POSITION BEING MANAGED',
      POSITION_CLOSED: 'POSITION CLOSED',
      RESUMING_MARKET_SCAN: 'RESUMING MARKET SCAN',
      BLOCKED: `BLOCKED — ${blockedReason || 'Execution paused'}`,
      STOPPED: 'ENGINE STOPPED',
    };
    statusLabel = phaseLabels[phase];
  }

  return {
    engineRunning: state.engineRunning && !state.emergencyStopped,
    continuousScannerActive: state.engineRunning && !state.emergencyStopped,
    phase,
    statusLabel,
    blockedReason,
    activeOpenPositions: activeOpenCount,
    scannerTickCount: engineLifecycle.scannerTickCount,
    lastScanStartedAtMs: engineLifecycle.lastScanStartedAtMs,
    lastScanCompletedAtMs: engineLifecycle.lastScanCompletedAtMs,
    lastTradeExecutedAtMs: engineLifecycle.lastTradeExecutedAtMs,
    lastPositionClosedAtMs: engineLifecycle.lastPositionClosedAtMs,
    lastLifecycleMessage: engineLifecycle.lastLifecycleMessage,
    lastClosedTradeSummary: engineLifecycle.lastClosedTradeSummary,
  };
}

function withLatestBridgeLogs(diag: BridgeDiagnostics): BridgeDiagnostics {
  return {
    ...diag,
    recentLogs: bridgeRequestLogs.slice(0, 40),
  };
}

async function refreshBridgeHealth(): Promise<BridgeDiagnostics> {
  if (inFlightHealthPromise) {
    return inFlightHealthPromise;
  }

  inFlightHealthPromise = (async () => {
    const start = Date.now();
    try {
      const data = await fetchFromBridge<{
        status: string;
        terminalConnected: boolean;
        terminalPath: string;
        terminalBuild: number;
        mt5TradeAllowed: boolean;
        algoTradingEnabledInMt5: boolean;
        accountLogin?: number;
        accountServer?: string;
        accountTradeMode: AccountMode;
      }>('/health', undefined, 8000, { retries: state.bridge.status === 'CONNECTED' ? 1 : 0 });

      state.bridge = withLatestBridgeLogs({
        status: 'CONNECTED',
        bridgeUrl,
        dataSource: data.terminalConnected ? 'MT5_LOCAL_BRIDGE' : 'MT5_UNAVAILABLE',
        terminalConnected: Boolean(data.terminalConnected),
        terminalPath: data.terminalPath,
        terminalBuild: data.terminalBuild,
        lastHeartbeatMs: Date.now(),
        roundTripMs: Date.now() - start,
        mt5TradeAllowed: Boolean(data.mt5TradeAllowed),
        algoTradingEnabledInMt5: Boolean(data.algoTradingEnabledInMt5),
        accountLogin: data.accountLogin ?? state.bridge.accountLogin ?? null,
        accountServer: data.accountServer ?? state.bridge.accountServer ?? null,
        accountTradeMode: data.accountTradeMode ?? state.bridge.accountTradeMode ?? null,
        lastError: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Bridge unreachable';
      const isAuth =
        (err instanceof BridgeRequestError && (err.httpStatus === 401 || err.httpStatus === 403)) ||
        message.includes('HTTP 401');
      const offlineSource: DataSourceMode =
        state.allowOfflineSandbox && state.requestedMode === 'DEMO'
          ? 'HISTORICAL_SANDBOX_FEED'
          : 'MT5_UNAVAILABLE';
      state.bridge = withLatestBridgeLogs({
        status: isAuth ? 'AUTH_ERROR' : 'DISCONNECTED',
        bridgeUrl,
        dataSource: offlineSource,
        terminalConnected: false,
        terminalPath: null,
        terminalBuild: null,
        lastHeartbeatMs: state.bridge.lastHeartbeatMs,
        roundTripMs: null,
        mt5TradeAllowed: false,
        algoTradingEnabledInMt5: false,
        accountLogin: null,
        accountServer: null,
        accountTradeMode: null,
        lastError: message,
      });
    } finally {
      inFlightHealthPromise = null;
    }
    return state.bridge;
  })();

  return inFlightHealthPromise;
}

async function verifyBridgeConnectivityAndAccount(): Promise<{
  connected: boolean;
  account: AccountInfo | null;
}> {
  const bridge = await refreshBridgeHealth();
  if (bridge.status !== 'CONNECTED') {
    return { connected: false, account: null };
  }

  try {
    const account = await getActiveAccount();
    state.bridge.accountLogin = account.login;
    state.bridge.accountServer = account.server;
    state.bridge.accountTradeMode = account.tradeMode;

    if (state.requestedMode === 'REAL' && account.tradeMode !== 'REAL') {
      throw new Error(
        `Safety block: App is in REAL mode, but MT5 terminal is logged into ${account.tradeMode} account #${account.login} (${account.server}).`
      );
    }

    return { connected: true, account };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : 'MT5 bridge /health succeeded, but active Exness account verification failed.';
    state.bridge.dataSource = 'MT5_DATA_ERROR';
    state.bridge.lastError = msg;
    state.bridge = withLatestBridgeLogs(state.bridge);
    throw new Error(msg);
  }
}

async function getActiveAccount(allowCachedFallback = false): Promise<AccountInfo> {
  if (state.bridge.status === 'CONNECTED') {
    try {
      const mt5Acc = await fetchFromBridge<
        Omit<
          AccountInfo,
          'dailyStartEquity' | 'highWaterEquity' | 'dailyPnl' | 'dailyPnlPct' | 'drawdownPct'
        >
      >('/account', undefined, 8000, { retries: 1 });

      const utcDate = new Date().toISOString().slice(0, 10);
      const acctKey = `${mt5Acc.login}:${mt5Acc.server}`;
      const existing = liveAccountBaselines.get(acctKey);
      const previousDailyStartEquity =
        existing && existing.utcDate === utcDate ? existing.dailyStartEquity : undefined;
      const previousHighWaterEquity = existing?.highWaterEquity;

      const metrics = computeAccountRiskMetrics({
        balance: mt5Acc.balance,
        equity: mt5Acc.equity,
        realizedPnlToday: mt5Acc.realizedPnlToday ?? 0,
        floatingPnl: mt5Acc.floatingPnl ?? Number((mt5Acc.equity - mt5Acc.balance).toFixed(2)),
        previousDailyStartEquity,
        previousHighWaterEquity,
        baselineSource: 'MT5_ACCOUNT_DEALS_UTC',
      });

      liveAccountBaselines.set(acctKey, {
        utcDate,
        dailyStartEquity: metrics.dailyStartEquity,
        highWaterEquity: metrics.highWaterEquity,
      });

      const resolved: AccountInfo = {
        ...mt5Acc,
        ...metrics,
      };
      lastKnownLiveAccount = resolved;
      lastLiveAccountSnapshot = {
        balance: resolved.balance,
        realizedPnlToday: resolved.realizedPnlToday ?? 0,
        equity: resolved.equity,
      };
      return resolved;
    } catch (err) {
      if (allowCachedFallback && lastKnownLiveAccount) {
        return lastKnownLiveAccount;
      }
      throw new Error(
        `Failed to fetch live MT5 account telemetry: ${err instanceof Error ? err.message : 'Unknown error'}`
      );
    }
  }

  // Recompute sandbox equity from open paper positions (only used when bridge is offline)
  const specs = buildSandboxSymbolSpecs(Date.now());
  let floating = 0;
  let usedMargin = 0;
  for (const pos of state.openPositions) {
    const spec = specs.find((s) => s.symbol === pos.symbol);
    if (spec) {
      const mktPrice = pos.direction === 'BUY' ? spec.bid : spec.ask;
      pos.currentPrice = mktPrice;
      const diff = pos.direction === 'BUY' ? mktPrice - pos.openPrice : pos.openPrice - mktPrice;
      pos.profit = Number(
        ((diff / spec.tickSize) * spec.tickValue * pos.volume).toFixed(2)
      );
      const riskDist = Math.abs(pos.openPrice - pos.initialStopLoss);
      pos.currentR = riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0;
      usedMargin += pos.volume * spec.marginInitial;
    }
    floating += pos.profit;
  }

  const equity = Number((state.sandboxAccount.balance + floating).toFixed(2));
  const realizedSandboxToday = state.closedTrades.reduce((acc, t) => acc + t.profit, 0);
  const metrics = computeAccountRiskMetrics({
    balance: state.sandboxAccount.balance,
    equity,
    realizedPnlToday: realizedSandboxToday,
    floatingPnl: floating,
    previousDailyStartEquity: state.sandboxAccount.dailyStartEquity,
    previousHighWaterEquity: state.sandboxAccount.highWaterEquity,
    baselineSource: 'SANDBOX_PAPER_LEDGER',
  });

  state.sandboxAccount.equity = equity;
  state.sandboxAccount.margin = Number(usedMargin.toFixed(2));
  state.sandboxAccount.freeMargin = Number((equity - usedMargin).toFixed(2));
  state.sandboxAccount.marginLevel = usedMargin > 0 ? Number(((equity / usedMargin) * 100).toFixed(1)) : 0;
  state.sandboxAccount.highWaterEquity = metrics.highWaterEquity;
  state.sandboxAccount.realizedPnlToday = metrics.realizedPnlToday;
  state.sandboxAccount.floatingPnl = metrics.floatingPnl;
  state.sandboxAccount.baselineSource = metrics.baselineSource;
  state.sandboxAccount.dailyPnl = metrics.dailyPnl;
  state.sandboxAccount.dailyPnlPct = metrics.dailyPnlPct;
  state.sandboxAccount.drawdownPct = metrics.drawdownPct;

  return { ...state.sandboxAccount };
}

function enrichLivePositions(rawPositions: OpenPosition[]): OpenPosition[] {
  return rawPositions.map((pos) => {
    const tracked = trackedLivePositions.get(pos.ticket);
    const initialStopLoss =
      tracked && tracked.initialStopLoss > 0
        ? tracked.initialStopLoss
        : pos.stopLoss > 0
          ? pos.stopLoss
          : pos.initialStopLoss;
    const riskDist = initialStopLoss > 0 ? Math.abs(pos.openPrice - initialStopLoss) : 0;
    const diff =
      pos.direction === 'BUY'
        ? pos.currentPrice - pos.openPrice
        : pos.openPrice - pos.currentPrice;
    const currentR = riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0;
    return {
      ...pos,
      initialStopLoss,
      breakEvenApplied: tracked?.breakEvenApplied ?? pos.breakEvenApplied,
      trailingStopActive: tracked?.trailingStopActive ?? pos.trailingStopActive,
      currentR,
    };
  });
}

async function getActivePositions(): Promise<{ positions: OpenPosition[]; orders: PendingOrder[] }> {
  if (state.bridge.status === 'CONNECTED') {
    const live = await fetchFromBridge<{
      positions: OpenPosition[];
      orders: PendingOrder[];
    }>('/positions', undefined, 8000);
    return {
      positions: enrichLivePositions(live.positions),
      orders: live.orders,
    };
  }
  return {
    positions: state.openPositions,
    orders: state.pendingOrders,
  };
}

async function getMarketUniverse(): Promise<{
  specs: ExnessSymbolSpec[];
  dataSource: DataSourceMode;
}> {
  if (state.bridge.status === 'CONNECTED') {
    let res: {
      symbols: ExnessSymbolSpec[];
      bridgeFetchedAtMs?: number;
      accountLogin?: number;
      accountServer?: string;
      accountTradeMode?: AccountMode;
    };
    try {
      res = await fetchFromBridge<{
        symbols: ExnessSymbolSpec[];
        xauusdSymbols?: string[];
        bridgeFetchedAtMs?: number;
        accountLogin?: number;
        accountServer?: string;
        accountTradeMode?: AccountMode;
      }>('/symbols?limit=60', undefined, 25000, { retries: 1 });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'MT5 bridge /symbols retrieval failed';
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = message;
      state.bridge = withLatestBridgeLogs(state.bridge);
      throw new Error(message);
    }
    if (!res.symbols || res.symbols.length === 0) {
      const msg =
        'MT5 bridge connected, but /symbols returned 0 tradable symbols with live bid/ask quotes. Add symbols to Market Watch in Exness MT5.';
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = msg;
      state.bridge = withLatestBridgeLogs(state.bridge);
      throw new Error(msg);
    }
    const nowMs = Date.now();
    const validSpecs = res.symbols.filter(
      (s) =>
        Number.isFinite(s.bid) &&
        Number.isFinite(s.ask) &&
        s.bid > 0 &&
        s.ask >= s.bid &&
        (s.tickTimestampMs > 0 || (s.bridgeFetchedAtMs ?? 0) > 0)
    );
    if (validSpecs.length === 0) {
      const msg = 'MT5 /symbols returned quotes with invalid bid/ask or timestamps.';
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = msg;
      state.bridge = withLatestBridgeLogs(state.bridge);
      throw new Error(msg);
    }
    for (const spec of validSpecs) {
      if (!spec.bridgeFetchedAtMs) spec.bridgeFetchedAtMs = res.bridgeFetchedAtMs ?? nowMs;
      symbolSpecCache.set(spec.symbol, spec);
    }
    if (res.accountLogin) state.bridge.accountLogin = res.accountLogin;
    if (res.accountServer) state.bridge.accountServer = res.accountServer;
    if (res.accountTradeMode) state.bridge.accountTradeMode = res.accountTradeMode;
    state.bridge.dataSource = 'MT5_LOCAL_BRIDGE';
    state.bridge.lastError = null;
    state.bridge = withLatestBridgeLogs(state.bridge);
    return { specs: validSpecs, dataSource: 'MT5_LOCAL_BRIDGE' };
  }

  if (state.allowOfflineSandbox && state.requestedMode === 'DEMO') {
    state.bridge.dataSource = 'HISTORICAL_SANDBOX_FEED';
    state.bridge = withLatestBridgeLogs(state.bridge);
    return {
      specs: buildSandboxSymbolSpecs(Date.now()),
      dataSource: 'HISTORICAL_SANDBOX_FEED',
    };
  }

  state.bridge.dataSource = 'MT5_UNAVAILABLE';
  state.bridge = withLatestBridgeLogs(state.bridge);
  throw new Error(
    state.bridge.lastError ||
      'Live MT5 bridge is disconnected. Connect MT5 bridge or explicitly enable Offline Sandbox Demo.'
  );
}

interface CachedCandleSeries {
  utcBucket: number;
  latestClosedTime: number;
  fetchedAtMs: number;
  retryAfterMs?: number;
  candles: Candle[];
}

const candleSeriesCache = new Map<string, CachedCandleSeries>();
// Tracks latest closed bar time evaluated by the automated scanner per (symbol, timeframe, strategySignature)
// so each genuinely new completed candle is processed once while still allowing immediate evaluation of un-evaluated valid bars.
const evaluatedClosedBarByKey = new Map<string, number>();

function getTimeframeBucket(tf: Timeframe, nowSec = Math.floor(Date.now() / 1000)): number {
  const tfSec = timeframeToSeconds(tf);
  return Math.floor(nowSec / tfSec);
}

function getNextCandleCloseTime(tf: Timeframe, nowSec = Math.floor(Date.now() / 1000)): number {
  const tfSec = timeframeToSeconds(tf);
  return (Math.floor(nowSec / tfSec) + 1) * tfSec;
}

function formatUtcTimestamp(unixSec: number | null | undefined): string {
  if (!unixSec || !Number.isFinite(unixSec) || unixSec <= 0) return 'none';
  return `${new Date(unixSec * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function buildDiagnosticForSetup(params: {
  evaluation: SignalEvaluation;
  strategyName?: string;
  conditionsFailed: string[];
  duplicateStatus: DuplicateSignalStatus;
  priorEvaluatedClosedBarTime?: number;
  riskEval?: ReturnType<typeof evaluateRiskAndSize>;
  autoTradeArmed: boolean;
  emergencyStopped: boolean;
  quoteStaleReason?: string | null;
}): NonExecutionDiagnostic {
  const {
    evaluation,
    strategyName,
    conditionsFailed,
    duplicateStatus,
    riskEval,
    autoTradeArmed,
    emergencyStopped,
    quoteStaleReason,
  } = params;
  const tf = evaluation.timeframe;
  const stratLabel = strategyName || `ExnessConfluence (${tf}/${evaluation.contextTimeframe})`;
  const closedBarSec = evaluation.snapshot.closedBarTime > 0 ? evaluation.snapshot.closedBarTime : null;
  const nextCloseSec = getNextCandleCloseTime(tf);
  const closedBarFullUtc = formatUtcTimestamp(closedBarSec);
  const nextCloseFullUtc = formatUtcTimestamp(nextCloseSec);
  const bias = evaluation.directionalBias;
  const reqThreshold =
    evaluation.requiredThreshold ??
    bias?.requiredThreshold ??
    getRequiredConfluenceScore(state.strategy, evaluation.accountMode ?? state.requestedMode);
  const evalDir = evaluation.evaluatedDirection ?? bias?.direction ?? 'BUY';
  const matchScore = evaluation.matchingScore ?? bias?.score ?? evaluation.passedCount;
  const modeLabel = evaluation.accountMode ?? state.requestedMode;
  const biasTag = bias
    ? `${evalDir} ${matchScore}/${bias.totalRules} (Req ${reqThreshold}/${bias.totalRules} ${modeLabel} · ${bias.basis})`
    : `HTF ${evaluation.snapshot.htfBias}`;

  // 1. Data Warning: Insufficient/incomplete market history or stale quote
  if (evaluation.dataQuality && (!evaluation.dataQuality.hasValidClosedBar || !evaluation.dataQuality.warmupComplete)) {
    const reason =
      evaluation.dataQuality.insufficientDataReason ||
      `Incomplete ${tf} history (${evaluation.dataQuality.closedBarsAvailable}/${evaluation.dataQuality.requiredClosedBars} closed bars).`;
    return {
      category: 'MARKET_DATA_UNAVAILABLE',
      label: 'Data Warning: Insufficient history',
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} · ${reason} Last completed candle: ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  if (quoteStaleReason) {
    return {
      category: 'MARKET_DATA_UNAVAILABLE',
      label: 'Data Warning: Stale quote',
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} · ${quoteStaleReason} Last completed candle: ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  // 2. Bias Only (Not Entry Eligible): Valid completed candle evaluated, threshold not met
  if (evaluation.signal === 'NONE') {
    if (duplicateStatus.duplicateBlocked) {
      return {
        category: 'DUPLICATE_SIGNAL',
        label: 'Blocked: Duplicate / bar traded',
        detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} · ${duplicateStatus.reason}. Last completed candle: ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
        lastClosedBarSec: closedBarSec,
        nextCandleCloseSec: nextCloseSec,
        strategyName: stratLabel,
      };
    }

    const failedSummary =
      conditionsFailed.length > 0
        ? conditionsFailed.slice(0, 3).join('; ')
        : 'Directional lead / confluence threshold not satisfied';

    return {
      category: 'NO_VALID_SETUP',
      label: `Bias Only (${matchScore}/${evaluation.totalRules} < ${reqThreshold}/${evaluation.totalRules})`,
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} (Entry Not Eligible: ${evalDir} scored ${matchScore}/${evaluation.totalRules} vs ${modeLabel} threshold ${reqThreshold}/${evaluation.totalRules} on ${closedBarFullUtc}; unmet: ${failedSummary}). Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  // 3. Blocked: Identifiable risk, spread, margin, mode, or duplicate execution restriction
  if (riskEval && !riskEval.approved) {
    if (riskEval.duplicateStatus.duplicateBlocked) {
      return {
        category: 'DUPLICATE_SIGNAL',
        label: 'Blocked: Duplicate / open position',
        detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} · ${riskEval.duplicateStatus.reason}. Last completed candle: ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
        lastClosedBarSec: closedBarSec,
        nextCandleCloseSec: nextCloseSec,
        strategyName: stratLabel,
      };
    }
    const failedIds = new Set(riskEval.checks.filter((c) => !c.passed).map((c) => c.id));
    if (failedIds.has('STALE_PRICE_CHECK') || failedIds.has('BRIDGE_HEARTBEAT')) {
      return {
        category: 'MARKET_DATA_UNAVAILABLE',
        label: 'Data Warning: Stale / offline quote',
        detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${biasTag} · ${riskEval.rejectionReason || 'Market quote stale or MT5 bridge unavailable.'} Last completed candle: ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
        lastClosedBarSec: closedBarSec,
        nextCandleCloseSec: nextCloseSec,
        strategyName: stratLabel,
      };
    }
    return {
      category: 'RISK_OR_MARGIN_REJECTION',
      label: 'Blocked: Risk / spread / margin',
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · ${evaluation.signal} (${matchScore}/${evaluation.totalRules} >= ${reqThreshold}/${evaluation.totalRules} ${modeLabel}) on ${closedBarFullUtc} blocked by ${riskEval.rejectionReason || 'risk/margin safeguard'}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  if (emergencyStopped) {
    return {
      category: 'RISK_OR_MARGIN_REJECTION',
      label: 'Blocked: Emergency Stop',
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · Emergency Stop is engaged; ${evaluation.signal} (${matchScore}/${evaluation.totalRules}) setup on ${closedBarFullUtc} halted. Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  // 4. Entry Ready (Auto-Trade Off) or Executed
  if (!autoTradeArmed) {
    return {
      category: 'SIGNAL_READY_AUTO_DISARMED',
      label: `${evaluation.signal}: Entry Ready (${matchScore}/${evaluation.totalRules} · Auto Off)`,
      detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · Valid ${evaluation.signal} (${matchScore}/${evaluation.totalRules} >= ${reqThreshold}/${evaluation.totalRules} ${modeLabel}) confirmed on completed candle ${closedBarFullUtc} (Auto-Trade disarmed; manual execution ready). Next ${tf} boundary: ${nextCloseFullUtc}.`,
      lastClosedBarSec: closedBarSec,
      nextCandleCloseSec: nextCloseSec,
      strategyName: stratLabel,
    };
  }

  return {
    category: 'EXECUTED',
    label: `${evaluation.signal}: Entry Executed (${matchScore}/${evaluation.totalRules})`,
    detail: `${evaluation.symbol} · ${stratLabel} · ${tf} · Confirmed ${evaluation.signal} (${matchScore}/${evaluation.totalRules} >= ${reqThreshold}/${evaluation.totalRules} ${modeLabel}) setup executed on completed candle ${closedBarFullUtc}. Next ${tf} boundary: ${nextCloseFullUtc}.`,
    lastClosedBarSec: closedBarSec,
    nextCandleCloseSec: nextCloseSec,
    strategyName: stratLabel,
  };
}

async function getSymbolCandles(
  symbol: string,
  tf: Timeframe,
  count: number,
  expectedDataSource: DataSourceMode,
  signal?: AbortSignal,
  forceRefresh = false
): Promise<Candle[]> {
  if (expectedDataSource === 'MT5_LOCAL_BRIDGE') {
    const tfSec = timeframeToSeconds(tf);
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    const utcBucket = getTimeframeBucket(tf, nowSec);
    const expectedLatestClosedTime = (utcBucket - 1) * tfSec;
    const cacheKey = `${expectedDataSource}:${symbol}:${tf}:${count}`;
    const cached = candleSeriesCache.get(cacheKey);

    if (!forceRefresh && cached && cached.candles.length > 0) {
      const bucketCurrentAndComplete =
        cached.utcBucket === utcBucket && cached.latestClosedTime >= expectedLatestClosedTime;
      const inShortRetryWindow = cached.retryAfterMs !== undefined && nowMs < cached.retryAfterMs;
      if (bucketCurrentAndComplete || inShortRetryWindow) {
        return cached.candles;
      }
    }

    const endpoint = `/candles/${encodeURIComponent(symbol)}?timeframe=${tf}&count=${count}`;
    const res = await fetchFromBridge<{
      candles: Candle[];
      visible?: boolean;
      accountLogin?: number;
      accountServer?: string;
    }>(endpoint, undefined, 25000, {
      retries: 1,
      signal,
      symbol,
      timeframe: tf,
    });
    if (!res.candles || res.candles.length === 0) {
      throw new Error(`MT5 bridge returned empty ${tf} candles for ${symbol}`);
    }
    const latest = res.candles[res.candles.length - 1];
    if (!Number.isFinite(latest.close) || latest.time <= 0) {
      throw new Error(`MT5 bridge returned invalid ${tf} candle data for ${symbol}`);
    }

    const closedBars = res.candles.filter((c) => c.isClosed);
    const latestClosedTime = closedBars[closedBars.length - 1]?.time ?? 0;
    const hasCompletedCurrentBoundary = latestClosedTime >= expectedLatestClosedTime;

    candleSeriesCache.set(cacheKey, {
      utcBucket: hasCompletedCurrentBoundary ? utcBucket : (cached?.utcBucket ?? utcBucket - 1),
      latestClosedTime,
      fetchedAtMs: nowMs,
      retryAfterMs: hasCompletedCurrentBoundary ? undefined : nowMs + 15000,
      candles: res.candles,
    });
    return res.candles;
  }

  if (expectedDataSource === 'HISTORICAL_SANDBOX_FEED') {
    return generateSandboxCandles(symbol, tf, count, Math.floor(Date.now() / 1000));
  }

  throw new Error(`Cannot load candles for ${symbol} (${tf}): data source is ${expectedDataSource}`);
}

async function evaluateSymbolSetup(
  spec: ExnessSymbolSpec,
  dataSource: DataSourceMode,
  signal?: AbortSignal,
  forceRefresh = false
): Promise<{
  evaluation: SignalEvaluation;
  execCandles: Candle[];
}> {
  const execTf = state.strategy.executionTimeframe;
  const contextTf = state.strategy.contextTimeframe;

  // Fetch timeframes sequentially per symbol, reusing cached closed candles unless a new timeframe bar closed or forceRefresh is true
  const execCandles = await getSymbolCandles(
    spec.symbol,
    execTf,
    280,
    dataSource,
    signal,
    forceRefresh
  );

  const htfCandles =
    contextTf === execTf
      ? execCandles
      : await getSymbolCandles(spec.symbol, contextTf, 240, dataSource, signal, forceRefresh);

  const h1Candles =
    execTf === 'H1'
      ? execCandles
      : contextTf === 'H1'
        ? htfCandles
        : await getSymbolCandles(spec.symbol, 'H1', 120, dataSource, signal, forceRefresh);

  const d1Candles =
    execTf === 'D1'
      ? execCandles
      : contextTf === 'D1'
        ? htfCandles
        : await getSymbolCandles(spec.symbol, 'D1', 60, dataSource, signal, forceRefresh);

  // Strictly pick latest CLOSED candle
  let evalIdx = execCandles.length - 1;
  while (evalIdx > 0 && !execCandles[evalIdx].isClosed) {
    evalIdx--;
  }

  const evaluation = evaluateConfluenceAtBar({
    spec,
    execCandles,
    evalIdx,
    htfCandles,
    h1Candles,
    d1Candles,
    config: state.strategy,
    accountMode: state.requestedMode,
    nowMs: Date.now(),
  });

  return { evaluation, execCandles };
}

async function mapInBatches<T, R>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const settled = await Promise.allSettled(chunk.map(worker));
    out.push(...settled);
  }
  return out;
}

async function requestGeminiConfirmation(
  signalEval: SignalEvaluation,
  spec: ExnessSymbolSpec
): Promise<AiAdvisoryResult> {
  if (!state.strategy.enableAiConfirmation) {
    return {
      enabled: false,
      verdict: 'SKIPPED',
      rationale: 'Optional external AI confirmation disabled; deterministic engine primary.',
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return {
      enabled: true,
      verdict: 'ERROR',
      rationale:
        'GEMINI_API_KEY is not configured in Settings > Secrets. Deterministic rules remain primary and AI confirmation could not run.',
    };
  }

  const start = Date.now();
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const prompt = JSON.stringify({
      role: 'Qualitative Risk & Structure Reviewer (cannot override risk limits)',
      symbol: spec.symbol,
      category: spec.category,
      timeframe: signalEval.timeframe,
      contextTimeframe: signalEval.contextTimeframe,
      deterministicSignal: signalEval.signal,
      entryPrice: signalEval.entryPrice,
      stopLoss: signalEval.stopLoss,
      takeProfit: signalEval.takeProfit,
      spreadPoints: spec.spreadPoints,
      snapshot: {
        emaFast: signalEval.snapshot.emaFast,
        emaSlow: signalEval.snapshot.emaSlow,
        smaConfirm: signalEval.snapshot.smaConfirm,
        htfBias: signalEval.snapshot.htfBias,
        adrConsumedPct: signalEval.snapshot.adrConsumedPct,
        dailyBoxPosPct: signalEval.snapshot.dailyRangeBox.positionPct,
        bodyMomentumNetRatio: signalEval.snapshot.bodyMomentum.netRatio,
        engulfingVolume: signalEval.snapshot.engulfing.candleVolume,
        maxPriorFiveVol: signalEval.snapshot.engulfing.maxPriorFiveVolume,
        hourlyPivotPP: signalEval.snapshot.hourlyPivots.pp,
      },
      rulesSummary: signalEval.rules.map((r) => ({
        label: r.label,
        passed: r.passed,
        actual: r.actual,
      })),
    });

    const GEMINI_TIMEOUT_MS = 10000;
    let geminiTimer: NodeJS.Timeout | undefined;
    const response = await Promise.race([
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Review this deterministic Exness MT5 setup strictly for structural quality, pivot headroom, and ADR exhaustion risks. Never claim guaranteed profits.\n\n${prompt}`,
        config: {
          systemInstruction:
            'You are a conservative institutional trading risk reviewer. Evaluate technical confluence quality objectively. Output strict JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdict: {
                type: Type.STRING,
                description: 'Must be CONFIRM or VETO',
              },
              confidence: {
                type: Type.NUMBER,
                description: 'Confidence score between 0.0 and 1.0',
              },
              rationale: {
                type: Type.STRING,
                description: 'Concise 1-2 sentence technical rationale',
              },
            },
            required: ['verdict', 'confidence', 'rationale'],
          },
        },
      }),
      new Promise<never>((_, reject) => {
        geminiTimer = setTimeout(
          () => reject(new Error(`Gemini confirmation timed out after ${GEMINI_TIMEOUT_MS}ms`)),
          GEMINI_TIMEOUT_MS
        );
      }),
    ]).finally(() => {
      if (geminiTimer) clearTimeout(geminiTimer);
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      verdict?: string;
      confidence?: number;
      rationale?: string;
    };
    const verdict =
      parsed.verdict === 'CONFIRM' &&
      (parsed.confidence ?? 0) >= state.strategy.aiConfidenceMin
        ? 'CONFIRM'
        : 'VETO';

    return {
      enabled: true,
      verdict,
      confidence: Number((parsed.confidence ?? 0).toFixed(2)),
      rationale: parsed.rationale || 'Structured AI review completed.',
      model: 'gemini-4-hydrogen',
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      enabled: true,
      verdict: 'ERROR',
      rationale: err instanceof Error ? err.message : 'Gemini AI confirmation call failed.',
      latencyMs: Date.now() - start,
    };
  }
}

async function executeTradeWithGuardrails(params: {
  spec: ExnessSymbolSpec;
  signalEval: SignalEvaluation;
  dataSource: DataSourceMode;
  openPositions: OpenPosition[];
  requireAiGate: boolean;
  sourceAction: 'AUTO' | 'MANUAL';
}): Promise<{ executed: boolean; audit: AuditTrailEntry; position?: OpenPosition }> {
  const { spec, signalEval, dataSource, openPositions, requireAiGate } = params;
  const account = await getActiveAccount();
  const strategySignature = computeStrategySignature(state.strategy, state.requestedMode);
  const reqThreshold =
    signalEval.requiredThreshold ?? getRequiredConfluenceScore(state.strategy, state.requestedMode);
  const evalDir = signalEval.evaluatedDirection ?? signalEval.directionalBias?.direction ?? 'BUY';
  const matchScore = signalEval.matchingScore ?? signalEval.passedCount;
  const buyScore = signalEval.buyScore ?? signalEval.directionalBias?.buyScore ?? 0;
  const sellScore = signalEval.sellScore ?? signalEval.directionalBias?.sellScore ?? 0;
  const conditionsPassed = signalEval.rules.filter((r) => r.passed).map((r) => r.label);
  const conditionsFailed = signalEval.rules
    .filter((r) => !r.passed)
    .map((r) => `${r.label} (${r.actual})`);
  const marketTimestampMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;

  // 1. Deterministic Confluence Gate (AI cannot force a trade if strategy fails)
  if (signalEval.signal === 'NONE') {
    const duplicateStatus = evaluateDuplicateSignalStatus({
      symbol: spec.symbol,
      direction: 'NONE',
      timeframe: signalEval.timeframe,
      strategySignature,
      closedBarTime: signalEval.snapshot.closedBarTime,
      openPositions,
      recentExecutions: state.recentExecutions,
    });
    const diagnostic = buildDiagnosticForSetup({
      evaluation: signalEval,
      strategyName: strategySignature,
      conditionsFailed,
      duplicateStatus,
      autoTradeArmed: state.autoTradeArmed,
      emergencyStopped: state.emergencyStopped,
    });
    const exactReason = diagnostic.detail;
    const audit: AuditTrailEntry = {
      id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      symbol: spec.symbol,
      timeframe: signalEval.timeframe,
      contextTimeframe: signalEval.contextTimeframe,
      strategyName: strategySignature,
      dataSource,
      marketTimestampMs,
      closedBarTime: signalEval.snapshot.closedBarTime,
      accountMode: state.requestedMode,
      direction: 'NONE',
      evaluatedDirection: evalDir,
      matchingScore: matchScore,
      buyScore,
      sellScore,
      requiredThreshold: reqThreshold,
      totalRules: signalEval.totalRules,
      decision: 'REJECTED_STRATEGY',
      summary: `Bias-only / confluence below ${state.requestedMode} threshold (${evalDir} ${matchScore}/${signalEval.totalRules} < ${reqThreshold}/${signalEval.totalRules}).`,
      exactReason,
      diagnostic,
      conditionsPassed,
      conditionsFailed,
      duplicateStatus,
      rules: signalEval.rules,
      riskChecks: [],
    };
    pushAudit(audit);
    return { executed: false, audit };
  }

  // 2. Risk & Mode Guardrails (AI cannot override risk controls!)
  const bridgeRequiredOk =
    state.requestedMode === 'DEMO'
      ? state.bridge.status === 'CONNECTED' || !state.risk.pauseOnConnectionLoss || dataSource === 'HISTORICAL_SANDBOX_FEED'
      : state.bridge.status === 'CONNECTED';

  const riskEval = evaluateRiskAndSize({
    signalEval,
    spec,
    account,
    requestedMode: state.requestedMode,
    realModeConfirmed: state.realModeConfirmed,
    emergencyStopped: state.emergencyStopped,
    bridgeConnected: bridgeRequiredOk,
    openPositions,
    recentExecutions: state.recentExecutions,
    risk: state.risk,
    strategySignature,
  });

  if (!riskEval.approved) {
    const isModeMismatch = riskEval.checks.some(
      (c) => c.id === 'ACCOUNT_MODE_GUARD' && !c.passed
    );
    const diagnostic = buildDiagnosticForSetup({
      evaluation: signalEval,
      strategyName: strategySignature,
      conditionsFailed,
      duplicateStatus: riskEval.duplicateStatus,
      riskEval,
      autoTradeArmed: state.autoTradeArmed,
      emergencyStopped: state.emergencyStopped,
    });
    const exactReason = diagnostic.detail;
    const audit: AuditTrailEntry = {
      id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      symbol: spec.symbol,
      timeframe: signalEval.timeframe,
      contextTimeframe: signalEval.contextTimeframe,
      strategyName: strategySignature,
      dataSource,
      marketTimestampMs,
      closedBarTime: signalEval.snapshot.closedBarTime,
      accountMode: state.requestedMode,
      direction: signalEval.signal,
      evaluatedDirection: evalDir,
      matchingScore: matchScore,
      buyScore,
      sellScore,
      requiredThreshold: reqThreshold,
      totalRules: signalEval.totalRules,
      decision: isModeMismatch ? 'BLOCKED_MODE_MISMATCH' : 'REJECTED_RISK',
      summary: exactReason,
      exactReason,
      diagnostic,
      conditionsPassed,
      conditionsFailed,
      duplicateStatus: riskEval.duplicateStatus,
      lotSize: riskEval.lotSize,
      entryPrice: signalEval.entryPrice ?? undefined,
      stopLoss: signalEval.stopLoss ?? undefined,
      takeProfit: signalEval.takeProfit ?? undefined,
      rules: signalEval.rules,
      riskChecks: riskEval.checks,
    };
    pushAudit(audit);
    return { executed: false, audit };
  }

  // 3. Optional External AI Confirmation (cannot override failed risk or strategy)
  let aiAdvisory: AiAdvisoryResult | undefined;
  if (requireAiGate && state.strategy.enableAiConfirmation) {
    aiAdvisory = await requestGeminiConfirmation(signalEval, spec);
    if (aiAdvisory.verdict === 'VETO') {
      const exactReason = `Optional Gemini advisory vetoed setup (confidence ${aiAdvisory.confidence ?? 0}): ${aiAdvisory.rationale}`;
      const audit: AuditTrailEntry = {
        id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        symbol: spec.symbol,
        timeframe: signalEval.timeframe,
        contextTimeframe: signalEval.contextTimeframe,
        strategyName: strategySignature,
        dataSource,
        marketTimestampMs,
        closedBarTime: signalEval.snapshot.closedBarTime,
        accountMode: state.requestedMode,
        direction: signalEval.signal,
        evaluatedDirection: evalDir,
        matchingScore: matchScore,
        buyScore,
        sellScore,
        requiredThreshold: reqThreshold,
        totalRules: signalEval.totalRules,
        decision: 'REJECTED_AI_VETO',
        summary: exactReason,
        exactReason,
        diagnostic: {
          category: 'NO_VALID_SETUP',
          label: 'No valid strategy setup',
          detail: exactReason,
        },
        conditionsPassed,
        conditionsFailed,
        duplicateStatus: riskEval.duplicateStatus,
        lotSize: riskEval.lotSize,
        entryPrice: signalEval.entryPrice ?? undefined,
        stopLoss: signalEval.stopLoss ?? undefined,
        takeProfit: signalEval.takeProfit ?? undefined,
        rules: signalEval.rules,
        riskChecks: riskEval.checks,
        aiAdvisory,
      };
      pushAudit(audit);
      return { executed: false, audit };
    }
  }

  // 4. Execution: Live MT5 Bridge if connected, otherwise Demo Sandbox Paper Ledger
  if (state.requestedMode === 'REAL' && state.bridge.status !== 'CONNECTED') {
    const exactReason = 'REAL execution blocked: Local MT5 execution bridge is disconnected.';
    const audit: AuditTrailEntry = {
      id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      symbol: spec.symbol,
      timeframe: signalEval.timeframe,
      contextTimeframe: signalEval.contextTimeframe,
      strategyName: strategySignature,
      dataSource,
      marketTimestampMs,
      closedBarTime: signalEval.snapshot.closedBarTime,
      accountMode: 'REAL',
      direction: signalEval.signal,
      evaluatedDirection: evalDir,
      matchingScore: matchScore,
      buyScore,
      sellScore,
      requiredThreshold: reqThreshold,
      totalRules: signalEval.totalRules,
      decision: 'BLOCKED_MODE_MISMATCH',
      summary: exactReason,
      exactReason,
      diagnostic: {
        category: 'MARKET_DATA_UNAVAILABLE',
        label: 'Market data unavailable',
        detail: exactReason,
      },
      conditionsPassed,
      conditionsFailed,
      duplicateStatus: riskEval.duplicateStatus,
      rules: signalEval.rules,
      riskChecks: riskEval.checks,
      aiAdvisory,
    };
    pushAudit(audit);
    return { executed: false, audit };
  }

  const idempotencyKey = `${spec.symbol}_${signalEval.signal}_${signalEval.timeframe}_${signalEval.snapshot.closedBarTime}`;
  let ticket = `SIM-${Date.now().toString().slice(-7)}`;
  let fillPrice = signalEval.entryPrice!;

  if (state.bridge.status === 'CONNECTED') {
    try {
      const bridgeRes = await fetchFromBridge<{
        ticket: string;
        price: number;
        volume: number;
        accountMode: AccountMode;
      }>('/order/send', {
        method: 'POST',
        body: JSON.stringify({
          symbol: spec.symbol,
          direction: signalEval.signal,
          volume: riskEval.lotSize,
          stopLoss: signalEval.stopLoss,
          takeProfit: signalEval.takeProfit,
          maxSlippagePoints: state.risk.maxSlippagePoints,
          maxSpreadPoints: state.risk.maxSpreadPoints,
          expectedAccountMode: state.requestedMode,
          magic: 20261201,
          comment: `ExConf_${signalEval.timeframe}`,
          idempotencyKey,
        }),
      }, 10000);
      ticket = bridgeRes.ticket;
      fillPrice = bridgeRes.price;
    } catch (err) {
      const execErrMsg =
        err instanceof Error ? err.message : `MT5 /order/send rejected for ${spec.symbol}`;
      const errAudit: AuditTrailEntry = {
        id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        symbol: spec.symbol,
        timeframe: signalEval.timeframe,
        contextTimeframe: signalEval.contextTimeframe,
        strategyName: strategySignature,
        dataSource,
        marketTimestampMs,
        closedBarTime: signalEval.snapshot.closedBarTime,
        accountMode: state.requestedMode,
        direction: signalEval.signal,
        evaluatedDirection: evalDir,
        matchingScore: matchScore,
        buyScore,
        sellScore,
        requiredThreshold: reqThreshold,
        totalRules: signalEval.totalRules,
        decision: 'EXECUTION_ERROR',
        summary: `Execution error on ${spec.symbol} ${signalEval.signal}: ${execErrMsg}`,
        exactReason: execErrMsg,
        diagnostic: {
          category: 'EXECUTION_ERROR',
          label: 'Execution error',
          detail: execErrMsg,
          nextCandleCloseSec: getNextCandleCloseTime(signalEval.timeframe),
        },
        conditionsPassed,
        conditionsFailed,
        duplicateStatus: riskEval.duplicateStatus,
        lotSize: riskEval.lotSize,
        entryPrice: signalEval.entryPrice ?? undefined,
        stopLoss: signalEval.stopLoss ?? undefined,
        takeProfit: signalEval.takeProfit ?? undefined,
        rules: signalEval.rules,
        riskChecks: riskEval.checks,
        aiAdvisory,
      };
      pushAudit(errAudit);
      return { executed: false, audit: errAudit };
    }
  }

  const pos: OpenPosition = {
    ticket,
    symbol: spec.symbol,
    direction: signalEval.signal,
    volume: riskEval.lotSize,
    openPrice: fillPrice,
    currentPrice: fillPrice,
    stopLoss: signalEval.stopLoss!,
    takeProfit: signalEval.takeProfit!,
    initialStopLoss: signalEval.stopLoss!,
    openTime: Math.floor(Date.now() / 1000),
    profit: 0,
    swap: 0,
    commission: 0,
    magic: 20261201,
    comment: `${params.sourceAction}_${signalEval.timeframe}`,
    breakEvenApplied: false,
    trailingStopActive: false,
    currentR: 0,
    accountMode: state.requestedMode,
  };

  if (state.bridge.status !== 'CONNECTED') {
    state.openPositions.unshift(pos);
  } else {
    trackedLivePositions.set(pos.ticket, {
      position: pos,
      initialStopLoss: pos.initialStopLoss,
      breakEvenApplied: false,
      trailingStopActive: false,
      symbolDigits: spec.digits,
      point: spec.point,
      stopsLevel: spec.stopsLevel,
      tickSize: spec.tickSize,
      tickValue: spec.tickValue,
      missCount: 0,
      lastSeenMs: Date.now(),
      baselineBalance: account.balance,
      baselineRealizedPnlToday: account.realizedPnlToday ?? 0,
    });
  }
  const executedAtMs = Date.now();
  state.recentExecutions.push({
    symbol: spec.symbol,
    direction: signalEval.signal,
    timeframe: signalEval.timeframe,
    strategySignature,
    closedBarTime: signalEval.snapshot.closedBarTime,
    executedAtMs,
  });
  if (state.recentExecutions.length > 500) {
    state.recentExecutions.splice(0, state.recentExecutions.length - 500);
  }
  engineLifecycle.lastTradeExecutedAtMs = executedAtMs;
  setEngineLifecyclePhase(
    'TRADE_EXECUTED',
    `Executed ${params.sourceAction} ${signalEval.signal} ${spec.symbol} (${riskEval.lotSize.toFixed(2)} lots @ ${fillPrice.toFixed(spec.digits)}, ticket #${ticket}).`
  );

  const postDuplicateStatus = evaluateDuplicateSignalStatus({
    symbol: spec.symbol,
    direction: signalEval.signal,
    timeframe: signalEval.timeframe,
    strategySignature,
    closedBarTime: signalEval.snapshot.closedBarTime,
    openPositions: state.bridge.status !== 'CONNECTED' ? state.openPositions : [...openPositions, pos],
    recentExecutions: state.recentExecutions,
  });

  const summary = `${params.sourceAction} ${signalEval.signal} (${matchScore}/${signalEval.totalRules} >= ${reqThreshold}/${signalEval.totalRules} ${state.requestedMode}) ${riskEval.lotSize.toFixed(2)} lots @ ${fillPrice.toFixed(spec.digits)} (Risk ${state.risk.riskPerTradePct.toFixed(2)}% = $${riskEval.riskAmountCurrency.toFixed(2)})`;
  const audit: AuditTrailEntry = {
    id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: executedAtMs,
    symbol: spec.symbol,
    timeframe: signalEval.timeframe,
    contextTimeframe: signalEval.contextTimeframe,
    strategyName: strategySignature,
    dataSource,
    marketTimestampMs,
    closedBarTime: signalEval.snapshot.closedBarTime,
    accountMode: state.requestedMode,
    direction: signalEval.signal,
    evaluatedDirection: evalDir,
    matchingScore: matchScore,
    buyScore,
    sellScore,
    requiredThreshold: reqThreshold,
    totalRules: signalEval.totalRules,
    decision: 'EXECUTED',
    summary,
    exactReason: `${summary} · ${postDuplicateStatus.reason}`,
    diagnostic: {
      category: 'EXECUTED',
      label: `${signalEval.signal}: Executed (${matchScore}/${signalEval.totalRules})`,
      detail: `${summary} · Strategy ${strategySignature} · ${signalEval.timeframe} closed ${formatUtcTimestamp(signalEval.snapshot.closedBarTime)}`,
      lastClosedBarSec: signalEval.snapshot.closedBarTime,
      nextCandleCloseSec: getNextCandleCloseTime(signalEval.timeframe),
      strategyName: strategySignature,
    },
    conditionsPassed,
    conditionsFailed,
    duplicateStatus: postDuplicateStatus,
    lotSize: riskEval.lotSize,
    entryPrice: fillPrice,
    stopLoss: signalEval.stopLoss!,
    takeProfit: signalEval.takeProfit!,
    rules: signalEval.rules,
    riskChecks: riskEval.checks,
    aiAdvisory,
    executionTicket: ticket,
  };
  pushAudit(audit);

  return { executed: true, audit, position: pos };
}

function inferPriceDigits(pos: OpenPosition, cachedSpec?: ExnessSymbolSpec): number {
  if (cachedSpec && Number.isFinite(cachedSpec.digits) && cachedSpec.digits >= 0) {
    return cachedSpec.digits;
  }
  const s = String(pos.openPrice);
  const dot = s.indexOf('.');
  return dot >= 0 ? Math.min(6, Math.max(1, s.length - dot - 1)) : 2;
}

function recordCompletedTradeAndResume(closed: ClosedTrade) {
  if (!state.closedTrades.some((t) => t.ticket === closed.ticket && t.closeTime === closed.closeTime)) {
    state.closedTrades.unshift(closed);
    if (state.closedTrades.length > 500) {
      state.closedTrades.length = 500;
    }
  }
  const closedAtMs = Date.now();
  const sign = closed.profit >= 0 ? '+' : '';
  const summary = `Position #${closed.ticket} (${closed.symbol} ${closed.direction}) closed via ${closed.closeReason} for ${sign}${closed.profit.toFixed(2)} (${sign}${closed.rMultiple.toFixed(2)}R).`;
  engineLifecycle.lastPositionClosedAtMs = closedAtMs;
  engineLifecycle.lastClosedTradeSummary = summary;

  pushAudit({
    id: `aud_close_${closedAtMs}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: closedAtMs,
    symbol: closed.symbol,
    timeframe: state.strategy.executionTimeframe,
    contextTimeframe: state.strategy.contextTimeframe,
    strategyName: computeStrategySignature(state.strategy, closed.accountMode),
    dataSource:
      state.bridge.status === 'CONNECTED' ? 'MT5_LOCAL_BRIDGE' : state.bridge.dataSource,
    accountMode: closed.accountMode,
    direction: closed.direction,
    decision: 'EXECUTED',
    summary: `POSITION CLOSED — ${summary}`,
    exactReason: `${summary} ${state.engineRunning && !state.emergencyStopped ? 'Resuming continuous market scan immediately.' : ''}`,
    lotSize: closed.volume,
    entryPrice: closed.openPrice,
    stopLoss: closed.stopLoss,
    takeProfit: closed.takeProfit,
    rules: [],
    riskChecks: [],
    executionTicket: closed.ticket,
  });

  if (state.engineRunning && !state.emergencyStopped) {
    setEngineLifecyclePhase(
      'RESUMING_MARKET_SCAN',
      `${summary} Resuming continuous market scan immediately.`
    );
    triggerImmediateScanCallback?.();
  } else if (state.emergencyStopped) {
    setEngineLifecyclePhase(
      'BLOCKED',
      `${summary} Engine remains halted by Emergency Stop.`,
      'Emergency Stop engaged — all autonomous execution halted'
    );
  } else {
    setEngineLifecyclePhase('STOPPED', `${summary} Engine is manually stopped.`);
  }
}

/**
 * Autonomous Break-Even, Trailing Stop, SL/TP management, and confirmed live MT5 close detection.
 */
async function manageOpenPositionsLifecycle() {
  if (managePositionsRunning) return;
  managePositionsRunning = true;
  try {
    if (state.bridge.status === 'CONNECTED') {
      // Never assume closure if bridge/terminal health or positions/account endpoints are unavailable
      const health = await refreshBridgeHealth();
      if (health.status !== 'CONNECTED' || !health.terminalConnected) {
        return;
      }

      let livePositions: OpenPosition[] = [];
      let liveAccount: AccountInfo;
      try {
        const [live, acct] = await Promise.all([
          fetchFromBridge<{ positions: OpenPosition[]; orders: PendingOrder[] }>(
            '/positions',
            undefined,
            8000
          ),
          getActiveAccount(false),
        ]);
        livePositions = live.positions;
        liveAccount = acct;
      } catch {
        // Temporary or failed MT5 response: keep trackedLivePositions untouched; never infer closure
        return;
      }

      const activeTickets = new Set<string>();
      for (const pos of livePositions) {
        activeTickets.add(pos.ticket);
        const cachedSpec = symbolSpecCache.get(pos.symbol);
        const digits = inferPriceDigits(pos, cachedSpec);
        const point = cachedSpec?.point ?? Math.pow(10, -digits);
        const stopsLevel = cachedSpec?.stopsLevel ?? 10;
        const factor = Math.pow(10, digits);

        let tracked = trackedLivePositions.get(pos.ticket);
        if (!tracked) {
          tracked = {
            position: pos,
            initialStopLoss: pos.stopLoss > 0 ? pos.stopLoss : pos.initialStopLoss,
            breakEvenApplied: false,
            trailingStopActive: false,
            symbolDigits: digits,
            point,
            stopsLevel,
            tickSize: cachedSpec?.tickSize ?? point,
            tickValue: cachedSpec?.tickValue ?? 1.0,
            missCount: 0,
            lastSeenMs: Date.now(),
            baselineBalance:
              lastLiveAccountSnapshot?.balance ?? liveAccount.balance,
            baselineRealizedPnlToday:
              lastLiveAccountSnapshot?.realizedPnlToday ?? (liveAccount.realizedPnlToday ?? 0),
          };
          trackedLivePositions.set(pos.ticket, tracked);
        } else {
          tracked.missCount = 0;
          tracked.lastSeenMs = Date.now();
          tracked.symbolDigits = digits;
          tracked.point = point;
          tracked.stopsLevel = stopsLevel;
          if (tracked.initialStopLoss <= 0 && pos.stopLoss > 0) {
            tracked.initialStopLoss = pos.stopLoss;
          }
          tracked.position = {
            ...pos,
            initialStopLoss: tracked.initialStopLoss,
            breakEvenApplied: tracked.breakEvenApplied,
            trailingStopActive: tracked.trailingStopActive,
          };
        }

        const riskDist =
          tracked.initialStopLoss > 0 ? Math.abs(pos.openPrice - tracked.initialStopLoss) : 0;
        const diff =
          pos.direction === 'BUY'
            ? pos.currentPrice - pos.openPrice
            : pos.openPrice - pos.currentPrice;
        const currentR = riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0;
        tracked.position.currentR = currentR;

        if (state.engineRunning && !state.emergencyStopped) {
          setEngineLifecyclePhase(
            'POSITION_BEING_MANAGED',
            `Managing live MT5 position #${pos.ticket} (${pos.symbol} ${pos.direction}, ${currentR >= 0 ? '+' : ''}${currentR.toFixed(2)}R).`
          );
        }

        const minStopDist = Math.max(stopsLevel, 2) * point;
        let desiredSl = pos.stopLoss;
        let nextBe = tracked.breakEvenApplied;
        let nextTrail = tracked.trailingStopActive;

        // Autonomous Break-Even on live MT5 position
        if (
          state.strategy.enableBreakEven &&
          !tracked.breakEvenApplied &&
          riskDist > 0 &&
          currentR >= state.strategy.breakEvenTriggerR
        ) {
          const offset = riskDist * state.strategy.breakEvenOffsetR;
          const beSl =
            pos.direction === 'BUY'
              ? Math.round((pos.openPrice + offset) * factor) / factor
              : Math.round((pos.openPrice - offset) * factor) / factor;
          const validBe =
            pos.direction === 'BUY'
              ? beSl > desiredSl && beSl <= pos.currentPrice - minStopDist
              : (desiredSl <= 0 || beSl < desiredSl) && beSl >= pos.currentPrice + minStopDist;
          if (validBe) {
            desiredSl = beSl;
            nextBe = true;
          }
        }

        // Autonomous Trailing Stop on live MT5 position
        if (
          state.strategy.enableTrailingStop &&
          riskDist > 0 &&
          currentR >= state.strategy.trailingStartR
        ) {
          const stepDist = riskDist * state.strategy.trailingStepR;
          const trailCandidate =
            pos.direction === 'BUY'
              ? Math.round((pos.currentPrice - stepDist) * factor) / factor
              : Math.round((pos.currentPrice + stepDist) * factor) / factor;
          const validTrail =
            pos.direction === 'BUY'
              ? trailCandidate > desiredSl + point * 0.5 &&
                trailCandidate <= pos.currentPrice - minStopDist
              : (desiredSl <= 0 || trailCandidate < desiredSl - point * 0.5) &&
                trailCandidate >= pos.currentPrice + minStopDist;
          if (validTrail) {
            desiredSl = trailCandidate;
            nextTrail = true;
          }
        }

        if (desiredSl !== pos.stopLoss && desiredSl > 0) {
          try {
            await fetchFromBridge('/position/modify', {
              method: 'POST',
              body: JSON.stringify({
                ticket: Number(pos.ticket),
                stopLoss: desiredSl,
                takeProfit: pos.takeProfit,
              }),
            });
            tracked.breakEvenApplied = nextBe;
            tracked.trailingStopActive = nextTrail;
            tracked.position.stopLoss = desiredSl;
            tracked.position.breakEvenApplied = nextBe;
            tracked.position.trailingStopActive = nextTrail;
          } catch {
            // Keep existing SL state if broker rejected temporary distance or reconnect occurs
          }
        }
      }

      // Confirm missing live tickets only after consecutive healthy MT5 /positions + /account confirmations
      const closedEntries: Array<[string, TrackedLivePosition]> = [];
      for (const [ticket, tracked] of Array.from(trackedLivePositions.entries())) {
        if (activeTickets.has(ticket)) continue;
        tracked.missCount += 1;
        if (tracked.missCount < 2) {
          continue;
        }

        // Confirm once more via fresh /positions before finalizing closure
        try {
          const confirmLive = await fetchFromBridge<{
            positions: OpenPosition[];
            orders: PendingOrder[];
          }>('/positions', undefined, 8000);
          if (confirmLive.positions.some((p) => p.ticket === ticket)) {
            tracked.missCount = 0;
            continue;
          }
        } catch {
          // Do not assume closure on a failed confirmation call
          continue;
        }

        closedEntries.push([ticket, tracked]);
      }

      for (const [ticket, tracked] of closedEntries) {
        const p = tracked.position;
        const realizedDelta = Number(
          ((liveAccount.realizedPnlToday ?? 0) - tracked.baselineRealizedPnlToday).toFixed(2)
        );
        const balanceDelta = Number((liveAccount.balance - tracked.baselineBalance).toFixed(2));
        const closedPnl =
          closedEntries.length === 1
            ? Math.abs(realizedDelta) > 0.005
              ? realizedDelta
              : Math.abs(balanceDelta) > 0.005
                ? balanceDelta
                : Number((p.profit + p.swap + p.commission).toFixed(2))
            : Number((p.profit + p.swap + p.commission).toFixed(2));
        const riskDist =
          tracked.initialStopLoss > 0 ? Math.abs(p.openPrice - tracked.initialStopLoss) : 0;
        const estimatedClosePrice = p.currentPrice;
        const closeDiff =
          p.direction === 'BUY'
            ? estimatedClosePrice - p.openPrice
            : p.openPrice - estimatedClosePrice;
        const rMultiple =
          riskDist > 0 ? Number((closeDiff / riskDist).toFixed(2)) : 0;
        const closeReason: ClosedTrade['closeReason'] =
          tracked.trailingStopActive && closedPnl >= 0
            ? 'TRAILING_SL'
            : tracked.breakEvenApplied && closedPnl >= 0
              ? 'BREAK_EVEN_SL'
              : closedPnl >= 0
                ? 'TP'
                : 'SL';

        trackedLivePositions.delete(ticket);
        recordCompletedTradeAndResume({
          ticket,
          symbol: p.symbol,
          direction: p.direction,
          volume: p.volume,
          openPrice: p.openPrice,
          closePrice: estimatedClosePrice,
          stopLoss: tracked.initialStopLoss,
          takeProfit: p.takeProfit,
          openTime: p.openTime,
          closeTime: Math.floor(Date.now() / 1000),
          profit: closedPnl,
          swap: p.swap,
          commission: p.commission,
          rMultiple,
          closeReason,
          accountMode: p.accountMode,
        });
      }
      if (closedEntries.length > 0) {
        for (const remaining of trackedLivePositions.values()) {
          remaining.baselineBalance = liveAccount.balance;
          remaining.baselineRealizedPnlToday = liveAccount.realizedPnlToday ?? 0;
        }
      }
      return;
    }

    // Offline Sandbox position management (only when bridge is offline)
    if (state.openPositions.length === 0) return;
    const specs = buildSandboxSymbolSpecs(Date.now());

    for (let i = state.openPositions.length - 1; i >= 0; i--) {
      const pos = state.openPositions[i];
      const spec = specs.find((s) => s.symbol === pos.symbol);
      if (!spec) continue;

      const mktPrice = pos.direction === 'BUY' ? spec.bid : spec.ask;
      pos.currentPrice = mktPrice;
      const riskDist = Math.abs(pos.openPrice - pos.initialStopLoss);
      const diff = pos.direction === 'BUY' ? mktPrice - pos.openPrice : pos.openPrice - mktPrice;
      pos.currentR = riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0;
      pos.profit = Number(((diff / spec.tickSize) * spec.tickValue * pos.volume).toFixed(2));

      // Check SL / TP hit in sandbox
      const hitSl =
        (pos.direction === 'BUY' && mktPrice <= pos.stopLoss) ||
        (pos.direction === 'SELL' && mktPrice >= pos.stopLoss);
      const hitTp =
        (pos.direction === 'BUY' && mktPrice >= pos.takeProfit) ||
        (pos.direction === 'SELL' && mktPrice <= pos.takeProfit);

      if (hitSl || hitTp) {
        const closePrice = hitTp ? pos.takeProfit : pos.stopLoss;
        const closeDiff =
          pos.direction === 'BUY' ? closePrice - pos.openPrice : pos.openPrice - closePrice;
        const pnl = Number(((closeDiff / spec.tickSize) * spec.tickValue * pos.volume).toFixed(2));
        state.sandboxAccount.balance = Number((state.sandboxAccount.balance + pnl).toFixed(2));
        const closed: ClosedTrade = {
          ticket: pos.ticket,
          symbol: pos.symbol,
          direction: pos.direction,
          volume: pos.volume,
          openPrice: pos.openPrice,
          closePrice,
          stopLoss: pos.initialStopLoss,
          takeProfit: pos.takeProfit,
          openTime: pos.openTime,
          closeTime: Math.floor(Date.now() / 1000),
          profit: pnl,
          swap: 0,
          commission: 0,
          rMultiple: riskDist > 0 ? Number((closeDiff / riskDist).toFixed(2)) : 0,
          closeReason: hitTp
            ? 'TP'
            : pos.trailingStopActive
              ? 'TRAILING_SL'
              : pos.breakEvenApplied
                ? 'BREAK_EVEN_SL'
                : 'SL',
          accountMode: pos.accountMode,
        };
        state.openPositions.splice(i, 1);
        recordCompletedTradeAndResume(closed);
        continue;
      }

      if (state.engineRunning && !state.emergencyStopped) {
        setEngineLifecyclePhase(
          'POSITION_BEING_MANAGED',
          `Managing sandbox position #${pos.ticket} (${pos.symbol} ${pos.direction}, ${pos.currentR >= 0 ? '+' : ''}${pos.currentR.toFixed(2)}R).`
        );
      }

      // Autonomous Break-Even
      if (
        state.strategy.enableBreakEven &&
        !pos.breakEvenApplied &&
        pos.currentR >= state.strategy.breakEvenTriggerR
      ) {
        const factor = Math.pow(10, spec.digits);
        const offset = riskDist * state.strategy.breakEvenOffsetR;
        const newSl =
          pos.direction === 'BUY'
            ? Math.round((pos.openPrice + offset) * factor) / factor
            : Math.round((pos.openPrice - offset) * factor) / factor;
        pos.stopLoss = newSl;
        pos.breakEvenApplied = true;
      }

      // Autonomous Trailing Stop
      if (state.strategy.enableTrailingStop && pos.currentR >= state.strategy.trailingStartR) {
        const factor = Math.pow(10, spec.digits);
        const stepDist = riskDist * state.strategy.trailingStepR;
        if (pos.direction === 'BUY') {
          const candidate = Math.round((mktPrice - stepDist) * factor) / factor;
          if (candidate > pos.stopLoss) {
            pos.stopLoss = candidate;
            pos.trailingStopActive = true;
          }
        } else {
          const candidate = Math.round((mktPrice + stepDist) * factor) / factor;
          if (candidate < pos.stopLoss) {
            pos.stopLoss = candidate;
            pos.trailingStopActive = true;
          }
        }
      }
    }
  } finally {
    managePositionsRunning = false;
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Initial bridge probe
  await refreshBridgeHealth();

  // Periodic autonomous position lifecycle & bridge heartbeat check
  setInterval(() => {
    void manageOpenPositionsLifecycle();
  }, POSITION_MANAGER_INTERVAL_MS);

  interface MarketScanPayload {
    scannedAtMs: number;
    dataSource: DataSourceMode;
    dataError: string | null;
    bridge: BridgeDiagnostics;
    count: number;
    symbolErrors: { symbol: string; error: string }[];
    markets: Record<string, unknown>[];
    continuousScannerActive: boolean;
    engineRunning: boolean;
    engineStatus: EngineLifecycleStatus;
    scannerTickCount: number;
  }

  let lastContinuousScan: MarketScanPayload | null = null;
  const lastAuditFingerprintBySymbol = new Map<string, string>();
  let continuousScannerRunning = false;
  let scannerTimer: NodeJS.Timeout | null = null;
  let activeScanPromise: Promise<{ payload: MarketScanPayload; logs: AuditTrailEntry[] }> | null =
    null;

  async function runUnifiedMarketScan(options: {
    category?: string;
    forceRefresh?: boolean;
    logAuditMode: 'ALL' | 'TRANSITIONS_ONLY' | 'NONE';
    executeAutoTrades: boolean;
  }): Promise<{ payload: MarketScanPayload; logs: AuditTrailEntry[] }> {
    const category = options.category || 'ALL';
    const forceRefresh = Boolean(options.forceRefresh);
    activeMarketScanCount++;
    const scanStartMs = Date.now();
    if (options.executeAutoTrades) {
      engineLifecycle.lastScanStartedAtMs = scanStartMs;
      if (state.engineRunning && !state.emergencyStopped) {
        setEngineLifecyclePhase(
          'EVALUATING_MARKETS',
          `Evaluating ${category === 'ALL' ? 'all enabled Exness' : category} markets across 9 confluence rules...`
        );
      }
    }
    const cycleLogs: AuditTrailEntry[] = [];

    try {
      try {
        await verifyBridgeConnectivityAndAccount();
      } catch (err) {
        const dataError = err instanceof Error ? err.message : 'Live MT5 account check failed';
        const diag: NonExecutionDiagnostic = {
          category: 'MARKET_DATA_UNAVAILABLE',
          label: 'Market data unavailable',
          detail: dataError,
        };
        if (
          options.logAuditMode === 'ALL' ||
          (options.logAuditMode === 'TRANSITIONS_ONLY' &&
            lastAuditFingerprintBySymbol.get('ALL') !== dataError)
        ) {
          lastAuditFingerprintBySymbol.set('ALL', dataError);
          const errAudit: AuditTrailEntry = {
            id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            timestamp: Date.now(),
            symbol: 'ALL',
            timeframe: state.strategy.executionTimeframe,
            contextTimeframe: state.strategy.contextTimeframe,
            strategyName: computeStrategySignature(state.strategy, state.requestedMode),
            dataSource: state.bridge.dataSource,
            accountMode: state.requestedMode,
            direction: 'NONE',
            decision: 'MT5_DATA_ERROR',
            summary: dataError,
            exactReason: dataError,
            diagnostic: diag,
            conditionsPassed: [],
            conditionsFailed: [],
            rules: [],
            riskChecks: [],
          };
          pushAudit(errAudit);
          cycleLogs.push(errAudit);
        }
        if (options.executeAutoTrades && state.engineRunning && !state.emergencyStopped) {
          engineLifecycle.lastScanCompletedAtMs = Date.now();
          setEngineLifecyclePhase('BLOCKED', dataError, dataError);
        }
        return {
          payload: {
            scannedAtMs: Date.now(),
            dataSource: state.bridge.dataSource,
            dataError,
            bridge: withLatestBridgeLogs(state.bridge),
            count: 0,
            symbolErrors: [],
            markets: [],
            continuousScannerActive: state.engineRunning && !state.emergencyStopped,
            engineRunning: state.engineRunning && !state.emergencyStopped,
            engineStatus: getEngineLifecycleStatus(),
            scannerTickCount: engineLifecycle.scannerTickCount,
          },
          logs: cycleLogs,
        };
      }

      let universe: { specs: ExnessSymbolSpec[]; dataSource: DataSourceMode };
      try {
        universe = await getMarketUniverse();
      } catch (err) {
        const dataError = err instanceof Error ? err.message : 'Live MT5 bridge unavailable';
        const diag: NonExecutionDiagnostic = {
          category: 'MARKET_DATA_UNAVAILABLE',
          label: 'Market data unavailable',
          detail: dataError,
        };
        if (
          options.logAuditMode === 'ALL' ||
          (options.logAuditMode === 'TRANSITIONS_ONLY' &&
            lastAuditFingerprintBySymbol.get('ALL') !== dataError)
        ) {
          lastAuditFingerprintBySymbol.set('ALL', dataError);
          const errAudit: AuditTrailEntry = {
            id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            timestamp: Date.now(),
            symbol: 'ALL',
            timeframe: state.strategy.executionTimeframe,
            contextTimeframe: state.strategy.contextTimeframe,
            strategyName: computeStrategySignature(state.strategy, state.requestedMode),
            dataSource: state.bridge.dataSource,
            accountMode: state.requestedMode,
            direction: 'NONE',
            decision: 'MT5_DATA_ERROR',
            summary: dataError,
            exactReason: dataError,
            diagnostic: diag,
            conditionsPassed: [],
            conditionsFailed: [],
            rules: [],
            riskChecks: [],
          };
          pushAudit(errAudit);
          cycleLogs.push(errAudit);
        }
        if (options.executeAutoTrades && state.engineRunning && !state.emergencyStopped) {
          engineLifecycle.lastScanCompletedAtMs = Date.now();
          setEngineLifecyclePhase('BLOCKED', dataError, dataError);
        }
        return {
          payload: {
            scannedAtMs: Date.now(),
            dataSource: state.bridge.dataSource,
            dataError,
            bridge: withLatestBridgeLogs(state.bridge),
            count: 0,
            symbolErrors: [],
            markets: [],
            continuousScannerActive: state.engineRunning && !state.emergencyStopped,
            engineRunning: state.engineRunning && !state.emergencyStopped,
            engineStatus: getEngineLifecycleStatus(),
            scannerTickCount: engineLifecycle.scannerTickCount,
          },
          logs: cycleLogs,
        };
      }

      const account = await getActiveAccount(true);
      const { positions: activePositions } = await getActivePositions();
      const filtered =
        category === 'ALL'
          ? universe.specs
          : universe.specs.filter((s) => s.category === category);
      const strategySignature = computeStrategySignature(state.strategy, state.requestedMode);

      const settled = await mapInBatches(filtered, 2, async (spec) => {
        const { evaluation, execCandles } = await evaluateSymbolSetup(
          spec,
          universe.dataSource,
          undefined,
          forceRefresh
        );
        return { spec, evaluation, execCandles };
      });

      const markets: Record<string, unknown>[] = [];
      const symbolErrors: { symbol: string; error: string }[] = [];
      let executedInCycle = 0;
      let cycleBlockedReason: string | null = null;

      for (let i = 0; i < settled.length; i++) {
        const item = settled[i];
        const spec = filtered[i];

        if (item.status === 'rejected') {
          const errMsg = item.reason instanceof Error ? item.reason.message : 'Candle fetch failed';
          symbolErrors.push({ symbol: spec.symbol, error: errMsg });

          const fingerprint = `ERR:${errMsg}`;
          if (
            options.logAuditMode === 'ALL' ||
            (options.logAuditMode === 'TRANSITIONS_ONLY' &&
              lastAuditFingerprintBySymbol.get(spec.symbol) !== fingerprint)
          ) {
            lastAuditFingerprintBySymbol.set(spec.symbol, fingerprint);
            const dataSourceForErr: DataSourceMode =
              state.bridge.status === 'CONNECTED' ? 'MT5_DATA_ERROR' : state.bridge.dataSource;
            const errAudit: AuditTrailEntry = {
              id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              timestamp: Date.now(),
              symbol: spec.symbol,
              timeframe: state.strategy.executionTimeframe,
              contextTimeframe: state.strategy.contextTimeframe,
              strategyName: strategySignature,
              dataSource: dataSourceForErr,
              marketTimestampMs: spec.bridgeFetchedAtMs ?? spec.tickTimestampMs,
              accountMode: state.requestedMode,
              direction: 'NONE',
              decision: 'MT5_DATA_ERROR',
              summary: `Live MT5 candle fetch failed for ${spec.symbol} (${state.strategy.executionTimeframe}): ${errMsg}`,
              exactReason: errMsg,
              diagnostic: {
                category: 'MARKET_DATA_UNAVAILABLE',
                label: 'Market data unavailable',
                detail: errMsg,
              },
              conditionsPassed: [],
              conditionsFailed: [],
              rules: [],
              riskChecks: [],
            };
            pushAudit(errAudit);
            cycleLogs.push(errAudit);
          }
          continue;
        }

        const { evaluation, execCandles } = item.value;
        const evalKey = `${spec.symbol}:${evaluation.timeframe}:${strategySignature}`;
        const priorEvaluatedBar = evaluatedClosedBarByKey.get(evalKey);
        const conditionsPassed = evaluation.rules.filter((r) => r.passed).map((r) => r.label);
        const conditionsFailed = evaluation.rules
          .filter((r) => !r.passed)
          .map((r) => `${r.label} (${r.actual})`);
        const marketTimestampMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;

        const duplicateStatus = evaluateDuplicateSignalStatus({
          symbol: spec.symbol,
          direction: evaluation.signal,
          timeframe: evaluation.timeframe,
          strategySignature,
          closedBarTime: evaluation.snapshot.closedBarTime,
          openPositions: activePositions,
          recentExecutions: state.recentExecutions,
        });

        let riskEval: ReturnType<typeof evaluateRiskAndSize> | undefined;
        let diagnostic: NonExecutionDiagnostic;

        if (evaluation.signal !== 'NONE') {
          riskEval = evaluateRiskAndSize({
            signalEval: evaluation,
            spec,
            account,
            requestedMode: state.requestedMode,
            realModeConfirmed: state.realModeConfirmed,
            emergencyStopped: state.emergencyStopped,
            bridgeConnected:
              state.requestedMode === 'DEMO'
                ? state.bridge.status === 'CONNECTED' ||
                  !state.risk.pauseOnConnectionLoss ||
                  universe.dataSource === 'HISTORICAL_SANDBOX_FEED'
                : state.bridge.status === 'CONNECTED',
            openPositions: activePositions,
            recentExecutions: state.recentExecutions,
            risk: state.risk,
            strategySignature,
          });
          if (!riskEval.approved && !cycleBlockedReason && !riskEval.duplicateStatus.duplicateBlocked) {
            cycleBlockedReason = `${spec.symbol}: ${riskEval.rejectionReason || 'Blocked by risk safeguard'}`;
          }
        }

        if (
          options.executeAutoTrades &&
          evaluation.signal !== 'NONE' &&
          state.autoTradeArmed &&
          !state.emergencyStopped &&
          state.engineRunning
        ) {
          // Avoid flooding executeTradeWithGuardrails & audit trail every 2.5s when already rejected on identical state
          const preBlockFp =
            riskEval && !riskEval.approved
              ? `PREBLOCK:${evaluation.signal}:${evaluation.snapshot.closedBarTime}:${riskEval.rejectionReason || ''}`
              : null;

          if (
            preBlockFp &&
            options.logAuditMode === 'TRANSITIONS_ONLY' &&
            lastAuditFingerprintBySymbol.get(spec.symbol) === preBlockFp
          ) {
            diagnostic = buildDiagnosticForSetup({
              evaluation,
              strategyName: strategySignature,
              conditionsFailed,
              duplicateStatus,
              priorEvaluatedClosedBarTime: priorEvaluatedBar,
              riskEval,
              autoTradeArmed: state.autoTradeArmed,
              emergencyStopped: state.emergencyStopped,
            });
          } else {
            const outcome = await executeTradeWithGuardrails({
              spec,
              signalEval: evaluation,
              dataSource: universe.dataSource,
              openPositions: activePositions,
              requireAiGate: state.strategy.enableAiConfirmation,
              sourceAction: 'AUTO',
            });
            if (outcome.executed) {
              executedInCycle++;
              const { positions: refreshedPositions } = await getActivePositions();
              activePositions.splice(0, activePositions.length, ...refreshedPositions);
            } else if (!cycleBlockedReason && !outcome.audit.duplicateStatus?.duplicateBlocked) {
              cycleBlockedReason = `${spec.symbol}: ${outcome.audit.exactReason || outcome.audit.summary}`;
            }
            diagnostic = outcome.audit.diagnostic || {
              category: outcome.executed ? 'EXECUTED' : 'EXECUTION_ERROR',
              label: outcome.executed ? 'Executed' : 'Execution error',
              detail: outcome.audit.exactReason || outcome.audit.summary,
            };
            lastAuditFingerprintBySymbol.set(
              spec.symbol,
              preBlockFp ??
                `${outcome.audit.decision}:${evaluation.snapshot.closedBarTime}:${diagnostic.category}`
            );
            cycleLogs.push(outcome.audit);
          }
        } else {
          const quoteAnchorMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;
          const quoteAgeMs = Math.max(0, Date.now() - quoteAnchorMs);
          const staleWindowMs = Math.max(state.risk.maxTickAgeMs, 20000);
          const quoteStaleReason =
            universe.dataSource === 'MT5_LOCAL_BRIDGE' && quoteAgeMs > staleWindowMs
              ? `Quote age ${(quoteAgeMs / 1000).toFixed(1)}s exceeds freshness threshold.`
              : null;
          diagnostic = buildDiagnosticForSetup({
            evaluation,
            strategyName: strategySignature,
            conditionsFailed,
            duplicateStatus,
            priorEvaluatedClosedBarTime: priorEvaluatedBar,
            riskEval,
            autoTradeArmed: state.autoTradeArmed,
            emergencyStopped: state.emergencyStopped,
            quoteStaleReason,
          });

          if (options.logAuditMode !== 'NONE') {
            const decision: AuditTrailEntry['decision'] =
              evaluation.signal === 'NONE'
                ? diagnostic.category === 'MARKET_DATA_UNAVAILABLE'
                  ? 'MT5_DATA_ERROR'
                  : 'WAIT'
                : riskEval?.approved
                  ? 'SIGNAL_READY'
                  : 'REJECTED_RISK';
            const fingerprint = `${decision}:${evaluation.signal}:${evaluation.snapshot.closedBarTime}:${diagnostic.category}:${riskEval?.rejectionReason || ''}`;
            const shouldLog =
              options.logAuditMode === 'ALL' ||
              lastAuditFingerprintBySymbol.get(spec.symbol) !== fingerprint;

            if (shouldLog) {
              lastAuditFingerprintBySymbol.set(spec.symbol, fingerprint);
              const audit: AuditTrailEntry = {
                id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                timestamp: Date.now(),
                symbol: spec.symbol,
                timeframe: evaluation.timeframe,
                contextTimeframe: evaluation.contextTimeframe,
                strategyName: strategySignature,
                dataSource: universe.dataSource,
                marketTimestampMs,
                closedBarTime: evaluation.snapshot.closedBarTime,
                accountMode: state.requestedMode,
                direction: evaluation.signal,
                evaluatedDirection: evaluation.evaluatedDirection ?? evaluation.directionalBias?.direction,
                matchingScore: evaluation.matchingScore ?? evaluation.passedCount,
                buyScore: evaluation.buyScore ?? evaluation.directionalBias?.buyScore,
                sellScore: evaluation.sellScore ?? evaluation.directionalBias?.sellScore,
                requiredThreshold:
                  evaluation.requiredThreshold ??
                  getRequiredConfluenceScore(state.strategy, state.requestedMode),
                totalRules: evaluation.totalRules,
                decision,
                summary: `${diagnostic.label}: ${diagnostic.detail}`,
                exactReason: diagnostic.detail,
                diagnostic,
                conditionsPassed,
                conditionsFailed,
                duplicateStatus: riskEval?.duplicateStatus ?? duplicateStatus,
                lotSize: riskEval?.lotSize,
                entryPrice: evaluation.entryPrice ?? undefined,
                stopLoss: evaluation.stopLoss ?? undefined,
                takeProfit: evaluation.takeProfit ?? undefined,
                rules: evaluation.rules,
                riskChecks: riskEval?.checks ?? [],
              };
              pushAudit(audit);
              cycleLogs.push(audit);
            }
          }
        }

        if (options.executeAutoTrades && evaluation.snapshot.closedBarTime > 0) {
          evaluatedClosedBarByKey.set(evalKey, evaluation.snapshot.closedBarTime);
        }

        markets.push({
          spec,
          evaluation,
          recentCandles: execCandles.slice(-70),
          dataSource: universe.dataSource,
          duplicateStatus: riskEval?.duplicateStatus ?? duplicateStatus,
          diagnostic,
          conditionsPassed,
          conditionsFailed,
          waitReason: diagnostic.category === 'EXECUTED' ? null : diagnostic.detail,
        });
      }

      const overallError =
        markets.length === 0 && symbolErrors.length > 0
          ? `Live MT5 bridge connected, but candle retrieval failed for ${symbolErrors.length} symbol(s): ${symbolErrors[0].symbol} (${state.strategy.executionTimeframe}) — ${symbolErrors[0].error}`
          : null;

      if (overallError) {
        state.bridge.dataSource = 'MT5_DATA_ERROR';
        state.bridge.lastError = overallError;
      } else {
        state.bridge.dataSource = universe.dataSource;
        state.bridge.lastError = null;
        lastAuditFingerprintBySymbol.delete('ALL');
      }
      state.bridge = withLatestBridgeLogs(state.bridge);

      const completedAtMs = Date.now();
      if (options.executeAutoTrades) {
        engineLifecycle.lastScanCompletedAtMs = completedAtMs;
        const effectiveBlocker = getEffectiveExecutionBlocker() || cycleBlockedReason;
        if (state.emergencyStopped) {
          setEngineLifecyclePhase(
            'BLOCKED',
            'Emergency Stop engaged — all autonomous execution halted.',
            'Emergency Stop engaged — all autonomous execution halted'
          );
        } else if (!state.engineRunning) {
          setEngineLifecyclePhase('STOPPED', 'Engine manually stopped.');
        } else if (executedInCycle > 0) {
          setEngineLifecyclePhase(
            'TRADE_EXECUTED',
            `Executed ${executedInCycle} qualifying trade(s); managing open position(s) while continuing market scan.`
          );
        } else if (activePositions.length > 0) {
          setEngineLifecyclePhase(
            'POSITION_BEING_MANAGED',
            `Managing ${activePositions.length} open position(s) while continuous scanner stays active.`,
            effectiveBlocker
          );
        } else if (effectiveBlocker) {
          setEngineLifecyclePhase(
            'BLOCKED',
            `Scanner active; execution blocked: ${effectiveBlocker}`,
            effectiveBlocker
          );
        } else {
          setEngineLifecyclePhase(
            'CONTINUOUS_SCANNER_ACTIVE',
            `Scanned ${markets.length} markets; continuous scanner active for next qualifying setup.`
          );
        }
      }

      const payload: MarketScanPayload = {
        scannedAtMs: completedAtMs,
        dataSource: overallError ? 'MT5_DATA_ERROR' : universe.dataSource,
        dataError: overallError,
        bridge: state.bridge,
        count: markets.length,
        symbolErrors,
        markets,
        continuousScannerActive: state.engineRunning && !state.emergencyStopped,
        engineRunning: state.engineRunning && !state.emergencyStopped,
        engineStatus: getEngineLifecycleStatus(),
        scannerTickCount: engineLifecycle.scannerTickCount,
      };
      if (
        category === 'ALL' &&
        (options.executeAutoTrades || !lastContinuousScan) &&
        payload.scannedAtMs >= (lastContinuousScan?.scannedAtMs ?? 0)
      ) {
        lastContinuousScan = payload;
      }
      return { payload, logs: cycleLogs };
    } finally {
      activeMarketScanCount = Math.max(0, activeMarketScanCount - 1);
    }
  }

  function clearScannerTimer() {
    if (scannerTimer) {
      clearTimeout(scannerTimer);
      scannerTimer = null;
    }
  }

  // Continuous sequential market scanner loop (zero arbitrary cooldowns or post-trade waiting timers)
  const scheduleContinuousScanner = (delayMs = SCANNER_INTERVAL_MS) => {
    clearScannerTimer();
    if (!state.engineRunning || state.emergencyStopped) {
      return;
    }
    scannerTimer = setTimeout(async () => {
      scannerTimer = null;
      if (!state.engineRunning || state.emergencyStopped) {
        return;
      }
      try {
        if (!continuousScannerRunning) {
          continuousScannerRunning = true;
          if (activeScanPromise) {
            try {
              await activeScanPromise;
            } catch {
              // Proceed with authoritative scan after competing scan finishes
            }
          }
          if (state.engineRunning && !state.emergencyStopped) {
            engineLifecycle.scannerTickCount++;
            const p = runUnifiedMarketScan({
              category: 'ALL',
              forceRefresh: false,
              logAuditMode: 'TRANSITIONS_ONLY',
              executeAutoTrades: true,
            });
            activeScanPromise = p;
            try {
              await p;
            } finally {
              if (activeScanPromise === p) {
                activeScanPromise = null;
              }
            }
          }
        }
      } catch {
        // Diagnostic state is captured inside runUnifiedMarketScan / bridge logs
      } finally {
        continuousScannerRunning = false;
        if (state.engineRunning && !state.emergencyStopped) {
          scheduleContinuousScanner(SCANNER_INTERVAL_MS);
        }
      }
    }, delayMs);
  };

  triggerImmediateScanCallback = () => {
    if (state.engineRunning && !state.emergencyStopped) {
      scheduleContinuousScanner(0);
    }
  };

  app.get('/api/health', async (_req: Request, res: Response) => {
    const bridge = await refreshBridgeHealth();
    res.json({
      ok: true,
      bridge,
      continuousScannerActive: state.engineRunning && !state.emergencyStopped,
      engineRunning: state.engineRunning && !state.emergencyStopped,
      engineStatus: getEngineLifecycleStatus(),
      scannerTickCount: engineLifecycle.scannerTickCount,
    });
  });

  app.get('/api/workspace', async (_req: Request, res: Response) => {
    if (activeMarketScanCount === 0) {
      await refreshBridgeHealth();
    }

    let account: AccountInfo = { ...state.sandboxAccount };
    let accountError: string | null = null;
    if (activeMarketScanCount > 0 && state.bridge.status === 'CONNECTED' && lastKnownLiveAccount) {
      account = lastKnownLiveAccount;
    } else {
      try {
        account = await getActiveAccount(true);
      } catch (err) {
        accountError = err instanceof Error ? err.message : 'Unable to fetch live MT5 account';
      }
    }

    let positions =
      state.bridge.status === 'CONNECTED'
        ? Array.from(trackedLivePositions.values()).map((t) => t.position)
        : state.openPositions;
    let orders: PendingOrder[] =
      state.bridge.status === 'CONNECTED' ? [] : state.pendingOrders;

    if (state.bridge.status === 'CONNECTED' && activeMarketScanCount === 0) {
      try {
        const live = await getActivePositions();
        positions = live.positions;
        orders = live.orders;
      } catch {
        // Retain trackedLivePositions if transient
      }
    }

    res.json({
      requestedMode: state.requestedMode,
      realModeConfirmed: state.realModeConfirmed,
      engineRunning: state.engineRunning && !state.emergencyStopped,
      autoTradeArmed: state.autoTradeArmed,
      emergencyStopped: state.emergencyStopped,
      allowOfflineSandbox: state.allowOfflineSandbox,
      continuousScannerActive: state.engineRunning && !state.emergencyStopped,
      engineStatus: getEngineLifecycleStatus(),
      scannerTickCount: engineLifecycle.scannerTickCount,
      lastScanAtMs: lastContinuousScan?.scannedAtMs ?? null,
      accountError,
      strategy: state.strategy,
      risk: state.risk,
      account,
      bridge: withLatestBridgeLogs(state.bridge),
      openPositions: positions,
      pendingOrders: orders,
      closedTrades: state.closedTrades,
      auditTrail: state.auditTrail,
    });
  });

  const inFlightScansByCategory = new Map<string, Promise<MarketScanPayload>>();

  app.get('/api/market/scan', async (req: Request, res: Response) => {
    const category = typeof req.query.category === 'string' ? req.query.category : 'ALL';
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';

    // Serve authoritative continuous scan snapshot so dashboard polling NEVER starves auto-trading scans
    const maxCacheAgeMs = Math.max(SCANNER_INTERVAL_MS * 3, 8000);
    if (
      !forceRefresh &&
      category === 'ALL' &&
      lastContinuousScan &&
      (Date.now() - lastContinuousScan.scannedAtMs < maxCacheAgeMs ||
        continuousScannerRunning ||
        state.engineRunning)
    ) {
      res.json({
        ...lastContinuousScan,
        continuousScannerActive: state.engineRunning && !state.emergencyStopped,
        engineRunning: state.engineRunning && !state.emergencyStopped,
        engineStatus: getEngineLifecycleStatus(),
        scannerTickCount: engineLifecycle.scannerTickCount,
      });
      return;
    }

    if (!forceRefresh && category === 'ALL' && activeScanPromise) {
      const { payload } = await activeScanPromise;
      res.json(payload);
      return;
    }

    const cacheKey = `${category}:${forceRefresh ? 'force' : 'live'}`;
    const existingScan = inFlightScansByCategory.get(cacheKey);
    if (existingScan) {
      const payload = await existingScan;
      res.json(payload);
      return;
    }

    const scanPromise = (async (): Promise<MarketScanPayload> => {
      const p = runUnifiedMarketScan({
        category,
        forceRefresh,
        logAuditMode: 'NONE',
        executeAutoTrades: false,
      });
      activeScanPromise = p;
      try {
        const { payload } = await p;
        return payload;
      } finally {
        if (activeScanPromise === p) {
          activeScanPromise = null;
        }
        inFlightScansByCategory.delete(cacheKey);
      }
    })();

    inFlightScansByCategory.set(cacheKey, scanPromise);
    const payload = await scanPromise;
    res.json(payload);
  });

  app.post('/api/engine/start', (_req: Request, res: Response) => {
    if (state.emergencyStopped) {
      res.status(409).json({
        error: 'Cannot start continuous engine while Emergency Stop is engaged. Reset Halt first.',
      });
      return;
    }
    state.engineRunning = true;
    setEngineLifecyclePhase(
      'ENGINE_RUNNING',
      'Continuous autonomous engine started by operator.'
    );
    scheduleContinuousScanner(0);
    res.json({
      ok: true,
      engineRunning: true,
      continuousScannerActive: true,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.post('/api/engine/stop', (_req: Request, res: Response) => {
    state.engineRunning = false;
    clearScannerTimer();
    setEngineLifecyclePhase(
      'STOPPED',
      'Continuous autonomous engine manually stopped by operator.'
    );
    res.json({
      ok: true,
      engineRunning: false,
      continuousScannerActive: false,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.post('/api/scanner/run-cycle', async (_req: Request, res: Response) => {
    if (activeScanPromise) {
      try {
        await activeScanPromise;
      } catch {
        // Proceed with manual scan cycle
      }
    }
    engineLifecycle.scannerTickCount++;
    const p = runUnifiedMarketScan({
      category: 'ALL',
      forceRefresh: true,
      logAuditMode: 'ALL',
      executeAutoTrades: true,
    });
    activeScanPromise = p;
    const { payload, logs } = await p.finally(() => {
      if (activeScanPromise === p) {
        activeScanPromise = null;
      }
    });

    if (payload.count === 0 && payload.dataError) {
      res.status(503).json({
        error: payload.dataError,
        dataSource: payload.dataSource,
        scannedSymbols: 0,
        signalsEvaluated: 0,
        logs,
      });
      return;
    }

    res.json({
      scannedSymbols: payload.count + payload.symbolErrors.length,
      dataSource: payload.dataSource,
      signalsEvaluated: logs.filter((l) => l.decision !== 'WAIT').length,
      waitCount: logs.filter((l) => l.decision === 'WAIT').length,
      logs,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.post('/api/trade/execute', async (req: Request, res: Response) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : '';
    try {
      await verifyBridgeConnectivityAndAccount();
    } catch (err) {
      res.status(503).json({
        executed: false,
        error: err instanceof Error ? err.message : 'Live MT5 account verification failed.',
      });
      return;
    }

    let universe: { specs: ExnessSymbolSpec[]; dataSource: DataSourceMode };
    try {
      universe = await getMarketUniverse();
    } catch (err) {
      res.status(503).json({
        executed: false,
        error: err instanceof Error ? err.message : 'Live MT5 bridge unavailable.',
      });
      return;
    }

    const spec = universe.specs.find((s) => s.symbol === symbol);
    if (!spec) {
      res.status(404).json({ error: `Symbol ${symbol} not found in Exness universe.` });
      return;
    }

    const { evaluation } = await evaluateSymbolSetup(spec, universe.dataSource, undefined, true);
    const { positions: activePositions } = await getActivePositions();
    const outcome = await executeTradeWithGuardrails({
      spec,
      signalEval: evaluation,
      dataSource: universe.dataSource,
      openPositions: activePositions,
      requireAiGate: state.strategy.enableAiConfirmation,
      sourceAction: 'MANUAL',
    });

    res.status(outcome.executed ? 200 : 400).json(outcome);
  });

  app.post('/api/ai/confirm-setup', async (req: Request, res: Response) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : '';
    await refreshBridgeHealth();
    let universe: { specs: ExnessSymbolSpec[]; dataSource: DataSourceMode };
    try {
      universe = await getMarketUniverse();
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Live MT5 bridge unavailable.',
      });
      return;
    }

    const spec = universe.specs.find((s) => s.symbol === symbol);
    if (!spec) {
      res.status(404).json({ error: `Symbol ${symbol} not found.` });
      return;
    }
    const { evaluation } = await evaluateSymbolSetup(spec, universe.dataSource);
    const prevEnabled = state.strategy.enableAiConfirmation;
    state.strategy.enableAiConfirmation = true;
    const advisory = await requestGeminiConfirmation(evaluation, spec);
    state.strategy.enableAiConfirmation = prevEnabled;

    if (advisory.verdict === 'ERROR') {
      res.status(502).json({ advisory, error: advisory.rationale });
      return;
    }
    res.json({ advisory, evaluation });
  });

  app.post('/api/positions/:ticket/close', async (req: Request, res: Response) => {
    const ticket = String(req.params.ticket || '');
    if (state.bridge.status === 'CONNECTED') {
      try {
        const tracked = trackedLivePositions.get(ticket);
        const result = await fetchFromBridge<{ closedTicket: string; closePrice: number }>(
          '/position/close',
          {
            method: 'POST',
            body: JSON.stringify({ ticket: Number(ticket) }),
          }
        );
        if (tracked) {
          const p = tracked.position;
          const closePrice = Number.isFinite(result.closePrice) ? result.closePrice : p.currentPrice;
          const diff =
            p.direction === 'BUY' ? closePrice - p.openPrice : p.openPrice - closePrice;
          const pnl = Number(
            ((diff / tracked.tickSize) * tracked.tickValue * p.volume).toFixed(2)
          );
          const riskDist =
            tracked.initialStopLoss > 0 ? Math.abs(p.openPrice - tracked.initialStopLoss) : 0;
          trackedLivePositions.delete(ticket);
          recordCompletedTradeAndResume({
            ticket,
            symbol: p.symbol,
            direction: p.direction,
            volume: p.volume,
            openPrice: p.openPrice,
            closePrice,
            stopLoss: tracked.initialStopLoss,
            takeProfit: p.takeProfit,
            openTime: p.openTime,
            closeTime: Math.floor(Date.now() / 1000),
            profit: pnl,
            swap: p.swap,
            commission: p.commission,
            rMultiple: riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0,
            closeReason: 'MANUAL',
            accountMode: p.accountMode,
          });
        }
        res.json({ ok: true, result });
        return;
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'MT5 close failed' });
        return;
      }
    }

    const idx = state.openPositions.findIndex((p) => p.ticket === ticket);
    if (idx === -1) {
      res.status(404).json({ error: 'Position not found' });
      return;
    }
    const pos = state.openPositions[idx];
    const specs = buildSandboxSymbolSpecs(Date.now());
    const spec = specs.find((s) => s.symbol === pos.symbol);
    const closePrice = spec
      ? pos.direction === 'BUY'
        ? spec.bid
        : spec.ask
      : pos.currentPrice;
    const diff =
      pos.direction === 'BUY' ? closePrice - pos.openPrice : pos.openPrice - closePrice;
    const pnl = spec
      ? Number(((diff / spec.tickSize) * spec.tickValue * pos.volume).toFixed(2))
      : pos.profit;
    const riskDist = Math.abs(pos.openPrice - pos.initialStopLoss);

    state.sandboxAccount.balance = Number((state.sandboxAccount.balance + pnl).toFixed(2));
    const closed: ClosedTrade = {
      ticket: pos.ticket,
      symbol: pos.symbol,
      direction: pos.direction,
      volume: pos.volume,
      openPrice: pos.openPrice,
      closePrice,
      stopLoss: pos.initialStopLoss,
      takeProfit: pos.takeProfit,
      openTime: pos.openTime,
      closeTime: Math.floor(Date.now() / 1000),
      profit: pnl,
      swap: 0,
      commission: 0,
      rMultiple: riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0,
      closeReason: 'MANUAL',
      accountMode: pos.accountMode,
    };
    state.openPositions.splice(idx, 1);
    recordCompletedTradeAndResume(closed);
    res.json({ ok: true, closedTicket: ticket, profit: pnl });
  });

  app.post('/api/emergency-stop', async (req: Request, res: Response) => {
    const flattenPositions = Boolean(req.body?.flattenPositions);
    state.emergencyStopped = true;
    state.autoTradeArmed = false;
    state.engineRunning = false;
    clearScannerTimer();
    setEngineLifecyclePhase(
      'BLOCKED',
      'Emergency Stop engaged. Engine stopped and Auto-Trade disarmed.',
      'Emergency Stop engaged — all autonomous execution halted'
    );

    let flattenedCount = 0;
    if (flattenPositions) {
      if (state.bridge.status === 'CONNECTED') {
        try {
          const bridgeRes = await fetchFromBridge<{ closedPositions: string[] }>(
            '/emergency/flatten',
            { method: 'POST' }
          );
          flattenedCount = bridgeRes.closedPositions.length;
          for (const ticket of bridgeRes.closedPositions) {
            const tracked = trackedLivePositions.get(ticket);
            if (tracked) {
              trackedLivePositions.delete(ticket);
              state.closedTrades.unshift({
                ticket,
                symbol: tracked.position.symbol,
                direction: tracked.position.direction,
                volume: tracked.position.volume,
                openPrice: tracked.position.openPrice,
                closePrice: tracked.position.currentPrice,
                stopLoss: tracked.initialStopLoss,
                takeProfit: tracked.position.takeProfit,
                openTime: tracked.position.openTime,
                closeTime: Math.floor(Date.now() / 1000),
                profit: tracked.position.profit,
                swap: tracked.position.swap,
                commission: tracked.position.commission,
                rMultiple: tracked.position.currentR,
                closeReason: 'EMERGENCY_FLATTEN',
                accountMode: tracked.position.accountMode,
              });
            }
          }
        } catch (err) {
          res.status(500).json({
            error: err instanceof Error ? err.message : 'Emergency flatten failed on bridge',
          });
          return;
        }
      } else {
        const specs = buildSandboxSymbolSpecs(Date.now());
        for (const pos of state.openPositions) {
          const spec = specs.find((s) => s.symbol === pos.symbol);
          const closePrice = spec
            ? pos.direction === 'BUY'
              ? spec.bid
              : spec.ask
            : pos.currentPrice;
          const diff =
            pos.direction === 'BUY' ? closePrice - pos.openPrice : pos.openPrice - closePrice;
          const pnl = spec
            ? Number(((diff / spec.tickSize) * spec.tickValue * pos.volume).toFixed(2))
            : pos.profit;
          const riskDist = Math.abs(pos.openPrice - pos.initialStopLoss);
          state.sandboxAccount.balance = Number((state.sandboxAccount.balance + pnl).toFixed(2));
          state.closedTrades.unshift({
            ticket: pos.ticket,
            symbol: pos.symbol,
            direction: pos.direction,
            volume: pos.volume,
            openPrice: pos.openPrice,
            closePrice,
            stopLoss: pos.initialStopLoss,
            takeProfit: pos.takeProfit,
            openTime: pos.openTime,
            closeTime: Math.floor(Date.now() / 1000),
            profit: pnl,
            swap: 0,
            commission: 0,
            rMultiple: riskDist > 0 ? Number((diff / riskDist).toFixed(2)) : 0,
            closeReason: 'EMERGENCY_FLATTEN',
            accountMode: pos.accountMode,
          });
          flattenedCount++;
        }
        state.openPositions = [];
        state.pendingOrders = [];
      }
    }

    pushAudit({
      id: `aud_${Date.now()}`,
      timestamp: Date.now(),
      symbol: 'ALL',
      timeframe: state.strategy.executionTimeframe,
      accountMode: state.requestedMode,
      direction: 'NONE',
      decision: 'EMERGENCY_STOP',
      summary: `Emergency Stop engaged. Auto-trading disarmed and engine stopped.${flattenPositions ? ` Flattened ${flattenedCount} open position(s).` : ''}`,
      rules: [],
      riskChecks: [],
    });

    res.json({
      emergencyStopped: true,
      autoTradeArmed: false,
      engineRunning: false,
      engineStatus: getEngineLifecycleStatus(),
      flattenedCount,
    });
  });

  app.post('/api/emergency-stop/reset', (_req: Request, res: Response) => {
    state.emergencyStopped = false;
    setEngineLifecyclePhase(
      state.engineRunning ? 'ENGINE_RUNNING' : 'STOPPED',
      state.engineRunning
        ? 'Emergency Stop reset; engine running.'
        : 'Emergency Stop reset; press Start Engine to resume continuous scanning.'
    );
    res.json({
      emergencyStopped: false,
      engineRunning: state.engineRunning,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.post('/api/account/mode', async (req: Request, res: Response) => {
    const mode = req.body?.mode === 'REAL' ? 'REAL' : 'DEMO';
    const confirmPhrase = typeof req.body?.confirmPhrase === 'string' ? req.body.confirmPhrase : '';
    const acknowledged = Boolean(req.body?.acknowledged);

    if (mode === 'DEMO') {
      if (state.bridge.status === 'CONNECTED') {
        try {
          await fetchFromBridge('/account/switch', {
            method: 'POST',
            body: JSON.stringify({ mode: 'DEMO', confirmPhrase: '' }),
          });
        } catch {
          // Local UI still drops safely back to DEMO even if MT5 is on REAL
        }
      }
      state.requestedMode = 'DEMO';
      state.realModeConfirmed = false;
      state.autoTradeArmed = false;
      trackedLivePositions.clear();
      lastAuditFingerprintBySymbol.clear();
      lastContinuousScan = null;
      setEngineLifecyclePhase(
        state.engineRunning && !state.emergencyStopped ? 'BLOCKED' : 'STOPPED',
        'Switched to DEMO mode; Auto-Trade disarmed until re-armed.',
        state.engineRunning && !state.emergencyStopped
          ? 'Auto-Trade is DISARMED (continuous scanner active; arm Auto-Trade to execute)'
          : null
      );
      res.json({
        requestedMode: state.requestedMode,
        realModeConfirmed: state.realModeConfirmed,
        autoTradeArmed: state.autoTradeArmed,
        engineStatus: getEngineLifecycleStatus(),
      });
      return;
    }

    // Deliberate REAL execution confirmation gate
    if (!acknowledged || confirmPhrase.trim() !== 'ENABLE REAL EXECUTION') {
      res.status(400).json({
        error:
          'Enabling REAL mode requires acknowledging live capital risk and typing "ENABLE REAL EXECUTION".',
      });
      return;
    }

    await refreshBridgeHealth();
    if (state.bridge.status !== 'CONNECTED') {
      res.status(409).json({
        error:
          'Cannot enable REAL execution while the local MT5 bridge is disconnected. Connect to your Windows Exness MT5 terminal first.',
      });
      return;
    }

    const account = await getActiveAccount();
    if (account.tradeMode !== 'REAL') {
      res.status(409).json({
        error: `Connected MT5 account #${account.login} is a ${account.tradeMode} account. Sign in to a REAL Exness account in MT5 before switching.`,
      });
      return;
    }

    await fetchFromBridge('/account/switch', {
      method: 'POST',
      body: JSON.stringify({ mode: 'REAL', confirmPhrase: confirmPhrase.trim() }),
    });

    state.requestedMode = 'REAL';
    state.realModeConfirmed = true;
    state.allowOfflineSandbox = false;
    state.autoTradeArmed = false; // Always require explicit arming after mode switch
    trackedLivePositions.clear();
    lastAuditFingerprintBySymbol.clear();
    lastContinuousScan = null;
    setEngineLifecyclePhase(
      state.engineRunning && !state.emergencyStopped ? 'BLOCKED' : 'STOPPED',
      'Switched to REAL mode; Auto-Trade disarmed until explicitly armed.',
      state.engineRunning && !state.emergencyStopped
        ? 'Auto-Trade is DISARMED (continuous scanner active; arm Auto-Trade to execute)'
        : null
    );
    res.json({
      requestedMode: state.requestedMode,
      realModeConfirmed: state.realModeConfirmed,
      allowOfflineSandbox: state.allowOfflineSandbox,
      autoTradeArmed: state.autoTradeArmed,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.post('/api/settings/sandbox-mode', async (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    if (enabled && state.requestedMode === 'REAL') {
      res.status(409).json({
        error: 'Offline historical sandbox is prohibited in REAL mode. Switch to DEMO first.',
      });
      return;
    }
    state.allowOfflineSandbox = enabled;
    candleSeriesCache.clear();
    evaluatedClosedBarByKey.clear();
    lastAuditFingerprintBySymbol.clear();
    lastContinuousScan = null;
    const bridge = await refreshBridgeHealth();
    res.json({ allowOfflineSandbox: state.allowOfflineSandbox, bridge });
  });

  app.post('/api/settings/auto-trade', (req: Request, res: Response) => {
    const armed = Boolean(req.body?.armed);
    if (armed && state.emergencyStopped) {
      res.status(409).json({ error: 'Cannot arm Auto-Trade while Emergency Stop is engaged.' });
      return;
    }
    if (armed && state.requestedMode === 'REAL' && (!state.realModeConfirmed || state.bridge.status !== 'CONNECTED')) {
      res.status(409).json({ error: 'REAL Auto-Trade requires confirmed REAL mode and active MT5 bridge.' });
      return;
    }
    state.autoTradeArmed = armed;
    if (armed && state.engineRunning && !state.emergencyStopped) {
      setEngineLifecyclePhase(
        'CONTINUOUS_SCANNER_ACTIVE',
        'Auto-Trade armed; continuous scanner actively processing setups.'
      );
      scheduleContinuousScanner(0);
    } else if (!armed && state.engineRunning) {
      setEngineLifecyclePhase(
        'BLOCKED',
        'Auto-Trade disarmed; scanner remains active without placing orders.',
        'Auto-Trade is DISARMED (continuous scanner active; arm Auto-Trade to execute)'
      );
    }
    res.json({
      autoTradeArmed: state.autoTradeArmed,
      engineStatus: getEngineLifecycleStatus(),
    });
  });

  app.put('/api/settings/strategy', (req: Request, res: Response) => {
    const body = req.body || {};
    state.strategy = {
      ...state.strategy,
      executionTimeframe: ['M5', 'M15', 'M30', 'H1', 'H4', 'D1'].includes(body.executionTimeframe)
        ? body.executionTimeframe
        : state.strategy.executionTimeframe,
      contextTimeframe: ['M15', 'M30', 'H1', 'H4', 'D1'].includes(body.contextTimeframe)
        ? body.contextTimeframe
        : state.strategy.contextTimeframe,
      emaFastPeriod: Math.max(5, Math.min(100, Number(body.emaFastPeriod) || state.strategy.emaFastPeriod)),
      emaSlowPeriod: Math.max(10, Math.min(200, Number(body.emaSlowPeriod) || state.strategy.emaSlowPeriod)),
      emaMacroPeriod: Math.max(50, Math.min(400, Number(body.emaMacroPeriod) || state.strategy.emaMacroPeriod)),
      smaConfirmPeriod: Math.max(20, Math.min(300, Number(body.smaConfirmPeriod) || state.strategy.smaConfirmPeriod)),
      requireEmaSlope: body.requireEmaSlope !== undefined ? Boolean(body.requireEmaSlope) : state.strategy.requireEmaSlope,
      bodyMomentumLookback: Math.max(3, Math.min(50, Number(body.bodyMomentumLookback) || state.strategy.bodyMomentumLookback)),
      bodyMomentumThreshold: Math.max(0.01, Math.min(0.8, Number(body.bodyMomentumThreshold) || state.strategy.bodyMomentumThreshold)),
      engulfingVolumeLookback: Math.max(3, Math.min(20, Number(body.engulfingVolumeLookback) || state.strategy.engulfingVolumeLookback)),
      strictBodyEngulfing: body.strictBodyEngulfing !== undefined ? Boolean(body.strictBodyEngulfing) : state.strategy.strictBodyEngulfing,
      pivotSource: body.pivotSource === 'DAILY_CLASSIC' ? 'DAILY_CLASSIC' : 'HOURLY_PRIOR_BAR',
      minPivotRoomR: Math.max(0.2, Math.min(3.0, Number(body.minPivotRoomR) || state.strategy.minPivotRoomR)),
      adrPeriod: Math.max(5, Math.min(30, Number(body.adrPeriod) || state.strategy.adrPeriod)),
      maxAdrConsumedPct: Math.max(30, Math.min(120, Number(body.maxAdrConsumedPct) || state.strategy.maxAdrConsumedPct)),
      requireDailyRangePositionFilter:
        body.requireDailyRangePositionFilter !== undefined
          ? Boolean(body.requireDailyRangePositionFilter)
          : state.strategy.requireDailyRangePositionFilter,
      slAtrBufferMultiplier: Math.max(0, Math.min(2.0, Number(body.slAtrBufferMultiplier) ?? state.strategy.slAtrBufferMultiplier)),
      targetRiskReward: Math.max(1.0, Math.min(5.0, Number(body.targetRiskReward) || state.strategy.targetRiskReward)),
      enableBreakEven: body.enableBreakEven !== undefined ? Boolean(body.enableBreakEven) : state.strategy.enableBreakEven,
      breakEvenTriggerR: Math.max(0.5, Math.min(3.0, Number(body.breakEvenTriggerR) || state.strategy.breakEvenTriggerR)),
      enableTrailingStop: body.enableTrailingStop !== undefined ? Boolean(body.enableTrailingStop) : state.strategy.enableTrailingStop,
      trailingStartR: Math.max(0.8, Math.min(4.0, Number(body.trailingStartR) || state.strategy.trailingStartR)),
      trailingStepR: Math.max(0.2, Math.min(2.0, Number(body.trailingStepR) || state.strategy.trailingStepR)),
      enableAiConfirmation: body.enableAiConfirmation !== undefined ? Boolean(body.enableAiConfirmation) : state.strategy.enableAiConfirmation,
      aiConfidenceMin: Math.max(0.5, Math.min(0.95, Number(body.aiConfidenceMin) || state.strategy.aiConfidenceMin)),
      demoMinConfluenceScore: Math.max(5, Math.min(9, Math.round(Number(body.demoMinConfluenceScore) || state.strategy.demoMinConfluenceScore))),
      realMinConfluenceScore: Math.max(6, Math.min(9, Math.round(Number(body.realMinConfluenceScore) || state.strategy.realMinConfluenceScore))),
    };
    candleSeriesCache.clear();
    evaluatedClosedBarByKey.clear();
    lastAuditFingerprintBySymbol.clear();
    lastContinuousScan = null;
    res.json({ strategy: state.strategy });
  });

  app.put('/api/settings/risk', (req: Request, res: Response) => {
    const body = req.body || {};
    state.risk = {
      ...state.risk,
      riskPerTradePct: Math.max(0.1, Math.min(5.0, Number(body.riskPerTradePct) || state.risk.riskPerTradePct)),
      maxConcurrentPositions: Math.max(1, Math.min(20, Number(body.maxConcurrentPositions) || state.risk.maxConcurrentPositions)),
      maxTotalOpenRiskPct: Math.max(0.5, Math.min(15.0, Number(body.maxTotalOpenRiskPct) || state.risk.maxTotalOpenRiskPct)),
      maxExposurePerCurrency: Math.max(1, Math.min(6, Number(body.maxExposurePerCurrency) || state.risk.maxExposurePerCurrency)),
      maxSpreadPoints: Math.max(5, Math.min(5000, Number(body.maxSpreadPoints) || state.risk.maxSpreadPoints)),
      maxSlippagePoints: Math.max(1, Math.min(200, Number(body.maxSlippagePoints) || state.risk.maxSlippagePoints)),
      maxTickAgeMs: Math.max(500, Math.min(60000, Number(body.maxTickAgeMs) || state.risk.maxTickAgeMs)),
      dailyLossLimitPct: Math.max(0.5, Math.min(20.0, Number(body.dailyLossLimitPct) || state.risk.dailyLossLimitPct)),
      maxDrawdownPct: Math.max(1.0, Math.min(35.0, Number(body.maxDrawdownPct) || state.risk.maxDrawdownPct)),
      pauseOnConnectionLoss:
        body.pauseOnConnectionLoss !== undefined
          ? Boolean(body.pauseOnConnectionLoss)
          : state.risk.pauseOnConnectionLoss,
    };
    res.json({ risk: state.risk });
  });

  app.put('/api/settings/bridge', async (req: Request, res: Response) => {
    if (typeof req.body?.bridgeUrl === 'string' && req.body.bridgeUrl.trim()) {
      try {
        bridgeUrl = validateBridgeUrl(req.body.bridgeUrl.trim());
        cachedLocalBridgeToken = null;
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid bridge URL' });
        return;
      }
    }
    candleSeriesCache.clear();
    evaluatedClosedBarByKey.clear();
    lastAuditFingerprintBySymbol.clear();
    lastContinuousScan = null;
    const bridge = await refreshBridgeHealth();
    res.json({ bridge });
  });

  app.post('/api/bridge/verify-candles', async (req: Request, res: Response) => {
    const requestedSymbol =
      typeof req.body?.symbol === 'string' && req.body.symbol.trim()
        ? req.body.symbol.trim()
        : '';

    const health = await refreshBridgeHealth();
    if (health.status !== 'CONNECTED' || !health.terminalConnected) {
      res.status(503).json({
        ok: false,
        error: health.lastError || 'Local MT5 bridge is disconnected or terminal is offline.',
        bridge: health,
      });
      return;
    }

    try {
      const account = await getActiveAccount();
      const symRes = await fetchFromBridge<{
        symbols: ExnessSymbolSpec[];
        xauusdSymbols?: string[];
        totalBrokerSymbols?: number;
        marketWatchVisibleCount?: number;
      }>('/symbols?limit=60', undefined, 25000, { retries: 1 });

      const targetSpec =
        (requestedSymbol
          ? symRes.symbols.find((s) => s.symbol === requestedSymbol)
          : undefined) ||
        symRes.symbols[0];
      const symbolToCheck = requestedSymbol || targetSpec?.symbol || 'EURUSDm';

      const h1Res = await fetchFromBridge<{
        symbol: string;
        timeframe: string;
        count: number;
        visible?: boolean;
        candles: Candle[];
      }>(
        `/candles/${encodeURIComponent(symbolToCheck)}?timeframe=H1&count=280`,
        undefined,
        25000,
        { retries: 1, symbol: symbolToCheck, timeframe: 'H1' }
      );

      const h4Res = await fetchFromBridge<{
        symbol: string;
        timeframe: string;
        count: number;
        visible?: boolean;
        candles: Candle[];
      }>(
        `/candles/${encodeURIComponent(symbolToCheck)}?timeframe=H4&count=240`,
        undefined,
        25000,
        { retries: 1, symbol: symbolToCheck, timeframe: 'H4' }
      );

      const latestH1 = h1Res.candles[h1Res.candles.length - 1];
      const latestH4 = h4Res.candles[h4Res.candles.length - 1];

      res.json({
        ok: true,
        bridge: withLatestBridgeLogs(state.bridge),
        account: {
          login: account.login,
          server: account.server,
          tradeMode: account.tradeMode,
          currency: account.currency,
          balance: account.balance,
          equity: account.equity,
        },
        symbolsCount: symRes.symbols.length,
        totalBrokerSymbols: symRes.totalBrokerSymbols ?? symRes.symbols.length,
        marketWatchVisibleCount: symRes.marketWatchVisibleCount ?? symRes.symbols.length,
        testedSymbol: symbolToCheck,
        symbolBid: targetSpec?.bid ?? null,
        symbolAsk: targetSpec?.ask ?? null,
        symbolSpreadPoints: targetSpec?.spreadPoints ?? null,
        h1: {
          count: h1Res.candles.length,
          visible: h1Res.visible ?? true,
          latestTimeIso: latestH1 ? new Date(latestH1.time * 1000).toISOString() : null,
          latestClose: latestH1?.close ?? null,
        },
        h4: {
          count: h4Res.candles.length,
          visible: h4Res.visible ?? true,
          latestTimeIso: latestH4 ? new Date(latestH4.time * 1000).toISOString() : null,
          latestClose: latestH4?.close ?? null,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Live MT5 candle verification failed';
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = msg;
      state.bridge = withLatestBridgeLogs(state.bridge);
      res.status(502).json({
        ok: false,
        error: msg,
        bridge: state.bridge,
      });
    }
  });

  app.post('/api/backtest/run', async (req: Request, res: Response) => {
    const cfg: BacktestConfig = {
      symbol: typeof req.body?.symbol === 'string' ? req.body.symbol : 'EURUSDm',
      timeframe: ['M5', 'M15', 'M30', 'H1', 'H4'].includes(req.body?.timeframe)
        ? req.body.timeframe
        : state.strategy.executionTimeframe,
      barsCount: Math.max(250, Math.min(2000, Number(req.body?.barsCount) || 800)),
      initialBalance: Math.max(100, Math.min(10000000, Number(req.body?.initialBalance) || 10000)),
      spreadPoints: Math.max(0, Math.min(2000, Number(req.body?.spreadPoints) ?? 12)),
      slippagePoints: Math.max(0, Math.min(200, Number(req.body?.slippagePoints) ?? 3)),
      commissionPerLot: Math.max(0, Math.min(50, Number(req.body?.commissionPerLot) ?? 7)),
      useCustomCsv: Boolean(req.body?.useCustomCsv),
    };

    let specs: ExnessSymbolSpec[];
    if (state.bridge.status === 'CONNECTED') {
      try {
        const universe = await getMarketUniverse();
        specs = universe.specs;
      } catch {
        specs = buildSandboxSymbolSpecs(Date.now());
      }
    } else {
      specs = buildSandboxSymbolSpecs(Date.now());
    }
    const spec = specs.find((s) => s.symbol === cfg.symbol) ?? specs[0];

    let execCandles: Candle[] = [];
    let dataSourceLabel = '';

    if (cfg.useCustomCsv && typeof req.body?.csvText === 'string' && req.body.csvText.trim()) {
      execCandles = parseMt5CsvCandles(req.body.csvText);
      if (execCandles.length < 150) {
        res.status(400).json({
          error: `Parsed only ${execCandles.length} candles from CSV. Provide at least 150 closed historical bars.`,
        });
        return;
      }
      dataSourceLabel = 'User-Imported Exness MT5 CSV History';
    } else if (state.bridge.status === 'CONNECTED') {
      execCandles = await getSymbolCandles(
        spec.symbol,
        cfg.timeframe,
        cfg.barsCount,
        'MT5_LOCAL_BRIDGE',
        undefined,
        true
      );
      dataSourceLabel = 'Live MT5 Bridge Historical Rates';
    } else {
      execCandles = generateSandboxCandles(
        spec.symbol,
        cfg.timeframe,
        cfg.barsCount,
        Math.floor(Date.now() / 1000)
      ).map((c) => ({ ...c, isClosed: true }));
      dataSourceLabel = 'Deterministic Historical Sandbox Feed (Backtest Simulation — Not Live MT5)';
    }

    const h1Candles =
      cfg.timeframe === 'H1'
        ? execCandles
        : aggregateCandles(execCandles, 3600);
    const htfSec = timeframeToSeconds(state.strategy.contextTimeframe);
    const htfCandles = aggregateCandles(execCandles, htfSec);
    const d1Candles = aggregateCandles(execCandles, 86400);

    const result = runBacktest({
      spec,
      execCandles,
      htfCandles,
      h1Candles,
      d1Candles,
      strategy: { ...state.strategy, executionTimeframe: cfg.timeframe },
      risk: state.risk,
      config: cfg,
      accountMode: state.requestedMode,
      dataSourceLabel,
    });

    res.json(result);
  });

  // Package Windows Desktop App + Local MT5 Bridge + Installer Scripts as downloadable ZIP
  app.get('/api/installer/bundle', async (_req: Request, res: Response) => {
    const allowlistedFiles = [
      'bridge/mt5_bridge.py',
      'bridge/requirements.txt',
      'bridge/start_bridge.bat',
      'desktop/main.cjs',
      'desktop/preload.cjs',
      'installer/mt5_bridge.spec',
      'installer/exness_terminal.iss',
      'installer/build_windows_installer.ps1',
      'installer/verify_windows_mt5.ps1',
      '.github/workflows/main.yml',
      'README_WINDOWS_BUILD.md',
    ];

    const zip = new JSZip();
    for (const relPath of allowlistedFiles) {
      const resolved = path.resolve(ROOT_DIR, relPath);
      if (
        resolved.startsWith(ROOT_DIR + path.sep) &&
        fs.existsSync(resolved)
      ) {
        zip.file(relPath, fs.readFileSync(resolved));
      }
    }

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="Exness-Confluence-Windows-Suite.zip"'
    );
    res.send(buffer);
  });

  // Export complete clean GitHub-ready repository (excludes node_modules, .git, dist, .env, keys)
  app.get('/api/project/github-bundle', async (_req: Request, res: Response) => {
    const repoFiles = [
      '.env.example',
      '.github/workflows/main.yml',
      '.gitignore',
      'README.md',
      'README_WINDOWS_BUILD.md',
      'bridge/mt5_bridge.py',
      'bridge/requirements.txt',
      'bridge/start_bridge.bat',
      'bun.lock',
      'desktop/main.cjs',
      'desktop/preload.cjs',
      'index.html',
      'installer/build_windows_installer.ps1',
      'installer/exness_terminal.iss',
      'installer/mt5_bridge.spec',
      'installer/verify_windows_mt5.ps1',
      'metadata.json',
      'package.json',
      'server.ts',
      'src/App.tsx',
      'src/components/AuditTrailView.tsx',
      'src/components/BacktestView.tsx',
      'src/components/BridgeDiagnosticsView.tsx',
      'src/components/ConfluenceChart.tsx',
      'src/components/MarketScannerView.tsx',
      'src/components/PositionsView.tsx',
      'src/components/RealModeModal.tsx',
      'src/components/RiskSettingsView.tsx',
      'src/components/StrategySettingsView.tsx',
      'src/engine/backtest.ts',
      'src/engine/exnessCatalog.ts',
      'src/engine/indicators.ts',
      'src/engine/risk.ts',
      'src/engine/strategy.ts',
      'src/index.css',
      'src/main.tsx',
      'src/types/trading.ts',
      'tsconfig.json',
      'vite.config.ts',
    ];

    const zip = new JSZip();
    for (const relPath of repoFiles) {
      const resolved = path.resolve(ROOT_DIR, relPath);
      if (resolved.startsWith(ROOT_DIR + path.sep) && fs.existsSync(resolved)) {
        zip.file(relPath, fs.readFileSync(resolved));
      }
    }

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="exness-confluence-terminal-github.zip"'
    );
    res.send(buffer);
  });

  // Vite dev middleware or production static files
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(ROOT_DIR, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Exness Confluence Terminal listening on http://0.0.0.0:${PORT}`);
    scheduleContinuousScanner(300);
  });
}

void startServer();
