import React, { useMemo } from 'react';
import { Candle, ExnessSymbolSpec, SignalEvaluation } from '../types/trading';
import { computeEMA, computeSMA } from '../engine/indicators';

interface ConfluenceChartProps {
  spec: ExnessSymbolSpec;
  candles: Candle[];
  evaluation: SignalEvaluation;
}

export const ConfluenceChart: React.FC<ConfluenceChartProps> = ({
  spec,
  candles,
  evaluation,
}) => {
  const width = 820;
  const height = 340;
  const padLeft = 14;
  const padRight = 72;
  const padTop = 16;
  const priceHeight = 230;
  const volTop = 264;
  const volHeight = 52;

  const chartData = useMemo(() => {
    const visible = candles.slice(-64);
    if (visible.length === 0) return null;

    const allCloses = candles.map((c) => c.close);
    const emaFastAll = computeEMA(allCloses, 21);
    const emaSlowAll = computeEMA(allCloses, 50);
    const smaAll = computeSMA(allCloses, 100);

    const offset = candles.length - visible.length;
    const emaFastVis = emaFastAll.slice(offset);
    const emaSlowVis = emaSlowAll.slice(offset);
    const smaVis = smaAll.slice(offset);

    let minP = Infinity;
    let maxP = -Infinity;
    let maxVol = 1;

    for (const c of visible) {
      if (c.low < minP) minP = c.low;
      if (c.high > maxP) maxP = c.high;
      if (c.tickVolume > maxVol) maxVol = c.tickVolume;
    }

    if (evaluation.stopLoss !== null) {
      minP = Math.min(minP, evaluation.stopLoss);
      maxP = Math.max(maxP, evaluation.stopLoss);
    }
    if (evaluation.takeProfit !== null) {
      minP = Math.min(minP, evaluation.takeProfit);
      maxP = Math.max(maxP, evaluation.takeProfit);
    }

    const { dailyRangeBox, hourlyPivots } = evaluation.snapshot;
    if (dailyRangeBox.high > 0 && dailyRangeBox.low > 0) {
      minP = Math.min(minP, dailyRangeBox.low);
      maxP = Math.max(maxP, dailyRangeBox.high);
    }

    const padRange = (maxP - minP) * 0.08 || spec.point * 20;
    minP -= padRange;
    maxP += padRange;

    const plotW = width - padLeft - padRight;
    const stepX = plotW / Math.max(1, visible.length);
    const candleW = Math.max(3, Math.min(9, stepX * 0.62));

    const yForPrice = (p: number) =>
      padTop + ((maxP - p) / Math.max(1e-9, maxP - minP)) * priceHeight;

    const buildLine = (arr: number[]) => {
      const pts: string[] = [];
      arr.forEach((v, i) => {
        if (Number.isFinite(v) && v >= minP - padRange && v <= maxP + padRange) {
          const x = padLeft + i * stepX + stepX / 2;
          pts.push(`${pts.length === 0 ? 'M' : 'L'}${x.toFixed(1)},${yForPrice(v).toFixed(1)}`);
        }
      });
      return pts.join(' ');
    };

    return {
      visible,
      minP,
      maxP,
      maxVol,
      stepX,
      candleW,
      yForPrice,
      emaFastPath: buildLine(emaFastVis),
      emaSlowPath: buildLine(emaSlowVis),
      smaPath: buildLine(smaVis),
      hourlyPivots,
      dailyRangeBox,
    };
  }, [candles, evaluation, spec.point]);

  if (!chartData) {
    return (
      <div className="h-[340px] flex items-center justify-center border border-slate-200 dark:border-slate-800 rounded-lg text-sm text-slate-500">
        No candle history loaded for {spec.symbol}.
      </div>
    );
  }

  const {
    visible,
    minP,
    maxP,
    maxVol,
    stepX,
    candleW,
    yForPrice,
    emaFastPath,
    emaSlowPath,
    smaPath,
    hourlyPivots,
    dailyRangeBox,
  } = chartData;

  const gridPrices = [0, 0.25, 0.5, 0.75, 1].map((t) => minP + (maxP - minP) * t);
  const boxTopY = yForPrice(dailyRangeBox.high);
  const boxBotY = yForPrice(dailyRangeBox.low);
  const engulfTime = evaluation.snapshot.engulfing.candleTime;

  return (
    <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-[#0F1521] p-3">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-2 text-xs text-slate-600 dark:text-slate-400">
        <div className="flex items-center gap-3 font-mono">
          <span className="font-semibold text-slate-900 dark:text-slate-100">
            {spec.symbol} · {evaluation.timeframe}
          </span>
          <span className="text-blue-500">EMA Fast</span>
          <span className="text-amber-500">EMA Slow</span>
          <span className="text-purple-400">SMA Confirm</span>
          <span className="text-slate-500">Daily Box &amp; Hourly Pivots</span>
        </div>
        <div className="font-mono text-slate-500 tabular-nums">
          ADR {evaluation.snapshot.adrConsumedPct.toFixed(1)}% · Box{' '}
          {dailyRangeBox.positionPct.toFixed(0)}%
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto block select-none"
        role="img"
        aria-label={`${spec.symbol} technical confluence chart`}
      >
        {/* Daily Range Box Shaded Band */}
        {Number.isFinite(boxTopY) && Number.isFinite(boxBotY) && (
          <rect
            x={padLeft}
            y={Math.max(padTop, boxTopY)}
            width={width - padLeft - padRight}
            height={Math.max(2, Math.min(padTop + priceHeight, boxBotY) - Math.max(padTop, boxTopY))}
            fill="rgba(59, 130, 246, 0.05)"
            stroke="rgba(59, 130, 246, 0.18)"
            strokeDasharray="3 3"
          />
        )}

        {/* Horizontal Price Grid */}
        {gridPrices.map((p, idx) => {
          const y = yForPrice(p);
          return (
            <g key={idx}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="currentColor"
                className="text-slate-200 dark:text-slate-800/80"
                strokeWidth="1"
              />
              <text
                x={width - padRight + 6}
                y={y + 3}
                fontSize="10"
                className="fill-slate-500 font-mono"
              >
                {p.toFixed(spec.digits)}
              </text>
            </g>
          );
        })}

        {/* Hourly Pivot PP / R1 / S1 */}
        {[
          { label: 'H1 R1', val: hourlyPivots.r1, color: '#ef4444' },
          { label: 'H1 PP', val: hourlyPivots.pp, color: '#94a3b8' },
          { label: 'H1 S1', val: hourlyPivots.s1, color: '#22c55e' },
        ].map((piv) => {
          if (piv.val < minP || piv.val > maxP) return null;
          const y = yForPrice(piv.val);
          return (
            <g key={piv.label}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke={piv.color}
                strokeOpacity="0.45"
                strokeDasharray="4 4"
                strokeWidth="1"
              />
              <text x={padLeft + 4} y={y - 3} fontSize="9" fill={piv.color} className="font-mono">
                {piv.label} {piv.val.toFixed(spec.digits)}
              </text>
            </g>
          );
        })}

        {/* Candlesticks */}
        {visible.map((c, i) => {
          const cx = padLeft + i * stepX + stepX / 2;
          const isBull = c.close >= c.open;
          const color = isBull ? '#16a34a' : '#dc2626';
          const yHigh = yForPrice(c.high);
          const yLow = yForPrice(c.low);
          const yOpen = yForPrice(c.open);
          const yClose = yForPrice(c.close);
          const bodyTop = Math.min(yOpen, yClose);
          const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
          const isEngulfHighlight =
            c.time === engulfTime && evaluation.snapshot.engulfing.type !== 'NONE';

          // Volume bar
          const vH = Math.max(2, (c.tickVolume / maxVol) * volHeight);
          const vY = volTop + (volHeight - vH);

          return (
            <g key={c.time}>
              {isEngulfHighlight && (
                <rect
                  x={cx - candleW}
                  y={padTop}
                  width={candleW * 2}
                  height={priceHeight + volHeight + 18}
                  fill="rgba(59, 130, 246, 0.1)"
                />
              )}
              <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth="1.2" />
              <rect
                x={cx - candleW / 2}
                y={bodyTop}
                width={candleW}
                height={bodyH}
                fill={color}
                opacity={c.isClosed ? 0.95 : 0.45}
                rx="0.5"
              />
              <rect
                x={cx - candleW / 2}
                y={vY}
                width={candleW}
                height={vH}
                fill={isEngulfHighlight ? '#3b82f6' : color}
                opacity={isEngulfHighlight ? 0.95 : 0.35}
              />
            </g>
          );
        })}

        {/* Moving Averages */}
        {smaPath && <path d={smaPath} fill="none" stroke="#a855f7" strokeWidth="1.4" />}
        {emaSlowPath && <path d={emaSlowPath} fill="none" stroke="#f59e0b" strokeWidth="1.5" />}
        {emaFastPath && <path d={emaFastPath} fill="none" stroke="#3b82f6" strokeWidth="1.6" />}

        {/* Entry, SL, TP Lines when Signal Active */}
        {evaluation.signal !== 'NONE' &&
          evaluation.entryPrice !== null &&
          evaluation.stopLoss !== null &&
          evaluation.takeProfit !== null && (
            <g>
              <line
                x1={padLeft}
                y1={yForPrice(evaluation.entryPrice)}
                x2={width - padRight}
                y2={yForPrice(evaluation.entryPrice)}
                stroke="#3b82f6"
                strokeWidth="1.3"
              />
              <line
                x1={padLeft}
                y1={yForPrice(evaluation.stopLoss)}
                x2={width - padRight}
                y2={yForPrice(evaluation.stopLoss)}
                stroke="#dc2626"
                strokeWidth="1.3"
                strokeDasharray="3 2"
              />
              <line
                x1={padLeft}
                y1={yForPrice(evaluation.takeProfit)}
                x2={width - padRight}
                y2={yForPrice(evaluation.takeProfit)}
                stroke="#16a34a"
                strokeWidth="1.3"
                strokeDasharray="3 2"
              />
            </g>
          )}

        {/* Volume baseline label */}
        <text x={padLeft} y={volTop - 4} fontSize="9" className="fill-slate-500 font-mono">
          Tick Volume (Blue = Volume &gt; Prior 5 Closed Bars Engulfing)
        </text>
      </svg>
    </div>
  );
};
