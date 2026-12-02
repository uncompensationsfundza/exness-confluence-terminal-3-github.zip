import {
  Candle,
  ConfluenceRuleResult,
  ExnessSymbolSpec,
  IndicatorSnapshot,
  RiskConfig,
  SignalEvaluation,
  StrategyConfig,
  TradeDirection,
} from '../types/trading';
import {
  computeADR,
  computeATR,
  computeBodyMomentum,
  computeDailyPivotPoints,
  computeDailyRangeBox,
  computeEMA,
  computeHourlyPivotPoints,
  computeSMA,
  detectEngulfingWithVolume,
} from './indicators';
import { timeframeToSeconds } from './exnessCatalog';

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  executionTimeframe: 'H1',
  contextTimeframe: 'H4',
  emaFastPeriod: 21,
  emaSlowPeriod: 50,
  emaMacroPeriod: 200,
  smaConfirmPeriod: 100,
  requireEmaSlope: true,
  bodyMomentumLookback: 10,
  bodyMomentumThreshold: 0.15,
  engulfingVolumeLookback: 5,
  strictBodyEngulfing: true,
  pivotSource: 'HOURLY_PRIOR_BAR',
  minPivotRoomR: 0.75,
  adrPeriod: 14,
  maxAdrConsumedPct: 85,
  requireDailyRangePositionFilter: true,
  atrPeriod: 14,
  slAtrBufferMultiplier: 0.25,
  targetRiskReward: 2.0,
  enableBreakEven: true,
  breakEvenTriggerR: 1.0,
  breakEvenOffsetR: 0.1,
  enableTrailingStop: true,
  trailingStartR: 1.25,
  trailingStepR: 0.5,
  enableAiConfirmation: false,
  aiConfidenceMin: 0.65,
};

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  riskPerTradePct: 1.0,
  maxConcurrentPositions: 4,
  maxTotalOpenRiskPct: 4.0,
  maxExposurePerCurrency: 2,
  maxSpreadPoints: 35,
  maxSlippagePoints: 15,
  maxTickAgeMs: 5000,
  dailyLossLimitPct: 3.0,
  maxDrawdownPct: 8.0,
  pauseOnConnectionLoss: true,
};

function roundToDigits(value: number, digits: number): number {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

/**
 * Evaluates the deterministic multi-timeframe confluence strategy strictly on a closed candle.
 */
export function evaluateConfluenceAtBar(params: {
  spec: ExnessSymbolSpec;
  execCandles: Candle[];
  evalIdx: number;
  htfCandles: Candle[];
  h1Candles: Candle[];
  d1Candles: Candle[];
  config: StrategyConfig;
  nowMs?: number;
}): SignalEvaluation {
  const { spec, execCandles, evalIdx, htfCandles, h1Candles, d1Candles, config } = params;
  const nowMs = params.nowMs ?? Date.now();
  const closedExec = execCandles.slice(0, evalIdx + 1).filter((c) => c.isClosed);
  const requiredClosedBars = Math.max(config.emaSlowPeriod, config.smaConfirmPeriod) + 1;

  if (closedExec.length === 0) {
    const emptySnapshot: IndicatorSnapshot = {
      closedBarTime: 0,
      closedBarClose: spec.bid || 0,
      emaFast: NaN,
      emaFastPrev: NaN,
      emaSlow: NaN,
      emaSlowPrev: NaN,
      emaMacro: NaN,
      smaConfirm: NaN,
      atr: 0,
      htfEmaFast: NaN,
      htfEmaSlow: NaN,
      htfSmaConfirm: NaN,
      htfBias: 'NEUTRAL',
      hourlyPivots: computeHourlyPivotPoints(h1Candles, Math.floor(nowMs / 1000)),
      dailyPivots: computeDailyPivotPoints(d1Candles, Math.floor(nowMs / 1000)),
      dailyRangeBox: computeDailyRangeBox([], d1Candles, Math.floor(nowMs / 1000), spec.bid || 0),
      adr: 0,
      adrConsumedPct: 0,
      bodyMomentum: {
        lookback: 0,
        bullBodySum: 0,
        bearBodySum: 0,
        totalBodySum: 0,
        bullSharePct: 50,
        netRatio: 0,
        dominantSide: 'NEUTRAL',
      },
      engulfing: {
        type: 'NONE',
        candleTime: 0,
        candleVolume: 0,
        priorFiveVolumes: [],
        maxPriorFiveVolume: 0,
        volumeExceedsAllFive: false,
        bodyEngulfed: false,
        barHigh: 0,
        barLow: 0,
        barOpen: 0,
        barClose: 0,
      },
    };
    const reason = `No completed ${config.executionTimeframe} candle available yet for ${spec.symbol} (0/${requiredClosedBars} closed bars).`;
    return {
      symbol: spec.symbol,
      timeframe: config.executionTimeframe,
      contextTimeframe: config.contextTimeframe,
      evaluatedAtMs: nowMs,
      signal: 'NONE',
      passedCount: 0,
      totalRules: 9,
      rules: [
        {
          id: 'CLOSED_CANDLE',
          label: 'Closed-Candle Confirmation',
          category: 'PATTERN',
          passed: false,
          required: `${requiredClosedBars} closed ${config.executionTimeframe} bars`,
          actual: '0 closed bars',
          detail: reason,
        },
      ],
      entryPrice: null,
      stopLoss: null,
      takeProfit: null,
      stopDistancePoints: null,
      invalidationSummary: reason,
      exitPlanSummary: 'Waiting for complete market history.',
      snapshot: emptySnapshot,
      dataQuality: {
        hasValidClosedBar: false,
        warmupComplete: false,
        closedBarsAvailable: 0,
        requiredClosedBars,
        insufficientDataReason: reason,
      },
      directionalBias: {
        direction: 'BUY',
        score: 0,
        buyScore: 0,
        sellScore: 0,
        totalRules: 9,
        entryEligible: false,
        basis: 'Data warning: 0 closed bars available',
      },
    };
  }

  const bar = closedExec[closedExec.length - 1];
  const closes = closedExec.map((c) => c.close);

  const emaFastSeries = computeEMA(closes, config.emaFastPeriod);
  const emaSlowSeries = computeEMA(closes, config.emaSlowPeriod);
  const emaMacroSeries = computeEMA(closes, config.emaMacroPeriod);
  const smaConfirmSeries = computeSMA(closes, config.smaConfirmPeriod);
  const atrSeries = computeATR(closedExec, config.atrPeriod);

  const lastIdx = closedExec.length - 1;
  const prevIdx = Math.max(0, lastIdx - 1);

  const emaFast = emaFastSeries[lastIdx];
  const emaFastPrev = emaFastSeries[prevIdx];
  const emaSlow = emaSlowSeries[lastIdx];
  const emaSlowPrev = emaSlowSeries[prevIdx];
  const emaMacro = emaMacroSeries[lastIdx];
  const smaConfirm = smaConfirmSeries[lastIdx];
  const atr = Number.isFinite(atrSeries[lastIdx]) ? atrSeries[lastIdx] : (bar.high - bar.low);

  // Higher-timeframe context strictly closed on or before current execution bar close boundary (zero lookahead)
  const execCloseTime = bar.time + timeframeToSeconds(config.executionTimeframe);
  const htfSec = timeframeToSeconds(config.contextTimeframe);
  const htfClosed = htfCandles.filter((c) => c.isClosed && c.time + htfSec <= execCloseTime);
  const htfCloses = htfClosed.map((c) => c.close);
  const htfEmaFastArr = computeEMA(htfCloses, config.emaFastPeriod);
  const htfEmaSlowArr = computeEMA(htfCloses, config.emaSlowPeriod);
  const htfSmaArr = computeSMA(htfCloses, config.smaConfirmPeriod);
  const htfLast = htfClosed.length - 1;
  const htfEmaFast = htfLast >= 0 ? htfEmaFastArr[htfLast] : NaN;
  const htfEmaSlow = htfLast >= 0 ? htfEmaSlowArr[htfLast] : NaN;
  const htfSmaConfirm = htfLast >= 0 ? htfSmaArr[htfLast] : NaN;
  const htfPrice = htfLast >= 0 ? htfCloses[htfLast] : bar.close;

  let htfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (
    Number.isFinite(htfEmaFast) &&
    Number.isFinite(htfEmaSlow) &&
    Number.isFinite(htfSmaConfirm)
  ) {
    if (htfEmaFast > htfEmaSlow && htfPrice > htfSmaConfirm) htfBias = 'BULLISH';
    else if (htfEmaFast < htfEmaSlow && htfPrice < htfSmaConfirm) htfBias = 'BEARISH';
  }

  const hourlyPivots = computeHourlyPivotPoints(h1Candles, bar.time);
  const dailyPivots = computeDailyPivotPoints(d1Candles, bar.time);
  const dailyRangeBox = computeDailyRangeBox(closedExec, d1Candles, bar.time, bar.close);
  const { adr, adrConsumedPct } = computeADR(
    d1Candles,
    bar.time,
    config.adrPeriod,
    dailyRangeBox.range
  );
  const bodyMomentum = computeBodyMomentum(closedExec, lastIdx, config.bodyMomentumLookback);
  const engulfing = detectEngulfingWithVolume(
    closedExec,
    lastIdx,
    config.engulfingVolumeLookback,
    config.strictBodyEngulfing,
    spec.point
  );

  const snapshot: IndicatorSnapshot = {
    closedBarTime: bar.time,
    closedBarClose: bar.close,
    emaFast,
    emaFastPrev,
    emaSlow,
    emaSlowPrev,
    emaMacro,
    smaConfirm,
    atr,
    htfEmaFast,
    htfEmaSlow,
    htfSmaConfirm,
    htfBias,
    hourlyPivots,
    dailyPivots,
    dailyRangeBox,
    adr,
    adrConsumedPct,
    bodyMomentum,
    engulfing,
  };

  // Determine candidate direction from primary trigger (closed engulfing candle)
  let candidateDir: TradeDirection | null = null;
  if (engulfing.type === 'BULLISH_ENGULFING') candidateDir = 'BUY';
  else if (engulfing.type === 'BEARISH_ENGULFING') candidateDir = 'SELL';

  const rules: ConfluenceRuleResult[] = [];

  // Rule 1: Closed-Candle Confirmation
  rules.push({
    id: 'CLOSED_CANDLE',
    label: 'Closed-Candle Confirmation',
    category: 'PATTERN',
    passed: bar.isClosed === true && lastIdx >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod),
    required: 'Bar closed & indicator warm-up complete',
    actual: bar.isClosed ? `Closed bar @ ${new Date(bar.time * 1000).toISOString().slice(11, 16)} UTC` : 'Unclosed forming bar',
    detail: 'Evaluates only finalized candle closes to eliminate intra-bar repainting.',
  });

  // Rule 2: Engulfing Candle Pattern
  rules.push({
    id: 'ENGULFING_PATTERN',
    label: 'Bullish / Bearish Engulfing Pattern',
    category: 'PATTERN',
    passed: engulfing.type !== 'NONE' && engulfing.bodyEngulfed,
    required: 'Engulfing body reversing prior closed bar',
    actual: engulfing.type === 'NONE' ? 'No engulfing on closed bar' : engulfing.type.replace('_', ' '),
    detail: 'Current closed candle body must completely engulf the prior closed candle body.',
  });

  // Rule 3: Volume > Each of Prior 5 Completed Candles
  rules.push({
    id: 'ENGULFING_VOLUME_5',
    label: `Volume > Prior ${config.engulfingVolumeLookback} Completed Candles`,
    category: 'PATTERN',
    passed: engulfing.type !== 'NONE' && engulfing.volumeExceedsAllFive,
    required: `Vol > max(${engulfing.priorFiveVolumes.join(', ') || 'N/A'}) = ${engulfing.maxPriorFiveVolume}`,
    actual: `Vol = ${engulfing.candleVolume}`,
    detail: `Engulfing tick volume must strictly exceed each of the prior ${config.engulfingVolumeLookback} closed candles.`,
  });

  // Rule 4: EMA Trend Filter
  const emaBull =
    Number.isFinite(emaFast) &&
    Number.isFinite(emaSlow) &&
    emaFast > emaSlow &&
    bar.close > emaFast &&
    (!config.requireEmaSlope || emaFast > emaFastPrev);
  const emaBear =
    Number.isFinite(emaFast) &&
    Number.isFinite(emaSlow) &&
    emaFast < emaSlow &&
    bar.close < emaFast &&
    (!config.requireEmaSlope || emaFast < emaFastPrev);

  const emaAligned =
    candidateDir === 'BUY' ? emaBull : candidateDir === 'SELL' ? emaBear : emaBull || emaBear;

  rules.push({
    id: 'EMA_TREND_FILTER',
    label: `EMA (${config.emaFastPeriod}/${config.emaSlowPeriod}) Trend Filter`,
    category: 'TREND',
    passed: candidateDir !== null && emaAligned,
    required:
      candidateDir === 'SELL'
        ? `EMA${config.emaFastPeriod} < EMA${config.emaSlowPeriod}, Price < EMA${config.emaFastPeriod}`
        : `EMA${config.emaFastPeriod} > EMA${config.emaSlowPeriod}, Price > EMA${config.emaFastPeriod}`,
    actual: Number.isFinite(emaFast)
      ? `EMA${config.emaFastPeriod}=${emaFast.toFixed(spec.digits)} / EMA${config.emaSlowPeriod}=${emaSlow.toFixed(spec.digits)}`
      : 'Warming up',
    detail: 'Confirms directional trend alignment and slope on the execution timeframe.',
  });

  // Rule 5: SMA Trend Confirmation
  const smaBull = Number.isFinite(smaConfirm) && bar.close > smaConfirm && emaFast > smaConfirm;
  const smaBear = Number.isFinite(smaConfirm) && bar.close < smaConfirm && emaFast < smaConfirm;
  const smaAligned =
    candidateDir === 'BUY' ? smaBull : candidateDir === 'SELL' ? smaBear : smaBull || smaBear;

  rules.push({
    id: 'SMA_CONFIRMATION',
    label: `SMA (${config.smaConfirmPeriod}) Trend Confirmation`,
    category: 'TREND',
    passed: candidateDir !== null && smaAligned,
    required:
      candidateDir === 'SELL'
        ? `Close & EMA${config.emaFastPeriod} < SMA${config.smaConfirmPeriod}`
        : `Close & EMA${config.emaFastPeriod} > SMA${config.smaConfirmPeriod}`,
    actual: Number.isFinite(smaConfirm) ? `SMA=${smaConfirm.toFixed(spec.digits)}, Close=${bar.close.toFixed(spec.digits)}` : 'Warming up',
    detail: 'Macro simple moving average acts as dynamic institutional baseline filter.',
  });

  // Rule 6: Multi-Timeframe Context
  const htfAligned =
    candidateDir === 'BUY'
      ? htfBias === 'BULLISH'
      : candidateDir === 'SELL'
        ? htfBias === 'BEARISH'
        : htfBias !== 'NEUTRAL';

  rules.push({
    id: 'HTF_CONTEXT',
    label: `HTF (${config.contextTimeframe}) Structural Context`,
    category: 'TREND',
    passed: candidateDir !== null && htfAligned,
    required: candidateDir === 'SELL' ? `${config.contextTimeframe} BEARISH` : `${config.contextTimeframe} BULLISH`,
    actual: `${config.contextTimeframe} ${htfBias}`,
    detail: 'Prevents counter-trend execution against higher-timeframe EMA/SMA structure.',
  });

  // Rule 7: Candle-Body Momentum
  const momentumBull = bodyMomentum.netRatio >= config.bodyMomentumThreshold;
  const momentumBear = bodyMomentum.netRatio <= -config.bodyMomentumThreshold;
  const momentumPassed =
    candidateDir === 'BUY'
      ? momentumBull
      : candidateDir === 'SELL'
        ? momentumBear
        : momentumBull || momentumBear;

  rules.push({
    id: 'BODY_MOMENTUM',
    label: `Candle-Body Momentum (${config.bodyMomentumLookback} bars)`,
    category: 'MOMENTUM',
    passed: candidateDir !== null && momentumPassed,
    required:
      candidateDir === 'SELL'
        ? `Net ratio <= -${config.bodyMomentumThreshold.toFixed(2)}`
        : `Net ratio >= +${config.bodyMomentumThreshold.toFixed(2)}`,
    actual: `Net ${bodyMomentum.netRatio >= 0 ? '+' : ''}${bodyMomentum.netRatio.toFixed(2)} (${bodyMomentum.bullSharePct.toFixed(0)}% bull)`,
    detail: 'Measures cumulative bullish vs bearish candle body expansion over recent closed bars.',
  });

  // Entry, SL, TP calculations (structural engulfing invalidation + ATR buffer)
  const buffer = atr * config.slAtrBufferMultiplier;
  let entryPrice: number | null = null;
  let stopLoss: number | null = null;
  let takeProfit: number | null = null;
  let stopDistancePoints: number | null = null;

  if (candidateDir === 'BUY') {
    entryPrice = roundToDigits(spec.ask > 0 ? spec.ask : bar.close, spec.digits);
    const rawSl = Math.min(engulfing.barLow, closedExec[lastIdx - 1]?.low ?? engulfing.barLow) - buffer;
    stopLoss = roundToDigits(rawSl, spec.digits);
    const riskDist = Math.max(entryPrice - stopLoss, spec.point * Math.max(10, spec.stopsLevel));
    stopLoss = roundToDigits(entryPrice - riskDist, spec.digits);
    takeProfit = roundToDigits(entryPrice + riskDist * config.targetRiskReward, spec.digits);
    stopDistancePoints = Math.round(riskDist / spec.point);
  } else if (candidateDir === 'SELL') {
    entryPrice = roundToDigits(spec.bid > 0 ? spec.bid : bar.close, spec.digits);
    const rawSl = Math.max(engulfing.barHigh, closedExec[lastIdx - 1]?.high ?? engulfing.barHigh) + buffer;
    stopLoss = roundToDigits(rawSl, spec.digits);
    const riskDist = Math.max(stopLoss - entryPrice, spec.point * Math.max(10, spec.stopsLevel));
    stopLoss = roundToDigits(entryPrice + riskDist, spec.digits);
    takeProfit = roundToDigits(entryPrice - riskDist * config.targetRiskReward, spec.digits);
    stopDistancePoints = Math.round(riskDist / spec.point);
  }

  // Rule 8: Pivot Point Room & Positioning
  const activePivots = config.pivotSource === 'HOURLY_PRIOR_BAR' ? hourlyPivots : dailyPivots;
  let pivotPassed = false;
  let pivotActual = `PP=${activePivots.pp.toFixed(spec.digits)}`;
  let pivotRequired = `Room >= ${config.minPivotRoomR}R & aligned vs PP`;

  if (candidateDir === 'BUY' && entryPrice !== null && stopLoss !== null) {
    const riskDist = entryPrice - stopLoss;
    const nextRes = [activePivots.r1, activePivots.r2, activePivots.r3].find((lvl) => lvl > entryPrice!) ?? activePivots.r3;
    const roomR = riskDist > 0 ? (nextRes - entryPrice) / riskDist : 0;
    const aboveOrReclaimingPp = bar.close >= activePivots.pp || bar.close >= activePivots.s1;
    pivotPassed = aboveOrReclaimingPp && roomR >= config.minPivotRoomR;
    pivotActual = `Close vs PP=${activePivots.pp.toFixed(spec.digits)} · Room=${roomR.toFixed(2)}R`;
  } else if (candidateDir === 'SELL' && entryPrice !== null && stopLoss !== null) {
    const riskDist = stopLoss - entryPrice;
    const nextSup = [activePivots.s1, activePivots.s2, activePivots.s3].find((lvl) => lvl < entryPrice!) ?? activePivots.s3;
    const roomR = riskDist > 0 ? (entryPrice - nextSup) / riskDist : 0;
    const belowOrRejectingPp = bar.close <= activePivots.pp || bar.close <= activePivots.r1;
    pivotPassed = belowOrRejectingPp && roomR >= config.minPivotRoomR;
    pivotActual = `Close vs PP=${activePivots.pp.toFixed(spec.digits)} · Room=${roomR.toFixed(2)}R`;
  }

  rules.push({
    id: 'PIVOT_STRUCTURE',
    label: config.pivotSource === 'HOURLY_PRIOR_BAR' ? 'Hourly Pivot Point Structure' : 'Daily Pivot Point Structure',
    category: 'STRUCTURE',
    passed: candidateDir !== null && pivotPassed,
    required: pivotRequired,
    actual: pivotActual,
    detail: 'Verifies price clears pivot structure with sufficient room before major R1/S1 opposition.',
  });

  // Rule 9: Daily Range Box & Average Daily Range (ADR) Exhaustion Filter
  const adrNotExhausted = adrConsumedPct <= config.maxAdrConsumedPct;
  const rangeBoxOk = !config.requireDailyRangePositionFilter
    ? true
    : candidateDir === 'BUY'
      ? dailyRangeBox.positionPct <= 88
      : candidateDir === 'SELL'
        ? dailyRangeBox.positionPct >= 12
        : true;

  rules.push({
    id: 'DAILY_BOX_ADR',
    label: `Daily Range Box & ADR (${config.adrPeriod}D) Exhaustion`,
    category: 'STRUCTURE',
    passed: candidateDir !== null && adrNotExhausted && rangeBoxOk,
    required: `ADR <= ${config.maxAdrConsumedPct}% & non-extreme Daily Box`,
    actual: `ADR ${adrConsumedPct.toFixed(1)}% · Box Pos ${dailyRangeBox.positionPct.toFixed(0)}%`,
    detail: 'Blocks entries into exhausted daily ranges where upside/downside ADR expansion is depleted.',
  });

  const passedCount = rules.filter((r) => r.passed).length;
  const allPassed = candidateDir !== null && rules.every((r) => r.passed);

  const invalidationSummary =
    candidateDir === 'BUY' && stopLoss !== null
      ? `Invalidated on close below engulfing low / SL ${stopLoss.toFixed(spec.digits)} or bearish EMA${config.emaFastPeriod}/${config.emaSlowPeriod} cross.`
      : candidateDir === 'SELL' && stopLoss !== null
        ? `Invalidated on close above engulfing high / SL ${stopLoss.toFixed(spec.digits)} or bullish EMA${config.emaFastPeriod}/${config.emaSlowPeriod} cross.`
        : 'Awaiting volume-confirmed engulfing candle aligned with EMA/SMA/HTF trend.';

  const exitPlanSummary = `TP ${config.targetRiskReward.toFixed(1)}R · ${
    config.enableBreakEven ? `Break-Even @ +${config.breakEvenTriggerR.toFixed(1)}R` : 'BE Off'
  } · ${
    config.enableTrailingStop ? `Trailing @ +${config.trailingStartR.toFixed(2)}R (${config.trailingStepR.toFixed(2)}R step)` : 'Trail Off'
  }`;

  const warmupComplete =
    lastIdx >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod) &&
    htfClosed.length >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod);
  const insufficientDataReason =
    lastIdx < Math.max(config.emaSlowPeriod, config.smaConfirmPeriod)
      ? `Insufficient closed ${config.executionTimeframe} candles (${closedExec.length}/${requiredClosedBars} required for EMA${config.emaSlowPeriod}/SMA${config.smaConfirmPeriod}).`
      : htfClosed.length < Math.max(config.emaSlowPeriod, config.smaConfirmPeriod)
        ? `Insufficient closed ${config.contextTimeframe} context candles (${htfClosed.length}/${requiredClosedBars} required for HTF trend context).`
        : null;

  // Directional Bias Scoring across all 9 strategy criteria (purely informational; never authorizes entry without allPassed)
  const closedGateOk = bar.isClosed === true && lastIdx >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod);
  const bullEngulfOk = engulfing.type === 'BULLISH_ENGULFING' && engulfing.bodyEngulfed;
  const bearEngulfOk = engulfing.type === 'BEARISH_ENGULFING' && engulfing.bodyEngulfed;
  const bullVolOk = engulfing.type === 'BULLISH_ENGULFING' && engulfing.volumeExceedsAllFive;
  const bearVolOk = engulfing.type === 'BEARISH_ENGULFING' && engulfing.volumeExceedsAllFive;
  const htfBullOk = htfBias === 'BULLISH';
  const htfBearOk = htfBias === 'BEARISH';

  // Directional pivot assessment per side using actual SL/entry if candidateDir matches, else candle/ATR risk envelope
  const fallbackRiskDist = Math.max(
    (bar.high - bar.low) + buffer,
    atr * (1 + config.slAtrBufferMultiplier),
    spec.point * Math.max(10, spec.stopsLevel)
  );
  const buyRefEntry = spec.ask > 0 ? spec.ask : bar.close;
  const buyRiskDist = candidateDir === 'BUY' && entryPrice !== null && stopLoss !== null
    ? entryPrice - stopLoss
    : fallbackRiskDist;
  const nextBuyRes = [activePivots.r1, activePivots.r2, activePivots.r3].find((lvl) => lvl > buyRefEntry) ?? activePivots.r3;
  const buyRoomR = buyRiskDist > 0 ? (nextBuyRes - buyRefEntry) / buyRiskDist : 0;
  const buyPivotOk = (bar.close >= activePivots.pp || bar.close >= activePivots.s1) && buyRoomR >= config.minPivotRoomR;

  const sellRefEntry = spec.bid > 0 ? spec.bid : bar.close;
  const sellRiskDist = candidateDir === 'SELL' && entryPrice !== null && stopLoss !== null
    ? stopLoss - entryPrice
    : fallbackRiskDist;
  const nextSellSup = [activePivots.s1, activePivots.s2, activePivots.s3].find((lvl) => lvl < sellRefEntry) ?? activePivots.s3;
  const sellRoomR = sellRiskDist > 0 ? (sellRefEntry - nextSellSup) / sellRiskDist : 0;
  const sellPivotOk = (bar.close <= activePivots.pp || bar.close <= activePivots.r1) && sellRoomR >= config.minPivotRoomR;

  const buyRangeOk = adrNotExhausted && (!config.requireDailyRangePositionFilter || dailyRangeBox.positionPct <= 88);
  const sellRangeOk = adrNotExhausted && (!config.requireDailyRangePositionFilter || dailyRangeBox.positionPct >= 12);

  const buyScore = [
    closedGateOk,
    bullEngulfOk,
    bullVolOk,
    emaBull,
    smaBull,
    htfBullOk,
    momentumBull,
    buyPivotOk,
    buyRangeOk,
  ].filter(Boolean).length;

  const sellScore = [
    closedGateOk,
    bearEngulfOk,
    bearVolOk,
    emaBear,
    smaBear,
    htfBearOk,
    momentumBear,
    sellPivotOk,
    sellRangeOk,
  ].filter(Boolean).length;

  let biasDir: TradeDirection;
  if (allPassed && candidateDir) {
    biasDir = candidateDir;
  } else if (buyScore > sellScore) {
    biasDir = 'BUY';
  } else if (sellScore > buyScore) {
    biasDir = 'SELL';
  } else if (htfBias === 'BULLISH') {
    biasDir = 'BUY';
  } else if (htfBias === 'BEARISH') {
    biasDir = 'SELL';
  } else if (emaBull && !emaBear) {
    biasDir = 'BUY';
  } else if (emaBear && !emaBull) {
    biasDir = 'SELL';
  } else if (Number.isFinite(emaFast) && Number.isFinite(emaSlow) && emaFast !== emaSlow) {
    biasDir = emaFast > emaSlow ? 'BUY' : 'SELL';
  } else if (bodyMomentum.netRatio !== 0) {
    biasDir = bodyMomentum.netRatio > 0 ? 'BUY' : 'SELL';
  } else {
    biasDir = bar.close >= bar.open ? 'BUY' : 'SELL';
  }

  const biasScore = biasDir === 'BUY' ? buyScore : sellScore;
  const basisParts = [
    `${config.contextTimeframe} ${htfBias}`,
    Number.isFinite(emaFast) && Number.isFinite(emaSlow)
      ? (emaFast >= emaSlow ? `EMA${config.emaFastPeriod}>EMA${config.emaSlowPeriod}` : `EMA${config.emaFastPeriod}<EMA${config.emaSlowPeriod}`)
      : 'EMA warming',
    `BUY ${buyScore}/${rules.length} vs SELL ${sellScore}/${rules.length}`,
  ];

  return {
    symbol: spec.symbol,
    timeframe: config.executionTimeframe,
    contextTimeframe: config.contextTimeframe,
    evaluatedAtMs: nowMs,
    signal: allPassed ? candidateDir! : 'NONE',
    passedCount,
    totalRules: rules.length,
    rules,
    entryPrice: candidateDir ? entryPrice : null,
    stopLoss: candidateDir ? stopLoss : null,
    takeProfit: candidateDir ? takeProfit : null,
    stopDistancePoints,
    invalidationSummary,
    exitPlanSummary,
    snapshot,
    dataQuality: {
      hasValidClosedBar: bar.isClosed === true,
      warmupComplete,
      closedBarsAvailable: closedExec.length,
      requiredClosedBars,
      insufficientDataReason,
    },
    directionalBias: {
      direction: biasDir,
      score: biasScore,
      buyScore,
      sellScore,
      totalRules: rules.length,
      entryEligible: allPassed,
      basis: basisParts.join(' · '),
    },
  };
}
