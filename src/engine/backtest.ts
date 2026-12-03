import {
  AccountMode,
  BacktestConfig,
  BacktestResult,
  BacktestTrade,
  Candle,
  ExnessSymbolSpec,
  RiskConfig,
  StrategyConfig,
  TradeDirection,
} from '../types/trading';
import { computeLotSizeForRisk } from './risk';
import { evaluateConfluenceAtBar } from './strategy';

/**
 * Parses standard MetaTrader 5 CSV export format:
 * <DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>
 * or comma-separated equivalent.
 */
export function parseMt5CsvCandles(csvText: string): Candle[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const candles: Candle[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('<') || line.toLowerCase().startsWith('date')) continue;
    const sep = line.includes('\t') ? '\t' : ',';
    const cols = line.split(sep).map((c) => c.trim());
    if (cols.length < 6) continue;

    let timeSec = 0;
    let offset = 0;
    if (/^\d{4}[.\-/]\d{2}[.\-/]\d{2}$/.test(cols[0]) && cols.length >= 7) {
      const dateStr = cols[0].replace(/\./g, '-');
      const timeStr = cols[1];
      const parsed = Date.parse(`${dateStr}T${timeStr}Z`);
      if (!Number.isFinite(parsed)) continue;
      timeSec = Math.floor(parsed / 1000);
      offset = 2;
    } else {
      const parsed = Number(cols[0]) || Math.floor(Date.parse(cols[0]) / 1000);
      if (!Number.isFinite(parsed) || parsed <= 0) continue;
      timeSec = parsed > 1e12 ? Math.floor(parsed / 1000) : parsed;
      offset = 1;
    }

    const open = Number(cols[offset]);
    const high = Number(cols[offset + 1]);
    const low = Number(cols[offset + 2]);
    const close = Number(cols[offset + 3]);
    const tickVolume = Number(cols[offset + 4] ?? 100);
    const spreadPoints = cols[offset + 6] !== undefined ? Number(cols[offset + 6]) : undefined;

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close)
    ) {
      continue;
    }

    candles.push({
      time: timeSec,
      open,
      high,
      low,
      close,
      tickVolume: Number.isFinite(tickVolume) && tickVolume > 0 ? tickVolume : 1,
      spreadPoints: Number.isFinite(spreadPoints) ? spreadPoints : undefined,
      isClosed: true,
    });
  }

  candles.sort((a, b) => a.time - b.time);
  return candles;
}

/**
 * Aggregates lower-timeframe candles into H4 or D1 closed candles for multi-timeframe simulation.
 */
export function aggregateCandles(candles: Candle[], bucketSeconds: number): Candle[] {
  const buckets = new Map<number, Candle>();
  for (const c of candles) {
    const key = Math.floor(c.time / bucketSeconds) * bucketSeconds;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        time: key,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        tickVolume: c.tickVolume,
        isClosed: true,
      });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.tickVolume += c.tickVolume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

/**
 * Deterministic bar-by-bar backtester running the exact closed-candle confluence engine.
 * Never fabricates profitability; models spread, slippage, commission, BE, and trailing stops.
 */
export function runBacktest(params: {
  spec: ExnessSymbolSpec;
  execCandles: Candle[];
  htfCandles: Candle[];
  h1Candles: Candle[];
  d1Candles: Candle[];
  strategy: StrategyConfig;
  risk: RiskConfig;
  config: BacktestConfig;
  accountMode?: AccountMode;
  dataSourceLabel: string;
}): BacktestResult {
  const { spec, execCandles, htfCandles, h1Candles, d1Candles, strategy, risk, config, dataSourceLabel } =
    params;
  const accountMode: AccountMode = params.accountMode ?? 'DEMO';

  const closedBars = execCandles.filter((c) => c.isClosed);
  const warmup = Math.max(strategy.emaMacroPeriod, strategy.smaConfirmPeriod, 60);

  let balance = config.initialBalance;
  let peakEquity = balance;
  let maxDrawdownPct = 0;

  const trades: BacktestTrade[] = [];
  const equityCurve: { time: number; equity: number; drawdownPct: number }[] = [];

  interface ActiveSimTrade {
    id: number;
    direction: TradeDirection;
    entryTime: number;
    entryPrice: number;
    initialSl: number;
    stopLoss: number;
    takeProfit: number;
    lotSize: number;
    riskDist: number;
    breakEvenMoved: boolean;
    highestPrice: number;
    lowestPrice: number;
  }

  let activeTrade: ActiveSimTrade | null = null;
  let tradeSeq = 1;
  const spreadPrice = config.spreadPoints * spec.point;
  const slippagePrice = config.slippagePoints * spec.point;

  for (let i = warmup; i < closedBars.length; i++) {
    const bar = closedBars[i];

    // 1. Manage active simulated position on current bar OHLC
    if (activeTrade) {
      let exitPrice: number | null = null;
      let exitReason: BacktestTrade['exitReason'] | null = null;

      if (activeTrade.direction === 'BUY') {
        activeTrade.highestPrice = Math.max(activeTrade.highestPrice, bar.high);

        // Conservative intrabar assumption: check SL before TP
        if (bar.low <= activeTrade.stopLoss) {
          exitPrice = activeTrade.stopLoss - slippagePrice;
          exitReason = activeTrade.breakEvenMoved
            ? activeTrade.stopLoss > activeTrade.entryPrice + spec.point * 2
              ? 'TRAILING_SL'
              : 'BREAK_EVEN_SL'
            : 'SL';
        } else if (bar.high >= activeTrade.takeProfit) {
          exitPrice = activeTrade.takeProfit;
          exitReason = 'TP';
        } else {
          // Break-even & Trailing management on closed bar
          const maxGainDist = activeTrade.highestPrice - activeTrade.entryPrice;
          const maxR = activeTrade.riskDist > 0 ? maxGainDist / activeTrade.riskDist : 0;

          if (
            strategy.enableBreakEven &&
            !activeTrade.breakEvenMoved &&
            maxR >= strategy.breakEvenTriggerR
          ) {
            const beSl = activeTrade.entryPrice + activeTrade.riskDist * strategy.breakEvenOffsetR;
            if (beSl > activeTrade.stopLoss) {
              activeTrade.stopLoss = beSl;
              activeTrade.breakEvenMoved = true;
            }
          }

          if (strategy.enableTrailingStop && maxR >= strategy.trailingStartR) {
            const trailSl =
              activeTrade.highestPrice - activeTrade.riskDist * strategy.trailingStepR;
            if (trailSl > activeTrade.stopLoss) {
              activeTrade.stopLoss = trailSl;
            }
          }
        }
      } else {
        activeTrade.lowestPrice = Math.min(activeTrade.lowestPrice, bar.low);

        if (bar.high >= activeTrade.stopLoss) {
          exitPrice = activeTrade.stopLoss + slippagePrice;
          exitReason = activeTrade.breakEvenMoved
            ? activeTrade.stopLoss < activeTrade.entryPrice - spec.point * 2
              ? 'TRAILING_SL'
              : 'BREAK_EVEN_SL'
            : 'SL';
        } else if (bar.low <= activeTrade.takeProfit) {
          exitPrice = activeTrade.takeProfit;
          exitReason = 'TP';
        } else {
          const maxGainDist = activeTrade.entryPrice - activeTrade.lowestPrice;
          const maxR = activeTrade.riskDist > 0 ? maxGainDist / activeTrade.riskDist : 0;

          if (
            strategy.enableBreakEven &&
            !activeTrade.breakEvenMoved &&
            maxR >= strategy.breakEvenTriggerR
          ) {
            const beSl = activeTrade.entryPrice - activeTrade.riskDist * strategy.breakEvenOffsetR;
            if (beSl < activeTrade.stopLoss) {
              activeTrade.stopLoss = beSl;
              activeTrade.breakEvenMoved = true;
            }
          }

          if (strategy.enableTrailingStop && maxR >= strategy.trailingStartR) {
            const trailSl =
              activeTrade.lowestPrice + activeTrade.riskDist * strategy.trailingStepR;
            if (trailSl < activeTrade.stopLoss) {
              activeTrade.stopLoss = trailSl;
            }
          }
        }
      }

      if (exitPrice !== null && exitReason !== null) {
        const priceDiff =
          activeTrade.direction === 'BUY'
            ? exitPrice - activeTrade.entryPrice
            : activeTrade.entryPrice - exitPrice;
        const grossPnl =
          (priceDiff / spec.tickSize) * spec.tickValue * activeTrade.lotSize;
        const commission = config.commissionPerLot * activeTrade.lotSize;
        const netPnl = grossPnl - commission;
        const balanceBefore = balance;
        balance += netPnl;
        const rMult =
          activeTrade.riskDist > 0 ? priceDiff / activeTrade.riskDist : 0;

        trades.push({
          id: activeTrade.id,
          direction: activeTrade.direction,
          entryTime: activeTrade.entryTime,
          exitTime: bar.time,
          entryPrice: activeTrade.entryPrice,
          exitPrice,
          stopLoss: activeTrade.initialSl,
          takeProfit: activeTrade.takeProfit,
          lotSize: activeTrade.lotSize,
          pnlCurrency: netPnl,
          pnlPct: balanceBefore > 0 ? (netPnl / balanceBefore) * 100 : 0,
          rMultiple: rMult,
          exitReason,
          balanceAfter: balance,
        });

        activeTrade = null;
      }
    }

    // 2. Evaluate new setup only if flat and next bar exists for realistic open fill
    if (!activeTrade && i + 1 < closedBars.length) {
      const nextBar = closedBars[i + 1];
      const barSpec: ExnessSymbolSpec = {
        ...spec,
        bid: bar.close,
        ask: bar.close + spreadPrice,
        spreadPoints: config.spreadPoints,
        tickTimestampMs: bar.time * 1000,
      };

      const sig = evaluateConfluenceAtBar({
        spec: barSpec,
        execCandles: closedBars,
        evalIdx: i,
        htfCandles,
        h1Candles,
        d1Candles,
        config: strategy,
        accountMode,
        nowMs: bar.time * 1000,
      });

      if (sig.signal !== 'NONE' && sig.stopLoss !== null && sig.takeProfit !== null) {
        const entryPrice =
          sig.signal === 'BUY'
            ? nextBar.open + spreadPrice + slippagePrice
            : nextBar.open - slippagePrice;
        const riskDist = Math.abs(entryPrice - sig.stopLoss);

        if (riskDist >= spec.point * Math.max(spec.stopsLevel, 5)) {
          const { lotSize } = computeLotSizeForRisk({
            equity: balance,
            riskPct: risk.riskPerTradePct,
            stopDistancePrice: riskDist,
            spec: barSpec,
          });

          if (lotSize >= spec.volumeMin) {
            const tpPrice =
              sig.signal === 'BUY'
                ? entryPrice + riskDist * strategy.targetRiskReward
                : entryPrice - riskDist * strategy.targetRiskReward;

            activeTrade = {
              id: tradeSeq++,
              direction: sig.signal,
              entryTime: nextBar.time,
              entryPrice,
              initialSl: sig.stopLoss,
              stopLoss: sig.stopLoss,
              takeProfit: tpPrice,
              lotSize,
              riskDist,
              breakEvenMoved: false,
              highestPrice: nextBar.open,
              lowestPrice: nextBar.open,
            };
          }
        }
      }
    }

    peakEquity = Math.max(peakEquity, balance);
    const ddPct = peakEquity > 0 ? ((peakEquity - balance) / peakEquity) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, ddPct);

    if (i % 4 === 0 || i === closedBars.length - 1) {
      equityCurve.push({
        time: bar.time,
        equity: Number(balance.toFixed(2)),
        drawdownPct: Number(ddPct.toFixed(2)),
      });
    }
  }

  // Close remaining trade at final bar close for accounting completeness
  if (activeTrade && closedBars.length > 0) {
    const lastBar = closedBars[closedBars.length - 1];
    const exitPrice = lastBar.close;
    const priceDiff =
      activeTrade.direction === 'BUY'
        ? exitPrice - activeTrade.entryPrice
        : activeTrade.entryPrice - exitPrice;
    const netPnl =
      (priceDiff / spec.tickSize) * spec.tickValue * activeTrade.lotSize -
      config.commissionPerLot * activeTrade.lotSize;
    const balanceBefore = balance;
    balance += netPnl;
    trades.push({
      id: activeTrade.id,
      direction: activeTrade.direction,
      entryTime: activeTrade.entryTime,
      exitTime: lastBar.time,
      entryPrice: activeTrade.entryPrice,
      exitPrice,
      stopLoss: activeTrade.initialSl,
      takeProfit: activeTrade.takeProfit,
      lotSize: activeTrade.lotSize,
      pnlCurrency: netPnl,
      pnlPct: balanceBefore > 0 ? (netPnl / balanceBefore) * 100 : 0,
      rMultiple: activeTrade.riskDist > 0 ? priceDiff / activeTrade.riskDist : 0,
      exitReason: 'END_OF_DATA',
      balanceAfter: balance,
    });
  }

  const wins = trades.filter((t) => t.pnlCurrency > 0);
  const losses = trades.filter((t) => t.pnlCurrency <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlCurrency, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlCurrency, 0));
  const netProfitCurrency = balance - config.initialBalance;
  const netReturnPct =
    config.initialBalance > 0 ? (netProfitCurrency / config.initialBalance) * 100 : 0;
  const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const expectancyCurrency = trades.length > 0 ? netProfitCurrency / trades.length : 0;
  const averageR =
    trades.length > 0
      ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length
      : 0;

  // Sharpe proxy over trade returns
  let sharpeProxy = 0;
  if (trades.length > 1) {
    const returns = trades.map((t) => t.pnlPct);
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / (returns.length - 1);
    const std = Math.sqrt(variance);
    sharpeProxy = std > 0 ? (mean / std) * Math.sqrt(trades.length) : 0;
  }

  return {
    symbol: spec.symbol,
    timeframe: config.timeframe,
    dataSourceLabel,
    barsEvaluated: Math.max(0, closedBars.length - warmup),
    startTime: closedBars[warmup]?.time ?? closedBars[0]?.time ?? 0,
    endTime: closedBars[closedBars.length - 1]?.time ?? 0,
    initialBalance: config.initialBalance,
    finalBalance: Number(balance.toFixed(2)),
    netProfitCurrency: Number(netProfitCurrency.toFixed(2)),
    netReturnPct: Number(netReturnPct.toFixed(2)),
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct: Number(winRatePct.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2)),
    expectancyCurrency: Number(expectancyCurrency.toFixed(2)),
    averageR: Number(averageR.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeProxy: Number(sharpeProxy.toFixed(2)),
    equityCurve,
    trades,
    disclaimer:
      'Backtest results reflect historical or user-imported candle simulation with modeled Exness spread, slippage, and commission. Past or simulated outcomes do not guarantee future profitability.',
  };
}
