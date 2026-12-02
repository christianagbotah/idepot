'use client';

/**
 * Dependency-free SVG forecast chart (Directive 010 P1):
 * solid history line, dashed projected line with an empirical prediction
 * interval band, and a "today" divider between the two segments.
 * Responsive: the viewBox scales to the container width.
 */

export interface ForecastChartProps {
  historyLabels: string[];
  history: number[];
  horizonLabels: string[];
  point: number[];
  lower: number[];
  upper: number[];
  height?: number;
  ariaLabel?: string;
}

const PAD_LEFT = 44;
const PAD_RIGHT = 12;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;
const VIEW_W = 760;

function fmtDate(label: string): string {
  // label is an ISO date; display as MMM D without locale dependence
  const d = new Date(`${label}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return label;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export default function ForecastChart({
  historyLabels,
  history,
  horizonLabels,
  point,
  lower,
  upper,
  height = 220,
  ariaLabel = 'Demand history and forecast chart',
}: ForecastChartProps) {
  const h = Math.max(160, height);
  const innerW = VIEW_W - PAD_LEFT - PAD_RIGHT;
  const innerH = h - PAD_TOP - PAD_BOTTOM;

  const nHistory = history.length;
  const nHorizon = point.length;
  const n = nHistory + nHorizon;

  const allVals = [...history, ...upper, ...point, ...lower];
  const rawMax = Math.max(...allVals, 1);
  const max = rawMax * 1.12;

  const x = (i: number) => PAD_LEFT + (n <= 1 ? innerW / 2 : (i / (n - 1)) * innerW);
  const y = (v: number) => PAD_TOP + innerH - (Math.max(0, v) / max) * innerH;

  const historyPts = history.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  // the projected line starts at the last history point so the two segments connect
  const horizonPts = [
    `${x(nHistory - 1).toFixed(1)},${y(history[nHistory - 1] ?? 0).toFixed(1)}`,
    ...point.map((v, j) => `${x(nHistory + j).toFixed(1)},${y(v).toFixed(1)}`),
  ];
  const upperPts = point.map((v, j) => `${x(nHistory + j).toFixed(1)},${y(upper[j] ?? v).toFixed(1)}`);
  const lowerPts = point
    .map((v, j) => `${x(nHistory + j).toFixed(1)},${y(lower[j] ?? 0).toFixed(1)}`)
    .reverse();
  const bandPts = [...upperPts, ...lowerPts].join(' ');

  const todayX = x(nHistory - 1);
  const gridLines = [0.25, 0.5, 0.75, 1].map((f) => ({
    yVal: max * f,
    y: y(max * f),
  }));

  const labelIdx = [0, Math.floor((nHistory - 1) / 2), nHistory - 1, n - 1];
  const labelVals = [
    fmtDate(historyLabels[0] ?? ''),
    fmtDate(historyLabels[Math.floor((nHistory - 1) / 2)] ?? ''),
    fmtDate(historyLabels[nHistory - 1] ?? ''),
    fmtDate(horizonLabels[nHorizon - 1] ?? ''),
  ];

  return (
    <figure className="forecast-chart" role="img" aria-label={ariaLabel}>
      <svg viewBox={`0 0 ${VIEW_W} ${h}`} preserveAspectRatio="xMidYMid meet">
        {gridLines.map((g, i) => (
          <g key={i}>
            <line x1={PAD_LEFT} x2={VIEW_W - PAD_RIGHT} y1={g.y} y2={g.y} className="fc-grid" />
            <text x={PAD_LEFT - 6} y={g.y + 3} textAnchor="end" className="fc-axis">
              {g.yVal >= 100 ? g.yVal.toFixed(0) : g.yVal.toFixed(1)}
            </text>
          </g>
        ))}
        {bandPts && (
          <polygon points={bandPts} className="fc-band" />
        )}
        <polyline points={historyPts.join(' ')} className="fc-history" fill="none" />
        <polyline points={horizonPts.join(' ')} className="fc-forecast" fill="none" />
        <line x1={todayX} x2={todayX} y1={PAD_TOP} y2={h - PAD_BOTTOM} className="fc-today" />
        <text x={todayX + 4} y={PAD_TOP + 10} className="fc-axis">today</text>
        {labelVals.map((t, i) => {
          const xi = x(labelIdx[i]);
          return (
            <text
              key={i}
              x={xi}
              y={h - 6}
              textAnchor={i === 0 ? 'start' : i === labelVals.length - 1 ? 'end' : 'middle'}
              className="fc-axis"
            >
              {t}
            </text>
          );
        })}
      </svg>
      <figcaption className="fc-legend">
        <span><i className="fc-swatch-history" /> history</span>
        <span><i className="fc-swatch-forecast" /> forecast</span>
        <span><i className="fc-swatch-band" /> confidence interval</span>
      </figcaption>
    </figure>
  );
}
