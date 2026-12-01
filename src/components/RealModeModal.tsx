import React, { useState } from 'react';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import { AccountInfo, BridgeDiagnostics } from '../types/trading';

interface RealModeModalProps {
  open: boolean;
  onClose: () => void;
  account: AccountInfo;
  bridge: BridgeDiagnostics;
  onConfirmReal: (confirmPhrase: string, acknowledged: boolean) => Promise<void>;
}

export const RealModeModal: React.FC<RealModeModalProps> = ({
  open,
  onClose,
  account,
  bridge,
  onConfirmReal,
}) => {
  const [acknowledged, setAcknowledged] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const canAttempt =
    acknowledged &&
    phrase.trim() === 'ENABLE REAL EXECUTION' &&
    bridge.status === 'CONNECTED' &&
    account.tradeMode === 'REAL';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await onConfirmReal(phrase, acknowledged);
      setPhrase('');
      setAcknowledged(false);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to switch to REAL mode.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-lg rounded-lg border border-amber-500/40 bg-white dark:bg-[#111827] text-slate-900 dark:text-slate-100 p-6">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div className="flex items-center gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
            <div>
              <h2 className="text-base font-semibold">Confirm Live REAL Account Execution</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Manual confirmation required before live Exness capital can be risked.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 rounded-md p-3 mb-4 text-xs space-y-1.5 font-mono">
          <div className="flex justify-between">
            <span className="text-slate-500">Local MT5 Bridge:</span>
            <span className={bridge.status === 'CONNECTED' ? 'text-emerald-500' : 'text-red-500'}>
              {bridge.status}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Connected MT5 Account:</span>
            <span>
              #{account.login} · {account.tradeMode}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Account Balance / Equity:</span>
            <span>
              {account.currency} {account.balance.toFixed(2)} / {account.equity.toFixed(2)}
            </span>
          </div>
        </div>

        {(bridge.status !== 'CONNECTED' || account.tradeMode !== 'REAL') && (
          <div className="mb-4 p-3 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-400">
            REAL execution cannot be enabled unless the local Windows MT5 bridge is CONNECTED and
            the signed-in MT5 terminal account is a verified REAL Exness account.
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-0.5 rounded border-slate-400"
            />
            <span>
              I understand that orders routed in REAL mode execute on live Exness markets with real
              financial risk, and I have verified my stop-loss, daily loss limit, and position
              sizing settings.
            </span>
          </label>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
              Type <span className="font-mono text-amber-500">ENABLE REAL EXECUTION</span> to confirm
            </label>
            <input
              type="text"
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder="ENABLE REAL EXECUTION"
              className="w-full px-3 py-2 text-sm font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>

          {error && <p className="text-xs text-red-500">{error}</p>}

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              Stay in DEMO
            </button>
            <button
              type="submit"
              disabled={!canAttempt || submitting}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-md bg-amber-600 text-white hover:bg-amber-500 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
            >
              <ShieldCheck className="w-4 h-4" />
              {submitting ? 'Verifying...' : 'Confirm REAL Mode'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
