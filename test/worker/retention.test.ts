import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { sweep } from '../../src/worker/retention.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

test('sweep enforces per-tenant recording retention, 30d ready lead-uploads, 7d/30d job_queue, 24h idempotency_keys, and preserves ledgers', async () => {
  const tA = await seedTenant(db, { leads: 1 });
  const tB = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const now = new Date('2026-12-17T12:00:00Z');
  deps.fake.clock.set(now);

  await db.query(`update public.tenant_limits set recording_retention_days = 15 where tenant_id = $1`, [tA.tenantId]);
  await db.query(`update public.tenant_limits set recording_retention_days = 90 where tenant_id = $1`, [tB.tenantId]);

  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const DAY = 86_400_000;
  const HOUR = 3_600_000;

  // Recordings
  const recAExpired = `${tA.tenantId}/expired.wav`;
  const recAFresh = `${tA.tenantId}/fresh.wav`;
  const recBKept = `${tB.tenantId}/kept45.wav`;
  const recBExpired = `${tB.tenantId}/expired95.wav`;
  for (const p of [recAExpired, recAFresh, recBKept, recBExpired]) {
    await deps.storage.put('recordings', p, Buffer.from('wav'), 'audio/wav');
  }

  const insertCall = async (t: typeof tA, recPath: string, endedAt: string) => {
    const id = randomUUID();
    await db.query(
      `insert into public.calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, recording_path, created_at, ended_at)
       values ($1, $2, 'outbound', $3, $4, $5, $6, 'fees', '+919876500001', 'completed', $7, $8, $8)`,
      [id, t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, recPath, endedAt],
    );
    return id;
  };
  const cAExp = await insertCall(tA, recAExpired, ago(20 * DAY));
  const cAFresh = await insertCall(tA, recAFresh, ago(10 * DAY));
  const cBKept = await insertCall(tB, recBKept, ago(45 * DAY));
  const cBExp = await insertCall(tB, recBExpired, ago(95 * DAY));

  // Lead-uploads batches
  const upReadyOld = `${tA.tenantId}/old-ready.jpg`;
  const upReviewedRecent = `${tA.tenantId}/reviewed-recent.jpg`;
  const upNeedsReviewOld = `${tA.tenantId}/needs-review-old.jpg`;
  const upReadyRecent = `${tA.tenantId}/recent-ready.csv`;
  for (const p of [upReadyOld, upReviewedRecent, upNeedsReviewOld, upReadyRecent]) {
    await deps.storage.put('lead-uploads', p, Buffer.from('upload'), 'application/octet-stream');
  }

  const bOldReady = randomUUID();
  const bReviewedRecent = randomUUID();
  const bNeedsReview = randomUUID();
  const bRecentReady = randomUUID();
  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, status, created_at)
     values ($1, $2, 'photo', 'Old Ready', $3::text[], 'ready', $4),
            ($5, $2, 'photo', 'Reviewed Recent', $6::text[], 'ready', $7),
            ($8, $2, 'photo', 'Needs Review', $9::text[], 'needs_review', $7),
            ($10, $2, 'csv', 'Recent Ready', $11::text[], 'ready', $12)`,
    [
      bOldReady,
      tA.tenantId,
      [upReadyOld],
      ago(35 * DAY),
      bReviewedRecent,
      [upReviewedRecent],
      ago(40 * DAY),
      bNeedsReview,
      [upNeedsReviewOld],
      bRecentReady,
      [upReadyRecent],
      ago(29 * DAY),
    ],
  );
  // Reviewed 10 days ago -> batch became ready 10 days ago, must NOT be swept
  await db.query(
    `insert into public.ocr_extractions (tenant_id, batch_id, image_path, row_index, confidence, status, reviewed_at)
     values ($1, $2, $3, 0, 0.9, 'accepted', $4)`,
    [tA.tenantId, bReviewedRecent, upReviewedRecent, ago(10 * DAY)],
  );

  // Job queue rows
  await db.query(
    `insert into public.job_queue (kind, payload, status, created_at, finished_at)
     values ('calls.reap', '{}', 'done', $1, $1),
            ('calls.reap', '{}', 'done', $2, $2),
            ('calls.reap', '{}', 'dead', $3, $3),
            ('calls.reap', '{}', 'dead', $4, $4),
            ('calls.reap', '{}', 'queued', $5, null)`,
    [ago(8 * DAY), ago(6 * DAY), ago(31 * DAY), ago(20 * DAY), ago(40 * DAY)],
  );

  // Idempotency keys
  await db.query(
    `insert into public.idempotency_keys (user_id, route, key, body_hash, status, response, created_at)
     values ($1, 'POST /api/v1/leads', 'expired-key-1', 'h1', 200, '{"ok":true}', $2),
            ($1, 'POST /api/v1/leads', 'fresh-key-1',   'h2', 200, '{"ok":true}', $3)`,
    [tA.adminId, ago(25 * HOUR), ago(23 * HOUR)],
  );

  // Financial / audit / DNC rows 400 days old must NEVER be deleted
  await db.query(
    `insert into public.dnc_registry (tenant_id, phone_e164, reason, created_at)
     values ($1, '+919876501111', 'caller_request', $2)`,
    [tA.tenantId, ago(400 * DAY)],
  );
  await db.query(
    `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, created_at)
     values ($1, 'adjustment', 'extra', 1, 'old-ref', $2)`,
    [tA.tenantId, ago(400 * DAY)],
  );
  await db.query(
    `insert into public.audit_log (tenant_id, actor_kind, action, target, created_at)
     values ($1, 'system', 'old.event', 'x', $2)`,
    [tA.tenantId, ago(400 * DAY)],
  );

  const counts = await sweep(deps);
  assert.equal(counts.recordings, 2);
  assert.equal(counts.lead_uploads, 1);
  assert.equal(counts.job_queue_done, 1);
  assert.equal(counts.job_queue_dead, 1);
  assert.equal(counts.idempotency_keys, 1);

  // Recordings assertions
  assert.equal(await deps.storage.get('recordings', recAExpired), null);
  assert.equal(await deps.storage.get('recordings', recBExpired), null);
  assert.ok(await deps.storage.get('recordings', recAFresh));
  assert.ok(await deps.storage.get('recordings', recBKept));

  const callRows = await db.query<{ id: string; recording_path: string | null }>(
    `select id, recording_path from public.calls where id = any($1::uuid[])`,
    [[cAExp, cAFresh, cBKept, cBExp]],
  );
  const byId = new Map(callRows.map((r) => [r.id, r.recording_path]));
  assert.equal(byId.get(cAExp), null);
  assert.equal(byId.get(cBExp), null);
  assert.equal(byId.get(cAFresh), recAFresh);
  assert.equal(byId.get(cBKept), recBKept);

  // Lead-uploads assertions
  assert.equal(await deps.storage.get('lead-uploads', upReadyOld), null);
  assert.ok(await deps.storage.get('lead-uploads', upReviewedRecent));
  assert.ok(await deps.storage.get('lead-uploads', upNeedsReviewOld));
  assert.ok(await deps.storage.get('lead-uploads', upReadyRecent));

  const [clearedBatch] = await db.query<{ storage_paths: string[] }>(
    `select storage_paths from public.lead_batches where id = $1`,
    [bOldReady],
  );
  assert.deepEqual(clearedBatch?.storage_paths, []);

  // Job queue & idempotency assertions
  const jobsLeft = await db.query<{ status: string }>(`select status from public.job_queue order by status`);
  assert.deepEqual(
    jobsLeft.map((j) => j.status),
    ['dead', 'done', 'queued'],
  );
  const keysLeft = await db.query<{ key: string }>(`select key from public.idempotency_keys`);
  assert.deepEqual(keysLeft.map((k) => k.key), ['fresh-key-1']);

  // Ledgers, audit_log, DNC untouched
  assert.equal((await db.query(`select 1 from public.dnc_registry where tenant_id = $1`, [tA.tenantId])).length, 1);
  assert.equal((await db.query(`select 1 from public.credit_ledger where tenant_id = $1 and ref = 'old-ref'`, [tA.tenantId])).length, 1);
  assert.equal((await db.query(`select 1 from public.audit_log where tenant_id = $1 and action = 'old.event'`, [tA.tenantId])).length, 1);
});

test('sweep is batched and can stop on abort and continue cleanly on the next run', async () => {
  const t = await seedTenant(db, { leads: 0 });
  const ctl = new AbortController();
  let removeCalls = 0;

  const base = fakeDeps({ db });
  const deps = {
    ...base,
    storage: {
      ...base.storage,
      remove: async (b: 'knowledge' | 'lead-uploads' | 'recordings' | 'tts-cache', paths: string[]) => {
        await base.storage.remove(b, paths);
        removeCalls++;
        if (removeCalls === 1) ctl.abort();
      },
    },
  };

  const now = new Date('2026-12-17T12:00:00Z');
  base.fake.clock.set(now);
  const old = new Date(now.getTime() - 120 * 86_400_000).toISOString();

  // Clean out leftover rows from prior test so counts are exact
  await db.query(`delete from public.job_queue`);
  await db.query(`delete from public.idempotency_keys`);

  for (let i = 0; i < 5; i++) {
    const rec = `${t.tenantId}/batch-rec-${i}.wav`;
    await deps.storage.put('recordings', rec, Buffer.from('wav'), 'audio/wav');
    await db.query(
      `insert into public.calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, recording_path, created_at, ended_at)
       values ($1, 'outbound', $2, $3, $4, $5, 'fees', '+919876500002', 'completed', $6, $7, $7)`,
      [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, rec, old],
    );

    const up = `${t.tenantId}/batch-up-${i}.jpg`;
    await deps.storage.put('lead-uploads', up, Buffer.from('img'), 'image/jpeg');
    await db.query(
      `insert into public.lead_batches (tenant_id, source, label, storage_paths, status, created_at)
       values ($1, 'photo', 'Batch', $2::text[], 'ready', $3)`,
      [t.tenantId, [up], old],
    );

    await db.query(
      `insert into public.job_queue (kind, payload, status, created_at, finished_at)
       values ('calls.reap', '{}', 'done', $1, $1), ('calls.reap', '{}', 'dead', $1, $1)`,
      [old],
    );

    await db.query(
      `insert into public.idempotency_keys (user_id, route, key, body_hash, created_at)
       values ($1, 'POST /api/v1/leads', $2, 'h', $3)`,
      [t.adminId, `batch-key-${i}`, old],
    );
  }

  // First run: batchSize 2, aborts after first recording batch of 2
  const part1 = await sweep(deps, { batchSize: 2, signal: ctl.signal });
  assert.equal(part1.recordings, 2);
  assert.equal(part1.lead_uploads, 0);

  // Second run via worker handler: completes remaining 3 recordings + all 5 uploads/jobs/keys
  assert.ok(handlers['retention.sweep'], 'handlers["retention.sweep"] must be registered');
  const part2 = await sweep(base, { batchSize: 2 });
  assert.equal(part2.recordings, 3);
  assert.equal(part2.lead_uploads, 5);
  assert.equal(part2.job_queue_done, 5);
  assert.equal(part2.job_queue_dead, 5);
  assert.equal(part2.idempotency_keys, 5);

  // Handler runs cleanly with nothing left to sweep
  await handlers['retention.sweep']({}, { deps: base, tenantId: null, attempt: 1, signal: new AbortController().signal });
});

test('sweep handles pre-aborted signal, null ended_at fallback, and csv rejected-csv cleanup', async () => {
  const t = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const now = new Date('2026-12-17T12:00:00Z');
  deps.fake.clock.set(now);
  await db.query(`update public.tenant_limits set recording_retention_days = 10 where tenant_id = $1`, [t.tenantId]);

  const old = new Date(now.getTime() - 40 * 86_400_000).toISOString();
  const recNullEnd = `${t.tenantId}/null-ended.wav`;
  const csvPath = `${t.tenantId}/leads.csv`;
  const csvBatchId = randomUUID();
  const rejectedPath = `${t.tenantId}/rejected-${csvBatchId}.csv`;

  await deps.storage.put('recordings', recNullEnd, Buffer.from('wav'), 'audio/wav');
  await deps.storage.put('lead-uploads', csvPath, Buffer.from('phone\n'), 'text/csv');
  await deps.storage.put('lead-uploads', rejectedPath, Buffer.from('phone,reason\n'), 'text/csv');

  await db.query(
    `insert into public.calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, recording_path, created_at, ended_at)
     values ($1, 'outbound', $2, $3, $4, $5, 'fees', '+919876500003', 'failed', $6, $7, null)`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, recNullEnd, old],
  );
  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, status, created_at)
     values ($1, $2, 'csv', 'Old CSV', $3::text[], 'ready', $4)`,
    [csvBatchId, t.tenantId, [csvPath], old],
  );

  // Pre-aborted signal does zero work
  const preAborted = new AbortController();
  preAborted.abort();
  const zero = await sweep(deps, { signal: preAborted.signal });
  assert.deepEqual(zero, {
    recordings: 0,
    lead_uploads: 0,
    job_queue_done: 0,
    job_queue_dead: 0,
    idempotency_keys: 0,
  });
  assert.ok(await deps.storage.get('recordings', recNullEnd));

  // Unaborted sweep removes null-ended recording + csv upload + rejected CSV
  const res = await sweep(deps);
  assert.equal(res.recordings, 1);
  assert.equal(res.lead_uploads, 1);
  assert.equal(await deps.storage.get('recordings', recNullEnd), null);
  assert.equal(await deps.storage.get('lead-uploads', csvPath), null);
  assert.equal(await deps.storage.get('lead-uploads', rejectedPath), null);
});
