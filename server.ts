import 'dotenv/config';
import express, { Request, Response } from 'express';
import fs from 'fs';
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
  Candle,
  ClosedTrade,
  CooldownStatus,
  DataSourceMode,
  ExnessSymbolSpec,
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
} from './src/engine/strategy';
import {
  computeAccountRiskMetrics,
  computeStrategySignature,
  DuplicateTrackerEntry,
  evaluateCooldownStatus,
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

let bridgeUrl = (() => {
  try {
    return validateBridgeUrl(process.env.MT5_BRIDGE_URL || 'http://127.0.0.1:8765');
  } catch {
    return 'http://127.0.0.1:8765';
  }
})();

function getBridgeHeaders(): Record<string, string> {
  const token = process.env.MT5_BRIDGE_TOKEN || '';
  return {
    'Content-Type': 'application/json',
    'X-Bridge-Token': token,
  };
}

async function fetchFromBridge<T>(
  endpoint: string,
  init?: RequestInit,
  timeoutMs = 15000
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${bridgeUrl}${endpoint}`, {
      ...init,
      headers: {
        ...getBridgeHeaders(),
        ...(init?.headers || {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Bridge HTTP ${res.status}: ${text}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

// Workstation persistent runtime state
interface WorkstationState {
  requestedMode: AccountMode;
  realModeConfirmed: boolean;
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
    lastError: 'Local MT5 bridge not detected on 127.0.0.1:8765.',
  },
};

function pushAudit(entry: AuditTrailEntry) {
  state.auditTrail.unshift(entry);
  if (state.auditTrail.length > 500) {
    state.auditTrail.length = 500;
  }
}

async function refreshBridgeHealth(): Promise<BridgeDiagnostics> {
  const start = Date.now();
  try {
    const data = await fetchFromBridge<{
      status: string;
      terminalConnected: boolean;
      terminalPath: string;
      terminalBuild: number;
      mt5TradeAllowed: boolean;
      algoTradingEnabledInMt5: boolean;
      accountTradeMode: AccountMode;
    }>('/health', undefined, 4000);

    state.bridge = {
      status: 'CONNECTED',
      bridgeUrl,
      dataSource: 'MT5_LOCAL_BRIDGE',
      terminalConnected: data.terminalConnected,
      terminalPath: data.terminalPath,
      terminalBuild: data.terminalBuild,
      lastHeartbeatMs: Date.now(),
      roundTripMs: Date.now() - start,
      mt5TradeAllowed: data.mt5TradeAllowed,
      algoTradingEnabledInMt5: data.algoTradingEnabledInMt5,
      lastError: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Bridge unreachable';
    const offlineSource: DataSourceMode =
      state.allowOfflineSandbox && state.requestedMode === 'DEMO'
        ? 'HISTORICAL_SANDBOX_FEED'
        : 'MT5_UNAVAILABLE';
    state.bridge = {
      status: message.includes('401') ? 'AUTH_ERROR' : 'DISCONNECTED',
      bridgeUrl,
      dataSource: offlineSource,
      terminalConnected: false,
      terminalPath: null,
      terminalBuild: null,
      lastHeartbeatMs: state.bridge.lastHeartbeatMs,
      roundTripMs: null,
      mt5TradeAllowed: false,
      algoTradingEnabledInMt5: false,
      lastError: message,
    };
  }
  return state.bridge;
}

async function getActiveAccount(): Promise<AccountInfo> {
  if (state.bridge.status === 'CONNECTED') {
    try {
      const mt5Acc = await fetchFromBridge<
        Omit<
          AccountInfo,
          'dailyStartEquity' | 'highWaterEquity' | 'dailyPnl' | 'dailyPnlPct' | 'drawdownPct'
        >
      >('/account', undefined, 6000);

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
      return resolved;
    } catch (err) {
      if (lastKnownLiveAccount) {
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

async function getActivePositions(): Promise<{ positions: OpenPosition[]; orders: PendingOrder[] }> {
  if (state.bridge.status === 'CONNECTED') {
    const live = await fetchFromBridge<{
      positions: OpenPosition[];
      orders: PendingOrder[];
    }>('/positions', undefined, 8000);
    return live;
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
    let res: { symbols: ExnessSymbolSpec[]; bridgeFetchedAtMs?: number };
    try {
      res = await fetchFromBridge<{
        symbols: ExnessSymbolSpec[];
        bridgeFetchedAtMs?: number;
      }>('/symbols?limit=80', undefined, 15000);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'MT5 bridge /symbols retrieval failed';
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = message;
      throw new Error(message);
    }
    if (!res.symbols || res.symbols.length === 0) {
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError =
        'MT5 bridge connected, but /symbols returned 0 tradable symbols with live bid/ask quotes.';
      throw new Error(state.bridge.lastError);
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
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = 'MT5 /symbols returned quotes with invalid bid/ask or timestamps.';
      throw new Error(state.bridge.lastError);
    }
    for (const spec of validSpecs) {
      if (!spec.bridgeFetchedAtMs) spec.bridgeFetchedAtMs = res.bridgeFetchedAtMs ?? nowMs;
    }
    state.bridge.dataSource = 'MT5_LOCAL_BRIDGE';
    state.bridge.lastError = null;
    return { specs: validSpecs, dataSource: 'MT5_LOCAL_BRIDGE' };
  }

  if (state.allowOfflineSandbox && state.requestedMode === 'DEMO') {
    state.bridge.dataSource = 'HISTORICAL_SANDBOX_FEED';
    return {
      specs: buildSandboxSymbolSpecs(Date.now()),
      dataSource: 'HISTORICAL_SANDBOX_FEED',
    };
  }

  state.bridge.dataSource = 'MT5_UNAVAILABLE';
  throw new Error(
    state.bridge.lastError ||
      'Live MT5 bridge is disconnected. Connect MT5 bridge or explicitly enable Offline Sandbox Demo.'
  );
}

async function getSymbolCandles(
  symbol: string,
  tf: Timeframe,
  count: number,
  expectedDataSource: DataSourceMode
): Promise<Candle[]> {
  if (expectedDataSource === 'MT5_LOCAL_BRIDGE') {
    const res = await fetchFromBridge<{ candles: Candle[] }>(
      `/candles/${encodeURIComponent(symbol)}?timeframe=${tf}&count=${count}`,
      undefined,
      15000
    );
    if (!res.candles || res.candles.length === 0) {
      throw new Error(`MT5 bridge returned empty ${tf} candles for ${symbol}`);
    }
    const latest = res.candles[res.candles.length - 1];
    if (!Number.isFinite(latest.close) || latest.time <= 0) {
      throw new Error(`MT5 bridge returned invalid ${tf} candle data for ${symbol}`);
    }
    return res.candles;
  }

  if (expectedDataSource === 'HISTORICAL_SANDBOX_FEED') {
    return generateSandboxCandles(symbol, tf, count, Math.floor(Date.now() / 1000));
  }

  throw new Error(`Cannot load candles for ${symbol}: data source is ${expectedDataSource}`);
}

async function evaluateSymbolSetup(
  spec: ExnessSymbolSpec,
  dataSource: DataSourceMode
): Promise<{
  evaluation: SignalEvaluation;
  execCandles: Candle[];
}> {
  const [execCandles, htfCandles, h1Candles, d1Candles] = await Promise.all([
    getSymbolCandles(spec.symbol, state.strategy.executionTimeframe, 280, dataSource),
    getSymbolCandles(spec.symbol, state.strategy.contextTimeframe, 240, dataSource),
    state.strategy.executionTimeframe === 'H1'
      ? Promise.resolve([] as Candle[])
      : getSymbolCandles(spec.symbol, 'H1', 120, dataSource),
    getSymbolCandles(spec.symbol, 'D1', 60, dataSource),
  ]);

  const resolvedH1 =
    state.strategy.executionTimeframe === 'H1' ? execCandles : h1Candles;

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
    h1Candles: resolvedH1,
    d1Candles,
    config: state.strategy,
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

    const response = await ai.models.generateContent({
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
  const strategySignature = computeStrategySignature(state.strategy);
  const conditionsPassed = signalEval.rules.filter((r) => r.passed).map((r) => r.label);
  const conditionsFailed = signalEval.rules
    .filter((r) => !r.passed)
    .map((r) => `${r.label} (${r.actual})`);
  const marketTimestampMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;

  // 1. Deterministic Confluence Gate (AI cannot force a trade if strategy fails)
  if (signalEval.signal === 'NONE') {
    const cooldownStatus = evaluateCooldownStatus({
      symbol: spec.symbol,
      direction: 'NONE',
      timeframe: signalEval.timeframe,
      strategySignature,
      closedBarTime: signalEval.snapshot.closedBarTime,
      duplicateCooldownMinutes: state.risk.duplicateCooldownMinutes,
      recentExecutions: state.recentExecutions,
    });
    const exactReason = `WAIT: ${conditionsFailed.length} strategy rule(s) failed [${conditionsFailed.join('; ')}]${cooldownStatus.active ? ` · ${cooldownStatus.reason}` : ''}`;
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
      decision: 'REJECTED_STRATEGY',
      summary: `Strategy confluence incomplete (${signalEval.passedCount}/${signalEval.totalRules} rules passed).`,
      exactReason,
      conditionsPassed,
      conditionsFailed,
      cooldownStatus,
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
    const exactReason = riskEval.cooldownStatus.active
      ? riskEval.cooldownStatus.reason
      : riskEval.rejectionReason || 'Risk guardrail rejected execution.';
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
      decision: isModeMismatch ? 'BLOCKED_MODE_MISMATCH' : 'REJECTED_RISK',
      summary: exactReason,
      exactReason,
      conditionsPassed,
      conditionsFailed,
      cooldownStatus: riskEval.cooldownStatus,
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
        decision: 'REJECTED_AI_VETO',
        summary: exactReason,
        exactReason,
        conditionsPassed,
        conditionsFailed,
        cooldownStatus: riskEval.cooldownStatus,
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
      decision: 'BLOCKED_MODE_MISMATCH',
      summary: exactReason,
      exactReason,
      conditionsPassed,
      conditionsFailed,
      cooldownStatus: riskEval.cooldownStatus,
      rules: signalEval.rules,
      riskChecks: riskEval.checks,
      aiAdvisory,
    };
    pushAudit(audit);
    return { executed: false, audit };
  }

  const idempotencyKey = `${spec.symbol}_${signalEval.signal}_${signalEval.snapshot.closedBarTime}`;
  let ticket = `SIM-${Date.now().toString().slice(-7)}`;
  let fillPrice = signalEval.entryPrice!;

  if (state.bridge.status === 'CONNECTED') {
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

  const postCooldown = evaluateCooldownStatus({
    symbol: spec.symbol,
    direction: signalEval.signal,
    timeframe: signalEval.timeframe,
    strategySignature,
    closedBarTime: signalEval.snapshot.closedBarTime,
    duplicateCooldownMinutes: state.risk.duplicateCooldownMinutes,
    recentExecutions: state.recentExecutions,
    nowMs: executedAtMs,
  });

  const summary = `${params.sourceAction} ${signalEval.signal} ${riskEval.lotSize.toFixed(2)} lots @ ${fillPrice.toFixed(spec.digits)} (Risk ${state.risk.riskPerTradePct.toFixed(2)}% = $${riskEval.riskAmountCurrency.toFixed(2)})`;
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
    decision: 'EXECUTED',
    summary,
    exactReason: `${summary} · ${postCooldown.reason}`,
    conditionsPassed,
    conditionsFailed,
    cooldownStatus: postCooldown,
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

/**
 * Autonomous Break-Even, Trailing Stop, and SL/TP management for sandbox positions
 * (or sends modify requests to MT5 bridge when connected).
 */
async function manageOpenPositionsLifecycle() {
  if (state.bridge.status === 'CONNECTED' || state.openPositions.length === 0) return;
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
        rMultiple: riskDist > 0 ? Number((closeDiff / riskDist).toFixed(2)) : 0,
        closeReason: hitTp
          ? 'TP'
          : pos.trailingStopActive
            ? 'TRAILING_SL'
            : pos.breakEvenApplied
              ? 'BREAK_EVEN_SL'
              : 'SL',
        accountMode: pos.accountMode,
      });
      state.openPositions.splice(i, 1);
      continue;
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
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Initial bridge probe
  await refreshBridgeHealth();

  // Periodic autonomous position lifecycle & bridge heartbeat check
  setInterval(() => {
    void manageOpenPositionsLifecycle();
  }, 5000);

  app.get('/api/health', async (_req: Request, res: Response) => {
    const bridge = await refreshBridgeHealth();
    res.json({ ok: true, bridge });
  });

  app.get('/api/workspace', async (_req: Request, res: Response) => {
    await refreshBridgeHealth();
    let account: AccountInfo = { ...state.sandboxAccount };
    let accountError: string | null = null;
    try {
      account = await getActiveAccount();
    } catch (err) {
      accountError = err instanceof Error ? err.message : 'Unable to fetch live MT5 account';
    }

    let positions = state.openPositions;
    let orders = state.pendingOrders;

    if (state.bridge.status === 'CONNECTED') {
      try {
        const live = await getActivePositions();
        positions = live.positions;
        orders = live.orders;
      } catch {
        // Retain empty/last known if transient
      }
    }

    res.json({
      requestedMode: state.requestedMode,
      realModeConfirmed: state.realModeConfirmed,
      autoTradeArmed: state.autoTradeArmed,
      emergencyStopped: state.emergencyStopped,
      allowOfflineSandbox: state.allowOfflineSandbox,
      accountError,
      strategy: state.strategy,
      risk: state.risk,
      account,
      bridge: state.bridge,
      openPositions: positions,
      pendingOrders: orders,
      closedTrades: state.closedTrades,
      auditTrail: state.auditTrail,
    });
  });

  app.get('/api/market/scan', async (req: Request, res: Response) => {
    const category = typeof req.query.category === 'string' ? req.query.category : 'ALL';
    await refreshBridgeHealth();

    let universe: { specs: ExnessSymbolSpec[]; dataSource: DataSourceMode };
    try {
      universe = await getMarketUniverse();
    } catch (err) {
      const dataError = err instanceof Error ? err.message : 'Live MT5 bridge unavailable';
      res.json({
        scannedAtMs: Date.now(),
        dataSource: state.bridge.dataSource,
        dataError,
        bridge: state.bridge,
        count: 0,
        symbolErrors: [],
        markets: [],
      });
      return;
    }

    const filtered =
      category === 'ALL' ? universe.specs : universe.specs.filter((s) => s.category === category);
    const strategySignature = computeStrategySignature(state.strategy);

    const settled = await mapInBatches(filtered, 4, async (spec) => {
      const { evaluation, execCandles } = await evaluateSymbolSetup(spec, universe.dataSource);
      const cooldownStatus: CooldownStatus = evaluateCooldownStatus({
        symbol: spec.symbol,
        direction: evaluation.signal,
        timeframe: evaluation.timeframe,
        strategySignature,
        closedBarTime: evaluation.snapshot.closedBarTime,
        duplicateCooldownMinutes: state.risk.duplicateCooldownMinutes,
        recentExecutions: state.recentExecutions,
      });
      const conditionsPassed = evaluation.rules.filter((r) => r.passed).map((r) => r.label);
      const conditionsFailed = evaluation.rules
        .filter((r) => !r.passed)
        .map((r) => `${r.label} (${r.actual})`);
      const waitReason =
        evaluation.signal === 'NONE'
          ? `WAIT: ${conditionsFailed.join('; ')}${cooldownStatus.active ? ` · ${cooldownStatus.reason}` : ''}`
          : cooldownStatus.active
            ? cooldownStatus.reason
            : null;
      return {
        spec,
        evaluation,
        recentCandles: execCandles.slice(-70),
        dataSource: universe.dataSource,
        cooldownStatus,
        conditionsPassed,
        conditionsFailed,
        waitReason,
      };
    });

    const markets = [];
    const symbolErrors: { symbol: string; error: string }[] = [];
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i];
      if (item.status === 'fulfilled') {
        markets.push(item.value);
      } else {
        symbolErrors.push({
          symbol: filtered[i].symbol,
          error: item.reason instanceof Error ? item.reason.message : 'Failed to load candles',
        });
      }
    }

    const overallError =
      markets.length === 0 && symbolErrors.length > 0
        ? `Live MT5 bridge connected, but candle retrieval failed for ${symbolErrors.length} symbol(s): ${symbolErrors[0].symbol} — ${symbolErrors[0].error}`
        : null;

    if (overallError) {
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = overallError;
    }

    res.json({
      scannedAtMs: Date.now(),
      dataSource: overallError ? 'MT5_DATA_ERROR' : universe.dataSource,
      dataError: overallError,
      bridge: state.bridge,
      count: markets.length,
      symbolErrors,
      markets,
    });
  });

  app.post('/api/scanner/run-cycle', async (_req: Request, res: Response) => {
    await refreshBridgeHealth();

    let universe: { specs: ExnessSymbolSpec[]; dataSource: DataSourceMode };
    try {
      universe = await getMarketUniverse();
    } catch (err) {
      const exactReason = err instanceof Error ? err.message : 'Live MT5 bridge unavailable';
      const errAudit: AuditTrailEntry = {
        id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        symbol: 'ALL',
        timeframe: state.strategy.executionTimeframe,
        contextTimeframe: state.strategy.contextTimeframe,
        strategyName: computeStrategySignature(state.strategy),
        dataSource: state.bridge.dataSource,
        accountMode: state.requestedMode,
        direction: 'NONE',
        decision: 'MT5_DATA_ERROR',
        summary: exactReason,
        exactReason,
        conditionsPassed: [],
        conditionsFailed: [],
        rules: [],
        riskChecks: [],
      };
      pushAudit(errAudit);
      res.status(503).json({
        error: exactReason,
        dataSource: state.bridge.dataSource,
        scannedSymbols: 0,
        signalsEvaluated: 0,
        logs: [errAudit],
      });
      return;
    }

    const account = await getActiveAccount();
    const { positions: activePositions } = await getActivePositions();
    const strategySignature = computeStrategySignature(state.strategy);
    const cycleLogs: AuditTrailEntry[] = [];

    const settled = await mapInBatches(universe.specs, 4, async (spec) => {
      const { evaluation } = await evaluateSymbolSetup(spec, universe.dataSource);
      return { spec, evaluation };
    });

    for (let i = 0; i < settled.length; i++) {
      const item = settled[i];
      const spec = universe.specs[i];
      if (item.status === 'rejected') {
        const errMsg = item.reason instanceof Error ? item.reason.message : 'Candle fetch failed';
        const errAudit: AuditTrailEntry = {
          id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          timestamp: Date.now(),
          symbol: spec.symbol,
          timeframe: state.strategy.executionTimeframe,
          contextTimeframe: state.strategy.contextTimeframe,
          strategyName: strategySignature,
          dataSource: 'MT5_DATA_ERROR',
          marketTimestampMs: spec.bridgeFetchedAtMs ?? spec.tickTimestampMs,
          accountMode: state.requestedMode,
          direction: 'NONE',
          decision: 'MT5_DATA_ERROR',
          summary: `Live MT5 candle fetch failed for ${spec.symbol}: ${errMsg}`,
          exactReason: errMsg,
          conditionsPassed: [],
          conditionsFailed: [],
          rules: [],
          riskChecks: [],
        };
        pushAudit(errAudit);
        cycleLogs.push(errAudit);
        continue;
      }

      const { evaluation } = item.value;
      const conditionsPassed = evaluation.rules.filter((r) => r.passed).map((r) => r.label);
      const conditionsFailed = evaluation.rules
        .filter((r) => !r.passed)
        .map((r) => `${r.label} (${r.actual})`);
      const marketTimestampMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;

      if (evaluation.signal === 'NONE') {
        const cooldownStatus = evaluateCooldownStatus({
          symbol: spec.symbol,
          direction: 'NONE',
          timeframe: evaluation.timeframe,
          strategySignature,
          closedBarTime: evaluation.snapshot.closedBarTime,
          duplicateCooldownMinutes: state.risk.duplicateCooldownMinutes,
          recentExecutions: state.recentExecutions,
        });
        const exactReason = `WAIT: ${conditionsFailed.join('; ')}${cooldownStatus.active ? ` · ${cooldownStatus.reason}` : ''}`;
        const waitAudit: AuditTrailEntry = {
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
          direction: 'NONE',
          decision: 'WAIT',
          summary: `WAIT (${evaluation.passedCount}/${evaluation.totalRules} passed): ${conditionsFailed.slice(0, 2).join(', ') || 'No confluence trigger'}`,
          exactReason,
          conditionsPassed,
          conditionsFailed,
          cooldownStatus,
          rules: evaluation.rules,
          riskChecks: [],
        };
        pushAudit(waitAudit);
        cycleLogs.push(waitAudit);
        continue;
      }

      if (state.autoTradeArmed && !state.emergencyStopped) {
        const outcome = await executeTradeWithGuardrails({
          spec,
          signalEval: evaluation,
          dataSource: universe.dataSource,
          openPositions: activePositions,
          requireAiGate: state.strategy.enableAiConfirmation,
          sourceAction: 'AUTO',
        });
        if (outcome.executed) {
          const { positions: refreshedPositions } = await getActivePositions();
          activePositions.splice(0, activePositions.length, ...refreshedPositions);
        }
        cycleLogs.push(outcome.audit);
      } else {
        const riskEval = evaluateRiskAndSize({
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

        const exactReason = riskEval.approved
          ? `SIGNAL_READY: Valid ${evaluation.signal} setup detected (Auto-Trade disarmed). Size ${riskEval.lotSize.toFixed(2)} lots.`
          : riskEval.cooldownStatus.active
            ? riskEval.cooldownStatus.reason
            : `Setup detected but blocked by risk check: ${riskEval.rejectionReason}`;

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
          decision: riskEval.approved ? 'SIGNAL_READY' : 'REJECTED_RISK',
          summary: exactReason,
          exactReason,
          conditionsPassed,
          conditionsFailed,
          cooldownStatus: riskEval.cooldownStatus,
          lotSize: riskEval.lotSize,
          entryPrice: evaluation.entryPrice ?? undefined,
          stopLoss: evaluation.stopLoss ?? undefined,
          takeProfit: evaluation.takeProfit ?? undefined,
          rules: evaluation.rules,
          riskChecks: riskEval.checks,
        };
        pushAudit(audit);
        cycleLogs.push(audit);
      }
    }

    const allCandlesFailed =
      settled.length > 0 && settled.every((item) => item.status === 'rejected');
    if (allCandlesFailed) {
      state.bridge.dataSource = 'MT5_DATA_ERROR';
      state.bridge.lastError = `Live MT5 candle retrieval failed for all ${settled.length} symbol(s).`;
    }

    res.json({
      scannedSymbols: universe.specs.length,
      dataSource: allCandlesFailed ? 'MT5_DATA_ERROR' : universe.dataSource,
      signalsEvaluated: cycleLogs.filter((l) => l.decision !== 'WAIT').length,
      waitCount: cycleLogs.filter((l) => l.decision === 'WAIT').length,
      logs: cycleLogs,
    });
  });

  app.post('/api/trade/execute', async (req: Request, res: Response) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : '';
    await refreshBridgeHealth();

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

    const { evaluation } = await evaluateSymbolSetup(spec, universe.dataSource);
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
        const result = await fetchFromBridge('/position/close', {
          method: 'POST',
          body: JSON.stringify({ ticket: Number(ticket) }),
        });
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
      closeReason: 'MANUAL',
      accountMode: pos.accountMode,
    });
    state.openPositions.splice(idx, 1);
    res.json({ ok: true, closedTicket: ticket, profit: pnl });
  });

  app.post('/api/emergency-stop', async (req: Request, res: Response) => {
    const flattenPositions = Boolean(req.body?.flattenPositions);
    state.emergencyStopped = true;
    state.autoTradeArmed = false;

    let flattenedCount = 0;
    if (flattenPositions) {
      if (state.bridge.status === 'CONNECTED') {
        try {
          const bridgeRes = await fetchFromBridge<{ closedPositions: string[] }>(
            '/emergency/flatten',
            { method: 'POST' }
          );
          flattenedCount = bridgeRes.closedPositions.length;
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
      summary: `Emergency Stop engaged. Auto-trading disarmed.${flattenPositions ? ` Flattened ${flattenedCount} open position(s).` : ''}`,
      rules: [],
      riskChecks: [],
    });

    res.json({
      emergencyStopped: true,
      autoTradeArmed: false,
      flattenedCount,
    });
  });

  app.post('/api/emergency-stop/reset', (_req: Request, res: Response) => {
    state.emergencyStopped = false;
    res.json({ emergencyStopped: false });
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
      res.json({
        requestedMode: state.requestedMode,
        realModeConfirmed: state.realModeConfirmed,
        autoTradeArmed: state.autoTradeArmed,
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
    res.json({
      requestedMode: state.requestedMode,
      realModeConfirmed: state.realModeConfirmed,
      allowOfflineSandbox: state.allowOfflineSandbox,
      autoTradeArmed: state.autoTradeArmed,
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
    res.json({ autoTradeArmed: state.autoTradeArmed });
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
    };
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
      duplicateCooldownMinutes: Math.max(1, Math.min(1440, Number(body.duplicateCooldownMinutes) || state.risk.duplicateCooldownMinutes)),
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
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid bridge URL' });
        return;
      }
    }
    const bridge = await refreshBridgeHealth();
    res.json({ bridge });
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
        'MT5_LOCAL_BRIDGE'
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
  });
}

void startServer();
