import { createHmac } from 'node:crypto';
import { safeEqual } from '../lib/crypto.ts';

const TTL_MS = 120_000;

function sign(key: string, payload: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

/** Signs a 120 s one-time WebSocket stream token for `subject` (call id or `w.<version>.<mission>`). */
export function signStream(key: string, subject: string, now: Date): string {
  const b64Sub = Buffer.from(subject, 'utf8').toString('base64url');
  const expMs = now.getTime() + TTL_MS;
  const payload = `${b64Sub}.${expMs}`;
  return `${payload}.${sign(key, payload)}`;
}

/** Constant-time verification of a stream token; returns null on any mismatch, tampering, or expiry. */
export function verifyStream(key: string, t: string, now: Date): { subject: string } | null {
  if (!key || !t) return null;
  const parts = t.split('.');
  if (parts.length !== 3) return null;
  const [b64Sub, expStr, sig] = parts;
  if (!b64Sub || !expStr || !sig) return null;
  const want = sign(key, `${b64Sub}.${expStr}`);
  if (!safeEqual(sig, want)) return null;
  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || now.getTime() > expMs) return null;
  try {
    const subject = Buffer.from(b64Sub, 'base64url').toString('utf8');
    return subject ? { subject } : null;
  } catch {
    return null;
  }
}
