export type AccountMode = 'DEMO' | 'REAL';
export type Timeframe = 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D1';
export type TradeDirection = 'BUY' | 'SELL';
export type MarketCategory = 'FOREX' | 'METALS' | 'CRYPTO' | 'ENERGIES' | 'INDICES';

export interface Candle {
  time: number; // Unix timestamp in seconds (open time of bar)
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume: number;
  spreadPoints?: number;
  isClosed: boolean;
}

export interface ExnessSymbolSpec {
  symbol: string;
  description: string;
  category: MarketCategory;
  digits: number;
  point: number;
  tickSize: number;
  tickValue: number; // Value in account currency per 1 lot per tickSize move
  contractSize: number;
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  stopsLevel: number; // Minimum distance in points from market price for SL/TP
  freezeLevel: number;
  spreadPoints: number;
  bid: number;
  ask: number;
  tickTimestampMs: number;
  tradeMode: 'FULL' | 'CLOSEONLY' | 'DISABLED';
  marginInitial: number; // Margin per 1.00 lot in account currency
  baseCurrency: string;
  quoteCurrency: string;
  bridgeFetchedAtMs?: number;
  tickTimeSec?: number;
}

export interface StrategyConfig {
  executionTimeframe: Timeframe;
  contextTimeframe: Timeframe;
  emaFastPeriod: number;
  emaSlowPeriod: number;
  emaMacroPeriod: number;
  smaConfirmPeriod: number;
  requireEmaSlope: boolean;
  bodyMomentumLookback: number;
  bodyMomentumThreshold: number; // Net bullish vs bearish body ratio (-1..1), e.g., 0.15
  engulfingVolumeLookback: number; // Must strictly exceed each of prior N closed bars (default 5)
  strictBodyEngulfing: boolean;
  pivotSource: 'HOURLY_PRIOR_BAR' | 'DAILY_CLASSIC';
  minPivotRoomR: number;
  adrPeriod: number;
  maxAdrConsumedPct: number;
  requireDailyRangePositionFilter: boolean;
  atrPeriod: number;
  slAtrBufferMultiplier: number;
  targetRiskReward: number;
  enableBreakEven: boolean;
  breakEvenTriggerR: number;
  breakEvenOffsetR: number;
  enableTrailingStop: boolean;
  trailingStartR: number;
  trailingStepR: number;
  enableAiConfirmation: boolean;
  aiConfidenceMin: number;
  demoMinConfluenceScore: number; // Default 5/9 for DEMO testing
  realMinConfluenceScore: number; // Default 6/9 for REAL execution
}

export interface RiskConfig {
  riskPerTradePct: number; // Default 1.0%
  maxConcurrentPositions: number;
  maxTotalOpenRiskPct: number;
  maxExposurePerCurrency: number;
  maxSpreadPoints: number;
  maxSlippagePoints: number;
  maxTickAgeMs: number;
  dailyLossLimitPct: number;
  maxDrawdownPct: number;
  pauseOnConnectionLoss: boolean;
}

export interface PivotLevels {
  pp: number;
  r1: number;
  r2: number;
  r3: number;
  s1: number;
  s2: number;
  s3: number;
  sourceHigh: number;
  sourceLow: number;
  sourceClose: number;
  sourceTime: number;
}

export interface DailyRangeBox {
  dayStart: number;
  open: number;
  high: number;
  low: number;
  mid: number;
  range: number;
  positionPct: number; // 0 = dayLow, 100 = dayHigh
  prevDayHigh: number;
  prevDayLow: number;
  prevDayMid: number;
}

export interface BodyMomentumStats {
  lookback: number;
  bullBodySum: number;
  bearBodySum: number;
  totalBodySum: number;
  bullSharePct: number;
  netRatio: number; // (bull - bear) / total in [-1, 1]
  dominantSide: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

export interface EngulfingDetection {
  type: 'BULLISH_ENGULFING' | 'BEARISH_ENGULFING' | 'NONE';
  candleTime: number;
  candleVolume: number;
  priorFiveVolumes: number[];
  maxPriorFiveVolume: number;
  volumeExceedsAllFive: boolean;
  bodyEngulfed: boolean;
  barHigh: number;
  barLow: number;
  barOpen: number;
  barClose: number;
}

export interface ConfluenceRuleResult {
  id: string;
  label: string;
  category: 'TREND' | 'PATTERN' | 'MOMENTUM' | 'STRUCTURE' | 'RISK';
  passed: boolean;
  required: string;
  actual: string;
  detail: string;
}

export interface IndicatorSnapshot {
  closedBarTime: number;
  closedBarClose: number;
  emaFast: number;
  emaFastPrev: number;
  emaSlow: number;
  emaSlowPrev: number;
  emaMacro: number;
  smaConfirm: number;
  atr: number;
  htfEmaFast: number;
  htfEmaSlow: number;
  htfSmaConfirm: number;
  htfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  hourlyPivots: PivotLevels;
  dailyPivots: PivotLevels;
  dailyRangeBox: DailyRangeBox;
  adr: number;
  adrConsumedPct: number;
  bodyMomentum: BodyMomentumStats;
  engulfing: EngulfingDetection;
}

export interface CandleDataQuality {
  hasValidClosedBar: boolean;
  warmupComplete: boolean;
  closedBarsAvailable: number;
  requiredClosedBars: number;
  insufficientDataReason: string | null;
}

export interface DirectionalBiasSummary {
  direction: TradeDirection;
  score: number;
  buyScore: number;
  sellScore: number;
  totalRules: number;
  requiredThreshold?: number;
  entryEligible: boolean;
  basis: string;
}

export interface SignalEvaluation {
  symbol: string;
  timeframe: Timeframe;
  contextTimeframe: Timeframe;
  accountMode?: AccountMode;
  evaluatedAtMs: number;
  signal: TradeDirection | 'NONE';
  evaluatedDirection?: TradeDirection;
  passedCount: number;
  totalRules: number;
  requiredThreshold?: number;
  buyScore?: number;
  sellScore?: number;
  matchingScore?: number;
  rules: ConfluenceRuleResult[];
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  stopDistancePoints: number | null;
  invalidationSummary: string;
  exitPlanSummary: string;
  snapshot: IndicatorSnapshot;
  dataQuality?: CandleDataQuality;
  directionalBias?: DirectionalBiasSummary;
}

export type NonExecutionCategory =
  | 'EXECUTED'
  | 'SIGNAL_READY_AUTO_DISARMED'
  | 'WAITING_NEW_CANDLE'
  | 'NO_VALID_SETUP'
  | 'MARKET_DATA_UNAVAILABLE'
  | 'RISK_OR_MARGIN_REJECTION'
  | 'DUPLICATE_SIGNAL'
  | 'EXECUTION_ERROR';

export interface NonExecutionDiagnostic {
  category: NonExecutionCategory;
  label: string;
  detail: string;
  lastClosedBarSec?: number | null;
  nextCandleCloseSec?: number | null;
  strategyName?: string;
}

export interface DuplicateSignalStatus {
  duplicateBlocked: boolean;
  sameBarLocked: boolean;
  samePositionOpen: boolean;
  symbol: string;
  direction: TradeDirection | 'NONE';
  timeframe: Timeframe;
  strategySignature: string;
  closedBarTime: number;
  reason: string;
}

export interface RiskEvaluation {
  approved: boolean;
  lotSize: number;
  riskAmountCurrency: number;
  estimatedMargin: number;
  checks: ConfluenceRuleResult[];
  rejectionReason: string | null;
  duplicateStatus: DuplicateSignalStatus;
}

export interface AiAdvisoryResult {
  enabled: boolean;
  verdict: 'CONFIRM' | 'VETO' | 'SKIPPED' | 'ERROR';
  confidence?: number;
  rationale: string;
  model?: string;
  latencyMs?: number;
}

export type DataSourceMode =
  | 'MT5_LOCAL_BRIDGE'
  | 'HISTORICAL_SANDBOX_FEED'
  | 'MT5_UNAVAILABLE'
  | 'MT5_DATA_ERROR';

export interface AuditTrailEntry {
  id: string;
  timestamp: number;
  symbol: string;
  timeframe: Timeframe;
  contextTimeframe?: Timeframe;
  strategyName?: string;
  dataSource?: DataSourceMode;
  marketTimestampMs?: number;
  closedBarTime?: number;
  accountMode: AccountMode;
  direction: TradeDirection | 'NONE';
  evaluatedDirection?: TradeDirection;
  matchingScore?: number;
  buyScore?: number;
  sellScore?: number;
  requiredThreshold?: number;
  totalRules?: number;
  decision:
    | 'EXECUTED'
    | 'SIGNAL_READY'
    | 'WAIT'
    | 'REJECTED_STRATEGY'
    | 'REJECTED_RISK'
    | 'REJECTED_AI_VETO'
    | 'BLOCKED_MODE_MISMATCH'
    | 'EMERGENCY_STOP'
    | 'MT5_DATA_ERROR'
    | 'EXECUTION_ERROR';
  summary: string;
  exactReason?: string;
  diagnostic?: NonExecutionDiagnostic;
  conditionsPassed?: string[];
  conditionsFailed?: string[];
  duplicateStatus?: DuplicateSignalStatus;
  lotSize?: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  rules: ConfluenceRuleResult[];
  riskChecks: ConfluenceRuleResult[];
  aiAdvisory?: AiAdvisoryResult;
  executionTicket?: string;
}

export interface AccountInfo {
  login: number;
  server: string;
  name: string;
  currency: string;
  leverage: number;
  balance: number;
  equity: number;
  margin: number;
  freeMargin: number;
  marginLevel: number;
  tradeMode: AccountMode;
  dailyStartEquity: number;
  highWaterEquity: number;
  realizedPnlToday?: number;
  floatingPnl?: number;
  baselineSource?: string;
  dailyPnl: number;
  dailyPnlPct: number;
  drawdownPct: number;
}

export interface OpenPosition {
  ticket: string;
  symbol: string;
  direction: TradeDirection;
  volume: number;
  openPrice: number;
  currentPrice: number;
  stopLoss: number;
  takeProfit: number;
  initialStopLoss: number;
  openTime: number;
  profit: number;
  swap: number;
  commission: number;
  magic: number;
  comment: string;
  breakEvenApplied: boolean;
  trailingStopActive: boolean;
  currentR: number;
  accountMode: AccountMode;
}

export interface PendingOrder {
  ticket: string;
  symbol: string;
  type: 'BUY_LIMIT' | 'SELL_LIMIT' | 'BUY_STOP' | 'SELL_STOP';
  volume: number;
  priceOpen: number;
  stopLoss: number;
  takeProfit: number;
  setupTime: number;
  comment: string;
  accountMode: AccountMode;
}

export interface ClosedTrade {
  ticket: string;
  symbol: string;
  direction: TradeDirection;
  volume: number;
  openPrice: number;
  closePrice: number;
  stopLoss: number;
  takeProfit: number;
  openTime: number;
  closeTime: number;
  profit: number;
  swap: number;
  commission: number;
  rMultiple: number;
  closeReason: 'TP' | 'SL' | 'TRAILING_SL' | 'BREAK_EVEN_SL' | 'INVALIDATION' | 'MANUAL' | 'EMERGENCY_FLATTEN';
  accountMode: AccountMode;
}

export interface BridgeRequestLog {
  id: string;
  timestampMs: number;
  method: 'GET' | 'POST';
  endpoint: string;
  symbol?: string;
  timeframe?: string;
  attempt: number;
  maxAttempts: number;
  durationMs: number;
  httpStatus: number | null;
  outcome: 'OK' | 'TIMEOUT' | 'HTTP_ERROR' | 'NETWORK_ERROR' | 'CANCELLED';
  error: string | null;
}

export interface BridgeDiagnostics {
  status: 'CONNECTED' | 'DISCONNECTED' | 'AUTH_ERROR' | 'TERMINAL_NOT_FOUND';
  bridgeUrl: string;
  dataSource: DataSourceMode;
  terminalConnected: boolean;
  terminalPath: string | null;
  terminalBuild: number | null;
  lastHeartbeatMs: number | null;
  roundTripMs: number | null;
  mt5TradeAllowed: boolean;
  algoTradingEnabledInMt5: boolean;
  accountLogin?: number | null;
  accountServer?: string | null;
  accountTradeMode?: AccountMode | null;
  lastError: string | null;
  recentLogs?: BridgeRequestLog[];
}

export interface BacktestConfig {
  symbol: string;
  timeframe: Timeframe;
  barsCount: number;
  initialBalance: number;
  spreadPoints: number;
  slippagePoints: number;
  commissionPerLot: number;
  useCustomCsv: boolean;
}

export interface BacktestTrade {
  id: number;
  direction: TradeDirection;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  takeProfit: number;
  lotSize: number;
  pnlCurrency: number;
  pnlPct: number;
  rMultiple: number;
  exitReason: 'TP' | 'SL' | 'TRAILING_SL' | 'BREAK_EVEN_SL' | 'INVALIDATION' | 'END_OF_DATA';
  balanceAfter: number;
}

export interface BacktestResult {
  symbol: string;
  timeframe: Timeframe;
  dataSourceLabel: string;
  barsEvaluated: number;
  startTime: number;
  endTime: number;
  initialBalance: number;
  finalBalance: number;
  netProfitCurrency: number;
  netReturnPct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  expectancyCurrency: number;
  averageR: number;
  maxDrawdownPct: number;
  sharpeProxy: number;
  equityCurve: { time: number; equity: number; drawdownPct: number }[];
  trades: BacktestTrade[];
  disclaimer: string;
}

export type EngineLifecyclePhase =
  | 'ENGINE_RUNNING'
  | 'CONTINUOUS_SCANNER_ACTIVE'
  | 'EVALUATING_MARKETS'
  | 'TRADE_EXECUTED'
  | 'POSITION_BEING_MANAGED'
  | 'POSITION_CLOSED'
  | 'RESUMING_MARKET_SCAN'
  | 'BLOCKED'
  | 'STOPPED';

export interface EngineLifecycleStatus {
  engineRunning: boolean;
  continuousScannerActive: boolean;
  phase: EngineLifecyclePhase;
  statusLabel: string;
  blockedReason: string | null;
  activeOpenPositions: number;
  scannerTickCount: number;
  lastScanStartedAtMs: number | null;
  lastScanCompletedAtMs: number | null;
  lastTradeExecutedAtMs: number | null;
  lastPositionClosedAtMs: number | null;
  lastLifecycleMessage: string;
  lastClosedTradeSummary: string | null;
}

