import React, { useState } from 'react';
import { Activity, Download, HardDrive, RefreshCw, ShieldCheck, Terminal } from 'lucide-react';
import { AccountInfo, BridgeDiagnostics } from '../types/trading';

interface BridgeDiagnosticsViewProps {
  bridge: BridgeDiagnostics;
  account: AccountInfo;
  onUpdateBridgeUrl: (url: string) => Promise<void>;
  onRefreshWorkspace?: () => Promise<void>;
}

interface CandleVerifyResult {
  ok: boolean;
  error?: string;
  account?: {
    login: number;
    server: string;
    tradeMode: string;
    currency: string;
    balance: number;
    equity: number;
  };
  symbolsCount?: number;
  marketWatchVisibleCount?: number;
  testedSymbol?: string;
  symbolBid?: number | null;
  symbolAsk?: number | null;
  h1?: { count: number; visible: boolean; latestTimeIso: string | null; latestClose: number | null };
  h4?: { count: number; visible: boolean; latestTimeIso: string | null; latestClose: number | null };
}

export const BridgeDiagnosticsView: React.FC<BridgeDiagnosticsViewProps> = ({
  bridge,
  account,
  onUpdateBridgeUrl,
  onRefreshWorkspace,
}) => {
  const [urlInput, setUrlInput] = useState(bridge.bridgeUrl);
  const [testing, setTesting] = useState(false);
  const [verifySymbol, setVerifySymbol] = useState('');
  const [verifyingCandles, setVerifyingCandles] = useState(false);
  const [verifyResult, setVerifyResult] = useState<CandleVerifyResult | null>(null);

  const handleTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    try {
      await onUpdateBridgeUrl(urlInput);
    } finally {
      setTesting(false);
    }
  };

  const handleVerifyCandles = async () => {
    setVerifyingCandles(true);
    setVerifyResult(null);
    try {
      const res = await fetch('/api/bridge/verify-candles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: verifySymbol.trim() || undefined }),
      });
      const data = (await res.json()) as CandleVerifyResult;
      setVerifyResult(data);
      if (onRefreshWorkspace) {
        await onRefreshWorkspace();
      }
    } catch (err) {
      setVerifyResult({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to run bridge candle verification.',
      });
    } finally {
      setVerifyingCandles(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Live MT5 Bridge Diagnostics */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-blue-500" />
              <h2 className="text-sm font-semibold">Local MT5 Execution Bridge Diagnostics</h2>
            </div>
            <span
              className={`text-xs font-mono font-semibold ${
                bridge.status === 'CONNECTED' ? 'text-emerald-500' : 'text-amber-500'
              }`}
            >
              {bridge.status}
            </span>
          </div>

          <form onSubmit={handleTest} className="flex gap-2">
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="http://127.0.0.1:8765 or https://<tunnel>.trycloudflare.com"
              className="flex-1 px-3 py-2 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17]"
            />
            <button
              type="submit"
              disabled={testing}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
              Test Bridge
            </button>
          </form>

          <div className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs font-mono">
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">Data Source</span>
              <span>{bridge.dataSource}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">MT5 Terminal Connected</span>
              <span>{bridge.terminalConnected ? 'YES' : 'NO'}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">AlgoTrading Enabled in MT5</span>
              <span>{bridge.algoTradingEnabledInMt5 ? 'YES' : 'NO'}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">Terminal Build / Path</span>
              <span className="truncate max-w-xs">
                {bridge.terminalBuild ? `Build ${bridge.terminalBuild}` : 'Not attached'}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">Account Login / Mode</span>
              <span>
                #{bridge.accountLogin ?? account.login}
                {bridge.accountServer ? ` (${bridge.accountServer})` : ''} ·{' '}
                {bridge.accountTradeMode ?? account.tradeMode}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-500">Round-Trip Bridge Latency</span>
              <span>{bridge.roundTripMs !== null ? `${bridge.roundTripMs} ms` : '—'}</span>
            </div>
          </div>

          {/* Live H1 & H4 Candle Retrieval Verification */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={verifySymbol}
                onChange={(e) => setVerifySymbol(e.target.value)}
                placeholder="Symbol (auto first Market Watch symbol)"
                className="flex-1 px-3 py-1.5 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17]"
              />
              <button
                type="button"
                onClick={handleVerifyCandles}
                disabled={verifyingCandles}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
              >
                <Activity className={`w-3.5 h-3.5 ${verifyingCandles ? 'animate-spin' : ''}`} />
                {verifyingCandles ? 'Verifying...' : 'Verify Live H1 & H4 Candles'}
              </button>
            </div>

            {verifyResult && (
              <div
                className={`p-3 rounded-md border text-xs font-mono space-y-1 ${
                  verifyResult.ok
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300'
                }`}
              >
                {verifyResult.ok ? (
                  <>
                    <div className="font-semibold">
                      OK · {verifyResult.testedSymbol} on #{verifyResult.account?.login} (
                      {verifyResult.account?.server}) · {verifyResult.account?.tradeMode}
                    </div>
                    <div>
                      Market Watch: {verifyResult.marketWatchVisibleCount ?? '—'} visible · Quote:{' '}
                      {verifyResult.symbolBid ?? '—'} / {verifyResult.symbolAsk ?? '—'}
                    </div>
                    <div>
                      H1: {verifyResult.h1?.count ?? 0} bars (latest {verifyResult.h1?.latestTimeIso}{' '}
                      @ {verifyResult.h1?.latestClose})
                    </div>
                    <div>
                      H4: {verifyResult.h4?.count ?? 0} bars (latest {verifyResult.h4?.latestTimeIso}{' '}
                      @ {verifyResult.h4?.latestClose})
                    </div>
                  </>
                ) : (
                  <div>{verifyResult.error || 'Candle verification failed'}</div>
                )}
              </div>
            )}
          </div>

          {bridge.lastError && (
            <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] text-xs text-slate-600 dark:text-slate-400">
              {bridge.lastError}
            </div>
          )}
        </div>

        {/* Standalone Windows Desktop & Installer Package */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-blue-500" />
              <h2 className="text-sm font-semibold">
                Windows Desktop App &amp; Standalone Installer
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="/api/project/github-bundle"
                download="exness-confluence-terminal-github.zip"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Full GitHub Repo (.zip)
              </a>
              <a
                href="/api/installer/bundle"
                download="Exness-Confluence-Windows-Suite.zip"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-500 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Windows Suite (.zip)
              </a>
            </div>
          </div>

          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            The Windows desktop distribution bundles an Electron shell, portable{' '}
            <span className="font-mono">node.exe</span> backend, and standalone{' '}
            <span className="font-mono">mt5_bridge.exe</span> (compiled with PyInstaller + official{' '}
            <span className="font-mono">MetaTrader5</span> library) inside a single Inno Setup
            installer (<span className="font-mono">ExnessConfluenceTerminal-Setup-1.0.0.exe</span>)
            requiring zero manual Python or Node.js installation by end users.
          </p>

          <div className="border border-slate-200 dark:border-slate-800 rounded-md bg-slate-50 dark:bg-[#0B0F17] p-3 text-xs space-y-2">
            <div className="font-semibold flex items-center gap-1.5 text-slate-800 dark:text-slate-200">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
              Included Packaging &amp; CI Artifacts
            </div>
            <ul className="space-y-1 font-mono text-[11px] text-slate-600 dark:text-slate-400">
              <li>.github/workflows/main.yml — Cloud Windows x64 build &amp; artifact upload</li>
              <li>bridge/mt5_bridge.py — Loopback FastAPI bridge with X-Bridge-Token auth</li>
              <li>desktop/main.cjs — Electron launcher spawning bundled Node &amp; bridge</li>
              <li>installer/mt5_bridge.spec — PyInstaller standalone mt5_bridge.exe recipe</li>
              <li>installer/exness_terminal.iss — Inno Setup Windows x64 installer script</li>
              <li>installer/build_windows_installer.ps1 — Automated Windows build script</li>
            </ul>
          </div>

          <div className="text-xs text-slate-500 font-mono">
            GitHub Actions:{' '}
            <span className="text-slate-800 dark:text-slate-200">
              Actions → Build Windows x64 Standalone Installer → Run workflow
            </span>
          </div>
        </div>
      </div>

      {/* Bridge Request Diagnostic Trace Log */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Bridge Request Diagnostic Trace</h3>
          <span className="text-xs font-mono text-slate-500">
            Recent HTTP/IPC requests ({bridge.recentLogs?.length ?? 0})
          </span>
        </div>

        {!bridge.recentLogs || bridge.recentLogs.length === 0 ? (
          <div className="text-xs font-mono text-slate-500 py-3">
            No recent bridge requests recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px] font-mono">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-1.5 pr-3">Time</th>
                  <th className="py-1.5 pr-3">Endpoint</th>
                  <th className="py-1.5 pr-3">Symbol / TF</th>
                  <th className="py-1.5 pr-3">Attempt</th>
                  <th className="py-1.5 pr-3">Duration</th>
                  <th className="py-1.5 pr-3">Status</th>
                  <th className="py-1.5 pr-3">Outcome</th>
                  <th className="py-1.5">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {bridge.recentLogs.slice(0, 25).map((log) => (
                  <tr key={log.id}>
                    <td className="py-1.5 pr-3 whitespace-nowrap text-slate-500">
                      {new Date(log.timestampMs).toISOString().slice(11, 23)}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      {log.method} {log.endpoint}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      {log.symbol ? `${log.symbol}${log.timeframe ? ` · ${log.timeframe}` : ''}` : '—'}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      {log.attempt}/{log.maxAttempts}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{log.durationMs}ms</td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{log.httpStatus ?? '—'}</td>
                    <td
                      className={`py-1.5 pr-3 whitespace-nowrap font-semibold ${
                        log.outcome === 'OK' ? 'text-emerald-500' : 'text-red-500'
                      }`}
                    >
                      {log.outcome}
                    </td>
                    <td className="py-1.5 max-w-md truncate text-slate-600 dark:text-slate-400">
                      {log.error || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
