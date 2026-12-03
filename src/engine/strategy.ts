import {
  AccountMode,
  Candle,
  ConfluenceRuleResult,
  ExnessSymbolSpec,
  IndicatorSnapshot,
  PivotLevels,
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
  demoMinConfluenceScore: 5,
  realMinConfluenceScore: 6,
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

export function getRequiredConfluenceScore(
  config: StrategyConfig,
  accountMode: AccountMode = 'DEMO'
): number {
  if (accountMode === 'REAL') {
    const rawReal = Number(
      config.realMinConfluenceScore ?? DEFAULT_STRATEGY_CONFIG.realMinConfluenceScore
    );
    const bounded = Number.isFinite(rawReal) ? Math.round(rawReal) : 6;
    return Math.max(6, Math.min(9, bounded));
  }
  const rawDemo = Number(
    config.demoMinConfluenceScore ?? DEFAULT_STRATEGY_CONFIG.demoMinConfluenceScore
  );
  const bounded = Number.isFinite(rawDemo) ? Math.round(rawDemo) : 5;
  return Math.max(5, Math.min(9, bounded));
}

function roundToDigits(value: number, digits: number): number {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

export interface PivotRoomAnalysis {
  targetLabel: 'R1' | 'R2' | 'R3' | 'Above R3' | 'S1' | 'S2' | 'S3' | 'Below S3';
  targetPrice: number;
  roomR: number | null;
  ppAligned: boolean;
  roomOk: boolean;
  passed: boolean;
  actualText: string;
}

export function evaluatePivotRoomForDirection(params: {
  direction: TradeDirection;
  barClose: number;
  entryPrice: number;
  stopLoss: number;
  pivots: PivotLevels;
  minPivotRoomR: number;
  digits: number;
}): PivotRoomAnalysis {
  const { direction, barClose, entryPrice, stopLoss, pivots, minPivotRoomR, digits } = params;
  const ppCmp = barClose >= pivots.pp ? '>=' : '<';

  if (direction === 'BUY') {
    const riskDist = Math.max(0, entryPrice - stopLoss);
    const ppAligned = barClose >= pivots.pp || barClose >= pivots.s1;
    let targetLabel: PivotRoomAnalysis['targetLabel'];
    let targetPrice: number;
    let roomR: number | null;
    let roomOk: boolean;

    if (entryPrice < pivots.r1) {
      targetLabel = 'R1';
      targetPrice = pivots.r1;
      roomR = riskDist > 0 ? (targetPrice - entryPrice) / riskDist : 0;
      roomOk = roomR >= minPivotRoomR;
    } else if (entryPrice < pivots.r2) {
      targetLabel = 'R2';
      targetPrice = pivots.r2;
      roomR = riskDist > 0 ? (targetPrice - entryPrice) / riskDist : 0;
      roomOk = roomR >= minPivotRoomR;
    } else if (entryPrice <= pivots.r3) {
      targetLabel = 'R3';
      targetPrice = pivots.r3;
      roomR = riskDist > 0 ? (targetPrice - entryPrice) / riskDist : 0;
      roomOk = roomR >= minPivotRoomR;
    } else {
      targetLabel = 'Above R3';
      targetPrice = pivots.r3;
      roomR = null;
      roomOk = true;
    }

    const roomText = roomR !== null ? `Room=${roomR.toFixed(2)}R` : 'Open Room (Cleared R1-R3)';
    return {
      targetLabel,
      targetPrice,
      roomR,
      ppAligned,
      roomOk,
      passed: ppAligned && roomOk,
      actualText: `Close ${barClose.toFixed(digits)} ${ppCmp} PP ${pivots.pp.toFixed(digits)} · ${targetLabel} (${targetPrice.toFixed(digits)}) · ${roomText}`,
    };
  }

  const riskDist = Math.max(0, stopLoss - entryPrice);
  const ppAligned = barClose <= pivots.pp || barClose <= pivots.r1;
  let targetLabel: PivotRoomAnalysis['targetLabel'];
  let targetPrice: number;
  let roomR: number | null;
  let roomOk: boolean;

  if (entryPrice > pivots.s1) {
    targetLabel = 'S1';
    targetPrice = pivots.s1;
    roomR = riskDist > 0 ? (entryPrice - targetPrice) / riskDist : 0;
    roomOk = roomR >= minPivotRoomR;
  } else if (entryPrice > pivots.s2) {
    targetLabel = 'S2';
    targetPrice = pivots.s2;
    roomR = riskDist > 0 ? (entryPrice - targetPrice) / riskDist : 0;
    roomOk = roomR >= minPivotRoomR;
  } else if (entryPrice >= pivots.s3) {
    targetLabel = 'S3';
    targetPrice = pivots.s3;
    roomR = riskDist > 0 ? (entryPrice - targetPrice) / riskDist : 0;
    roomOk = roomR >= minPivotRoomR;
  } else {
    targetLabel = 'Below S3';
    targetPrice = pivots.s3;
    roomR = null;
    roomOk = true;
  }

  const roomText = roomR !== null ? `Room=${roomR.toFixed(2)}R` : 'Open Room (Cleared S1-S3)';
  return {
    targetLabel,
    targetPrice,
    roomR,
    ppAligned,
    roomOk,
    passed: ppAligned && roomOk,
    actualText: `Close ${barClose.toFixed(digits)} ${ppCmp} PP ${pivots.pp.toFixed(digits)} · ${targetLabel} (${targetPrice.toFixed(digits)}) · ${roomText}`,
  };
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
  accountMode?: AccountMode;
  nowMs?: number;
}): SignalEvaluation {
  const { spec, execCandles, evalIdx, htfCandles, h1Candles, d1Candles, config } = params;
  const accountMode: AccountMode = params.accountMode ?? 'DEMO';
  const requiredThreshold = getRequiredConfluenceScore(config, accountMode);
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
      accountMode,
      evaluatedAtMs: nowMs,
      signal: 'NONE',
      evaluatedDirection: 'BUY',
      passedCount: 0,
      totalRules: 9,
      requiredThreshold,
      buyScore: 0,
      sellScore: 0,
      matchingScore: 0,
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
        requiredThreshold,
        entryEligible: false,
        basis: 'Data warning: 0 closed bars available',
      },
    };
  }

  const bar = closedExec[closedExec.length - 1];
  const prevBar = closedExec[closedExec.length - 2];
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

  // Evaluate structural Entry/SL/TP geometry independently for BUY and SELL
  const buffer = atr * config.slAtrBufferMultiplier;
  const minStopDist = spec.point * Math.max(10, spec.stopsLevel);
  const activePivots = config.pivotSource === 'HOURLY_PRIOR_BAR' ? hourlyPivots : dailyPivots;

  const computeGeometry = (dir: TradeDirection) => {
    if (dir === 'BUY') {
      const entry = roundToDigits(spec.ask > 0 ? spec.ask : bar.close, spec.digits);
      const structuralLow = engulfing.type === 'BULLISH_ENGULFING'
        ? Math.min(engulfing.barLow, prevBar?.low ?? engulfing.barLow)
        : Math.min(bar.low, prevBar?.low ?? bar.low);
      const rawSl = roundToDigits(structuralLow - buffer, spec.digits);
      const riskDist = Math.max(entry - rawSl, minStopDist);
      const sl = roundToDigits(entry - riskDist, spec.digits);
      const tp = roundToDigits(entry + riskDist * config.targetRiskReward, spec.digits);
      return {
        entryPrice: entry,
        stopLoss: sl,
        takeProfit: tp,
        stopDistancePoints: Math.round(riskDist / spec.point),
      };
    }
    const entry = roundToDigits(spec.bid > 0 ? spec.bid : bar.close, spec.digits);
    const structuralHigh = engulfing.type === 'BEARISH_ENGULFING'
      ? Math.max(engulfing.barHigh, prevBar?.high ?? engulfing.barHigh)
      : Math.max(bar.high, prevBar?.high ?? bar.high);
    const rawSl = roundToDigits(structuralHigh + buffer, spec.digits);
    const riskDist = Math.max(rawSl - entry, minStopDist);
    const sl = roundToDigits(entry + riskDist, spec.digits);
    const tp = roundToDigits(entry - riskDist * config.targetRiskReward, spec.digits);
    return {
      entryPrice: entry,
      stopLoss: sl,
      takeProfit: tp,
      stopDistancePoints: Math.round(riskDist / spec.point),
    };
  };

  const buyGeom = computeGeometry('BUY');
  const sellGeom = computeGeometry('SELL');

  const closedGateOk =
    bar.isClosed === true && lastIdx >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod);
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

  const smaBull = Number.isFinite(smaConfirm) && bar.close > smaConfirm && emaFast > smaConfirm;
  const smaBear = Number.isFinite(smaConfirm) && bar.close < smaConfirm && emaFast < smaConfirm;

  const momentumBull = bodyMomentum.netRatio >= config.bodyMomentumThreshold;
  const momentumBear = bodyMomentum.netRatio <= -config.bodyMomentumThreshold;
  const adrNotExhausted = adrConsumedPct <= config.maxAdrConsumedPct;

  const buyPivot = evaluatePivotRoomForDirection({
    direction: 'BUY',
    barClose: bar.close,
    entryPrice: buyGeom.entryPrice,
    stopLoss: buyGeom.stopLoss,
    pivots: activePivots,
    minPivotRoomR: config.minPivotRoomR,
    digits: spec.digits,
  });
  const sellPivot = evaluatePivotRoomForDirection({
    direction: 'SELL',
    barClose: bar.close,
    entryPrice: sellGeom.entryPrice,
    stopLoss: sellGeom.stopLoss,
    pivots: activePivots,
    minPivotRoomR: config.minPivotRoomR,
    digits: spec.digits,
  });

  const buildRulesForDirection = (dir: TradeDirection): ConfluenceRuleResult[] => {
    const isBuy = dir === 'BUY';
    const expectedEngulf = isBuy ? 'BULLISH_ENGULFING' : 'BEARISH_ENGULFING';
    const engulfPassed = engulfing.type === expectedEngulf && engulfing.bodyEngulfed;
    const volumePassed = engulfing.type === expectedEngulf && engulfing.volumeExceedsAllFive;
    const emaPassed = isBuy ? emaBull : emaBear;
    const smaPassed = isBuy ? smaBull : smaBear;
    const htfPassed = isBuy ? htfBias === 'BULLISH' : htfBias === 'BEARISH';
    const momentumPassed = isBuy ? momentumBull : momentumBear;
    const pivotAnalysis = isBuy ? buyPivot : sellPivot;
    const rangeBoxOk = !config.requireDailyRangePositionFilter
      ? true
      : isBuy
        ? dailyRangeBox.positionPct <= 88
        : dailyRangeBox.positionPct >= 12;

    return [
      {
        id: 'CLOSED_CANDLE',
        label: 'Closed-Candle Confirmation',
        category: 'PATTERN',
        passed: closedGateOk,
        required: 'Bar closed & indicator warm-up complete',
        actual: bar.isClosed
          ? `Closed bar @ ${new Date(bar.time * 1000).toISOString().slice(11, 16)} UTC`
          : 'Unclosed forming bar',
        detail: 'Evaluates only finalized candle closes to eliminate intra-bar repainting.',
      },
      {
        id: 'ENGULFING_PATTERN',
        label: isBuy ? 'Bullish Engulfing Pattern' : 'Bearish Engulfing Pattern',
        category: 'PATTERN',
        passed: engulfPassed,
        required: isBuy ? 'Bullish engulfing body reversing prior bar' : 'Bearish engulfing body reversing prior bar',
        actual: engulfing.type === 'NONE' ? 'No engulfing on closed bar' : engulfing.type.replace('_', ' '),
        detail: 'Current closed candle body must completely engulf the prior closed candle body.',
      },
      {
        id: 'ENGULFING_VOLUME_5',
        label: `Volume > Prior ${config.engulfingVolumeLookback} Completed Candles`,
        category: 'PATTERN',
        passed: volumePassed,
        required: `${isBuy ? 'Bullish' : 'Bearish'} engulfing Vol > max(${engulfing.priorFiveVolumes.join(', ') || 'N/A'}) = ${engulfing.maxPriorFiveVolume}`,
        actual: `Vol = ${engulfing.candleVolume}${engulfing.type === expectedEngulf ? '' : ` (${engulfing.type === 'NONE' ? 'no engulfing' : engulfing.type.replace('_', ' ')})`}`,
        detail: `Engulfing tick volume must strictly exceed each of the prior ${config.engulfingVolumeLookback} closed candles in the ${dir} direction.`,
      },
      {
        id: 'EMA_TREND_FILTER',
        label: `EMA (${config.emaFastPeriod}/${config.emaSlowPeriod}) Trend Filter (${dir})`,
        category: 'TREND',
        passed: emaPassed,
        required: isBuy
          ? `EMA${config.emaFastPeriod} > EMA${config.emaSlowPeriod}, Price > EMA${config.emaFastPeriod}`
          : `EMA${config.emaFastPeriod} < EMA${config.emaSlowPeriod}, Price < EMA${config.emaFastPeriod}`,
        actual: Number.isFinite(emaFast)
          ? `EMA${config.emaFastPeriod}=${emaFast.toFixed(spec.digits)} / EMA${config.emaSlowPeriod}=${emaSlow.toFixed(spec.digits)}`
          : 'Warming up',
        detail: 'Confirms directional trend alignment and slope on the execution timeframe.',
      },
      {
        id: 'SMA_CONFIRMATION',
        label: `SMA (${config.smaConfirmPeriod}) Trend Confirmation (${dir})`,
        category: 'TREND',
        passed: smaPassed,
        required: isBuy
          ? `Close & EMA${config.emaFastPeriod} > SMA${config.smaConfirmPeriod}`
          : `Close & EMA${config.emaFastPeriod} < SMA${config.smaConfirmPeriod}`,
        actual: Number.isFinite(smaConfirm)
          ? `SMA=${smaConfirm.toFixed(spec.digits)}, Close=${bar.close.toFixed(spec.digits)}`
          : 'Warming up',
        detail: 'Macro simple moving average acts as dynamic institutional baseline filter.',
      },
      {
        id: 'HTF_CONTEXT',
        label: `HTF (${config.contextTimeframe}) Structural Context (${dir})`,
        category: 'TREND',
        passed: htfPassed,
        required: isBuy ? `${config.contextTimeframe} BULLISH` : `${config.contextTimeframe} BEARISH`,
        actual: `${config.contextTimeframe} ${htfBias}`,
        detail: 'Prevents counter-trend execution against higher-timeframe EMA/SMA structure.',
      },
      {
        id: 'BODY_MOMENTUM',
        label: `Candle-Body Momentum (${config.bodyMomentumLookback} bars · ${dir})`,
        category: 'MOMENTUM',
        passed: momentumPassed,
        required: isBuy
          ? `Net ratio >= +${config.bodyMomentumThreshold.toFixed(2)}`
          : `Net ratio <= -${config.bodyMomentumThreshold.toFixed(2)}`,
        actual: `Net ${bodyMomentum.netRatio >= 0 ? '+' : ''}${bodyMomentum.netRatio.toFixed(2)} (${bodyMomentum.bullSharePct.toFixed(0)}% bull)`,
        detail: 'Measures cumulative bullish vs bearish candle body expansion over recent closed bars.',
      },
      {
        id: 'PIVOT_STRUCTURE',
        label: config.pivotSource === 'HOURLY_PRIOR_BAR' ? `Hourly Pivot Point Structure (${dir})` : `Daily Pivot Point Structure (${dir})`,
        category: 'STRUCTURE',
        passed: pivotAnalysis.passed,
        required: `Room >= ${config.minPivotRoomR}R (or cleared R3/S3) & aligned vs PP`,
        actual: pivotAnalysis.actualText,
        detail: 'Verifies price clears pivot structure with sufficient room before R1/R2/R3 (BUY) or S1/S2/S3 (SELL) opposition.',
      },
      {
        id: 'DAILY_BOX_ADR',
        label: `Daily Range Box & ADR (${config.adrPeriod}D) Exhaustion`,
        category: 'STRUCTURE',
        passed: adrNotExhausted && rangeBoxOk,
        required: isBuy
          ? `ADR <= ${config.maxAdrConsumedPct}% & Box <= 88%`
          : `ADR <= ${config.maxAdrConsumedPct}% & Box >= 12%`,
        actual: `ADR ${adrConsumedPct.toFixed(1)}% · Box Pos ${dailyRangeBox.positionPct.toFixed(0)}%`,
        detail: 'Blocks entries into exhausted daily ranges where upside/downside ADR expansion is depleted.',
      },
    ];
  };

  const buyRules = buildRulesForDirection('BUY');
  const sellRules = buildRulesForDirection('SELL');
  const buyScore = buyRules.filter((r) => r.passed).length;
  const sellScore = sellRules.filter((r) => r.passed).length;

  let evaluatedDirection: TradeDirection;
  if (buyScore > sellScore) {
    evaluatedDirection = 'BUY';
  } else if (sellScore > buyScore) {
    evaluatedDirection = 'SELL';
  } else if (htfBias === 'BULLISH') {
    evaluatedDirection = 'BUY';
  } else if (htfBias === 'BEARISH') {
    evaluatedDirection = 'SELL';
  } else if (emaBull && !emaBear) {
    evaluatedDirection = 'BUY';
  } else if (emaBear && !emaBull) {
    evaluatedDirection = 'SELL';
  } else if (Number.isFinite(emaFast) && Number.isFinite(emaSlow) && emaFast !== emaSlow) {
    evaluatedDirection = emaFast > emaSlow ? 'BUY' : 'SELL';
  } else if (bodyMomentum.netRatio !== 0) {
    evaluatedDirection = bodyMomentum.netRatio > 0 ? 'BUY' : 'SELL';
  } else {
    evaluatedDirection = bar.close >= bar.open ? 'BUY' : 'SELL';
  }

  const rules = evaluatedDirection === 'BUY' ? buyRules : sellRules;
  const matchingScore = evaluatedDirection === 'BUY' ? buyScore : sellScore;
  const opposingScore = evaluatedDirection === 'BUY' ? sellScore : buyScore;
  const activeGeom = evaluatedDirection === 'BUY' ? buyGeom : sellGeom;

  const warmupComplete =
    lastIdx >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod) &&
    htfClosed.length >= Math.max(config.emaSlowPeriod, config.smaConfirmPeriod);
  const insufficientDataReason =
    lastIdx < Math.max(config.emaSlowPeriod, config.smaConfirmPeriod)
      ? `Insufficient closed ${config.executionTimeframe} candles (${closedExec.length}/${requiredClosedBars} required for EMA${config.emaSlowPeriod}/SMA${config.smaConfirmPeriod}).`
      : htfClosed.length < Math.max(config.emaSlowPeriod, config.smaConfirmPeriod)
        ? `Insufficient closed ${config.contextTimeframe} context candles (${htfClosed.length}/${requiredClosedBars} required for HTF trend context).`
        : null;

  const dataReady = bar.isClosed === true && warmupComplete && !insufficientDataReason;
  const hasStrictLead = matchingScore > opposingScore;
  const entryEligible = dataReady && hasStrictLead && matchingScore >= requiredThreshold;
  const signal: TradeDirection | 'NONE' = entryEligible ? evaluatedDirection : 'NONE';

  const invalidationSummary =
    evaluatedDirection === 'BUY'
      ? `Invalidated on close below structural low / SL ${activeGeom.stopLoss.toFixed(spec.digits)} or bearish EMA${config.emaFastPeriod}/${config.emaSlowPeriod} cross.`
      : `Invalidated on close above structural high / SL ${activeGeom.stopLoss.toFixed(spec.digits)} or bullish EMA${config.emaFastPeriod}/${config.emaSlowPeriod} cross.`;

  const exitPlanSummary = `TP ${config.targetRiskReward.toFixed(1)}R · ${
    config.enableBreakEven ? `Break-Even @ +${config.breakEvenTriggerR.toFixed(1)}R` : 'BE Off'
  } · ${
    config.enableTrailingStop ? `Trailing @ +${config.trailingStartR.toFixed(2)}R (${config.trailingStepR.toFixed(2)}R step)` : 'Trail Off'
  }`;

  const basisParts = [
    `${accountMode} Req ${requiredThreshold}/${rules.length}`,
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
    accountMode,
    evaluatedAtMs: nowMs,
    signal,
    evaluatedDirection,
    passedCount: matchingScore,
    totalRules: rules.length,
    requiredThreshold,
    buyScore,
    sellScore,
    matchingScore,
    rules,
    entryPrice: entryEligible ? activeGeom.entryPrice : null,
    stopLoss: entryEligible ? activeGeom.stopLoss : null,
    takeProfit: entryEligible ? activeGeom.takeProfit : null,
    stopDistancePoints: entryEligible ? activeGeom.stopDistancePoints : null,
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
      direction: evaluatedDirection,
      score: matchingScore,
      buyScore,
      sellScore,
      totalRules: rules.length,
      requiredThreshold,
      entryEligible,
      basis: basisParts.join(' · '),
    },
  };
}

