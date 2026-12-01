import React, { useState } from 'react';
import { XCircle } from 'lucide-react';
import { ClosedTrade, OpenPosition, PendingOrder } from '../types/trading';

interface PositionsViewProps {
  openPositions: OpenPosition[];
  pendingOrders: PendingOrder[];
  closedTrades: ClosedTrade[];
  currency: string;
  onClosePosition: (ticket: string) => Promise<void>;
}

export const PositionsView: React.FC<PositionsViewProps> = ({
  openPositions,
  pendingOrders,
  closedTrades,
  currency,
  onClosePosition,
}) => {
  const [tab, setTab] = useState<'OPEN' | 'PENDING' | 'HISTORY'>('OPEN');
  const [closingTicket, setClosingTicket] = useState<string | null>(null);

  const handleClose = async (ticket: string) => {
    setClosingTicket(ticket);
    try {
      await onClosePosition(ticket);
    } finally {
      setClosingTicket(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] px-4 py-3">
        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#0B0F17] rounded-md">
          <button
            type="button"
            onClick={() => setTab('OPEN')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
              tab === 'OPEN'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Open Positions ({openPositions.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('PENDING')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
              tab === 'PENDING'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Pending Orders ({pendingOrders.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('HISTORY')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
              tab === 'HISTORY'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Trade History ({closedTrades.length})
          </button>
        </div>

        <div className="text-xs font-mono text-slate-500 tabular-nums">
          Floating PnL:{' '}
          <span
            className={
              openPositions.reduce((s, p) => s + p.profit, 0) >= 0
                ? 'text-emerald-500 font-semibold'
                : 'text-red-500 font-semibold'
            }
          >
            {currency} {openPositions.reduce((s, p) => s + p.profit, 0).toFixed(2)}
          </span>
        </div>
      </div>

      <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#111827] overflow-x-auto">
        {tab === 'OPEN' && (
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-50 dark:bg-[#0E1420] border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Ticket / Mode</th>
                <th className="text-left font-medium px-3 py-2.5">Symbol</th>
                <th className="text-left font-medium px-3 py-2.5">Side</th>
                <th className="text-right font-medium px-3 py-2.5">Lots</th>
                <th className="text-right font-medium px-3 py-2.5">Entry</th>
                <th className="text-right font-medium px-3 py-2.5">Market</th>
                <th className="text-right font-medium px-3 py-2.5">SL / TP</th>
                <th className="text-left font-medium px-3 py-2.5">Protection</th>
                <th className="text-right font-medium px-3 py-2.5">R-Mult</th>
                <th className="text-right font-medium px-3 py-2.5">PnL ({currency})</th>
                <th className="text-right font-medium px-4 py-2.5">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {openPositions.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-10 text-center text-slate-500">
                    No open positions. Validated signals appear in Market Scanner or execute when
                    Auto-Trade is armed.
                  </td>
                </tr>
              ) : (
                openPositions.map((p) => (
                  <tr key={p.ticket} className="h-11 hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-2 font-mono">
                      <div>#{p.ticket}</div>
                      <div className="text-[11px] text-slate-500">{p.accountMode}</div>
                    </td>
                    <td className="px-3 py-2 font-mono font-semibold">{p.symbol}</td>
                    <td
                      className={`px-3 py-2 font-mono font-semibold ${
                        p.direction === 'BUY' ? 'text-emerald-500' : 'text-red-500'
                      }`}
                    >
                      {p.direction}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {p.volume.toFixed(2)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{p.openPrice}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {p.currentPrice}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-[11px]">
                      <div>SL {p.stopLoss}</div>
                      <div className="text-slate-500">TP {p.takeProfit}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] font-mono text-slate-500">
                      {p.trailingStopActive
                        ? 'Trailing Active'
                        : p.breakEvenApplied
                          ? 'Break-Even Armed'
                          : 'Initial SL'}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {p.currentR >= 0 ? '+' : ''}
                      {p.currentR.toFixed(2)}R
                    </td>
                    <td
                      className={`px-3 py-2 text-right font-mono font-semibold tabular-nums ${
                        p.profit >= 0 ? 'text-emerald-500' : 'text-red-500'
                      }`}
                    >
                      {p.profit >= 0 ? '+' : ''}
                      {p.profit.toFixed(2)}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => handleClose(p.ticket)}
                        disabled={closingTicket === p.ticket}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-slate-300 dark:border-slate-700 hover:bg-red-500/10 hover:text-red-500 hover:border-red-500/40 whitespace-nowrap"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        {closingTicket === p.ticket ? 'Closing...' : 'Close'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === 'PENDING' && (
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-50 dark:bg-[#0E1420] border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Ticket</th>
                <th className="text-left font-medium px-3 py-2.5">Symbol</th>
                <th className="text-left font-medium px-3 py-2.5">Order Type</th>
                <th className="text-right font-medium px-3 py-2.5">Lots</th>
                <th className="text-right font-medium px-3 py-2.5">Price</th>
                <th className="text-right font-medium px-3 py-2.5">SL / TP</th>
                <th className="text-right font-medium px-4 py-2.5">Mode</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {pendingOrders.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                    No active pending orders on MT5.
                  </td>
                </tr>
              ) : (
                pendingOrders.map((o) => (
                  <tr key={o.ticket} className="h-10">
                    <td className="px-4 py-2 font-mono">#{o.ticket}</td>
                    <td className="px-3 py-2 font-mono font-semibold">{o.symbol}</td>
                    <td className="px-3 py-2 font-mono">{o.type}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {o.volume.toFixed(2)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{o.priceOpen}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {o.stopLoss} / {o.takeProfit}
                    </td>
                    <td className="px-4 py-2 text-right font-mono">{o.accountMode}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === 'HISTORY' && (
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-50 dark:bg-[#0E1420] border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Ticket</th>
                <th className="text-left font-medium px-3 py-2.5">Symbol</th>
                <th className="text-left font-medium px-3 py-2.5">Side</th>
                <th className="text-right font-medium px-3 py-2.5">Lots</th>
                <th className="text-right font-medium px-3 py-2.5">Open / Close</th>
                <th className="text-left font-medium px-3 py-2.5">Exit Reason</th>
                <th className="text-right font-medium px-3 py-2.5">R-Mult</th>
                <th className="text-right font-medium px-4 py-2.5">Net PnL ({currency})</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {closedTrades.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-slate-500">
                    No closed trades recorded in this session yet.
                  </td>
                </tr>
              ) : (
                closedTrades.map((t) => (
                  <tr key={`${t.ticket}_${t.closeTime}`} className="h-10">
                    <td className="px-4 py-2 font-mono">
                      <div>#{t.ticket}</div>
                      <div className="text-[11px] text-slate-500">{t.accountMode}</div>
                    </td>
                    <td className="px-3 py-2 font-mono font-semibold">{t.symbol}</td>
                    <td
                      className={`px-3 py-2 font-mono font-semibold ${
                        t.direction === 'BUY' ? 'text-emerald-500' : 'text-red-500'
                      }`}
                    >
                      {t.direction}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {t.volume.toFixed(2)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {t.openPrice} → {t.closePrice}
                    </td>
                    <td className="px-3 py-2 font-mono text-slate-500">{t.closeReason}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {t.rMultiple >= 0 ? '+' : ''}
                      {t.rMultiple.toFixed(2)}R
                    </td>
                    <td
                      className={`px-4 py-2 text-right font-mono font-semibold tabular-nums ${
                        t.profit >= 0 ? 'text-emerald-500' : 'text-red-500'
                      }`}
                    >
                      {t.profit >= 0 ? '+' : ''}
                      {t.profit.toFixed(2)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
