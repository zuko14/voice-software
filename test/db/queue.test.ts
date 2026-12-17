import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../../src/db/client.ts';
import type { Deps } from '../../src/lib/deps.ts';
import { enqueue, runJobs, type Handlers } from '../../src/db/queue.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { handlers as realHandlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const FAST = { pollMs: 5, leaseRenewMs: 30, heartbeatMs: 20, drainMs: 150 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => Promise<boolean> | boolean, ms = 3000) => {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(5)) if (await f()) return;
  throw new Error('timed out waiting');
};
// One migrated database for the file: building it per test would starve other test files of CPU.
const shared = await makeDb();
beforeEach(async () => { await shared.query('delete from job_queue'); await shared.query('delete from worker_heartbeats'); });
const makeFresh = async () => shared;

const deps = (db: Db) => ({ db, now: () => new Date() }) as unknown as Deps;
const job = async (db: Db, kind = 'calls.reconcile') => (await db.query<Record<string, any>>('select * from job_queue where kind=$1 order by id desc limit 1', [kind]))[0]!;

// Starts a worker and returns a stop function that waits for it to end.
function worker(db: Db, handlers: Handlers, over: Record<string, unknown> = {}) {
  const ac = new AbortController();
  const done = runJobs(deps(db), handlers, { workerId: 'w1', concurrency: 2, signal: ac.signal, timing: FAST, ...over } as never);
  return { stop: async () => { ac.abort(); await done; } };
}

test('enqueue validates the payload, stores tenant, priority and run time, and dedupes', async () => {
  const db = await makeFresh();
  const { tenantId } = await seedTenant(db);
  await assert.rejects(enqueue(db, 'calls.reconcile', { call_id: 'nope' } as never));
  await assert.rejects(enqueue(db, 'not.a.kind' as never, {} as never));
  assert.equal((await db.query('select 1 from job_queue')).length, 0);

  const at = new Date(Date.now() + 3_600_000);
  await enqueue(db, 'calls.reconcile', { call_id: ID }, { tenantId, priority: 9, runAt: at, dedupe: 'k' });
  await enqueue(db, 'calls.reconcile', { call_id: ID }, { tenantId, dedupe: 'k' });
  const rows = await db.query<Record<string, any>>('select * from job_queue');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tenant_id, tenantId);
  assert.equal(rows[0]!.priority, 9);
  assert.equal(new Date(rows[0]!.run_at).getTime(), at.getTime());
  assert.deepEqual(rows[0]!.payload, { call_id: ID });
});

test('a ready job runs once with its validated payload, tenant and attempt, then is done', async () => {
  const db = await makeFresh();
  const { tenantId } = await seedTenant(db);
  await enqueue(db, 'calls.reconcile', { call_id: ID }, { tenantId });
  const seen: unknown[] = [];
  const w = worker(db, { 'calls.reconcile': async (p, c) => { seen.push({ p, tenantId: c.tenantId, attempt: c.attempt, deps: c.deps.db === db }); } });
  await until(async () => (await job(db)).status === 'done');
  await w.stop();
  assert.deepEqual(seen, [{ p: { call_id: ID }, tenantId, attempt: 1, deps: true }]);
  assert.ok((await job(db)).finished_at);
});

test('a job queued for later does not run early, a higher priority runs first', async () => {
  const db = await makeFresh();
  await enqueue(db, 'calls.reconcile', { call_id: ID }, { runAt: new Date(Date.now() + 3_600_000) });
  await enqueue(db, 'calls.finalize', { call_id: ID }, { priority: 1 });
  await enqueue(db, 'calls.bill', { call_id: ID }, { priority: 9 });
  const order: string[] = [];
  const h = (k: string) => async () => { order.push(k); };
  const w = worker(db, { 'calls.reconcile': h('reconcile'), 'calls.finalize': h('finalize'), 'calls.bill': h('bill') }, { concurrency: 1 });
  await until(() => order.length === 2);
  await sleep(40);
  await w.stop();
  assert.deepEqual(order, ['bill', 'finalize']);
});

test('a stored payload that no longer validates goes dead without calling the handler', async () => {
  const db = await makeFresh();
  await db.query(`insert into job_queue(kind, payload) values('calls.reconcile', '{"call_id":"x"}')`);
  let called = 0;
  const w = worker(db, { 'calls.reconcile': async () => { called++; } });
  await until(async () => (await job(db)).status === 'dead');
  await w.stop();
  assert.equal(called, 0);
  assert.match((await job(db)).last_error, /payload/i);
});

test('an unknown kind goes straight to dead; a known kind without a handler is retried later', async () => {
  const db = await makeFresh();
  await db.query(`insert into job_queue(kind) values('old.removed.kind')`);
  await enqueue(db, 'calls.finalize', { call_id: ID });
  const w = worker(db, {});
  await until(async () => (await job(db, 'old.removed.kind')).status === 'dead' && (await job(db, 'calls.finalize')).attempts === 1);
  await w.stop();
  const dead = await job(db, 'old.removed.kind');
  assert.equal(dead.attempts, 1);
  assert.match(dead.last_error, /unknown/i);
  const later = await job(db, 'calls.finalize');
  assert.equal(later.status, 'queued');
  assert.ok(new Date(later.run_at) > new Date());
});

test('a thrown error calls fail_job: backoff, then dead after max attempts', async () => {
  const db = await makeFresh();
  await enqueue(db, 'calls.reconcile', { call_id: ID });
  await enqueue(db, 'calls.finalize', { call_id: ID });
  await db.query(`update job_queue set max_attempts=1 where kind='calls.finalize'`);
  const boom = async () => { throw new Error('plivo said no'); };
  const w = worker(db, { 'calls.reconcile': boom, 'calls.finalize': boom });
  await until(async () => (await job(db, 'calls.finalize')).status === 'dead' && (await job(db)).attempts === 1 && (await job(db)).status === 'queued');
  await w.stop();
  const retry = await job(db);
  assert.match(retry.last_error, /plivo said no/);
  assert.ok(new Date(retry.run_at) > new Date());
  assert.equal(retry.worker_id, 'w1');
});

test('at most `concurrency` jobs run at once', async () => {
  const db = await makeFresh();
  for (let i = 0; i < 5; i++) await enqueue(db, 'calls.reconcile', { call_id: ID }, { dedupe: String(i) });
  let now = 0, max = 0, total = 0;
  const w = worker(db, { 'calls.reconcile': async () => { max = Math.max(max, ++now); await sleep(30); now--; total++; } }, { concurrency: 2 });
  await until(() => total === 5);
  await w.stop();
  assert.equal(max, 2);
});

test('a running job renews its lease', async () => {
  const db = await makeFresh();
  await enqueue(db, 'calls.reconcile', { call_id: ID });
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let started = false;
  const w = worker(db, { 'calls.reconcile': async () => { started = true; await hold; } });
  await until(() => started);
  const first = new Date((await job(db)).lease_until).getTime();
  await until(async () => new Date((await job(db)).lease_until).getTime() > first);
  release();
  await until(async () => (await job(db)).status === 'done');
  await w.stop();
});

test('when renewal finds another owner the signal aborts and the job is left alone', async () => {
  const db = await makeFresh();
  await enqueue(db, 'calls.reconcile', { call_id: ID });
  let aborted = false, started = false;
  const w = worker(db, { 'calls.reconcile': async (_p, c) => {
    started = true;
    await new Promise<void>((r) => c.signal.addEventListener('abort', () => { aborted = true; r(); }));
  } });
  await until(() => started);
  await db.query(`update job_queue set worker_id='someone-else'`);
  await until(() => aborted);
  await sleep(40);
  await w.stop();
  const j = await job(db);
  assert.equal(j.worker_id, 'someone-else');
  assert.equal(j.status, 'running');
});

test('the worker writes worker_heartbeats and marks draining on shutdown', async () => {
  const db = await makeFresh();
  const w = worker(db, {}, { concurrency: 3 });
  const beat = async () => (await db.query<Record<string, any>>(`select * from worker_heartbeats where worker_id='w1'`))[0];
  await until(async () => !!(await beat()));
  const first = new Date((await beat())!.seen_at).getTime();
  await until(async () => new Date((await beat())!.seen_at).getTime() > first);
  assert.equal((await beat())!.service, 'worker');
  assert.equal((await beat())!.capacity, 3);
  assert.equal((await beat())!.draining, false);
  await w.stop();
  assert.equal((await beat())!.draining, true);
});

test('shutdown stops claiming, lets a quick job finish, and releases a slow one', async () => {
  const db = await makeFresh();
  await enqueue(db, 'calls.reconcile', { call_id: ID }, { dedupe: 'slow' });
  await enqueue(db, 'calls.finalize', { call_id: ID });
  let slowStarted = false, slowAborted = false;
  const w = worker(db, {
    'calls.reconcile': async (_p, c) => { slowStarted = true; await new Promise<void>((r) => c.signal.addEventListener('abort', () => { slowAborted = true; r(); })); },
    'calls.finalize': async () => { await sleep(30); },
  }, { concurrency: 2 });
  await until(() => slowStarted);
  await enqueue(db, 'calls.bill', { call_id: ID }); // arrives after the stop signal: must not be claimed
  const t0 = Date.now();
  await w.stop();
  assert.ok(Date.now() - t0 >= FAST.drainMs - 20, 'waited for the drain period');
  assert.ok(slowAborted);
  const slow = await job(db, 'calls.reconcile');
  assert.equal(slow.status, 'queued');
  assert.equal(slow.worker_id, null);
  assert.equal(slow.lease_until, null);
  assert.equal(slow.attempts, 0, 'a release is not a failed attempt');
  assert.equal((await job(db, 'calls.finalize')).status, 'done');
  assert.equal((await job(db, 'calls.bill')).status, 'queued');
});

test('two schedulers at once create one job per kind per period', async () => {
  const db = await makeFresh();
  const at = new Date('2026-12-13T10:15:20Z');
  await Promise.all([scheduleTick(db, at), scheduleTick(db, at)]);
  const kinds = async () => (await db.query<{ kind: string }>('select kind from job_queue order by kind')).map((r) => r.kind);
  const first = await kinds();
  assert.deepEqual(first, [...new Set(first)]);
  for (const k of ['calls.reap', 'automations.tick', 'credits.cycle', 'costs.reconcile', 'numbers.health', 'retention.sweep', 'money.audit', 'costs.monthly'])
    assert.ok(first.includes(k), k);
  assert.deepEqual((await db.query<{ payload: unknown }>(`select payload from job_queue where kind='costs.monthly'`))[0]!.payload, { month: '2026-12-01' });

  // Finished jobs must not let a late scheduler add the same period again.
  await db.query(`update job_queue set status='done', finished_at=now()`);
  await scheduleTick(db, new Date('2026-12-13T10:15:50Z'));
  assert.equal((await db.query('select 1 from job_queue where status=\'queued\'')).length, 0);
});

test('the next minute adds minute jobs only; the next hour adds hourly ones; a new night adds nightly ones', async () => {
  const db = await makeFresh();
  await scheduleTick(db, new Date('2026-12-13T10:15:20Z'));
  await db.query(`update job_queue set status='done', finished_at=now()`);
  const added = async (at: string) => {
    await scheduleTick(db, new Date(at));
    const k = (await db.query<{ kind: string }>(`select kind from job_queue where status='queued' order by kind`)).map((r) => r.kind);
    await db.query(`update job_queue set status='done', finished_at=now() where status='queued'`);
    return k;
  };
  assert.deepEqual(await added('2026-12-13T10:16:05Z'), ['automations.tick', 'calls.reap']);
  assert.deepEqual(await added('2026-12-13T11:00:05Z'), ['automations.tick', 'calls.reap', 'costs.reconcile', 'credits.cycle']);
  // Night changes at 20:30 UTC (02:00 in India).
  assert.deepEqual(await added('2026-12-13T20:29:05Z'), ['automations.tick', 'calls.reap', 'costs.reconcile', 'credits.cycle']);
  assert.deepEqual(await added('2026-12-13T20:31:05Z'), ['automations.tick', 'calls.reap', 'money.audit', 'numbers.health', 'retention.sweep']); // same hour as 20:29: no hourly jobs
  assert.deepEqual(await added('2027-01-01T00:00:05Z'), ['automations.tick', 'calls.reap', 'costs.monthly', 'costs.reconcile', 'credits.cycle', 'money.audit', 'numbers.health', 'retention.sweep']);
});

test('the shipped handler map only names real job kinds', async () => {
  const { JobKind } = await import('../../src/contracts/jobs.ts');
  for (const k of Object.keys(realHandlers)) assert.ok(JobKind.options.includes(k as never), k);
});
