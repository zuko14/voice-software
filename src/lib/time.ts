import { AppError } from './errors.ts';

export type CallWindow = { timezone: string; start: string; end: string; days: number[]; blackout: string[] };

const fmts = new Map<string, Intl.DateTimeFormat>();
function parts(at: Date, tz: string) {
  let f = fmts.get(tz);
  if (!f) fmts.set(tz, (f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })));
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value])) as Record<string, string>;
}

const isoDayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

export function localParts(at: Date, tz: string): { date: string; time: string; isoDay: number } {
  const p = parts(at, tz);
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, time: `${p.hour}:${p.minute}`, isoDay: isoDayOf(date) };
}

// The instant at which the wall clock in `tz` shows date + HH:MM. Two passes settle the offset around a daylight-saving change.
function wallToUtc(date: string, hhmm: string, tz: string): Date {
  const wall = Date.parse(`${date}T${hhmm}:00Z`);
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(t), tz);
    t = wall - (Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - t);
  }
  return new Date(t);
}

// shortcut: a window may not cross midnight (start < end); split it into two windows if that is ever needed.
export function nextAllowed(at: Date, w: CallWindow): Date {
  const now = localParts(at, w.timezone);
  const open = (date: string) => w.days.includes(isoDayOf(date)) && !w.blackout.includes(date);
  if (open(now.date) && now.time >= w.start && now.time < w.end) return at;
  for (let i = 0; i <= 400; i++) {
    const date = new Date(Date.parse(`${now.date}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    if (!open(date)) continue;
    const opening = wallToUtc(date, w.start, w.timezone);
    if (opening > at) return opening;
  }
  throw new AppError('validation_failed', 'call window never opens');
}
