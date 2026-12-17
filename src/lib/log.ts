import { pino } from 'pino';

// +919876543210 -> +91******3210
export function maskPhone(p: string): string {
  const digits = p.replace(/\D/g, '');
  const keep = p.startsWith('+') ? 2 : 0;
  if (digits.length <= 4 + keep) return '*'.repeat(digits.length);
  return (p.startsWith('+') ? '+' : '') + digits.slice(0, keep) + '*'.repeat(digits.length - keep - 4) + digits.slice(-4);
}

// shortcut: spots +E.164-like runs and bare Indian mobiles in free text; a number written with words or odd separators is not caught, so never log raw caller input at info.
const IN_TEXT = /\+\d[\d ()-]{7,16}\d|(?<![\w-])(?:\+?91|0)?[6-9]\d{9}(?![\w-])/g;
/** Masks every phone number found in free text. */
export const maskIn = (text: string): string => text.replace(IN_TEXT, maskPhone);
const PHONE_KEY = /phone|msisdn|^(to|from|caller|callee)$/i;

function scrub(v: unknown, key = '', depth = 0): unknown {
  if (typeof v === 'string') return PHONE_KEY.test(key) ? maskPhone(v) : v.replace(IN_TEXT, maskPhone);
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k, depth + 1)]));
}

export function createLog(dest?: pino.DestinationStream): pino.Logger {
  return pino({
    formatters: { log: (o) => scrub(o) as Record<string, unknown> },
    hooks: { logMethod(args, method) { return method.apply(this, args.map((a) => (typeof a === 'string' ? a.replace(IN_TEXT, maskPhone) : a)) as never); } },
  }, dest);
}

// The service sets log.level from env.LOG_LEVEL at boot; this file does not read the environment.
export const log = createLog();
