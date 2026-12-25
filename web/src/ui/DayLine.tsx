import { homeText } from '../i18n/home-en.ts';

type Hour = { hour: number; dials: number; connect_rate: number };
const W = 1200, H = 190, STRANDS = 5;
const at = (h: number) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;

/** The working day as one line of sound: its height is the calls made in that hour, its dark core the people reached. */
export function DayLine({ hours }: { hours: Hour[] }) {
  if (!hours.some((h) => h.dials > 0)) return null;
  const first = Math.min(9, ...hours.map((h) => h.hour)), last = Math.max(18, ...hours.map((h) => h.hour));
  const day = Array.from({ length: last - first + 1 }, (_, i) => {
    const h = hours.find((x) => x.hour === first + i);
    return { hour: first + i, called: h?.dials ?? 0, reached: Math.round((h?.dials ?? 0) * (h?.connect_rate ?? 0)) };
  });
  const top = Math.max(...day.map((d) => d.called));
  const height = (u: number, pick: (d: (typeof day)[number]) => number) => { // eases from the middle of one hour to the middle of the next
    const x = Math.min(day.length - 1.001, Math.max(0, u * day.length - 0.5)), i = Math.floor(x), k = (1 - Math.cos(Math.PI * (x - i))) / 2;
    return (pick(day[i]!) * (1 - k) + pick(day[i + 1]!) * k) / top;
  };
  const strand = (s: number, pick: (d: (typeof day)[number]) => number) => {
    let d = '';
    for (let x = 0; x <= W; x += 2) {
      const u = x / W;
      d += `${x ? 'L' : 'M'}${x} ${(H / 2 + (H / 2 - 2) * height(u, pick) * (1 - s * 0.17) * Math.sin(u * 176 + s * 0.34) * (0.74 + 0.26 * Math.sin(u * 47 + 1))).toFixed(1)}`;
    }
    return d;
  };
  const tip = (d: (typeof day)[number]) => homeText.home.hourTip(at(d.hour), d.called, d.reached);
  return (
    <div className="dayline stack">
      <div className="chart-legend" aria-hidden="true"><span style={{ ['--swatch' as string]: 'var(--cost-3)' }}>{homeText.home.called}</span><span style={{ ['--swatch' as string]: 'var(--accent)' }}>{homeText.home.reached}</span></div>
      <p className="sr-only">{homeText.home.dayLine(day.map(tip).join('. '))}</p>
      <div className="dayline dayline-plot" aria-hidden="true">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {Array.from({ length: STRANDS }, (_, s) => <path key={s} className="called" d={strand(s, (d) => d.called)} strokeWidth={s ? 0.9 : 1.3} opacity={s ? 0.75 - s * 0.1 : 0.9} />)}
          {Array.from({ length: 3 }, (_, s) => <path key={s} className="reached" d={strand(s, (d) => d.reached)} strokeWidth={s ? 0.9 : 1.6} opacity={s ? 0.6 : 1} />)}
        </svg>
        <ol>{day.map((d) => <li key={d.hour} className={d.called === top ? 'peak' : undefined}><b>{d.called.toLocaleString('en-IN')}</b><span>{at(d.hour)}</span><span className="tip">{tip(d)}</span></li>)}</ol>
      </div>
    </div>
  );
}
