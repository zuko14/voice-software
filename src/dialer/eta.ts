import { localParts, nextAllowed, type CallWindow } from '../lib/time.ts';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function tzParts(at: Date, tz: string): Record<string, string> {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value]));
}

function wallToUtc(date: string, hhmm: string, tz: string): Date {
  const wall = Date.parse(`${date}T${hhmm}:00Z`);
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = tzParts(new Date(t), tz);
    t = wall - (Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - t);
  }
  return new Date(t);
}

/** Estimates campaign throughput and completion time using Little's law (05 §6.2) mapped onto calling windows. */
export function estimate(o: {
  leads: number;
  lines: number;
  refillPerSec: number;
  connectRate: number;
  ringSec: number;
  talkSec: number;
  timeoutSec: number;
  credits: { available: number; perCall: number };
  window: CallWindow;
  from: Date;
}): {
  throughput_per_min: number;
  first_pass_minutes: number;
  finishes_at: Date | null;
  limited_by: 'concurrency' | 'rate' | 'window' | 'credits';
} {
  const p = Math.min(1, Math.max(0.01, o.connectRate));
  const w = p * (o.ringSec + o.talkSec) + (1 - p) * o.timeoutSec;
  const lambdaConc = Math.max(o.lines, 1) / Math.max(w, 1);
  const lambdaRate = Math.max(o.refillPerSec, 0.01);
  const lambda = Math.min(lambdaConc, lambdaRate);
  const throughput_per_min = Math.round(lambda * 60 * 10) / 10;

  if (o.leads <= 0) {
    return {
      throughput_per_min,
      first_pass_minutes: 0,
      finishes_at: null,
      limited_by: lambdaRate < lambdaConc ? 'rate' : 'concurrency',
    };
  }

  const firstPassMinRaw = o.leads / (lambda * 60);
  const first_pass_minutes = Math.round(firstPassMinRaw * 10) / 10;
  let remainingMs = firstPassMinRaw * 60_000;

  let finishes_at: Date | null = null;
  let carriedOver = false;
  try {
    let cursor = nextAllowed(o.from, o.window);
    const firstDate = localParts(cursor, o.window.timezone).date;
    for (let i = 0; i < 400; i++) {
      const lp = localParts(cursor, o.window.timezone);
      const winEnd = wallToUtc(lp.date, o.window.end, o.window.timezone);
      const availMs = Math.max(0, winEnd.getTime() - cursor.getTime());
      if (remainingMs <= availMs) {
        finishes_at = new Date(cursor.getTime() + remainingMs);
        carriedOver = localParts(finishes_at, o.window.timezone).date !== firstDate || i > 0;
        break;
      }
      remainingMs -= availMs;
      carriedOver = true;
      cursor = nextAllowed(new Date(winEnd.getTime() + 1000), o.window);
    }
  } catch {
    finishes_at = null;
    carriedOver = true;
  }

  const expectedCredits = o.leads * o.connectRate * o.credits.perCall;
  let limited_by: 'concurrency' | 'rate' | 'window' | 'credits';
  if (o.credits.available < expectedCredits) {
    limited_by = 'credits';
  } else if (carriedOver || finishes_at === null) {
    limited_by = 'window';
  } else if (lambdaRate < lambdaConc) {
    limited_by = 'rate';
  } else {
    limited_by = 'concurrency';
  }

  return { throughput_per_min, first_pass_minutes, finishes_at, limited_by };
}
