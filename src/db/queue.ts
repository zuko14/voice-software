import { JobKind, JobPayload, type PayloadOf } from '../contracts/jobs.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import type { Db } from './client.ts';

export async function enqueue<K extends JobKind>(
  db: Db, kind: K, payload: PayloadOf<K>, o: { tenantId?: string; dedupe?: string; runAt?: Date; priority?: number } = {},
): Promise<void> {
  const clean = JobPayload[JobKind.parse(kind)].parse(payload);
  await db.query('select app.enqueue_job($1::text, $2::jsonb, $3::uuid, $4::text, coalesce($5::timestamptz, now()), $6::int)',
    [kind, JSON.stringify(clean), o.tenantId ?? null, o.dedupe ?? null, o.runAt?.toISOString() ?? null, o.priority ?? 5]);
}

export type Handlers = {
  [K in JobKind]?: (payload: PayloadOf<K>, c: { deps: Deps; tenantId: string | null; attempt: number; signal: AbortSignal }) => Promise<void>;
};

/** What `job_queue.max_attempts` is by default (0007): on this attempt a handler settles what it owes, there is no next one. */
export const LAST_ATTEMPT = 8;

type Row = { id: number; tenant_id: string | null; kind: string; payload: unknown; attempts: number };
type Timing = { pollMs: number; leaseRenewMs: number; heartbeatMs: number; drainMs: number; leaseSeconds: number };
const DEFAULT_TIMING: Timing = { pollMs: 1000, leaseRenewMs: 40_000, heartbeatMs: 10_000, drainMs: 50_000, leaseSeconds: 120 };

/** Claims and runs jobs until `signal` aborts; then stops claiming, waits `drainMs` for the running ones, and releases the rest. `timing` is for tests. */
export async function runJobs(deps: Deps, handlers: Handlers, o: { workerId: string; concurrency: number; signal: AbortSignal; timing?: Partial<Timing> }): Promise<void> {
  const { db } = deps;
  const t = { ...DEFAULT_TIMING, ...o.timing };
  const running = new Map<number, { ctl: AbortController; done: Promise<void> }>();
  let draining = false;
  let wake = () => {};
  const pause = (ms: number) => new Promise<void>((resolve) => {
    const h = setTimeout(done, ms);
    function done() { clearTimeout(h); o.signal.removeEventListener('abort', done); wake = () => {}; resolve(); }
    o.signal.addEventListener('abort', done);
    wake = done;
  });

  const heartbeat = () => db.query(
    `insert into worker_heartbeats(worker_id, service, capacity, draining) values($1, 'worker', $2, $3)
     on conflict (worker_id) do update set capacity = excluded.capacity, draining = excluded.draining, seen_at = now()`,
    [o.workerId, o.concurrency, draining]).catch((e) => log.error({ err: String(e) }, 'heartbeat failed'));

  // A job we cannot run again goes straight to dead: retrying would fail the same way.
  const kill = (id: number, why: string) => db.query(
    `update job_queue set status = 'dead', finished_at = now(), lease_until = null, last_error = left($3, 2000)
     where id = $1 and worker_id = $2 and status = 'running'`, [id, o.workerId, why]);

  async function execute(job: Row, ctl: AbortController): Promise<void> {
    const kind = JobKind.safeParse(job.kind);
    if (!kind.success) return void (await kill(job.id, `unknown job kind ${job.kind}`));
    const payload = JobPayload[kind.data].safeParse(job.payload);
    if (!payload.success) return void (await kill(job.id, `invalid payload: ${payload.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')}`));
    const handler = handlers[kind.data] as ((p: unknown, c: { deps: Deps; tenantId: string | null; attempt: number; signal: AbortSignal }) => Promise<void>) | undefined;
    if (!handler) throw new Error(`no handler for ${kind.data}`); // retried: a newer deploy may know more kinds than this one
    await handler(payload.data, { deps, tenantId: job.tenant_id, attempt: job.attempts, signal: ctl.signal });
    const [r] = await db.query<{ ok: boolean }>('select app.finish_job($1, $2) as ok', [job.id, o.workerId]);
    if (!r?.ok) log.warn({ job_id: job.id, kind: job.kind }, 'job finished but its lease was lost');
  }

  function start(job: Row): void {
    const ctl = new AbortController();
    const renew = setInterval(() => {
      db.query(`update job_queue set lease_until = now() + make_interval(secs => $3) where id = $1 and worker_id = $2 and status = 'running' returning id`,
        [job.id, o.workerId, t.leaseSeconds])
        .then((rows) => { if (!rows.length) ctl.abort(); }) // someone else owns it now
        .catch((e) => log.error({ err: String(e), job_id: job.id }, 'lease renewal failed'));
    }, t.leaseRenewMs);
    const done = execute(job, ctl)
      .catch((e) => db.query('select app.fail_job($1, $2, $3)', [job.id, o.workerId, e instanceof Error ? e.message : String(e)])
        .then(() => log.warn({ job_id: job.id, kind: job.kind, attempt: job.attempts, err: e instanceof Error ? e.message : String(e) }, 'job failed')))
      .catch((e) => log.error({ err: String(e), job_id: job.id }, 'could not record a job failure; its lease will expire'))
      .finally(() => { clearInterval(renew); running.delete(job.id); wake(); });
    running.set(job.id, { ctl, done });
  }

  await heartbeat();
  const beat = setInterval(heartbeat, t.heartbeatMs);
  try {
    while (!o.signal.aborted) {
      const free = o.concurrency - running.size;
      if (free > 0) {
        try {
          const jobs = await db.query<Row>('select * from app.claim_jobs($1, $2, $3)', [o.workerId, free, t.leaseSeconds]);
          for (const j of jobs) start(j);
          if (jobs.length === free) continue; // there may be more waiting
        } catch (e) { log.error({ err: String(e) }, 'claiming jobs failed'); }
      }
      await pause(t.pollMs);
    }
    draining = true;
    await heartbeat();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...running.values()].map((r) => r.done)), new Promise((r) => (timer = setTimeout(r, t.drainMs)))]);
    clearTimeout(timer);
    const left = [...running.keys()];
    for (const r of running.values()) r.ctl.abort();
    // A release is not a failure: give the attempt back so a deploy never wears a job out.
    if (left.length) await db.query(
      `update job_queue set status = 'queued', worker_id = null, lease_until = null, attempts = greatest(attempts - 1, 0), run_at = now()
       where id = any($1::bigint[]) and worker_id = $2 and status = 'running'`, [left, o.workerId]);
  } finally {
    clearInterval(beat);
  }
}
