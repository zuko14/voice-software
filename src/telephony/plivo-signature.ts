import { createHmac } from 'node:crypto';
import { safeEqual } from '../lib/crypto.ts';

export function plivoSignature(o: { token: string; method: 'GET' | 'POST'; url: string; params?: Record<string, string | string[]>; nonce: string }): string {
  const u = new URL(o.url);
  const sorted = (pairs: Iterable<[string, string]>, join: string, between: string) =>
    [...pairs].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => k + join + v).join(between);
  const base = u.origin + u.pathname, query = sorted(u.searchParams, '=', '&');
  const form = o.method === 'POST' ? sorted(Object.entries(o.params ?? {}).flatMap(([k, v]) => [v].flat().map((x): [string, string] => [k, x])), '', '') : '';
  const text = form ? `${base}?${query}${query ? '.' : ''}${form}` : query ? `${base}?${query}` : base; // yes: "?" stays when there is a form but no query
  return createHmac('sha256', o.token).update(`${text}.${o.nonce}`).digest('base64');
}

/** The header may hold several signatures (a token being rotated); one match is enough. Never throws: anything odd is "not signed". */
export function verifyPlivo(o: { token: string; method: 'GET' | 'POST'; url: string; params?: Record<string, string | string[]>; signature: string | undefined; nonce: string | undefined }): boolean {
  if (!o.token || !o.signature || !o.nonce) return false;
  try {
    const want = plivoSignature({ ...o, nonce: o.nonce });
    return o.signature.split(',').some((s) => safeEqual(s.trim(), want));
  } catch {
    return false;
  }
}
