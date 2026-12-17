import type { Deps } from './deps.ts';
import { log, maskIn } from './log.ts';

const TRIES = 3;
const TRY_MS = 5000;
const WAIT_MS = 1000; // before try n+1: n × this
const SAME_KEY_MS = 3_600_000;

// shortcut: remembered per process, so web and worker may each post the same key once an hour; upgrade when the owner hears double.
const posted = new Map<string, number>();

async function post(url: string, text: string): Promise<boolean> {
  for (let n = 1; n <= TRIES; n++) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), TRY_MS);
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: stop.signal });
      void res.body?.cancel();
      if (res.ok) return true;
    } catch { /* tried again below; the address is a secret, so it is never logged */ } finally { clearTimeout(timer); }
    if (n < TRIES) await new Promise((r) => setTimeout(r, n * WAIT_MS));
  }
  return false;
}

/**
 * Tells the platform owner: an event on `platform:live` now, and `{"text"}` to ALERT_WEBHOOK_URL when it is set (the same key once an hour).
 * Never throws, and callers on a request path do not wait for it: the event is written before the first await.
 */
export async function notifyOwner(deps: Deps, a: { key: string; severity: 'info' | 'warn' | 'page'; text: string }): Promise<void> {
  try {
    const text = maskIn(a.text); // no phone number leaves the platform in a chat message
    deps.realtime.broadcast('platform:live', 'alert', { type: 'alert', key: a.key, severity: a.severity, text });
    const url = deps.env.ALERT_WEBHOOK_URL;
    if (!url) return;
    const now = deps.now().getTime();
    for (const [k, at] of posted) if (now - at >= SAME_KEY_MS) posted.delete(k);
    if (posted.has(a.key)) return;
    posted.set(a.key, now);
    if (!(await post(url, text))) {
      posted.delete(a.key); // not delivered, so the next try is allowed
      log.warn({ key: a.key }, 'owner alert was not delivered to the webhook');
    }
  } catch (e) {
    log.warn({ err: String(e), key: a.key }, 'owner alert failed');
  }
}
