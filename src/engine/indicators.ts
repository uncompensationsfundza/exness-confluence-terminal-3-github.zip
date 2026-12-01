import {
  BodyMomentumStats,
  Candle,
  DailyRangeBox,
  EngulfingDetection,
  PivotLevels,
} from '../types/trading';

export function computeEMA(values: number[], period: number): number[] {
  const result = new Array<number>(values.length).fill(NaN);
  if (values.length < period || period <= 0) return result;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  const k = 2 / (period + 1);
  let ema = sum / period;
  result[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}

export function computeSMA(values: number[], period: number): number[] {
  const result = new Array<number>(values.length).fill(NaN);
  if (values.length < period || period <= 0) return result;

  let rollingSum = 0;
  for (let i = 0; i < values.length; i++) {
    rollingSum += values[i];
    if (i >= period) {
      rollingSum -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = rollingSum / period;
    }
  }
  return result;
}

export function computeATR(candles: Candle[], period: number): number[] {
  const result = new Array<number>(candles.length).fill(NaN);
  if (candles.length < period + 1 || period <= 0) return result;

  const tr = new Array<number>(candles.length).fill(0);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const pc = candles[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }

  let sum = 0;
  for (let i = 1; i <= period; i++) {
    sum += tr[i];
  }
  let atr = sum / period;
  result[period] = atr;

  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    result[i] = atr;
  }
  return result;
}

export function buildClassicPivots(bar: Candle): PivotLevels {
  const pp = (bar.high + bar.low + bar.close) / 3;
  const range = bar.high - bar.low;
  return {
    pp,
    r1: 2 * pp - bar.low,
    s1: 2 * pp - bar.high,
    r2: pp + range,
    s2: pp - range,
    r3: bar.high + 2 * (pp - bar.low),
    s3: bar.low - 2 * (bar.high - pp),
    sourceHigh: bar.high,
    sourceLow: bar.low,
    sourceClose: bar.close,
    sourceTime: bar.time,
  };
}

/**
 * Computes Hourly Pivot Points from the latest completed H1 bar strictly preceding evalTimeSec.
 */
export function computeHourlyPivotPoints(h1Candles: Candle[], evalTimeSec: number): PivotLevels {
  const completed = h1Candles.filter((c) => c.isClosed && c.time < evalTimeSec);
  if (completed.length > 0) {
    return buildClassicPivots(completed[completed.length - 1]);
  }
  const fallback = h1Candles[Math.max(0, h1Candles.length - 2)] ?? h1Candles[0];
  return fallback
    ? buildClassicPivots(fallback)
    : {
        pp: 0,
        r1: 0,
        r2: 0,
        r3: 0,
        s1: 0,
        s2: 0,
        s3: 0,
        sourceHigh: 0,
        sourceLow: 0,
        sourceClose: 0,
        sourceTime: 0,
      };
}

/**
 * Computes Daily Classic Pivot Points from the prior completed D1 bar.
 */
export function computeDailyPivotPoints(d1Candles: Candle[], evalTimeSec: number): PivotLevels {
  const dayStart = Math.floor(evalTimeSec / 86400) * 86400;
  const completed = d1Candles.filter((c) => c.isClosed && c.time < dayStart);
  if (completed.length > 0) {
    return buildClassicPivots(completed[completed.length - 1]);
  }
  const fallback = d1Candles[Math.max(0, d1Candles.length - 2)] ?? d1Candles[0];
  return fallback
    ? buildClassicPivots(fallback)
    : {
        pp: 0,
        r1: 0,
        r2: 0,
        r3: 0,
        s1: 0,
        s2: 0,
        s3: 0,
        sourceHigh: 0,
        sourceLow: 0,
        sourceClose: 0,
        sourceTime: 0,
      };
}

/**
 * Builds the intraday Daily Range Box up to evalTimeSec plus prior day box levels.
 */
export function computeDailyRangeBox(
  execCandles: Candle[],
  d1Candles: Candle[],
  evalTimeSec: number,
  currentClose: number
): DailyRangeBox {
  const dayStart = Math.floor(evalTimeSec / 86400) * 86400;
  const intradayBars = execCandles.filter(
    (c) => c.isClosed && c.time >= dayStart && c.time <= evalTimeSec
  );

  let dayOpen = currentClose;
  let dayHigh = currentClose;
  let dayLow = currentClose;

  if (intradayBars.length > 0) {
    dayOpen = intradayBars[0].open;
    dayHigh = intradayBars[0].high;
    dayLow = intradayBars[0].low;
    for (const b of intradayBars) {
      if (b.high > dayHigh) dayHigh = b.high;
      if (b.low < dayLow) dayLow = b.low;
    }
  } else {
    // Fallback to current day D1 bar if available
    const curD1 = d1Candles.find((d) => d.time >= dayStart);
    if (curD1) {
      dayOpen = curD1.open;
      dayHigh = curD1.high;
      dayLow = curD1.low;
    }
  }

  const completedDays = d1Candles.filter((d) => d.isClosed && d.time < dayStart);
  const prevDay = completedDays[completedDays.length - 1];
  const prevDayHigh = prevDay ? prevDay.high : dayHigh;
  const prevDayLow = prevDay ? prevDay.low : dayLow;
  const prevDayMid = (prevDayHigh + prevDayLow) / 2;

  const range = Math.max(0, dayHigh - dayLow);
  const mid = (dayHigh + dayLow) / 2;
  const positionPct = range > 0 ? ((currentClose - dayLow) / range) * 100 : 50;

  return {
    dayStart,
    open: dayOpen,
    high: dayHigh,
    low: dayLow,
    mid,
    range,
    positionPct: Math.max(0, Math.min(100, positionPct)),
    prevDayHigh,
    prevDayLow,
    prevDayMid,
  };
}

/**
 * Computes Average Daily Range (ADR) over prior N completed D1 candles.
 */
export function computeADR(
  d1Candles: Candle[],
  evalTimeSec: number,
  period: number,
  currentDayRange: number
): { adr: number; adrConsumedPct: number } {
  const dayStart = Math.floor(evalTimeSec / 86400) * 86400;
  const completedDays = d1Candles.filter((d) => d.isClosed && d.time < dayStart);
  const slice = completedDays.slice(-Math.max(1, period));

  if (slice.length === 0) {
    const fallbackRange = currentDayRange > 0 ? currentDayRange : 0.0001;
    return { adr: fallbackRange, adrConsumedPct: 0 };
  }

  const totalRange = slice.reduce((acc, bar) => acc + Math.max(0, bar.high - bar.low), 0);
  const adr = totalRange / slice.length;
  const adrConsumedPct = adr > 0 ? (currentDayRange / adr) * 100 : 0;
  return { adr, adrConsumedPct };
}

/**
 * Measures bullish-versus-bearish candle-body momentum over a configurable lookback of closed bars.
 */
export function computeBodyMomentum(
  candles: Candle[],
  endIdx: number,
  lookback: number
): BodyMomentumStats {
  const startIdx = Math.max(0, endIdx - lookback + 1);
  let bullBodySum = 0;
  let bearBodySum = 0;
  let count = 0;

  for (let i = startIdx; i <= endIdx; i++) {
    const c = candles[i];
    if (!c || !c.isClosed) continue;
    count++;
    const diff = c.close - c.open;
    if (diff > 0) {
      bullBodySum += diff;
    } else if (diff < 0) {
      bearBodySum += Math.abs(diff);
    }
  }

  const totalBodySum = bullBodySum + bearBodySum;
  const bullSharePct = totalBodySum > 0 ? (bullBodySum / totalBodySum) * 100 : 50;
  const netRatio = totalBodySum > 0 ? (bullBodySum - bearBodySum) / totalBodySum : 0;

  let dominantSide: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (netRatio > 0.05) dominantSide = 'BULLISH';
  else if (netRatio < -0.05) dominantSide = 'BEARISH';

  return {
    lookback: count,
    bullBodySum,
    bearBodySum,
    totalBodySum,
    bullSharePct,
    netRatio,
    dominantSide,
  };
}

/**
 * Detects Bullish or Bearish Engulfing on closed candle `idx` whose tickVolume strictly
 * exceeds EACH of the prior `volumeLookback` (default 5) completed candles.
 */
export function detectEngulfingWithVolume(
  candles: Candle[],
  idx: number,
  volumeLookback = 5,
  strictBody = true,
  point = 0.0001
): EngulfingDetection {
  const curr = candles[idx];
  const prev = candles[idx - 1];

  const empty: EngulfingDetection = {
    type: 'NONE',
    candleTime: curr?.time ?? 0,
    candleVolume: curr?.tickVolume ?? 0,
    priorFiveVolumes: [],
    maxPriorFiveVolume: 0,
    volumeExceedsAllFive: false,
    bodyEngulfed: false,
    barHigh: curr?.high ?? 0,
    barLow: curr?.low ?? 0,
    barOpen: curr?.open ?? 0,
    barClose: curr?.close ?? 0,
  };

  if (!curr || !prev || !curr.isClosed || !prev.isClosed || idx < volumeLookback) {
    return empty;
  }

  const priorVolumes: number[] = [];
  for (let k = 1; k <= volumeLookback; k++) {
    const bar = candles[idx - k];
    if (!bar || !bar.isClosed) return empty;
    priorVolumes.push(bar.tickVolume);
  }

  const maxPriorVol = Math.max(...priorVolumes);
  // Strictly exceeds EACH of the prior N completed candles
  const volumeExceedsAllFive = priorVolumes.every((v) => curr.tickVolume > v);

  const tol = strictBody ? 0 : point * 3;
  const prevIsBear = prev.close < prev.open;
  const prevIsBull = prev.close > prev.open;
  const currIsBull = curr.close > curr.open;
  const currIsBear = curr.close < curr.open;

  const bullishEngulf =
    prevIsBear &&
    currIsBull &&
    curr.open <= prev.close + tol &&
    curr.close >= prev.open - tol &&
    curr.close - curr.open > prev.open - prev.close;

  const bearishEngulf =
    prevIsBull &&
    currIsBear &&
    curr.open >= prev.close - tol &&
    curr.close <= prev.open + tol &&
    curr.open - curr.close > prev.close - prev.open;

  let type: 'BULLISH_ENGULFING' | 'BEARISH_ENGULFING' | 'NONE' = 'NONE';
  let bodyEngulfed = false;

  if (bullishEngulf) {
    type = 'BULLISH_ENGULFING';
    bodyEngulfed = true;
  } else if (bearishEngulf) {
    type = 'BEARISH_ENGULFING';
    bodyEngulfed = true;
  }

  return {
    type,
    candleTime: curr.time,
    candleVolume: curr.tickVolume,
    priorFiveVolumes: priorVolumes,
    maxPriorFiveVolume: maxPriorVol,
    volumeExceedsAllFive,
    bodyEngulfed,
    barHigh: curr.high,
    barLow: curr.low,
    barOpen: curr.open,
    barClose: curr.close,
  };
}
