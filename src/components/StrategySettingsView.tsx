import React, { useEffect, useState } from 'react';
import { RotateCcw, Save } from 'lucide-react';
import { AccountMode, StrategyConfig, Timeframe } from '../types/trading';
import { DEFAULT_STRATEGY_CONFIG } from '../engine/strategy';

interface StrategySettingsViewProps {
  strategy: StrategyConfig;
  requestedMode?: AccountMode;
  onSave: (updated: StrategyConfig) => Promise<void>;
}

export const StrategySettingsView: React.FC<StrategySettingsViewProps> = ({
  strategy,
  requestedMode = 'DEMO',
  onSave,
}) => {
  const [draft, setDraft] = useState<StrategyConfig>(strategy);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setDraft(strategy);
  }, [strategy]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      await onSave(draft);
      setStatus('Strategy parameters updated and applied to market scanner.');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to save strategy settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSave} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold">Deterministic Confluence Strategy Settings</h2>
          <p className="text-xs text-slate-500">
            All signals evaluate strictly on closed candles. External AI remains optional and
            cannot bypass risk limits.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDraft({ ...DEFAULT_STRATEGY_CONFIG })}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset Defaults
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : 'Save Strategy'}
          </button>
        </div>
      </div>

      {status && (
        <div className="px-4 py-2.5 rounded-lg border border-blue-500/40 bg-blue-500/10 text-xs text-blue-400">
          {status}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        {/* Execution Confluence Thresholds (DEMO vs REAL) */}
        <div className="lg:col-span-2 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-sm">
              Execution Confluence Thresholds (DEMO vs REAL)
            </h3>
            <span
              className={`font-mono font-semibold ${
                requestedMode === 'REAL' ? 'text-amber-500' : 'text-emerald-500'
              }`}
            >
              Active Mode: {requestedMode} (Req{' '}
              {requestedMode === 'REAL'
                ? Math.max(6, draft.realMinConfluenceScore ?? 6)
                : Math.max(5, draft.demoMinConfluenceScore ?? 5)}
              /9)
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">
                DEMO Testing Min Confluence Score (5–9 / 9)
              </label>
              <input
                type="number"
                min={5}
                max={9}
                value={draft.demoMinConfluenceScore ?? 5}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    demoMinConfluenceScore: Math.max(5, Math.min(9, Number(e.target.value) || 5)),
                  })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">
                REAL Account Min Confluence Score (6–9 / 9)
              </label>
              <input
                type="number"
                min={6}
                max={9}
                value={draft.realMinConfluenceScore ?? 6}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    realMinConfluenceScore: Math.max(6, Math.min(9, Number(e.target.value) || 6)),
                  })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            BUY setups require matching BUY rule confluence; SELL setups require matching SELL rule
            confluence. Bias-only signals below the active mode threshold (or any setup failing closed-candle,
            warm-up, freshness, duplicate, spread, margin, exposure, or drawdown checks) remain strictly blocked.
          </p>
        </div>

        {/* Timeframes & Trend Filters */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm">Timeframes, EMA Filters &amp; SMA Confirmation</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">Execution Timeframe</label>
              <select
                value={draft.executionTimeframe}
                onChange={(e) =>
                  setDraft({ ...draft, executionTimeframe: e.target.value as Timeframe })
                }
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
              <label className="block text-slate-500 mb-1">Higher-Timeframe Context</label>
              <select
                value={draft.contextTimeframe}
                onChange={(e) =>
                  setDraft({ ...draft, contextTimeframe: e.target.value as Timeframe })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              >
                {(['M30', 'H1', 'H4', 'D1'] as Timeframe[]).map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-500 mb-1">EMA Fast Period</label>
              <input
                type="number"
                value={draft.emaFastPeriod}
                onChange={(e) => setDraft({ ...draft, emaFastPeriod: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">EMA Slow Period</label>
              <input
                type="number"
                value={draft.emaSlowPeriod}
                onChange={(e) => setDraft({ ...draft, emaSlowPeriod: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">SMA Trend Confirmation Period</label>
              <input
                type="number"
                value={draft.smaConfirmPeriod}
                onChange={(e) => setDraft({ ...draft, smaConfirmPeriod: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">EMA Macro Period</label>
              <input
                type="number"
                value={draft.emaMacroPeriod}
                onChange={(e) => setDraft({ ...draft, emaMacroPeriod: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 pt-1 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.requireEmaSlope}
              onChange={(e) => setDraft({ ...draft, requireEmaSlope: e.target.checked })}
              className="rounded border-slate-400"
            />
            Require directional EMA Fast slope on closed candle
          </label>
        </div>

        {/* Engulfing Volume & Candle-Body Momentum */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm">
            Engulfing Volume &amp; Candle-Body Momentum
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">
                Prior Completed Candles Volume Exceeded
              </label>
              <input
                type="number"
                min={3}
                max={20}
                value={draft.engulfingVolumeLookback}
                onChange={(e) =>
                  setDraft({ ...draft, engulfingVolumeLookback: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Body Momentum Lookback (bars)</label>
              <input
                type="number"
                min={3}
                max={50}
                value={draft.bodyMomentumLookback}
                onChange={(e) =>
                  setDraft({ ...draft, bodyMomentumLookback: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">
                Min Net Body Momentum Ratio (0..1)
              </label>
              <input
                type="number"
                step="0.05"
                min={0.01}
                max={0.8}
                value={draft.bodyMomentumThreshold}
                onChange={(e) =>
                  setDraft({ ...draft, bodyMomentumThreshold: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 pt-1 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.strictBodyEngulfing}
              onChange={(e) => setDraft({ ...draft, strictBodyEngulfing: e.target.checked })}
              className="rounded border-slate-400"
            />
            Enforce strict body-to-body engulfing (zero pip tolerance)
          </label>
        </div>

        {/* Pivots, Daily Range Box & ADR */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm">Hourly Pivots, Daily Range Box &amp; ADR</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">Pivot Point Source</label>
              <select
                value={draft.pivotSource}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    pivotSource: e.target.value as StrategyConfig['pivotSource'],
                  })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              >
                <option value="HOURLY_PRIOR_BAR">Hourly Prior Bar Pivots</option>
                <option value="DAILY_CLASSIC">Daily Classic Pivots</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Min Pivot Room (R-Multiple)</label>
              <input
                type="number"
                step="0.05"
                value={draft.minPivotRoomR}
                onChange={(e) => setDraft({ ...draft, minPivotRoomR: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">ADR Lookback (Days)</label>
              <input
                type="number"
                min={5}
                max={30}
                value={draft.adrPeriod}
                onChange={(e) => setDraft({ ...draft, adrPeriod: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max ADR Exhaustion (%)</label>
              <input
                type="number"
                min={30}
                max={120}
                value={draft.maxAdrConsumedPct}
                onChange={(e) => setDraft({ ...draft, maxAdrConsumedPct: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 pt-1 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.requireDailyRangePositionFilter}
              onChange={(e) =>
                setDraft({ ...draft, requireDailyRangePositionFilter: e.target.checked })
              }
              className="rounded border-slate-400"
            />
            Block entries near Daily Range Box extremes (&gt;88% BUY / &lt;12% SELL)
          </label>
        </div>

        {/* Exit Management & Optional Hybrid AI */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm">
            Autonomous Exit Plan &amp; Hybrid AI Confirmation
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">Target Risk:Reward Ratio</label>
              <input
                type="number"
                step="0.1"
                value={draft.targetRiskReward}
                onChange={(e) => setDraft({ ...draft, targetRiskReward: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">SL ATR Buffer Multiplier</label>
              <input
                type="number"
                step="0.05"
                value={draft.slAtrBufferMultiplier}
                onChange={(e) =>
                  setDraft({ ...draft, slAtrBufferMultiplier: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Break-Even Trigger (R)</label>
              <input
                type="number"
                step="0.1"
                value={draft.breakEvenTriggerR}
                onChange={(e) => setDraft({ ...draft, breakEvenTriggerR: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Trailing Stop Start (R)</label>
              <input
                type="number"
                step="0.05"
                value={draft.trailingStartR}
                onChange={(e) => setDraft({ ...draft, trailingStartR: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.enableBreakEven}
                onChange={(e) => setDraft({ ...draft, enableBreakEven: e.target.checked })}
                className="rounded border-slate-400"
              />
              Enable autonomous Break-Even stop adjustment
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.enableTrailingStop}
                onChange={(e) => setDraft({ ...draft, enableTrailingStop: e.target.checked })}
                className="rounded border-slate-400"
              />
              Enable autonomous Trailing Stop management
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.enableAiConfirmation}
                onChange={(e) => setDraft({ ...draft, enableAiConfirmation: e.target.checked })}
                className="rounded border-slate-400"
              />
              Require optional Gemini AI advisory confirmation (cannot override risk limits)
            </label>
          </div>
        </div>
      </div>
    </form>
  );
};
