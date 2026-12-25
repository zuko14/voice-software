import { t } from '../i18n/en.ts';

/** The mark: a K cut in obsidian, with one thread of sound running through it. */
export function Brand() {
  return (
    <p className="brand" aria-hidden="true">
      <svg viewBox="0 0 32 32">
        <defs><linearGradient id="brand-tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--action-hi)" /><stop offset="1" stopColor="var(--action)" /></linearGradient></defs>
        <rect width="32" height="32" rx="10" fill="url(#brand-tile)" />
        <g fill="none" strokeLinecap="round" strokeWidth="2.6"><path stroke="var(--action-ink)" d="M10.5 8v16M22 8l-7.2 8L22 24" strokeLinejoin="round" /><path stroke="var(--gold)" strokeWidth="1.8" d="M4 16h2.2M25.4 16H28" /></g>
      </svg>
      {t.brand}
    </p>
  );
}

/** Two voices crossing a wall, drawn once: the agent in sapphire, the person in champagne. Decoration for the sign-in page only. */
export function Wave() {
  const line = (s: number, person: boolean) => {
    let d = '';
    for (let x = 0; x <= 1440; x += 8) {
      const u = x / 1440, k = (s - 5) / 5;
      const env = 0.1 + Math.sin(Math.PI * u) ** 1.5 * (person ? 0.75 : 1);
      const y = 380 + (person ? 70 : 0) + 230 * env * (1 - Math.abs(k) * 0.4) * (Math.sin(u * (person ? 13 : 17) + (person ? 2.4 : 4.1) + k * 0.9) * 0.6 + Math.sin(u * 41 + k * 1.4) * 0.24);
      d += `${x ? 'L' : 'M'}${x} ${y.toFixed(1)}`;
    }
    return <path key={`${s}${person}`} d={d} className={person ? 'person' : undefined} strokeWidth={s === 5 ? 1.5 : 0.8} opacity={s === 5 ? 0.85 : 0.36 - Math.abs(s - 5) * 0.05} />;
  };
  return <svg className="wave" viewBox="0 0 1440 760" preserveAspectRatio="none" aria-hidden="true">{Array.from({ length: 11 }, (_, s) => line(s, false))}{[3, 4, 5, 6, 7].map((s) => line(s, true))}</svg>;
}
