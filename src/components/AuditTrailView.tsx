import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, CheckCircle2, XCircle } from 'lucide-react';
import { AuditTrailEntry } from '../types/trading';

interface AuditTrailViewProps {
  entries: AuditTrailEntry[];
}

const DECISIONS: ('ALL' | AuditTrailEntry['decision'])[] = [
  'ALL',
  'EXECUTED',
  'SIGNAL_READY',
  'WAIT',
  'REJECTED_RISK',
  'REJECTED_STRATEGY',
  'REJECTED_AI_VETO',
  'BLOCKED_MODE_MISMATCH',
  'MT5_DATA_ERROR',
  'EXECUTION_ERROR',
  'EMERGENCY_STOP',
];

export const AuditTrailView: React.FC<AuditTrailViewProps> = ({ entries }) => {
  const [filter, setFilter] = useState<'ALL' | AuditTrailEntry['decision']>('ALL');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    if (filter === 'ALL') return entries;
    return entries.filter((e) => e.decision === filter);
  }, [entries, filter]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] px-4 py-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#0B0F17] rounded-md">
          {DECISIONS.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setFilter(d)}
              className={`px-2.5 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
                filter === d
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                  : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {d.replace(/_/g, ' ')}
            </button>
          ))}
        </div>

        <span className="text-xs font-mono text-slate-500 tabular-nums">
          {filtered.length} Decision Record(s)
        </span>
      </div>

      <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] divide-y divide-slate-100 dark:divide-slate-800/80">
        {filtered.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            No audit records logged yet. Run a scan cycle or execute a setup from the Market
            Scanner to inspect accepted and rejected decision trails.
          </div>
        ) : (
          filtered.map((entry) => {
            const isExpanded = expandedId === entry.id;
            const decisionColor =
              entry.decision === 'EXECUTED'
                ? 'text-emerald-500'
                : entry.decision === 'SIGNAL_READY'
                  ? 'text-blue-500'
                  : entry.decision === 'WAIT'
                    ? 'text-slate-400'
                    : entry.decision === 'EMERGENCY_STOP' ||
                        entry.decision === 'BLOCKED_MODE_MISMATCH' ||
                        entry.decision === 'MT5_DATA_ERROR' ||
                        entry.decision === 'EXECUTION_ERROR'
                      ? 'text-red-500'
                      : 'text-amber-500';

            return (
              <div key={entry.id} className="text-xs">
                <button
                  type="button"
                  onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                  className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/30 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {isExpanded ? (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                    <span className="font-mono text-slate-500 tabular-nums shrink-0">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 shrink-0">
                      {entry.symbol}
                    </span>
                    <span className={`font-mono font-semibold shrink-0 ${decisionColor}`}>
                      {entry.decision}
                    </span>
                    <span className="text-slate-600 dark:text-slate-300 truncate max-w-xl">
                      {entry.summary}
                    </span>
                  </div>

                  <div className="font-mono text-slate-500 tabular-nums shrink-0">
                    {entry.matchingScore !== undefined
                      ? `${entry.evaluatedDirection ?? entry.direction} ${entry.matchingScore}/${entry.totalRules ?? 9} (Req ${entry.requiredThreshold ?? (entry.accountMode === 'REAL' ? 6 : 5)}/${entry.totalRules ?? 9}) · `
                      : ''}
                    {entry.accountMode} · {entry.timeframe}
                    {entry.executionTicket ? ` · #${entry.executionTicket}` : ''}
                  </div>
                </button>

                {isExpanded && (
                  <div className="px-6 pb-4 pt-3 bg-slate-50/70 dark:bg-[#0B0F17] space-y-3 border-t border-slate-100 dark:border-slate-800/80">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      <div>
                        Data Source: <span className="text-slate-900 dark:text-slate-200">{entry.dataSource || 'UNKNOWN'}</span>
                        {entry.marketTimestampMs ? ` · Market ${new Date(entry.marketTimestampMs).toLocaleTimeString()}` : ''}
                      </div>
                      <div>
                        Strategy: <span className="text-slate-900 dark:text-slate-200">{entry.strategyName || entry.timeframe}</span>
                      </div>
                      <div>
                        Confluence Score vs Threshold:{' '}
                        <span className="text-slate-900 dark:text-slate-200 font-semibold">
                          {entry.evaluatedDirection ?? entry.direction}{' '}
                          {entry.matchingScore ?? entry.rules.filter((r) => r.passed).length}/
                          {entry.totalRules ?? (entry.rules.length || 9)} (Required &gt;={' '}
                          {entry.requiredThreshold ?? (entry.accountMode === 'REAL' ? 6 : 5)}/
                          {entry.totalRules ?? (entry.rules.length || 9)} {entry.accountMode})
                        </span>
                        {entry.buyScore !== undefined && entry.sellScore !== undefined
                          ? ` · BUY ${entry.buyScore} / SELL ${entry.sellScore}`
                          : ''}
                      </div>
                      <div>
                        Exact Reason / Block Gate:{' '}
                        <span className="text-slate-900 dark:text-slate-200">{entry.exactReason || entry.summary}</span>
                      </div>
                      {entry.conditionsPassed && entry.conditionsPassed.length > 0 && (
                        <div className="md:col-span-2">
                          Passed Rules ({entry.conditionsPassed.length}):{' '}
                          <span className="text-emerald-500">{entry.conditionsPassed.join(', ')}</span>
                        </div>
                      )}
                      {entry.conditionsFailed && entry.conditionsFailed.length > 0 && (
                        <div className="md:col-span-2">
                          Failed Rules ({entry.conditionsFailed.length}):{' '}
                          <span className="text-amber-500">{entry.conditionsFailed.join('; ')}</span>
                        </div>
                      )}
                      {entry.diagnostic && (
                        <div className="md:col-span-2">
                          Diagnostic Status:{' '}
                          <span className="text-slate-900 dark:text-slate-200 font-semibold">
                            {entry.diagnostic.label}
                          </span>{' '}
                          ({entry.diagnostic.category})
                        </div>
                      )}
                      {entry.duplicateStatus && (
                        <div className="md:col-span-2">
                          Duplicate Signal Guard:{' '}
                          <span className={entry.duplicateStatus.duplicateBlocked ? 'text-amber-500' : 'text-emerald-500'}>
                            {entry.duplicateStatus.reason}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div>
                      <div className="font-semibold text-slate-800 dark:text-slate-200 mb-2">
                        Deterministic Strategy Rules ({entry.matchingScore ?? entry.rules.filter((r) => r.passed).length}/
                        {entry.totalRules ?? entry.rules.length} · Req{' '}
                        {entry.requiredThreshold ?? (entry.accountMode === 'REAL' ? 6 : 5)}/
                        {entry.totalRules ?? (entry.rules.length || 9)})
                      </div>
                      <div className="space-y-1.5">
                        {entry.rules.map((r) => (
                          <div key={r.id} className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
                              {r.passed ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                              ) : (
                                <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
                              )}
                              {r.label}
                            </span>
                            <span className="font-mono text-slate-500 tabular-nums">{r.actual}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="font-semibold text-slate-800 dark:text-slate-200 mb-2">
                        Risk &amp; Account Guardrail Checks ({entry.riskChecks.length})
                      </div>
                      {entry.riskChecks.length === 0 ? (
                        <div className="text-slate-500">
                          Risk sizing skipped because strategy confluence gates were not met.
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {entry.riskChecks.map((c) => (
                            <div key={c.id} className="flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
                                {c.passed ? (
                                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                                ) : (
                                  <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
                                )}
                                {c.label}
                              </span>
                              <span className="font-mono text-slate-500 tabular-nums">
                                {c.actual}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {entry.aiAdvisory && (
                        <div className="mt-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                          <span className="font-semibold text-slate-700 dark:text-slate-300">
                            External AI Verdict ({entry.aiAdvisory.verdict}):{' '}
                          </span>
                          <span className="text-slate-500">{entry.aiAdvisory.rationale}</span>
                        </div>
                      )}
                    </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
