import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  AccountMode,
  AiAdvisoryResult,
  Candle,
  DataSourceMode,
  DuplicateSignalStatus,
  ExnessSymbolSpec,
  MarketCategory,
  NonExecutionDiagnostic,
  SignalEvaluation,
} from '../types/trading';
import { ConfluenceChart } from './ConfluenceChart';

export interface ScannedMarketItem {
  spec: ExnessSymbolSpec;
  evaluation: SignalEvaluation;
  recentCandles: Candle[];
  dataSource?: DataSourceMode;
  duplicateStatus?: DuplicateSignalStatus;
  diagnostic?: NonExecutionDiagnostic;
  conditionsPassed?: string[];
  conditionsFailed?: string[];
  waitReason?: string | null;
}

interface MarketScannerViewProps {
  markets: ScannedMarketItem[];
  loading: boolean;
  dataSource: string;
  dataError: string | null;
  requestedMode: AccountMode;
  aiEnabledInStrategy: boolean;
  onRefreshScan: (force?: boolean) => Promise<void>;
  onEnableOfflineSandbox: (enabled: boolean) => Promise<void>;
  onExecuteSymbol: (symbol: string) => Promise<{ executed: boolean; message: string }>;
  onRequestAiReview: (symbol: string) => Promise<AiAdvisoryResult>;
}

const CATEGORIES: ('ALL' | MarketCategory)[] = [
  'ALL',
  'FOREX',
  'METALS',
  'CRYPTO',
  'ENERGIES',
  'INDICES',
];

export const MarketScannerView: React.FC<MarketScannerViewProps> = ({
  markets,
  loading,
  dataSource,
  dataError,
  requestedMode,
  aiEnabledInStrategy,
  onRefreshScan,
  onEnableOfflineSandbox,
  onExecuteSymbol,
  onRequestAiReview,
}) => {
  const [category, setCategory] = useState<'ALL' | MarketCategory>('ALL');
  const [search, setSearch] = useState('');
  const [onlySignals, setOnlySignals] = useState(false);
  const [selectedSymbol, setSelectedSymbol] = useState<string>('EURUSDm');
  const [executing, setExecuting] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [aiResults, setAiResults] = useState<Record<string, AiAdvisoryResult>>({});

  const filtered = useMemo(() => {
    return markets.filter((m) => {
      if (category !== 'ALL' && m.spec.category !== category) return false;
      if (onlySignals && m.evaluation.signal === 'NONE') return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        if (
          !m.spec.symbol.toLowerCase().includes(q) &&
          !m.spec.description.toLowerCase().includes(q)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [markets, category, onlySignals, search]);

  const selectedItem =
    filtered.find((m) => m.spec.symbol === selectedSymbol) ??
    markets.find((m) => m.spec.symbol === selectedSymbol) ??
    filtered[0] ??
    markets[0];

  const handleExecute = async (symbol: string) => {
    setExecuting(true);
    setActionFeedback(null);
    try {
      const res = await onExecuteSymbol(symbol);
      setActionFeedback({ ok: res.executed, text: res.message });
    } finally {
      setExecuting(false);
    }
  };

  const handleAiReview = async (symbol: string) => {
    setAiLoading(true);
    try {
      const result = await onRequestAiReview(symbol);
      setAiResults((prev) => ({ ...prev, [symbol]: result }));
    } catch (err) {
      setAiResults((prev) => ({
        ...prev,
        [symbol]: {
          enabled: true,
          verdict: 'ERROR',
          rationale: err instanceof Error ? err.message : 'AI review failed.',
        },
      }));
    } finally {
      setAiLoading(false);
    }
  };

  const currentAi = selectedItem ? aiResults[selectedItem.spec.symbol] : undefined;

  return (
    <div className="space-y-4">
      {/* Scanner Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] px-4 py-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#0B0F17] rounded-md">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                category === cat
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter symbol..."
              className="pl-8 pr-3 py-1.5 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0F17] focus:outline-none focus:ring-1 focus:ring-blue-500 w-44"
            />
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap">
            <input
              type="checkbox"
              checked={onlySignals}
              onChange={(e) => setOnlySignals(e.target.checked)}
              className="rounded border-slate-400"
            />
            Ready Setups Only
          </label>

          <button
            type="button"
            onClick={() => onRefreshScan(true)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Rescan Universe
          </button>
        </div>
      </div>

      {dataError && (
        <div className="border border-red-500/40 bg-red-500/10 rounded-lg p-4 text-xs flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="font-semibold text-red-400">
              Live MT5 Market Data Unavailable ({dataSource})
            </div>
            <div className="text-red-300/90 font-mono">{dataError}</div>
          </div>
          {requestedMode === 'DEMO' && (
            <button
              type="button"
              onClick={() => onEnableOfflineSandbox(true)}
              className="px-3 py-1.5 rounded-md border border-amber-500/50 bg-amber-500/15 text-amber-300 font-medium hover:bg-amber-500/25 whitespace-nowrap"
            >
              Enable Offline Sandbox Demo
            </button>
          )}
        </div>
      )}

      {/* Main Two-Column Workstation Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left: Exness Market Scanner Table */}
        <div className="xl:col-span-5 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs">
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              Exness Markets ({filtered.length})
            </span>
            <span
              className={`font-mono ${
                dataSource === 'MT5_LOCAL_BRIDGE'
                  ? 'text-emerald-500'
                  : dataSource === 'HISTORICAL_SANDBOX_FEED'
                    ? 'text-amber-500'
                    : 'text-red-500'
              }`}
            >
              {dataSource === 'MT5_LOCAL_BRIDGE'
                ? 'Live MT5 Feed'
                : dataSource === 'HISTORICAL_SANDBOX_FEED'
                  ? 'Historical Sandbox Feed (DEMO Opt-In)'
                  : dataSource === 'MT5_DATA_ERROR'
                    ? 'Live MT5 Data Error'
                    : 'MT5 Bridge Offline'}
            </span>
          </div>

          <div className="overflow-x-auto max-h-[680px] overflow-y-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 bg-slate-50 dark:bg-[#0E1420] border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Symbol</th>
                  <th className="text-right font-medium px-2 py-2">Bid / Ask</th>
                  <th className="text-right font-medium px-2 py-2">Spr</th>
                  <th className="text-right font-medium px-2 py-2">ADR%</th>
                  <th className="text-right font-medium px-2 py-2">Score</th>
                  <th className="text-right font-medium px-3 py-2">Signal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      {dataError
                        ? 'Live MT5 markets blocked until MT5 bridge connects or Sandbox Demo is enabled.'
                        : 'No Exness markets match the active filter.'}
                    </td>
                  </tr>
                ) : (
                  filtered.map(({ spec, evaluation, diagnostic }) => {
                    const isSelected = selectedItem?.spec.symbol === spec.symbol;
                    const modeLabel = evaluation.accountMode ?? requestedMode;
                    const reqThreshold =
                      evaluation.requiredThreshold ??
                      evaluation.directionalBias?.requiredThreshold ??
                      (modeLabel === 'REAL' ? 6 : 5);
                    const evalDir =
                      evaluation.signal !== 'NONE'
                        ? evaluation.signal
                        : (evaluation.evaluatedDirection ??
                          evaluation.directionalBias?.direction ??
                          (evaluation.snapshot.htfBias === 'BEARISH' ? 'SELL' : 'BUY'));
                    const matchScore =
                      evaluation.matchingScore ??
                      evaluation.directionalBias?.score ??
                      evaluation.passedCount;
                    const buyScore = evaluation.buyScore ?? evaluation.directionalBias?.buyScore ?? 0;
                    const sellScore = evaluation.sellScore ?? evaluation.directionalBias?.sellScore ?? 0;
                    const totalRules = evaluation.directionalBias?.totalRules ?? evaluation.totalRules;
                    const cat = diagnostic?.category;
                    const isBlocked =
                      cat === 'RISK_OR_MARGIN_REJECTION' ||
                      cat === 'DUPLICATE_SIGNAL' ||
                      cat === 'EXECUTION_ERROR';
                    const isInsufficientData = cat === 'MARKET_DATA_UNAVAILABLE';
                    const isEntryReady =
                      evaluation.signal !== 'NONE' && !isBlocked && !isInsufficientData;

                    const colorClass = isInsufficientData
                      ? 'text-amber-500'
                      : isBlocked
                        ? 'text-amber-500'
                        : isEntryReady
                          ? evalDir === 'BUY'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-red-600 dark:text-red-400'
                          : evalDir === 'BUY'
                            ? 'text-emerald-600/80 dark:text-emerald-400/80'
                            : 'text-red-600/80 dark:text-red-400/80';

                    return (
                      <tr
                        key={spec.symbol}
                        onClick={() => {
                          setSelectedSymbol(spec.symbol);
                          setActionFeedback(null);
                        }}
                        className={`cursor-pointer transition-colors h-10 ${
                          isSelected
                            ? 'bg-blue-50/70 dark:bg-blue-950/30'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-3 py-2" title={`${spec.symbol} — ${spec.description}`}>
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                            {spec.symbol}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {spec.category} · {evaluation.snapshot.htfBias}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums">
                          <div className="text-slate-900 dark:text-slate-100">
                            {spec.bid.toFixed(spec.digits)}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {spec.ask.toFixed(spec.digits)}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          {spec.spreadPoints}
                        </td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          {evaluation.snapshot.adrConsumedPct.toFixed(0)}%
                        </td>
                        <td
                          className="px-2 py-2 text-right font-mono tabular-nums"
                          title={`${evalDir} ${matchScore}/${totalRules} (BUY ${buyScore}/${totalRules} · SELL ${sellScore}/${totalRules} · ${modeLabel} Req ${reqThreshold}/${totalRules})`}
                        >
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {matchScore}/{totalRules}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            Req {reqThreshold}/{totalRules}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono">
                          <span className={`font-semibold ${colorClass}`}>
                            {evalDir} {matchScore}/{totalRules}
                          </span>
                          {diagnostic && (
                            <div
                              className={`text-[10px] truncate max-w-[155px] ml-auto ${
                                diagnostic.category === 'EXECUTED' ||
                                diagnostic.category === 'SIGNAL_READY_AUTO_DISARMED'
                                  ? 'text-emerald-500'
                                  : diagnostic.category === 'RISK_OR_MARGIN_REJECTION' ||
                                      diagnostic.category === 'DUPLICATE_SIGNAL'
                                    ? 'text-amber-500'
                                    : diagnostic.category === 'MARKET_DATA_UNAVAILABLE' ||
                                        diagnostic.category === 'EXECUTION_ERROR'
                                      ? 'text-red-500'
                                      : 'text-slate-500'
                              }`}
                              title={diagnostic.detail}
                            >
                              {diagnostic.label}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Selected Market Confluence & Execution Breakdown */}
        <div className="xl:col-span-7 space-y-4">
          {selectedItem ? (
            <>
              {/* Header Strip */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-3">
                      <h2 className="text-lg font-semibold font-mono text-slate-900 dark:text-slate-100">
                        {selectedItem.spec.symbol}
                      </h2>
                      <span className="text-xs text-slate-500">
                        {selectedItem.spec.description} · {selectedItem.spec.category}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 font-mono mt-1 tabular-nums">
                      Min Lot {selectedItem.spec.volumeMin} · Step {selectedItem.spec.volumeStep} ·
                      Stops Level {selectedItem.spec.stopsLevel} pts · Spread{' '}
                      {selectedItem.spec.spreadPoints} pts
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleAiReview(selectedItem.spec.symbol)}
                      disabled={aiLoading}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-blue-500" />
                      {aiLoading ? 'Reviewing...' : 'AI Second Opinion'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleExecute(selectedItem.spec.symbol)}
                      disabled={executing || selectedItem.evaluation.signal === 'NONE'}
                      className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md text-white whitespace-nowrap transition-colors ${
                        selectedItem.evaluation.signal === 'BUY'
                          ? 'bg-emerald-600 hover:bg-emerald-500'
                          : selectedItem.evaluation.signal === 'SELL'
                            ? 'bg-red-600 hover:bg-red-500'
                            : 'bg-slate-600 opacity-50 cursor-not-allowed'
                      }`}
                    >
                      <Play className="w-3.5 h-3.5" />
                      {executing
                        ? 'Validating & Routing...'
                        : selectedItem.evaluation.signal === 'NONE'
                          ? 'Entry Not Eligible'
                          : `Execute ${selectedItem.evaluation.signal}`}
                    </button>
                  </div>
                </div>

                {/* Directional Bias vs Threshold Entry Eligibility Strip */}
                {(() => {
                  const ev = selectedItem.evaluation;
                  const bias = ev.directionalBias;
                  const modeLabel = ev.accountMode ?? requestedMode;
                  const reqThreshold =
                    ev.requiredThreshold ??
                    bias?.requiredThreshold ??
                    (modeLabel === 'REAL' ? 6 : 5);
                  const evalDir =
                    ev.signal !== 'NONE'
                      ? ev.signal
                      : (ev.evaluatedDirection ?? bias?.direction ?? 'BUY');
                  const matchScore = ev.matchingScore ?? bias?.score ?? ev.passedCount;
                  const buyScore = ev.buyScore ?? bias?.buyScore ?? 0;
                  const sellScore = ev.sellScore ?? bias?.sellScore ?? 0;
                  const totalRules = ev.totalRules;
                  const cat = selectedItem.diagnostic?.category;
                  const isDataWarn =
                    cat === 'MARKET_DATA_UNAVAILABLE' ||
                    (ev.dataQuality !== undefined &&
                      (!ev.dataQuality.hasValidClosedBar || !ev.dataQuality.warmupComplete));
                  const isBlocked =
                    cat === 'RISK_OR_MARGIN_REJECTION' ||
                    cat === 'DUPLICATE_SIGNAL' ||
                    cat === 'EXECUTION_ERROR';
                  const entryEligible = ev.signal !== 'NONE' && !isDataWarn && !isBlocked;

                  return (
                    <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2 text-xs font-mono">
                      <div className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] flex items-center justify-between gap-2">
                        <span className="text-slate-500">Directional Score:</span>
                        <span
                          className={`font-semibold ${
                            evalDir === 'BUY' ? 'text-emerald-500' : 'text-red-500'
                          }`}
                        >
                          {`${evalDir} ${matchScore}/${totalRules} (BUY ${buyScore} · SELL ${sellScore})`}
                        </span>
                      </div>
                      <div className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] flex items-center justify-between gap-2">
                        <span className="text-slate-500">
                          Entry Eligibility ({modeLabel} &gt;= {reqThreshold}/{totalRules}):
                        </span>
                        <span
                          className={`font-semibold ${
                            isDataWarn
                              ? 'text-red-500'
                              : isBlocked
                                ? 'text-amber-500'
                                : entryEligible
                                  ? 'text-emerald-500'
                                  : 'text-slate-400'
                          }`}
                        >
                          {isDataWarn
                            ? 'DATA WARNING (NO ENTRY)'
                            : isBlocked
                              ? 'BLOCKED'
                              : entryEligible
                                ? `ELIGIBLE (${evalDir} ${matchScore}/${totalRules})`
                                : `BIAS ONLY (${matchScore}/${totalRules} < ${reqThreshold}/${totalRules})`}
                        </span>
                      </div>
                    </div>
                  );
                })()}

                {(selectedItem.diagnostic?.category === 'MARKET_DATA_UNAVAILABLE' ||
                  (selectedItem.evaluation.dataQuality &&
                    (!selectedItem.evaluation.dataQuality.hasValidClosedBar ||
                      !selectedItem.evaluation.dataQuality.warmupComplete))) && (
                  <div className="mt-3 px-3 py-2 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-400 font-mono">
                    Market Data Quality Warning:{' '}
                    {selectedItem.evaluation.dataQuality?.insufficientDataReason ||
                      selectedItem.diagnostic?.detail ||
                      'Candle history or live quote freshness is incomplete; trade execution is disabled.'}
                  </div>
                )}

                {(selectedItem.diagnostic || selectedItem.duplicateStatus?.duplicateBlocked || selectedItem.waitReason) && (
                  <div className="mt-3 px-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] text-xs space-y-1">
                    {selectedItem.diagnostic && (
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
                        <span
                          className={`font-semibold ${
                            selectedItem.diagnostic.category === 'EXECUTED' ||
                            selectedItem.diagnostic.category === 'SIGNAL_READY_AUTO_DISARMED'
                              ? 'text-emerald-500'
                              : selectedItem.diagnostic.category === 'MARKET_DATA_UNAVAILABLE' ||
                                  selectedItem.diagnostic.category === 'EXECUTION_ERROR'
                                ? 'text-red-500'
                                : selectedItem.diagnostic.category === 'RISK_OR_MARGIN_REJECTION' ||
                                    selectedItem.diagnostic.category === 'DUPLICATE_SIGNAL'
                                  ? 'text-amber-500'
                                  : 'text-blue-400'
                          }`}
                        >
                          Execution Diagnostic: {selectedItem.diagnostic.label}
                        </span>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                          <span>
                            Last {selectedItem.evaluation.timeframe} Closed:{' '}
                            {selectedItem.diagnostic.lastClosedBarSec
                              ? `${new Date(selectedItem.diagnostic.lastClosedBarSec * 1000)
                                  .toISOString()
                                  .slice(0, 16)
                                  .replace('T', ' ')} UTC`
                              : selectedItem.evaluation.snapshot.closedBarTime > 0
                                ? `${new Date(
                                    selectedItem.evaluation.snapshot.closedBarTime * 1000
                                  )
                                    .toISOString()
                                    .slice(0, 16)
                                    .replace('T', ' ')} UTC`
                                : 'none'}
                          </span>
                          {selectedItem.diagnostic.nextCandleCloseSec && (
                            <span>
                              Next {selectedItem.evaluation.timeframe} Close:{' '}
                              {new Date(selectedItem.diagnostic.nextCandleCloseSec * 1000)
                                .toISOString()
                                .slice(0, 16)
                                .replace('T', ' ')}{' '}
                              UTC
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="text-slate-600 dark:text-slate-400">
                      {selectedItem.diagnostic?.detail || selectedItem.waitReason}
                    </div>
                    {selectedItem.duplicateStatus && (
                      <div
                        className={`font-mono text-[11px] ${
                          selectedItem.duplicateStatus.duplicateBlocked
                            ? 'text-amber-500'
                            : 'text-slate-500'
                        }`}
                      >
                        Duplicate Guard: {selectedItem.duplicateStatus.reason}
                      </div>
                    )}
                  </div>
                )}

                {actionFeedback && (
                  <div
                    className={`mt-3 px-3 py-2 rounded-md border text-xs ${
                      actionFeedback.ok
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400'
                        : 'border-red-500/40 bg-red-500/10 text-red-400'
                    }`}
                  >
                    {actionFeedback.text}
                  </div>
                )}

                {currentAi && (
                  <div className="mt-3 p-3 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0F17] text-xs space-y-1">
                    <div className="flex items-center justify-between font-mono">
                      <span className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                        <Cpu className="w-3.5 h-3.5 text-blue-500" />
                        Optional External AI Advisory ({currentAi.model || 'Gemini'}) — Cannot
                        Override Risk Controls
                      </span>
                      <span
                        className={
                          currentAi.verdict === 'CONFIRM'
                            ? 'text-emerald-500 font-semibold'
                            : currentAi.verdict === 'VETO'
                              ? 'text-amber-500 font-semibold'
                              : 'text-red-500 font-semibold'
                        }
                      >
                        {currentAi.verdict}
                        {currentAi.confidence !== undefined
                          ? ` (${(currentAi.confidence * 100).toFixed(0)}%)`
                          : ''}
                      </span>
                    </div>
                    <p className="text-slate-600 dark:text-slate-400">{currentAi.rationale}</p>
                  </div>
                )}
              </div>

              {/* Candlestick & Indicator Overlay Chart */}
              <ConfluenceChart
                spec={selectedItem.spec}
                candles={selectedItem.recentCandles}
                evaluation={selectedItem.evaluation}
              />

              {/* Explicit Entry / Invalidation / Exit Plan */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-3">
                  <div className="text-[11px] text-slate-500 mb-1">Entry &amp; Risk Geometry</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {selectedItem.evaluation.signal !== 'NONE' &&
                    selectedItem.evaluation.entryPrice !== null
                      ? `${selectedItem.evaluation.signal} @ ${selectedItem.evaluation.entryPrice.toFixed(selectedItem.spec.digits)}`
                      : 'Setup Not Eligible'}
                  </div>
                  <div className="text-xs text-slate-500 font-mono mt-1 tabular-nums">
                    SL{' '}
                    {selectedItem.evaluation.stopLoss !== null
                      ? selectedItem.evaluation.stopLoss.toFixed(selectedItem.spec.digits)
                      : '—'}{' '}
                    · TP{' '}
                    {selectedItem.evaluation.takeProfit !== null
                      ? selectedItem.evaluation.takeProfit.toFixed(selectedItem.spec.digits)
                      : '—'}
                  </div>
                </div>

                <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-3">
                  <div className="text-[11px] text-slate-500 mb-1">Invalidation Rule</div>
                  <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                    {selectedItem.evaluation.invalidationSummary}
                  </p>
                </div>

                <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] p-3">
                  <div className="text-[11px] text-slate-500 mb-1">Autonomous Exit Plan</div>
                  <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                    {selectedItem.evaluation.exitPlanSummary}
                  </p>
                  <div className="text-[11px] text-slate-500 font-mono mt-1">
                    AI Gate: {aiEnabledInStrategy ? 'Enabled (Advisory)' : 'Off (Pure Deterministic)'}
                  </div>
                </div>
              </div>

              {/* Transparent 9-Rule Confluence Matrix */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] overflow-hidden">
                <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs">
                  <span className="font-semibold">
                    Deterministic Confluence Rules ({selectedItem.evaluation.evaluatedDirection ?? selectedItem.evaluation.directionalBias?.direction ?? 'BUY'}:{' '}
                    {selectedItem.evaluation.matchingScore ?? selectedItem.evaluation.passedCount}/
                    {selectedItem.evaluation.totalRules} Passed · Req &gt;={' '}
                    {selectedItem.evaluation.requiredThreshold ??
                      ((selectedItem.evaluation.accountMode ?? requestedMode) === 'REAL' ? 6 : 5)}
                    /{selectedItem.evaluation.totalRules}{' '}
                    {selectedItem.evaluation.accountMode ?? requestedMode})
                  </span>
                  <span className="font-mono text-slate-500">
                    Closed-Candle Evaluation · {selectedItem.evaluation.timeframe} /{' '}
                    {selectedItem.evaluation.contextTimeframe}
                  </span>
                </div>
                <div className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {selectedItem.evaluation.rules.map((rule) => (
                    <div
                      key={rule.id}
                      className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex items-start gap-2.5 min-w-0">
                        {rule.passed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                        )}
                        <div>
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {rule.label}
                          </div>
                          <div className="text-[11px] text-slate-500">{rule.detail}</div>
                        </div>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <div
                          className={
                            rule.passed
                              ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                              : 'text-slate-600 dark:text-slate-400'
                          }
                        >
                          {rule.actual}
                        </div>
                        <div className="text-[11px] text-slate-500">Req: {rule.required}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-12 text-center text-sm text-slate-500">
              Select a symbol from the Exness Market Scanner to inspect confluence rules.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
