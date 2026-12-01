import React, { useEffect, useState } from 'react';
import { RotateCcw, Save, ShieldAlert } from 'lucide-react';
import { RiskConfig } from '../types/trading';
import { DEFAULT_RISK_CONFIG } from '../engine/strategy';

interface RiskSettingsViewProps {
  risk: RiskConfig;
  onSave: (updated: RiskConfig) => Promise<void>;
}

export const RiskSettingsView: React.FC<RiskSettingsViewProps> = ({ risk, onSave }) => {
  const [draft, setDraft] = useState<RiskConfig>(risk);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setDraft(risk);
  }, [risk]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      await onSave(draft);
      setStatus('Risk & execution safeguard settings saved.');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to save risk settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSave} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold">Position Sizing, Exposure &amp; Execution Safeguards</h2>
          <p className="text-xs text-slate-500">
            Default risk is 1.0% per trade. External AI confirmation cannot override any guardrail
            defined here.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDraft({ ...DEFAULT_RISK_CONFIG })}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset 1% Defaults
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : 'Save Risk Rules'}
          </button>
        </div>
      </div>

      {status && (
        <div className="px-4 py-2.5 rounded-lg border border-blue-500/40 bg-blue-500/10 text-xs text-blue-400">
          {status}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-blue-500" />
            Capital Risk &amp; Portfolio Exposure
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">Risk Per Trade (%)</label>
              <input
                type="number"
                step="0.1"
                min={0.1}
                max={5.0}
                value={draft.riskPerTradePct}
                onChange={(e) => setDraft({ ...draft, riskPerTradePct: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max Concurrent Positions</label>
              <input
                type="number"
                min={1}
                max={20}
                value={draft.maxConcurrentPositions}
                onChange={(e) =>
                  setDraft({ ...draft, maxConcurrentPositions: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max Total Open Risk (%)</label>
              <input
                type="number"
                step="0.5"
                min={0.5}
                max={15}
                value={draft.maxTotalOpenRiskPct}
                onChange={(e) =>
                  setDraft({ ...draft, maxTotalOpenRiskPct: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max Exposure Per Currency</label>
              <input
                type="number"
                min={1}
                max={6}
                value={draft.maxExposurePerCurrency}
                onChange={(e) =>
                  setDraft({ ...draft, maxExposurePerCurrency: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Daily Loss Limit (%)</label>
              <input
                type="number"
                step="0.5"
                min={0.5}
                max={20}
                value={draft.dailyLossLimitPct}
                onChange={(e) => setDraft({ ...draft, dailyLossLimitPct: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max Equity Drawdown (%)</label>
              <input
                type="number"
                step="0.5"
                min={1}
                max={35}
                value={draft.maxDrawdownPct}
                onChange={(e) => setDraft({ ...draft, maxDrawdownPct: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4 space-y-3">
          <h3 className="font-semibold text-sm">
            Quote Integrity, Spread, Slippage &amp; Duplicate Guards
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 mb-1">Max Spread (Points)</label>
              <input
                type="number"
                min={5}
                max={5000}
                value={draft.maxSpreadPoints}
                onChange={(e) => setDraft({ ...draft, maxSpreadPoints: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Max Slippage Deviation (Points)</label>
              <input
                type="number"
                min={1}
                max={200}
                value={draft.maxSlippagePoints}
                onChange={(e) => setDraft({ ...draft, maxSlippagePoints: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Stale-Price Max Age (ms)</label>
              <input
                type="number"
                step="500"
                min={500}
                max={60000}
                value={draft.maxTickAgeMs}
                onChange={(e) => setDraft({ ...draft, maxTickAgeMs: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">Duplicate Cooldown (Minutes)</label>
              <input
                type="number"
                min={1}
                max={1440}
                value={draft.duplicateCooldownMinutes}
                onChange={(e) =>
                  setDraft({ ...draft, duplicateCooldownMinutes: Number(e.target.value) })
                }
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] font-mono"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 pt-1 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.pauseOnConnectionLoss}
              onChange={(e) => setDraft({ ...draft, pauseOnConnectionLoss: e.target.checked })}
              className="rounded border-slate-400"
            />
            Pause new autonomous orders automatically on local MT5 bridge connection loss
          </label>
        </div>
      </div>
    </form>
  );
};
