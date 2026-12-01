import React, { useState } from 'react';
import { AlertCircle, Play, Upload } from 'lucide-react';
import { BacktestResult, ExnessSymbolSpec, Timeframe } from '../types/trading';

interface BacktestViewProps {
  symbols: ExnessSymbolSpec[];
  defaultTimeframe: Timeframe;
}

export const BacktestView: React.FC<BacktestViewProps> = ({ symbols, defaultTimeframe }) => {
  const [symbol, setSymbol] = useState(symbols[0]?.symbol || 'EURUSDm');
  const [timeframe, setTimeframe] = useState<Timeframe>(defaultTimeframe);
  const [barsCount, setBarsCount] = useState(900);
  const [initialBalance, setInitialBalance] = useState(10000);
  const [spreadPoints, setSpreadPoints] = useState(12);
  const [slippagePoints, setSlippagePoints] = useState(3);
  const [commissionPerLot, setCommissionPerLot] = useState(7);
  const [useCustomCsv, setUseCustomCsv] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BacktestResult | null>(null);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setCsvText(String(reader.result || ''));
      setUseCustomCsv(true);
    };
    reader.readAsText(file);
  };

  const handleRun = async () => {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          timeframe,
          barsCount,
          initialBalance,
          spreadPoints,
          slippagePoints,
          commissionPerLot,
          useCustomCsv,
          csvText,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Backtest failed');
      }
      setResult(data as BacktestResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backtest execution error');
    } finally {
      setRunning(false);
    }
  };

  const renderEquitySvg = (res: BacktestResult) => {
    const pts = res.equityCurve;
    if (pts.length < 2) return null;
    const w = 780;
    const h = 210;
    const pad = 24;
    const minEq = Math.min(...pts.map((p) => p.equity), res.initialBalance);
    const maxEq = Math.max(...pts.map((p) => p.equity), res.initialBalance);
    const span = Math.max(1, maxEq - minEq);

    const pathStr = pts
      .map((p, idx) => {
        const x = pad + (idx / (pts.length - 1)) * (w - pad * 2);
        const y = pad + ((maxEq - p.equity) / span) * (h - pad * 2);
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const baseY = pad + ((maxEq - res.initialBalance) / span) * (h - pad * 2);

    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto block">
        <line
          x1={pad}
          y1={baseY}
          x2={w - pad}
          y2={baseY}
          stroke="#64748b"
          strokeDasharray="4 4"
          strokeOpacity="0.5"
        />
        <path
          d={pathStr}
          fill="none"
          stroke={res.netProfitCurrency >= 0 ? '#16a34a' : '#dc2626'}
          strokeWidth="2"
        />
        <text x={pad} y={14} fontSize="10" className="fill-slate-500 font-mono">
          High: ${maxEq.toFixed(2)} · Start: ${res.initialBalance.toFixed(2)} · Low: $
          {minEq.toFixed(2)}
        </text>
      </svg>
    );
  };

  return (
    <div className="space-y-4">
      {/* Configuration Bar */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">
              Closed-Candle Historical Strategy Simulator
            </h2>
            <p className="text-xs text-slate-500">
              Executes the active deterministic confluence, 1% risk sizing, break-even, and
              trailing rules bar-by-bar.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRun}
            disabled={running}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            {running ? 'Simulating...' : 'Run Backtest'}
          </button>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3 text-xs">
          <div>
            <label className="block text-slate-500 mb-1">Symbol</label>
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            >
              {(symbols.length > 0 ? symbols : [{ symbol: 'EURUSDm' } as ExnessSymbolSpec]).map(
                (s) => (
                  <option key={s.symbol} value={s.symbol}>
                    {s.symbol}
                  </option>
                )
              )}
            </select>
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Timeframe</label>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            >
              {(['M5', 'M15', 'M30', 'H1', 'H4'] as Timeframe[]).map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Bars</label>
            <input
              type="number"
              min={250}
              max={2000}
              value={barsCount}
              onChange={(e) => setBarsCount(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            />
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Initial Balance ($)</label>
            <input
              type="number"
              min={100}
              value={initialBalance}
              onChange={(e) => setInitialBalance(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            />
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Spread (pts)</label>
            <input
              type="number"
              min={0}
              value={spreadPoints}
              onChange={(e) => setSpreadPoints(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            />
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Slippage (pts)</label>
            <input
              type="number"
              min={0}
              value={slippagePoints}
              onChange={(e) => setSlippagePoints(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            />
          </div>

          <div>
            <label className="block text-slate-500 mb-1">Comm ($/lot)</label>
            <input
              type="number"
              min={0}
              value={commissionPerLot}
              onChange={(e) => setCommissionPerLot(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
            />
          </div>
        </div>

        {/* Optional Exness MT5 CSV Import */}
        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
          <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={useCustomCsv}
              onChange={(e) => setUseCustomCsv(e.target.checked)}
              className="rounded border-slate-400"
            />
            Backtest using uploaded / pasted Exness MT5 History CSV
          </label>

          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">
            <Upload className="w-3.5 h-3.5" />
            Import MT5 CSV File
            <input type="file" accept=".csv,.txt" onChange={handleFileUpload} className="hidden" />
          </label>
        </div>

        {useCustomCsv && (
          <textarea
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            rows={4}
            placeholder="Paste MT5 History Center CSV rows: DATE,TIME,OPEN,HIGH,LOW,CLOSE,TICKVOL"
            className="w-full p-2.5 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17]"
          />
        )}

        {error && (
          <div className="p-3 rounded border border-red-500/40 bg-red-500/10 text-xs text-red-400">
            {error}
          </div>
        )}
      </div>

      {/* Results View */}
      {result && (
        <>
          <div className="flex items-start gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-[#0F1521] text-xs text-slate-600 dark:text-slate-400">
            <AlertCircle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-800 dark:text-slate-200">
                Source: {result.dataSourceLabel}
              </span>{' '}
              — {result.disclaimer}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
            {[
              {
                label: 'Net Return',
                val: `${result.netReturnPct >= 0 ? '+' : ''}${result.netReturnPct.toFixed(2)}%`,
                tone: result.netReturnPct >= 0 ? 'text-emerald-500' : 'text-red-500',
              },
              {
                label: 'Final Balance',
                val: `$${result.finalBalance.toFixed(2)}`,
                tone: '',
              },
              {
                label: 'Trades',
                val: String(result.totalTrades),
                tone: '',
              },
              {
                label: 'Win Rate',
                val: `${result.winRatePct.toFixed(1)}%`,
                tone: '',
              },
              {
                label: 'Profit Factor',
                val: result.profitFactor.toFixed(2),
                tone: '',
              },
              {
                label: 'Average R',
                val: `${result.averageR >= 0 ? '+' : ''}${result.averageR.toFixed(2)}R`,
                tone: '',
              },
              {
                label: 'Max Drawdown',
                val: `${result.maxDrawdownPct.toFixed(2)}%`,
                tone: 'text-amber-500',
              },
              {
                label: 'Expectancy',
                val: `$${result.expectancyCurrency.toFixed(2)}`,
                tone: '',
              },
            ].map((kpi) => (
              <div
                key={kpi.label}
                className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-3"
              >
                <div className="text-[11px] text-slate-500">{kpi.label}</div>
                <div className={`text-sm font-mono font-semibold tabular-nums mt-1 ${kpi.tone}`}>
                  {kpi.val}
                </div>
              </div>
            ))}
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4">
            <div className="flex items-center justify-between text-xs mb-2">
              <span className="font-semibold">Simulated Equity Curve ({result.symbol})</span>
              <span className="font-mono text-slate-500 tabular-nums">
                {result.barsEvaluated} closed bars evaluated
              </span>
            </div>
            {result.equityCurve.length > 1 ? (
              renderEquitySvg(result)
            ) : (
              <div className="py-8 text-center text-xs text-slate-500">
                Insufficient bars or trades to plot equity curve.
              </div>
            )}
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-[#0E1420] border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <tr>
                  <th className="text-left font-medium px-4 py-2">#</th>
                  <th className="text-left font-medium px-3 py-2">Side</th>
                  <th className="text-right font-medium px-3 py-2">Lots</th>
                  <th className="text-right font-medium px-3 py-2">Entry</th>
                  <th className="text-right font-medium px-3 py-2">Exit</th>
                  <th className="text-left font-medium px-3 py-2">Reason</th>
                  <th className="text-right font-medium px-3 py-2">R-Mult</th>
                  <th className="text-right font-medium px-4 py-2">PnL ($)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {result.trades.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                      0 trades triggered under strict confluence rules on this sample window.
                    </td>
                  </tr>
                ) : (
                  result.trades.map((t) => (
                    <tr key={t.id} className="h-9">
                      <td className="px-4 py-1.5 font-mono text-slate-500">{t.id}</td>
                      <td
                        className={`px-3 py-1.5 font-mono font-semibold ${
                          t.direction === 'BUY' ? 'text-emerald-500' : 'text-red-500'
                        }`}
                      >
                        {t.direction}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                        {t.lotSize.toFixed(2)}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                        {t.entryPrice.toFixed(5)}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                        {t.exitPrice.toFixed(5)}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-slate-500">{t.exitReason}</td>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                        {t.rMultiple >= 0 ? '+' : ''}
                        {t.rMultiple.toFixed(2)}R
                      </td>
                      <td
                        className={`px-4 py-1.5 text-right font-mono font-semibold tabular-nums ${
                          t.pnlCurrency >= 0 ? 'text-emerald-500' : 'text-red-500'
                        }`}
                      >
                        {t.pnlCurrency >= 0 ? '+' : ''}
                        {t.pnlCurrency.toFixed(2)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};
