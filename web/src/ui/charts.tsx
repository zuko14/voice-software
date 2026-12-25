import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './controls.tsx';

export type BarDatum = {
  key: string;
  label: string;
  value: number;
  valueLabel?: string;
  note?: string;
  tone?: 'reef' | 'lamp' | 'ember' | 'quiet';
};

export type TrendPoint = {
  key: string;
  label: string;
  dials: number;
  connected: number;
  wins: number;
};

const TONE_VAR: Record<NonNullable<BarDatum['tone']>, string> = {
  reef: 'var(--series-1)',
  lamp: 'var(--series-2)',
  ember: 'var(--series-3)',
  quiet: 'var(--quiet)',
};

/**
 * Accessible horizontal bar chart using the doc 08 §2 series tokens.
 * Loaded lazily on Reports only; includes a real <table> behind it for screen readers and export.
 */
export function BarChart({
  title,
  caption,
  items,
  labelHeader = 'Item',
  valueHeader = 'Count',
  noteHeader,
}: {
  title: string;
  caption: string;
  items: BarDatum[];
  labelHeader?: string;
  valueHeader?: string;
  noteHeader?: string;
}) {
  const [showTable, setShowTable] = useState(false);
  const maxVal = Math.max(1, ...items.map((x) => Math.max(0, x.value)));

  return (
    <figure className="pane stack chart" data-testid="chart-figure">
      <div className="chart-head">
        <figcaption>{title}</figcaption>
        <Button type="button" className="chart-toggle" aria-expanded={showTable} onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Hide table' : 'Show table'}
        </Button>
      </div>

      {items.length === 0 ? (
        <p className="quiet small" style={{ margin: 0 }}>No data in this range yet.</p>
      ) : (
        <div className="bars" aria-hidden="true">
          {items.map((it) => (
            <div key={it.key} className="bar-row" style={{ ['--swatch' as string]: TONE_VAR[it.tone ?? 'reef'] }}>
              <span className="bar-label">{it.label}</span>
              <span className="bar-track"><span style={{ width: it.value > 0 ? `max(6px, ${(it.value / maxVal) * 100}%)` : 0 }} /></span>
              <span className="bar-value nums">{it.valueLabel ?? it.value.toLocaleString('en-IN')}</span>
            </div>
          ))}
        </div>
      )}

      <table className={showTable ? 'table' : 'sr-only'}>
        <caption className="small quiet" style={{ textAlign: 'left' }}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{labelHeader}</th>
            <th scope="col">{valueHeader}</th>
            {noteHeader && <th scope="col">{noteHeader}</th>}
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.key}>
              <td data-label={labelHeader}>{it.label}</td>
              <td data-label={valueHeader} className="nums">{it.valueLabel ?? it.value.toLocaleString('en-IN')}</td>
              {noteHeader && <td data-label={noteHeader}>{it.note ?? '—'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/**
 * Daily trend SVG chart (Booked in champagne, Reached in sapphire, Dialled in light sapphire) with an accessible <table> behind it.
 */
export function TrendChart({
  title,
  caption,
  points,
}: {
  title: string;
  caption: string;
  points: TrendPoint[];
}) {
  const [showTable, setShowTable] = useState(false);
  const gid = useId();
  const [box, width] = useWidth(560);
  const peak = Math.max(1, ...points.flatMap((p) => [p.dials, p.connected, p.wins]));
  const step = niceStep(peak / 4);
  const top = Math.max(step, Math.ceil(peak / step) * step);
  const height = 220;
  const padL = 36;
  const padR = 8;
  const padT = 12;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = Math.max(1, points.length);
  const groupW = plotW / n;
  const every = Math.ceil(52 / groupW); // a date needs about 52 px
  const barW = Math.max(4, Math.min(16, (groupW * 0.7) / 3));
  const SERIES = [
    { name: 'Dialled', color: 'var(--series-3)', pick: (p: TrendPoint) => p.dials },
    { name: 'Reached', color: 'var(--series-1)', pick: (p: TrendPoint) => p.connected },
    { name: 'Booked', color: 'var(--series-2)', pick: (p: TrendPoint) => p.wins },
  ];
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);

  return (
    <figure className="pane stack chart" data-testid="chart-figure">
      <div className="chart-head">
        <figcaption>{title}</figcaption>
        <Button type="button" className="chart-toggle" aria-expanded={showTable} onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Hide table' : 'Show table'}
        </Button>
      </div>

      <div className="chart-legend" aria-hidden="true">
        {SERIES.map((se) => <span key={se.name} style={{ ['--swatch' as string]: se.color }}>{se.name}</span>)}
      </div>

      {points.length === 0 ? (
        <p className="quiet small" style={{ margin: 0 }}>No daily data in this range yet.</p>
      ) : (
        <div ref={box}><svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" style={{ height }}>
          <defs>
            {SERIES.map((se, i) => (
              <linearGradient key={se.name} id={`${gid}-${i}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor={se.color} />
                <stop offset="1" stopColor={se.color} stopOpacity={0.78} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((v) => {
            const y = padT + plotH - (v / top) * plotH;
            return (
              <g key={v}>
                <line x1={padL} x2={width - padR} y1={y} y2={y} stroke="var(--text)" strokeOpacity={v === 0 ? 0.22 : 0.08} strokeDasharray={v === 0 ? undefined : '3 5'} />
                <text x={padL - 10} y={y + 4} textAnchor="end" fill="var(--quiet)" fontSize={11}>{v.toLocaleString('en-IN')}</text>
              </g>
            );
          })}
          {points.map((pt, i) => {
            const x0 = padL + i * groupW + (groupW - 3 * barW - 8) / 2;
            return (
              <g key={pt.key}>
                {SERIES.map((se, si) => {
                  const val = se.pick(pt);
                  const h = val > 0 ? Math.max(3, (val / top) * plotH) : 0;
                  return h > 0 && (
                    <path key={se.name} d={topRounded(x0 + si * (barW + 4), padT + plotH - h, barW, h, Math.min(4, barW / 2))} fill={`url(#${gid}-${si})`} />
                  );
                })}
                {i % every === 0 && <text x={padL + i * groupW + groupW / 2} y={height - 6} textAnchor="middle" fill="var(--quiet)" fontSize={12}>{pt.label}</text>}
              </g>
            );
          })}
        </svg></div>
      )}

      <table className={showTable ? 'table' : 'sr-only'}>
        <caption className="small quiet" style={{ textAlign: 'left' }}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Dialled</th>
            <th scope="col">Reached</th>
            <th scope="col">Booked</th>
          </tr>
        </thead>
        <tbody>
          {points.map((pt) => (
            <tr key={pt.key}>
              <td data-label="Day">{pt.label}</td>
              <td data-label="Dialled" className="nums">{pt.dials.toLocaleString('en-IN')}</td>
              <td data-label="Reached" className="nums">{pt.connected.toLocaleString('en-IN')}</td>
              <td data-label="Booked" className="nums">{pt.wins.toLocaleString('en-IN')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** 1, 2 or 5 times a power of ten: grid lines land on round numbers. */
function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

/** A bar with rounded top corners and a flat base on the axis. */
function topRounded(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

/** The element's width in CSS pixels, so chart text is drawn at its real size instead of being scaled with the picture. */
function useWidth(initial: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => { const next = Math.round(e!.contentRect.width); if (next > 0) setW(next); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}
