import {
  AccountInfo,
  AccountMode,
  ConfluenceRuleResult,
  CooldownStatus,
  ExnessSymbolSpec,
  OpenPosition,
  RiskConfig,
  RiskEvaluation,
  SignalEvaluation,
  StrategyConfig,
  Timeframe,
  TradeDirection,
} from '../types/trading';

export interface DuplicateTrackerEntry {
  symbol: string;
  direction: TradeDirection | string;
  timeframe: Timeframe;
  strategySignature: string;
  closedBarTime: number;
  executedAtMs: number;
}

export function computeStrategySignature(strategy: StrategyConfig): string {
  return [
    'ExnessConfluenceV1',
    strategy.executionTimeframe,
    strategy.contextTimeframe,
    `EMA(${strategy.emaFastPeriod},${strategy.emaSlowPeriod},${strategy.emaMacroPeriod})`,
    `SMA(${strategy.smaConfirmPeriod})`,
    `MOM(${strategy.bodyMomentumLookback},${strategy.bodyMomentumThreshold})`,
    `ENG(${strategy.engulfingVolumeLookback},${strategy.strictBodyEngulfing ? 1 : 0})`,
    `PIV(${strategy.pivotSource},${strategy.minPivotRoomR})`,
    `ADR(${strategy.adrPeriod},${strategy.maxAdrConsumedPct})`,
  ].join(':');
}

export function formatRemainingDuration(ms: number): string {
  if (ms <= 0) return '0s';
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${remMins}m ${secs}s`;
  }
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function evaluateCooldownStatus(params: {
  symbol: string;
  direction: TradeDirection | 'NONE';
  timeframe: Timeframe;
  strategySignature: string;
  closedBarTime: number;
  duplicateCooldownMinutes: number;
  recentExecutions: DuplicateTrackerEntry[];
  nowMs?: number;
}): CooldownStatus {
  const {
    symbol,
    direction,
    timeframe,
    strategySignature,
    closedBarTime,
    duplicateCooldownMinutes,
    recentExecutions,
  } = params;
  const nowMs = params.nowMs ?? Date.now();
  const cooldownMs = Math.max(1, duplicateCooldownMinutes) * 60 * 1000;

  let maxRemainingMs = 0;
  let expiresAtMs: number | null = null;
  let sameBarLocked = false;
  let matchingDir: TradeDirection | 'NONE' = direction;

  for (const ex of recentExecutions) {
    // Strictly scoped to exact symbol + strategy identity (never blocks unrelated symbols or other strategies)
    if (ex.symbol !== symbol) continue;
    if (ex.strategySignature && ex.strategySignature !== strategySignature) continue;

    // Direction scope: when checking a specific signal (BUY or SELL), only lock that same direction;
    // when scanning a symbol in WAIT state (direction === 'NONE'), surface any active cooldown on this symbol/strategy.
    const dirMatches = direction === 'NONE' || ex.direction === direction;
    if (!dirMatches) continue;

    if (
      direction !== 'NONE' &&
      ex.closedBarTime === closedBarTime &&
      (!ex.timeframe || ex.timeframe === timeframe)
    ) {
      sameBarLocked = true;
      matchingDir = ex.direction as TradeDirection;
    }

    const elapsed = nowMs - ex.executedAtMs;
    if (elapsed >= 0 && elapsed < cooldownMs) {
      const rem = cooldownMs - elapsed;
      if (rem > maxRemainingMs) {
        maxRemainingMs = rem;
        expiresAtMs = ex.executedAtMs + cooldownMs;
        matchingDir = ex.direction as TradeDirection;
      }
    }
  }

  const active = sameBarLocked || maxRemainingMs > 0;
  const remainingMinutes = Number((maxRemainingMs / 60000).toFixed(2));
  let reason = 'Clear (no active symbol/direction/strategy cooldown)';
  if (sameBarLocked && maxRemainingMs > 0) {
    reason = `Same closed candle (${closedBarTime}) already executed and ${duplicateCooldownMinutes}m cooldown active for ${symbol} ${matchingDir} (${formatRemainingDuration(maxRemainingMs)} remaining)`;
  } else if (sameBarLocked) {
    reason = `Same closed candle (${closedBarTime}) already executed for ${symbol} ${matchingDir} (${timeframe})`;
  } else if (maxRemainingMs > 0) {
    reason = `${duplicateCooldownMinutes}m duplicate cooldown active for ${symbol} ${matchingDir} (${timeframe}): ${formatRemainingDuration(maxRemainingMs)} remaining`;
  }

  return {
    active,
    sameBarLocked,
    symbol,
    direction: matchingDir,
    strategySignature,
    remainingMs: maxRemainingMs,
    remainingMinutes,
    expiresAtMs,
    reason,
  };
}

export function computeAccountRiskMetrics(params: {
  balance: number;
  equity: number;
  realizedPnlToday: number;
  floatingPnl: number;
  previousDailyStartEquity?: number;
  previousHighWaterEquity?: number;
  baselineSource: string;
}): {
  dailyStartEquity: number;
  highWaterEquity: number;
  realizedPnlToday: number;
  floatingPnl: number;
  dailyPnl: number;
  dailyPnlPct: number;
  drawdownPct: number;
  baselineSource: string;
} {
  const balance = Number.isFinite(params.balance) ? params.balance : 0;
  const equity = Number.isFinite(params.equity) ? params.equity : 0;
  const realizedPnlToday = Number.isFinite(params.realizedPnlToday)
    ? Number(params.realizedPnlToday.toFixed(2))
    : 0;
  const floatingPnl = Number.isFinite(params.floatingPnl)
    ? Number(params.floatingPnl.toFixed(2))
    : Number((equity - balance).toFixed(2));

  // Derive start-of-day baseline strictly from THIS account's own balance minus today's realized P/L
  // (never from an unrelated sandbox balance), preserving any already-established intraday baseline
  // so genuine intraday losses are never wiped out.
  const derivedDayStart = Number((balance - realizedPnlToday).toFixed(2));
  const dailyStartEquity =
    params.previousDailyStartEquity !== undefined && params.previousDailyStartEquity > 0
      ? Number(params.previousDailyStartEquity.toFixed(2))
      : derivedDayStart > 0
        ? derivedDayStart
        : Number(Math.max(balance, equity, 0).toFixed(2));

  const highWaterEquity = Number(
    Math.max(
      params.previousHighWaterEquity ?? 0,
      dailyStartEquity,
      balance,
      equity,
      0
    ).toFixed(2)
  );

  const dailyPnl = Number((equity - dailyStartEquity).toFixed(2));
  const dailyPnlPct =
    dailyStartEquity > 0 ? Number(((dailyPnl / dailyStartEquity) * 100).toFixed(2)) : 0;
  const drawdownPct =
    highWaterEquity > 0
      ? Number((Math.max(0, (highWaterEquity - equity) / highWaterEquity) * 100).toFixed(2))
      : 0;

  return {
    dailyStartEquity,
    highWaterEquity,
    realizedPnlToday,
    floatingPnl,
    dailyPnl,
    dailyPnlPct,
    drawdownPct,
    baselineSource: params.baselineSource,
  };
}

export function roundVolumeToStep(rawLots: number, spec: ExnessSymbolSpec): number {
  if (!Number.isFinite(rawLots) || rawLots <= 0) return 0;
  const step = spec.volumeStep > 0 ? spec.volumeStep : 0.01;
  const floored = Math.floor(rawLots / step) * step;
  const decimals = (step.toString().split('.')[1] || '').length;
  return Number(floored.toFixed(decimals));
}

export function computeLotSizeForRisk(params: {
  equity: number;
  riskPct: number;
  stopDistancePrice: number;
  spec: ExnessSymbolSpec;
}): { lotSize: number; riskAmountCurrency: number; estimatedMargin: number } {
  const { equity, riskPct, stopDistancePrice, spec } = params;
  const clampedRiskPct = Math.max(0.05, Math.min(5.0, riskPct));
  const riskAmountCurrency = Math.max(0, equity * (clampedRiskPct / 100));

  if (stopDistancePrice <= 0 || spec.tickSize <= 0 || spec.tickValue <= 0) {
    return { lotSize: 0, riskAmountCurrency, estimatedMargin: 0 };
  }

  const ticksInStop = stopDistancePrice / spec.tickSize;
  const lossPerLot = ticksInStop * spec.tickValue;
  if (lossPerLot <= 0) {
    return { lotSize: 0, riskAmountCurrency, estimatedMargin: 0 };
  }

  const rawLots = riskAmountCurrency / lossPerLot;
  const stepped = roundVolumeToStep(rawLots, spec);
  const clamped = Math.min(spec.volumeMax, Math.max(0, stepped));
  const estimatedMargin = clamped * spec.marginInitial;

  return {
    lotSize: clamped,
    riskAmountCurrency,
    estimatedMargin,
  };
}

export function evaluateRiskAndSize(params: {
  signalEval: SignalEvaluation;
  spec: ExnessSymbolSpec;
  account: AccountInfo;
  requestedMode: AccountMode;
  realModeConfirmed: boolean;
  emergencyStopped: boolean;
  bridgeConnected: boolean;
  openPositions: OpenPosition[];
  recentExecutions: DuplicateTrackerEntry[];
  risk: RiskConfig;
  strategySignature?: string;
  nowMs?: number;
}): RiskEvaluation {
  const {
    signalEval,
    spec,
    account,
    requestedMode,
    realModeConfirmed,
    emergencyStopped,
    bridgeConnected,
    openPositions,
    recentExecutions,
    risk,
  } = params;
  const nowMs = params.nowMs ?? Date.now();
  const strategySignature = params.strategySignature ?? `ExnessConfluenceV1:${signalEval.timeframe}:${signalEval.contextTimeframe}`;
  const checks: ConfluenceRuleResult[] = [];

  // 1. Emergency Stop Check
  checks.push({
    id: 'EMERGENCY_STOP',
    label: 'Emergency Stop / Kill Switch',
    category: 'RISK',
    passed: !emergencyStopped,
    required: 'Disengaged',
    actual: emergencyStopped ? 'ENGAGED (HALTED)' : 'Disengaged',
    detail: 'Blocks all new orders immediately when Emergency Stop is active.',
  });

  // 2. Account Mode Integrity Check (Never silent-switch)
  const modeMatches = requestedMode === account.tradeMode;
  const realConfirmedOk = requestedMode === 'DEMO' || realModeConfirmed;
  checks.push({
    id: 'ACCOUNT_MODE_GUARD',
    label: 'Account Mode & Real Execution Guard',
    category: 'RISK',
    passed: modeMatches && realConfirmedOk,
    required: `Requested ${requestedMode} === Terminal ${account.tradeMode}${requestedMode === 'REAL' ? ' + Confirmed' : ''}`,
    actual: `UI=${requestedMode} / MT5=${account.tradeMode}`,
    detail: 'Prevents silent mode switching or unconfirmed REAL capital execution.',
  });

  // 3. Connection Loss Handling
  const connOk = !risk.pauseOnConnectionLoss || bridgeConnected;
  checks.push({
    id: 'BRIDGE_HEARTBEAT',
    label: 'Local MT5 Bridge Connection',
    category: 'RISK',
    passed: connOk,
    required: risk.pauseOnConnectionLoss ? 'Bridge Heartbeat Active' : 'Optional',
    actual: bridgeConnected ? 'Connected' : 'Disconnected',
    detail: 'Pauses autonomous entries if the local MT5 execution bridge loses heartbeat.',
  });

  // 4. Daily Loss & Drawdown Limits
  const dailyLossOk = account.dailyPnlPct > -risk.dailyLossLimitPct;
  const drawdownOk = account.drawdownPct < risk.maxDrawdownPct;
  checks.push({
    id: 'LOSS_DRAWDOWN_LIMITS',
    label: 'Daily Loss & Equity Drawdown Limits',
    category: 'RISK',
    passed: dailyLossOk && drawdownOk,
    required: `Daily > -${risk.dailyLossLimitPct.toFixed(1)}% · DD < ${risk.maxDrawdownPct.toFixed(1)}%`,
    actual: `Daily ${account.dailyPnlPct >= 0 ? '+' : ''}${account.dailyPnlPct.toFixed(2)}% · DD ${account.drawdownPct.toFixed(2)}%`,
    detail: 'Circuit breaker halts new risk once daily loss or peak-to-trough drawdown cap is breached.',
  });

  // 5. Stale Price Check (uses bridgeFetchedAtMs when broker tickTimestampMs uses broker server clock)
  const quoteAnchorMs = spec.bridgeFetchedAtMs ?? spec.tickTimestampMs;
  const tickAgeMs = Math.max(0, nowMs - quoteAnchorMs);
  checks.push({
    id: 'STALE_PRICE_CHECK',
    label: 'Tick Freshness (Stale-Price Guard)',
    category: 'RISK',
    passed: tickAgeMs <= risk.maxTickAgeMs,
    required: `<= ${risk.maxTickAgeMs} ms`,
    actual: `${tickAgeMs} ms`,
    detail: 'Rejects execution on stale or frozen market quotes.',
  });

  // 6. Spread Control & Market Trade Mode
  const spreadOk = spec.spreadPoints <= risk.maxSpreadPoints && spec.tradeMode === 'FULL';
  checks.push({
    id: 'SPREAD_AND_MARKET_MODE',
    label: 'Spread Control & Broker Trade Mode',
    category: 'RISK',
    passed: spreadOk,
    required: `Spread <= ${risk.maxSpreadPoints} pts · FULL`,
    actual: `${spec.spreadPoints} pts · ${spec.tradeMode}`,
    detail: 'Protects against rollover spread spikes and disabled/close-only sessions.',
  });

  // 7. Duplicate-Order & Cooldown Prevention (strictly scoped by symbol + direction + strategySignature)
  const sameSymbolOpen = openPositions.some(
    (p) => p.symbol === spec.symbol && (signalEval.signal === 'NONE' || p.direction === signalEval.signal)
  );
  const cooldownStatus = evaluateCooldownStatus({
    symbol: spec.symbol,
    direction: signalEval.signal,
    timeframe: signalEval.timeframe,
    strategySignature,
    closedBarTime: signalEval.snapshot.closedBarTime,
    duplicateCooldownMinutes: risk.duplicateCooldownMinutes,
    recentExecutions,
    nowMs,
  });

  checks.push({
    id: 'DUPLICATE_PREVENTION',
    label: 'Duplicate-Order & Cooldown Prevention',
    category: 'RISK',
    passed: !sameSymbolOpen && !cooldownStatus.active,
    required: `No open ${spec.symbol} ${signalEval.signal} or ${risk.duplicateCooldownMinutes}m cooldown`,
    actual: sameSymbolOpen
      ? `Open ${spec.symbol} ${signalEval.signal} position exists`
      : cooldownStatus.active
        ? cooldownStatus.sameBarLocked && cooldownStatus.remainingMs > 0
          ? `Same-bar lock + ${formatRemainingDuration(cooldownStatus.remainingMs)} cooldown remaining`
          : cooldownStatus.sameBarLocked
            ? `Same closed bar locked (${signalEval.snapshot.closedBarTime})`
            : `Cooldown active: ${formatRemainingDuration(cooldownStatus.remainingMs)} remaining`
        : 'Clear',
    detail: cooldownStatus.reason,
  });

  // 8. Concurrent Positions & Currency Exposure
  const openCountOk = openPositions.length < risk.maxConcurrentPositions;
  const estCurrentOpenRiskPct = openPositions.length * risk.riskPerTradePct;
  const totalRiskOk = estCurrentOpenRiskPct + risk.riskPerTradePct <= risk.maxTotalOpenRiskPct + 0.001;

  const baseCount = openPositions.filter(
    (p) => p.symbol.startsWith(spec.baseCurrency) || p.symbol.includes(spec.baseCurrency)
  ).length;
  const quoteCount = openPositions.filter(
    (p) => spec.quoteCurrency !== 'USD' ? p.symbol.includes(spec.quoteCurrency) : p.symbol.includes('USD')
  ).length;
  const exposureOk =
    baseCount < risk.maxExposurePerCurrency && quoteCount < risk.maxExposurePerCurrency;

  checks.push({
    id: 'EXPOSURE_MANAGEMENT',
    label: 'Portfolio & Currency Exposure Cap',
    category: 'RISK',
    passed: openCountOk && totalRiskOk && exposureOk,
    required: `Pos < ${risk.maxConcurrentPositions} · OpenRisk <= ${risk.maxTotalOpenRiskPct.toFixed(1)}% · Ccy < ${risk.maxExposurePerCurrency}`,
    actual: `Pos ${openPositions.length} · Risk ${estCurrentOpenRiskPct.toFixed(1)}% · ${spec.baseCurrency}=${baseCount}`,
    detail: 'Caps correlated currency clustering and aggregate portfolio risk.',
  });

  // 9. Broker Stops Level & Position Sizing
  const stopDistancePrice =
    signalEval.entryPrice !== null && signalEval.stopLoss !== null
      ? Math.abs(signalEval.entryPrice - signalEval.stopLoss)
      : 0;
  const stopPts = spec.point > 0 ? Math.round(stopDistancePrice / spec.point) : 0;
  const stopsValid =
    signalEval.signal !== 'NONE' &&
    stopPts >= Math.max(spec.stopsLevel, 5) &&
    stopPts >= spec.freezeLevel;

  const { lotSize, riskAmountCurrency, estimatedMargin } = computeLotSizeForRisk({
    equity: account.equity,
    riskPct: risk.riskPerTradePct,
    stopDistancePrice,
    spec,
  });

  const volumeValid = lotSize >= spec.volumeMin && lotSize <= spec.volumeMax;
  checks.push({
    id: 'BROKER_VOLUME_AND_STOPS',
    label: 'Broker Volume & Stop Distance Validation',
    category: 'RISK',
    passed: stopsValid && volumeValid,
    required: `Stops >= ${spec.stopsLevel} pts · Vol [${spec.volumeMin}..${spec.volumeMax}]`,
    actual: `Stop ${stopPts} pts · Lot ${lotSize.toFixed(2)} ($${riskAmountCurrency.toFixed(2)})`,
    detail: 'Enforces Exness contract min/max/step lot rules and minimum stop-level distance.',
  });

  // 10. Margin Check
  const marginOk = estimatedMargin > 0 ? estimatedMargin <= account.freeMargin * 0.85 : account.freeMargin > 0;
  checks.push({
    id: 'MARGIN_CHECK',
    label: 'Free Margin & Leverage Buffer',
    category: 'RISK',
    passed: marginOk,
    required: `Est. Margin <= 85% Free Margin`,
    actual: `Req $${estimatedMargin.toFixed(2)} / Free $${account.freeMargin.toFixed(2)}`,
    detail: 'Retains a 15% free-margin buffer to prevent stop-out cascades.',
  });

  const failed = checks.find((c) => !c.passed);
  return {
    approved: !failed && signalEval.signal !== 'NONE',
    lotSize,
    riskAmountCurrency,
    estimatedMargin,
    checks,
    rejectionReason: failed ? `${failed.label}: ${failed.actual}` : null,
    cooldownStatus,
  };
}
