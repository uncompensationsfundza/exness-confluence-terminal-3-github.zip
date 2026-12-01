import { Candle, ExnessSymbolSpec, Timeframe } from '../types/trading';

export const EXNESS_SYMBOLS_CATALOG: Omit<ExnessSymbolSpec, 'bid' | 'ask' | 'tickTimestampMs'>[] = [
  {
    symbol: 'EURUSDm',
    description: 'Euro vs US Dollar (Exness Standard)',
    category: 'FOREX',
    digits: 5,
    point: 0.00001,
    tickSize: 0.00001,
    tickValue: 1.0,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 10,
    freezeLevel: 0,
    spreadPoints: 9,
    tradeMode: 'FULL',
    marginInitial: 50,
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'GBPUSDm',
    description: 'Great Britain Pound vs US Dollar',
    category: 'FOREX',
    digits: 5,
    point: 0.00001,
    tickSize: 0.00001,
    tickValue: 1.0,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 12,
    freezeLevel: 0,
    spreadPoints: 12,
    tradeMode: 'FULL',
    marginInitial: 63,
    baseCurrency: 'GBP',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'USDJPYm',
    description: 'US Dollar vs Japanese Yen',
    category: 'FOREX',
    digits: 3,
    point: 0.001,
    tickSize: 0.001,
    tickValue: 0.66,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 12,
    freezeLevel: 0,
    spreadPoints: 11,
    tradeMode: 'FULL',
    marginInitial: 50,
    baseCurrency: 'USD',
    quoteCurrency: 'JPY',
  },
  {
    symbol: 'AUDUSDm',
    description: 'Australian Dollar vs US Dollar',
    category: 'FOREX',
    digits: 5,
    point: 0.00001,
    tickSize: 0.00001,
    tickValue: 1.0,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 10,
    freezeLevel: 0,
    spreadPoints: 11,
    tradeMode: 'FULL',
    marginInitial: 33,
    baseCurrency: 'AUD',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'USDCADm',
    description: 'US Dollar vs Canadian Dollar',
    category: 'FOREX',
    digits: 5,
    point: 0.00001,
    tickSize: 0.00001,
    tickValue: 0.72,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 10,
    freezeLevel: 0,
    spreadPoints: 14,
    tradeMode: 'FULL',
    marginInitial: 50,
    baseCurrency: 'USD',
    quoteCurrency: 'CAD',
  },
  {
    symbol: 'EURJPYm',
    description: 'Euro vs Japanese Yen',
    category: 'FOREX',
    digits: 3,
    point: 0.001,
    tickSize: 0.001,
    tickValue: 0.66,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 15,
    freezeLevel: 0,
    spreadPoints: 16,
    tradeMode: 'FULL',
    marginInitial: 54,
    baseCurrency: 'EUR',
    quoteCurrency: 'JPY',
  },
  {
    symbol: 'GBPJPYm',
    description: 'Great Britain Pound vs Japanese Yen',
    category: 'FOREX',
    digits: 3,
    point: 0.001,
    tickSize: 0.001,
    tickValue: 0.66,
    contractSize: 100000,
    volumeMin: 0.01,
    volumeMax: 200,
    volumeStep: 0.01,
    stopsLevel: 18,
    freezeLevel: 0,
    spreadPoints: 21,
    tradeMode: 'FULL',
    marginInitial: 63,
    baseCurrency: 'GBP',
    quoteCurrency: 'JPY',
  },
  {
    symbol: 'XAUUSDm',
    description: 'Gold vs US Dollar',
    category: 'METALS',
    digits: 2,
    point: 0.01,
    tickSize: 0.01,
    tickValue: 1.0,
    contractSize: 100,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 25,
    freezeLevel: 0,
    spreadPoints: 20,
    tradeMode: 'FULL',
    marginInitial: 132,
    baseCurrency: 'XAU',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'XAGUSDm',
    description: 'Silver vs US Dollar',
    category: 'METALS',
    digits: 3,
    point: 0.001,
    tickSize: 0.001,
    tickValue: 5.0,
    contractSize: 5000,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 20,
    freezeLevel: 0,
    spreadPoints: 24,
    tradeMode: 'FULL',
    marginInitial: 150,
    baseCurrency: 'XAG',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'BTCUSDm',
    description: 'Bitcoin vs US Dollar',
    category: 'CRYPTO',
    digits: 2,
    point: 0.01,
    tickSize: 0.01,
    tickValue: 0.01,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 50,
    volumeStep: 0.01,
    stopsLevel: 100,
    freezeLevel: 0,
    spreadPoints: 1800,
    tradeMode: 'FULL',
    marginInitial: 240,
    baseCurrency: 'BTC',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'ETHUSDm',
    description: 'Ethereum vs US Dollar',
    category: 'CRYPTO',
    digits: 2,
    point: 0.01,
    tickSize: 0.01,
    tickValue: 0.01,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 50,
    freezeLevel: 0,
    spreadPoints: 140,
    tradeMode: 'FULL',
    marginInitial: 18,
    baseCurrency: 'ETH',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'USOILm',
    description: 'WTI Crude Oil vs US Dollar',
    category: 'ENERGIES',
    digits: 3,
    point: 0.001,
    tickSize: 0.001,
    tickValue: 1.0,
    contractSize: 1000,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 20,
    freezeLevel: 0,
    spreadPoints: 26,
    tradeMode: 'FULL',
    marginInitial: 70,
    baseCurrency: 'USOIL',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'US30m',
    description: 'Dow Jones Industrial Average CFD',
    category: 'INDICES',
    digits: 1,
    point: 0.1,
    tickSize: 0.1,
    tickValue: 0.1,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 30,
    freezeLevel: 0,
    spreadPoints: 22,
    tradeMode: 'FULL',
    marginInitial: 110,
    baseCurrency: 'US30',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'USTECm',
    description: 'Nasdaq 100 Index CFD',
    category: 'INDICES',
    digits: 1,
    point: 0.1,
    tickSize: 0.1,
    tickValue: 0.1,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 30,
    freezeLevel: 0,
    spreadPoints: 18,
    tradeMode: 'FULL',
    marginInitial: 105,
    baseCurrency: 'USTEC',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'US500m',
    description: 'S&P 500 Index CFD',
    category: 'INDICES',
    digits: 1,
    point: 0.1,
    tickSize: 0.1,
    tickValue: 0.1,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 20,
    freezeLevel: 0,
    spreadPoints: 8,
    tradeMode: 'FULL',
    marginInitial: 30,
    baseCurrency: 'US500',
    quoteCurrency: 'USD',
  },
  {
    symbol: 'DE40m',
    description: 'DAX 40 Index CFD',
    category: 'INDICES',
    digits: 1,
    point: 0.1,
    tickSize: 0.1,
    tickValue: 0.1,
    contractSize: 1,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    stopsLevel: 25,
    freezeLevel: 0,
    spreadPoints: 16,
    tradeMode: 'FULL',
    marginInitial: 95,
    baseCurrency: 'DE40',
    quoteCurrency: 'EUR',
  },
];

const BASE_PRICES: Record<string, { start: number; stepVol: number }> = {
  EURUSDm: { start: 1.0785, stepVol: 0.0011 },
  GBPUSDm: { start: 1.268, stepVol: 0.0014 },
  USDJPYm: { start: 151.4, stepVol: 0.18 },
  AUDUSDm: { start: 0.654, stepVol: 0.0009 },
  USDCADm: { start: 1.389, stepVol: 0.0012 },
  EURJPYm: { start: 163.2, stepVol: 0.2 },
  GBPJPYm: { start: 192.1, stepVol: 0.26 },
  XAUUSDm: { start: 2642.0, stepVol: 4.8 },
  XAGUSDm: { start: 30.85, stepVol: 0.14 },
  BTCUSDm: { start: 94200.0, stepVol: 390.0 },
  ETHUSDm: { start: 3420.0, stepVol: 24.0 },
  USOILm: { start: 70.4, stepVol: 0.34 },
  US30m: { start: 43950.0, stepVol: 82.0 },
  USTECm: { start: 20880.0, stepVol: 58.0 },
  US500m: { start: 5975.0, stepVol: 14.0 },
  DE40m: { start: 19420.0, stepVol: 42.0 },
};

export function timeframeToSeconds(tf: Timeframe): number {
  switch (tf) {
    case 'M5':
      return 300;
    case 'M15':
      return 900;
    case 'M30':
      return 1800;
    case 'H1':
      return 3600;
    case 'H4':
      return 14400;
    case 'D1':
      return 86400;
  }
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function hashSymbol(sym: string): number {
  let h = 2166136261;
  for (let i = 0; i < sym.length; i++) {
    h ^= sym.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Generates deterministic multi-bar historical sandbox candles anchored to real UTC bar boundaries.
 * Used ONLY when the local MT5 bridge is offline or for historical stress-testing.
 */
export function generateSandboxCandles(
  symbol: string,
  timeframe: Timeframe,
  barsCount: number,
  nowSec: number
): Candle[] {
  const tfSec = timeframeToSeconds(timeframe);
  const alignedEnd = Math.floor(nowSec / tfSec) * tfSec;
  const startSec = alignedEnd - barsCount * tfSec;
  const profile = BASE_PRICES[symbol] ?? { start: 100.0, stepVol: 0.4 };
  const spec = EXNESS_SYMBOLS_CATALOG.find((s) => s.symbol === symbol);
  const digits = spec?.digits ?? 5;
  const factor = Math.pow(10, digits);
  const round = (v: number) => Math.round(v * factor) / factor;

  const scale = Math.sqrt(tfSec / 3600);
  const vol = profile.stepVol * scale;
  const rand = seededRand(hashSymbol(symbol) ^ tfSec);

  const candles: Candle[] = [];
  let price = profile.start;

  for (let i = 0; i < barsCount; i++) {
    const t = startSec + i * tfSec;
    // Macro cyclical drift so EMA/SMA trends and pullbacks form naturally
    const regimeWave = Math.sin(i / 48 + (hashSymbol(symbol) % 7)) * 0.28;
    const microPullback = Math.sin(i / 7) * 0.14;
    const shock = (rand() - 0.495) * 1.45;
    const open = price;
    let delta = (regimeWave + microPullback + shock) * vol;

    // Periodic institutional engulfing bursts on closed candles
    let volumeBoost = 1.0;
    if (i > 12 && i % 29 === 0 && candles.length > 0) {
      const prev = candles[candles.length - 1];
      const trendSign = regimeWave >= 0 ? 1 : -1;
      if ((prev.close - prev.open) * trendSign < 0) {
        delta = trendSign * Math.max(Math.abs(prev.close - prev.open) * 1.45, vol * 1.5);
        volumeBoost = 1.95;
      }
    }

    const close = Math.max(profile.stepVol * 5, open + delta);
    const wickUp = Math.abs(rand()) * vol * 0.55;
    const wickDown = Math.abs(rand()) * vol * 0.55;
    const high = Math.max(open, close) + wickUp;
    const low = Math.min(open, close) - wickDown;

    // Session volume seasonality (London/NY overlap higher volume)
    const hourUtc = new Date(t * 1000).getUTCHours();
    const sessionMult = hourUtc >= 7 && hourUtc <= 17 ? 1.55 : 0.85;
    const tickVolume = Math.max(
      45,
      Math.round((420 + rand() * 580) * sessionMult * volumeBoost)
    );

    candles.push({
      time: t,
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
      tickVolume,
      spreadPoints: spec?.spreadPoints ?? 12,
      isClosed: i < barsCount - 1, // Last bar represents currently forming bar
    });

    price = close;
  }

  return candles;
}

export function buildSandboxSymbolSpecs(nowMs: number): ExnessSymbolSpec[] {
  const nowSec = Math.floor(nowMs / 1000);
  return EXNESS_SYMBOLS_CATALOG.map((base) => {
    const bars = generateSandboxCandles(base.symbol, 'M15', 30, nowSec);
    const last = bars[bars.length - 1];
    const bid = last ? last.close : (BASE_PRICES[base.symbol]?.start ?? 1.0);
    const spreadPrice = base.spreadPoints * base.point;
    const factor = Math.pow(10, base.digits);
    const ask = Math.round((bid + spreadPrice) * factor) / factor;
    return {
      ...base,
      bid,
      ask,
      tickTimestampMs: nowMs - 250,
    };
  });
}
