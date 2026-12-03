import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  BarChart3,
  ClipboardList,
  Layers,
  Menu,
  Moon,
  Play,
  Power,
  Radar,
  Shield,
  Sliders,
  Square,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import {
  AccountInfo,
  AccountMode,
  AiAdvisoryResult,
  AuditTrailEntry,
  BridgeDiagnostics,
  ClosedTrade,
  EngineLifecycleStatus,
  OpenPosition,
  PendingOrder,
  RiskConfig,
  StrategyConfig,
} from './types/trading';
import { MarketScannerView, ScannedMarketItem } from './components/MarketScannerView';
import { PositionsView } from './components/PositionsView';
import { AuditTrailView } from './components/AuditTrailView';
import { BacktestView } from './components/BacktestView';
import { StrategySettingsView } from './components/StrategySettingsView';
import { RiskSettingsView } from './components/RiskSettingsView';
import { BridgeDiagnosticsView } from './components/BridgeDiagnosticsView';
import { RealModeModal } from './components/RealModeModal';

type NavTab =
  | 'SCANNER'
  | 'POSITIONS'
  | 'AUDIT'
  | 'BACKTEST'
  | 'STRATEGY'
  | 'RISK'
  | 'BRIDGE';

interface WorkspacePayload {
  requestedMode: AccountMode;
  realModeConfirmed: boolean;
  autoTradeArmed: boolean;
  emergencyStopped: boolean;
  strategy: StrategyConfig;
  risk: RiskConfig;
  account: AccountInfo;
  bridge: BridgeDiagnostics;
  openPositions: OpenPosition[];
  pendingOrders: PendingOrder[];
  closedTrades: ClosedTrade[];
  auditTrail: AuditTrailEntry[];
  continuousScannerActive?: boolean;
  engineRunning?: boolean;
  engineStatus?: EngineLifecycleStatus;
  scannerTickCount?: number;
}

const NAV_ITEMS: { id: NavTab; label: string; icon: React.FC<{ className?: string }> }[] = [
  { id: 'SCANNER', label: 'Market Scanner', icon: Radar },
  { id: 'POSITIONS', label: 'Positions & Orders', icon: Layers },
  { id: 'AUDIT', label: 'Decision Audit Trail', icon: ClipboardList },
  { id: 'BACKTEST', label: 'Backtesting', icon: BarChart3 },
  { id: 'STRATEGY', label: 'Strategy Settings', icon: Sliders },
  { id: 'RISK', label: 'Risk & Safeguards', icon: Shield },
  { id: 'BRIDGE', label: 'Bridge & Installer', icon: Terminal },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('SCANNER');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [darkMode, setDarkMode] = useState(true);

  const [workspace, setWorkspace] = useState<WorkspacePayload | null>(null);
  const [markets, setMarkets] = useState<ScannedMarketItem[]>([]);
  const [dataSource, setDataSource] = useState<string>('MT5_UNAVAILABLE');
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [realModalOpen, setRealModalOpen] = useState(false);
  const [emergencyModalOpen, setEmergencyModalOpen] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanLoadingRef = useRef(false);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [darkMode]);

  const fetchWorkspace = useCallback(async () => {
    try {
      const res = await fetch('/api/workspace');
      if (!res.ok) return;
      const data = (await res.json()) as WorkspacePayload;
      setWorkspace(data);
    } catch {
      // Handled gracefully via diagnostics view
    }
  }, []);

  const fetchMarketScan = useCallback(async (force = false, silent = false) => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort('SUPERSEDED');
    }
    const controller = new AbortController();
    scanAbortRef.current = controller;
    scanLoadingRef.current = true;
    if (!silent) {
      setScanLoading(true);
    }
    try {
      const url = force ? '/api/market/scan?force=1' : '/api/market/scan';
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        setScanError(`Market scan HTTP ${res.status}`);
        return;
      }
      const data = await res.json();
      if (controller.signal.aborted) return;
      setMarkets(data.markets || []);
      setDataSource(data.dataSource || 'MT5_UNAVAILABLE');
      setScanError(data.dataError || null);
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      setScanError(err instanceof Error ? err.message : 'Market scan request failed');
    } finally {
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null;
        scanLoadingRef.current = false;
        if (!silent) {
          setScanLoading(false);
        }
      }
    }
  }, []);

  useEffect(() => {
    void fetchWorkspace();
    void fetchMarketScan(false, false);
    const timer = setInterval(() => {
      if (!scanLoadingRef.current) {
        void fetchWorkspace();
        void fetchMarketScan(false, true);
      }
    }, 5000);
    return () => {
      clearInterval(timer);
      scanAbortRef.current?.abort('UNMOUNT');
    };
  }, [fetchWorkspace, fetchMarketScan]);

  const handleEnableOfflineSandbox = async (enabled: boolean) => {
    setBannerError(null);
    const res = await fetch('/api/settings/sandbox-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBannerError(data.error || 'Unable to change offline sandbox mode.');
      return;
    }
    await Promise.all([fetchWorkspace(), fetchMarketScan()]);
  };

  const handleRunScanCycle = async () => {
    setBannerError(null);
    setScanLoading(true);
    try {
      await fetch('/api/scanner/run-cycle', { method: 'POST' });
      await Promise.all([fetchWorkspace(), fetchMarketScan(true, false)]);
    } finally {
      setScanLoading(false);
    }
  };

  const handleExecuteSymbol = async (symbol: string) => {
    setBannerError(null);
    const res = await fetch('/api/trade/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });
    const data = await res.json();
    await fetchWorkspace();
    return {
      executed: Boolean(data.executed),
      message: data.audit?.summary || data.error || 'Execution evaluated.',
    };
  };

  const handleRequestAiReview = async (symbol: string): Promise<AiAdvisoryResult> => {
    const res = await fetch('/api/ai/confirm-setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'AI advisory request failed');
    }
    return data.advisory as AiAdvisoryResult;
  };

  const handleClosePosition = async (ticket: string) => {
    const res = await fetch(`/api/positions/${encodeURIComponent(ticket)}/close`, {
      method: 'POST',
    });
    if (!res.ok) {
      const d = await res.json();
      setBannerError(d.error || 'Unable to close position.');
    }
    await fetchWorkspace();
  };

  const handleToggleAutoTrade = async () => {
    if (!workspace) return;
    setBannerError(null);
    const res = await fetch('/api/settings/auto-trade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: !workspace.autoTradeArmed }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBannerError(data.error || 'Cannot toggle Auto-Trade.');
      return;
    }
    await fetchWorkspace();
  };

  const handleStartEngine = async () => {
    setBannerError(null);
    const res = await fetch('/api/engine/start', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      setBannerError(data.error || 'Cannot start continuous autonomous engine.');
      return;
    }
    await Promise.all([fetchWorkspace(), fetchMarketScan(false, true)]);
  };

  const handleStopEngine = async () => {
    setBannerError(null);
    const res = await fetch('/api/engine/stop', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      setBannerError(data.error || 'Cannot stop continuous autonomous engine.');
      return;
    }
    await fetchWorkspace();
  };

  const handleSwitchToDemo = async () => {
    setBannerError(null);
    await fetch('/api/account/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'DEMO' }),
    });
    await fetchWorkspace();
  };

  const handleConfirmReal = async (confirmPhrase: string, acknowledged: boolean) => {
    const res = await fetch('/api/account/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'REAL', confirmPhrase, acknowledged }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'REAL mode verification failed.');
    }
    await fetchWorkspace();
  };

  const handleEmergencyStop = async (flattenPositions: boolean) => {
    await fetch('/api/emergency-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flattenPositions }),
    });
    setEmergencyModalOpen(false);
    await fetchWorkspace();
  };

  const handleResetEmergency = async () => {
    await fetch('/api/emergency-stop/reset', { method: 'POST' });
    await fetchWorkspace();
  };

  const handleSaveStrategy = async (updated: StrategyConfig) => {
    const res = await fetch('/api/settings/strategy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated),
    });
    if (!res.ok) throw new Error('Failed to update strategy.');
    await Promise.all([fetchWorkspace(), fetchMarketScan(true, false)]);
  };

  const handleSaveRisk = async (updated: RiskConfig) => {
    const res = await fetch('/api/settings/risk', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated),
    });
    if (!res.ok) throw new Error('Failed to update risk rules.');
    await fetchWorkspace();
  };

  const handleUpdateBridgeUrl = async (bridgeUrl: string) => {
    await fetch('/api/settings/bridge', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl }),
    });
    await Promise.all([fetchWorkspace(), fetchMarketScan()]);
  };

  const activeNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label || 'Workstation';

  if (!workspace) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B0F17] text-slate-600 dark:text-slate-400 text-sm">
        Initializing Exness Confluence Terminal...
      </div>
    );
  }

  const { account, bridge, strategy, risk } = workspace;

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-60 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0E131D]">
        <div className="h-14 px-5 flex items-center border-b border-slate-200 dark:border-slate-800">
          <span className="font-display font-bold text-sm tracking-tight whitespace-nowrap">
            Exness Confluence
          </span>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Account Mode Manual Switcher */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-500">Account Mode</span>
            <span
              className={`font-mono font-semibold ${
                workspace.requestedMode === 'REAL' ? 'text-amber-500' : 'text-emerald-500'
              }`}
            >
              {workspace.requestedMode}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-md bg-slate-100 dark:bg-[#0B0F17]">
            <button
              type="button"
              onClick={handleSwitchToDemo}
              className={`py-1.5 text-xs font-medium rounded transition-colors ${
                workspace.requestedMode === 'DEMO'
                  ? 'bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 shadow-xs'
                  : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              DEMO
            </button>
            <button
              type="button"
              onClick={() => setRealModalOpen(true)}
              className={`py-1.5 text-xs font-medium rounded transition-colors ${
                workspace.requestedMode === 'REAL'
                  ? 'bg-amber-600 text-white'
                  : 'text-slate-500 hover:text-amber-500'
              }`}
            >
              REAL
            </button>
          </div>
          <div className="text-[11px] font-mono text-slate-500 truncate">
            #{account.login} · {account.currency} {account.balance.toFixed(2)}
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-64 max-w-[80vw] bg-white dark:bg-[#0E131D] border-r border-slate-200 dark:border-slate-800 flex flex-col">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
              <span className="font-display font-bold text-sm">Exness Confluence</span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="p-1.5 text-slate-500"
                aria-label="Close navigation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-md ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200 dark:border-slate-800 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleSwitchToDemo}
                className="py-2 text-xs font-medium rounded border border-slate-300 dark:border-slate-700"
              >
                DEMO
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileNavOpen(false);
                  setRealModalOpen(true);
                }}
                className="py-2 text-xs font-medium rounded bg-amber-600 text-white"
              >
                REAL
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar (3-zone contract: Breadcrumb — Actions) */}
        <header className="h-14 px-4 sm:px-6 flex items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0E131D]">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-1.5 rounded-md border border-slate-200 dark:border-slate-800"
              aria-label="Open menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="text-sm font-medium truncate">
              <span className="text-slate-500">Workstation</span>
              <span className="mx-2 text-slate-400">/</span>
              <span className="font-semibold">{activeNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleRunScanCycle}
              disabled={scanLoading}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Activity className={`w-3.5 h-3.5 ${scanLoading ? 'animate-spin' : ''}`} />
              Run Scan Cycle
            </button>

            {workspace.emergencyStopped ? (
              <button
                type="button"
                onClick={handleResetEmergency}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-md bg-amber-600 text-white hover:bg-amber-500 whitespace-nowrap shrink-0"
              >
                <Power className="w-3.5 h-3.5" />
                Reset Halt
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setEmergencyModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-md bg-red-600 text-white hover:bg-red-500 whitespace-nowrap shrink-0"
              >
                <AlertOctagon className="w-3.5 h-3.5" />
                Emergency Stop
              </button>
            )}

            <button
              type="button"
              onClick={() => setDarkMode((v) => !v)}
              className="p-2 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Toggle color theme"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>
          </div>
        </header>

        {/* Workspace Telemetry & Execution Control Strip */}
        <div className="px-4 sm:px-6 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-100/60 dark:bg-[#0B0F17] flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
            <span
              className={`font-semibold ${
                workspace.requestedMode === 'REAL' ? 'text-amber-500' : 'text-emerald-500'
              }`}
            >
              {workspace.requestedMode === 'REAL' ? 'REAL EXECUTION' : 'DEMO ACCOUNT'}
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span>
              Equity{' '}
              <strong className="text-slate-900 dark:text-slate-100">
                {account.currency} {account.equity.toFixed(2)}
              </strong>
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span>
              Free Margin {account.currency} {account.freeMargin.toFixed(2)}
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span className={account.dailyPnlPct >= 0 ? 'text-emerald-500' : 'text-red-500'}>
              Daily {account.dailyPnlPct >= 0 ? '+' : ''}
              {account.dailyPnlPct.toFixed(2)}%
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span>DD {account.drawdownPct.toFixed(2)}%</span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span>Risk/Trade {risk.riskPerTradePct.toFixed(1)}%</span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs font-mono text-slate-500">
              {bridge.status === 'CONNECTED'
                ? 'MT5 Local Bridge Connected'
                : dataSource === 'HISTORICAL_SANDBOX_FEED'
                  ? 'MT5 Offline · Sandbox Demo (Opt-In)'
                  : 'MT5 Offline · Live Data Unavailable'}
            </span>
            {workspace.engineRunning ?? workspace.continuousScannerActive ? (
              <button
                type="button"
                onClick={handleStopEngine}
                disabled={workspace.emergencyStopped}
                className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 whitespace-nowrap disabled:opacity-40"
              >
                <Square className="w-3 h-3" />
                Stop Engine
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartEngine}
                disabled={workspace.emergencyStopped}
                className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded bg-blue-600 text-white hover:bg-blue-500 whitespace-nowrap disabled:opacity-40"
              >
                <Play className="w-3 h-3" />
                Start Engine
              </button>
            )}
            <button
              type="button"
              onClick={handleToggleAutoTrade}
              disabled={workspace.emergencyStopped}
              className={`px-3 py-1 text-xs font-semibold rounded transition-colors whitespace-nowrap ${
                workspace.autoTradeArmed
                  ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                  : 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
              } disabled:opacity-40`}
            >
              {workspace.autoTradeArmed ? 'Auto-Trade: ARMED' : 'Auto-Trade: DISARMED'}
            </button>
          </div>
        </div>

        {/* Continuous Autonomous Engine Lifecycle Bar */}
        {workspace.engineStatus && (
          <div className="px-4 sm:px-6 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-[#0D121B] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span
                className={`font-semibold whitespace-nowrap ${
                  workspace.engineStatus.phase === 'BLOCKED'
                    ? 'text-amber-500'
                    : workspace.engineStatus.phase === 'STOPPED'
                      ? 'text-slate-500'
                      : workspace.engineStatus.phase === 'TRADE_EXECUTED' ||
                          workspace.engineStatus.phase === 'POSITION_BEING_MANAGED'
                        ? 'text-blue-500'
                        : 'text-emerald-500'
                }`}
              >
                {workspace.engineStatus.statusLabel}
              </span>
              <span className="text-slate-400" aria-hidden="true">
                ·
              </span>
              <span className="text-slate-600 dark:text-slate-400 truncate">
                {workspace.engineStatus.lastLifecycleMessage}
              </span>
            </div>
            <div className="flex items-center gap-3 text-slate-500 shrink-0 tabular-nums">
              {workspace.engineStatus.lastClosedTradeSummary && (
                <span className="hidden md:inline text-slate-500 dark:text-slate-400 truncate max-w-[420px]">
                  Last Close: {workspace.engineStatus.lastClosedTradeSummary}
                </span>
              )}
              <span>Scans #{workspace.engineStatus.scannerTickCount}</span>
              <span>Open {workspace.engineStatus.activeOpenPositions}</span>
            </div>
          </div>
        )}

        {/* Warning / Error Banners */}
        {workspace.emergencyStopped && (
          <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-lg border border-red-500/40 bg-red-500/10 text-xs text-red-400 flex items-center justify-between gap-3">
            <span>
              EMERGENCY STOP ENGAGED: All autonomous entries are halted and Auto-Trade is disarmed.
            </span>
            <button
              type="button"
              onClick={handleResetEmergency}
              className="px-3 py-1 rounded bg-red-600 text-white font-medium whitespace-nowrap"
            >
              Reset Halt
            </button>
          </div>
        )}

        {bannerError && (
          <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-400 flex items-center justify-between gap-3">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-amber-300 underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Active View Viewport */}
        <main className="flex-1 p-4 sm:p-6 max-w-[1600px] w-full mx-auto">
          {activeTab === 'SCANNER' && (
            <MarketScannerView
              markets={markets}
              loading={scanLoading}
              dataSource={dataSource}
              dataError={scanError}
              requestedMode={workspace.requestedMode}
              aiEnabledInStrategy={strategy.enableAiConfirmation}
              onRefreshScan={(force) => fetchMarketScan(Boolean(force), false)}
              onEnableOfflineSandbox={handleEnableOfflineSandbox}
              onExecuteSymbol={handleExecuteSymbol}
              onRequestAiReview={handleRequestAiReview}
            />
          )}

          {activeTab === 'POSITIONS' && (
            <PositionsView
              openPositions={workspace.openPositions}
              pendingOrders={workspace.pendingOrders}
              closedTrades={workspace.closedTrades}
              currency={account.currency}
              onClosePosition={handleClosePosition}
            />
          )}

          {activeTab === 'AUDIT' && <AuditTrailView entries={workspace.auditTrail} />}

          {activeTab === 'BACKTEST' && (
            <BacktestView
              symbols={markets.map((m) => m.spec)}
              defaultTimeframe={strategy.executionTimeframe}
            />
          )}

          {activeTab === 'STRATEGY' && (
            <StrategySettingsView
              strategy={strategy}
              requestedMode={workspace.requestedMode}
              onSave={handleSaveStrategy}
            />
          )}

          {activeTab === 'RISK' && (
            <RiskSettingsView risk={risk} onSave={handleSaveRisk} />
          )}

          {activeTab === 'BRIDGE' && (
            <BridgeDiagnosticsView
              bridge={bridge}
              account={account}
              onUpdateBridgeUrl={handleUpdateBridgeUrl}
              onRefreshWorkspace={async () => {
                await Promise.all([fetchWorkspace(), fetchMarketScan()]);
              }}
            />
          )}
        </main>
      </div>

      {/* Deliberate REAL Account Confirmation Modal */}
      <RealModeModal
        open={realModalOpen}
        onClose={() => setRealModalOpen(false)}
        account={account}
        bridge={bridge}
        onConfirmReal={handleConfirmReal}
      />

      {/* Emergency Stop Action Modal */}
      {emergencyModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-lg border border-red-500/40 bg-white dark:bg-[#111827] p-6 space-y-4">
            <div className="flex items-center gap-2.5 text-red-500">
              <AlertOctagon className="w-5 h-5" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Engage Emergency Stop
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Engaging Emergency Stop immediately disarms Auto-Trading and blocks all new orders.
              Choose whether to keep existing positions with their stop losses or flatten all
              open positions immediately.
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => handleEmergencyStop(false)}
                className="w-full py-2.5 px-4 text-xs font-semibold rounded-md bg-amber-600 text-white hover:bg-amber-500"
              >
                Halt New Orders Only (Keep Open Positions)
              </button>
              <button
                type="button"
                onClick={() => handleEmergencyStop(true)}
                className="w-full py-2.5 px-4 text-xs font-semibold rounded-md bg-red-600 text-white hover:bg-red-500"
              >
                Halt &amp; Flatten All Open Positions ({workspace.openPositions.length})
              </button>
              <button
                type="button"
                onClick={() => setEmergencyModalOpen(false)}
                className="w-full py-2 px-4 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
