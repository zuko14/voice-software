import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, mock, test } from 'node:test';
import { notifyOwner } from '../../src/lib/alerts.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const URL_SECRET = 'https://chat.example.test/hooks/T000/very-secret-token';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; mock.timers.reset(); });

type Post = { url: string; headers: Record<string, string>; body: string; signal: AbortSignal };
/** A stand-in for fetch: answers with the next status of `replies` (the last one repeats); 'hang' never answers until the request is aborted. */
function stubFetch(replies: Array<number | 'hang' | 'throw'>) {
  const posts: Post[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posts.push({ url, headers: init.headers as Record<string, string>, body: String(init.body), signal: init.signal! });
    const r = replies[Math.min(posts.length - 1, replies.length - 1)]!;
    if (r === 'throw') throw new TypeError('fetch failed');
    if (r === 'hang') return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    return new Response('ok', { status: r });
  }) as typeof fetch;
  return posts;
}
const withHook = () => { const d = fakeDeps(); return Object.assign(d, { env: { ...d.env, ALERT_WEBHOOK_URL: URL_SECRET } }); };
const alert = (over: Partial<{ key: string; severity: 'info' | 'warn' | 'page'; text: string }> = {}) => ({ key: `k-${randomUUID()}`, severity: 'warn' as const, text: 'Credits are low for Sharma Realty', ...over });

/** Moves mocked time forward until `p` settles, so waits and timeouts cost nothing. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const out = p.finally(() => { done = true; });
  while (!done) { await new Promise((r) => setImmediate(r)); mock.timers.tick(5000); }
  return out;
}

test('writes one alert event for platform:live and posts nothing when no webhook is set', async () => {
  const posts = stubFetch([200]);
  const d = fakeDeps();
  const a = alert({ severity: 'page' });
  await notifyOwner(d, a);
  assert.deepEqual(d.fake.realtime, [{ topic: 'platform:live', event: 'alert', payload: { type: 'alert', key: a.key, severity: 'page', text: a.text } }]);
  assert.equal(posts.length, 0);
});

test('with a webhook it posts {"text"} as JSON and nothing else', async () => {
  const posts = stubFetch([200]);
  const d = withHook();
  const a = alert();
  await notifyOwner(d, a);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, URL_SECRET);
  assert.equal(posts[0]!.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(posts[0]!.body), { text: a.text });
  assert.equal(d.fake.realtime.length, 1);
});

test('a phone number in the text is masked in the event and in the post', async () => {
  const posts = stubFetch([200]);
  const d = withHook();
  await notifyOwner(d, alert({ text: 'Ravi (+919876543210, also 9123456780) asked for 2,000 credits' }));
  for (const text of [(d.fake.realtime[0]!.payload as { text: string }).text, JSON.parse(posts[0]!.body).text as string]) {
    assert.doesNotMatch(text, /9876543210|9123456780/);
    assert.match(text, /asked for 2,000 credits/);
  }
});

test('three tries: a failing webhook is tried 3 times, a flaky one stops at the first success', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const down = stubFetch([500]);
  await settle(notifyOwner(withHook(), alert()));
  assert.equal(down.length, 3);

  const flaky = stubFetch([502, 'throw', 200]);
  await settle(notifyOwner(withHook(), alert()));
  assert.equal(flaky.length, 3);

  const fine = stubFetch([200]);
  await settle(notifyOwner(withHook(), alert()));
  assert.equal(fine.length, 1);
});

test('one try gives up after 5 seconds, not before', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const posts = stubFetch(['hang']);
  const p = notifyOwner(withHook(), alert());
  await new Promise((r) => setImmediate(r));
  mock.timers.tick(4999);
  assert.equal(posts[0]!.signal.aborted, false);
  mock.timers.tick(1);
  assert.equal(posts[0]!.signal.aborted, true);
  await settle(p);
  assert.equal(posts.length, 3);
});

test('never throws: a dead network, a failing realtime and a missing webhook all end quietly', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(['throw']);
  const d = withHook();
  const broken = Object.assign(d, { realtime: { broadcast: () => { throw new Error('realtime down'); } } });
  await settle(notifyOwner(broken, alert()));
  await notifyOwner(fakeDeps(), alert());
});

test('the same key is posted at most once an hour; the event is written every time', async () => {
  const posts = stubFetch([200]);
  const d = withHook();
  const a = alert();
  await notifyOwner(d, a);
  d.fake.clock.advance(59 * 60_000);
  await notifyOwner(d, a);
  assert.equal(posts.length, 1);
  assert.equal(d.fake.realtime.length, 2);
  d.fake.clock.advance(2 * 60_000);
  await notifyOwner(d, a);
  assert.equal(posts.length, 2);
  await notifyOwner(d, alert()); // another key is not held back
  assert.equal(posts.length, 3);
});

test('a post that failed for good does not use up the hour', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const d = withHook();
  const a = alert();
  stubFetch([500]);
  await settle(notifyOwner(d, a));
  const later = stubFetch([200]);
  await settle(notifyOwner(d, a));
  assert.equal(later.length, 1);
});

test('the webhook address never reaches a log line', async () => {
  const lines: string[] = [];
  const { createLog } = await import('../../src/lib/log.ts');
  const real = log.warn.bind(log);
  const capture = createLog({ write: (s: string) => { lines.push(s); } });
  capture.level = 'trace';
  log.warn = ((...args: unknown[]) => { (capture.warn as (...a: unknown[]) => void)(...args); }) as typeof log.warn;
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    stubFetch(['throw']);
    await settle(notifyOwner(withHook(), alert()));
  } finally { log.warn = real; }
  assert.ok(lines.length > 0, 'a failure is logged');
  assert.doesNotMatch(lines.join(''), /very-secret-token|chat\.example\.test/);
});
