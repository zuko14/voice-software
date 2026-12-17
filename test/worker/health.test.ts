import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { creditAlert } from '../../src/billing/credits.ts';
import { PlatformOverview } from '../../src/contracts/api.ts';
import { applyPlivoHangupAction } from '../../src/dialer/retry.ts';
import { evaluateAlerts, syncAlerts } from '../../src/worker/health.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

async function insertCall(
  db: Awaited<ReturnType<typeof makeDb>>,
  s: Awaited<ReturnType<typeof seedTenant>>,
  o: {
    status?: string;
    outcome?: string | null;
    language?: string | null;
    metrics?: Record<string, unknown>;
    streamId?: string | null;
    error?: string | null;
    durationSec?: number | null;
    answeredAt?: Date | null;
    endedAt?: Date | null;
    createdAt?: Date;
  } = {},
): Promise<string> {
  const [row] = await db.query<{ id: string }>(
    `insert into public.calls (
       tenant_id, direction, agent_id, agent_version_id, mission,
       phone_number_id, telephony_account_id, customer_phone,
       status, outcome, language, metrics, stream_id, error,
       duration_sec, answered_at, ended_at, created_at
     )
     values ($1, 'outbound', $2, $3, 'invite_visit', $4, $5, $6,
             $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16)
     returning id`,
    [
      s.tenantId,
      s.agentId,
      s.agentVersionId,
      s.numberId,
      s.accountId,
      `+9199${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      o.status ?? 'completed',
      o.outcome ?? 'visit_booked',
      o.language ?? 'en-IN',
      JSON.stringify(o.metrics ?? {}),
      o.streamId === undefined ? `stream-${randomUUID()}` : o.streamId,
      o.error ?? null,
      o.durationSec ?? 30,
      o.answeredAt === undefined ? (o.createdAt ?? new Date()) : o.answeredAt,
      o.endedAt === undefined ? (o.createdAt ?? new Date()) : o.endedAt,
      o.createdAt ?? new Date(),
    ],
  );
  return row!.id;
}

test('03 §10 row 1: content latency p95 > 2000 ms per language in last 15 min', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-17T10:00:00Z');

  // Old > 15 min latency is ignored
  const oldCall = await insertCall(db, s, { language: 'te-IN', createdAt: new Date(now.getTime() - 20 * 60_000) });
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, latency, started_ms, created_at)
     values ($1, $2, 1, 'agent', 'hi', 'te-IN', '{"first_content_sent": 3500}'::jsonb, 100, $3)`,
    [s.tenantId, oldCall, new Date(now.getTime() - 20 * 60_000)],
  );

  // Recent en-IN turns <= 2000 ms do not alert; te-IN turns with p95 > 2000 ms alert only for te-IN
  const enCall = await insertCall(db, s, { language: 'en-IN', createdAt: new Date(now.getTime() - 5 * 60_000) });
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, latency, started_ms, created_at)
     values ($1, $2, 1, 'agent', 'hello', 'en-IN', '{"first_content_sent": 1950}'::jsonb, 100, $3)`,
    [s.tenantId, enCall, new Date(now.getTime() - 5 * 60_000)],
  );

  const teCall = await insertCall(db, s, { language: 'te-IN', createdAt: new Date(now.getTime() - 4 * 60_000) });
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, latency, started_ms, created_at)
     values ($1, $2, 1, 'agent', 'namaste', 'te-IN', '{"first_content_sent": 2350}'::jsonb, 100, $3)`,
    [s.tenantId, teCall, new Date(now.getTime() - 4 * 60_000)],
  );

  const alerts = await evaluateAlerts(db, now);
  const latAlerts = alerts.filter((a) => a.key.startsWith('latency:content_p95:'));
  assert.equal(latAlerts.length, 1);
  assert.equal(latAlerts[0]!.key, 'latency:content_p95:te-IN');
  assert.equal(latAlerts[0]!.severity, 'warn');
  assert.match(latAlerts[0]!.text, /te-IN/);
});

test('03 §10 row 2: error_callback share > 3% in last 15 min', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-17T10:00:00Z');
  const recent = new Date(now.getTime() - 5 * 60_000);

  // 100 calls with 3 error_callback = exactly 3.0% -> no alert
  for (let i = 0; i < 97; i++) await insertCall(db, s, { outcome: 'visit_booked', createdAt: recent, endedAt: recent });
  for (let i = 0; i < 3; i++) await insertCall(db, s, { status: 'failed', outcome: 'error_callback', createdAt: recent, endedAt: recent });

  let alerts = await evaluateAlerts(db, now);
  assert.equal(alerts.some((a) => a.key === 'calls:error_callback_share'), false);

  // 1 more error_callback (4/101 > 3%) -> triggers alert
  await insertCall(db, s, { status: 'failed', outcome: 'error_callback', createdAt: recent, endedAt: recent });
  alerts = await evaluateAlerts(db, now);
  const errAlert = alerts.find((a) => a.key === 'calls:error_callback_share');
  assert.ok(errAlert);
  assert.equal(errAlert.severity, 'page');
});

test('03 §10 row 3: guardrail locked_fact or denied_being_ai triggers on any recent hit', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-17T10:00:00Z');
  const recent = new Date(now.getTime() - 2 * 60_000);
  const callId = await insertCall(db, s, { createdAt: recent, endedAt: recent });

  // Other guardrail hits (e.g. duplicate_question) do not trigger this critical alert
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, guardrail_hits, started_ms, created_at)
     values ($1, $2, 1, 'agent', 'ok', array['duplicate_question'], 100, $3)`,
    [s.tenantId, callId, recent],
  );
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key.startsWith('guardrail:')), false);

  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, guardrail_hits, started_ms, created_at)
     values ($1, $2, 2, 'agent', 'fee', array['locked_fact'], 200, $3),
            ($1, $2, 3, 'agent', 'human', array['denied_being_ai'], 300, $3)`,
    [s.tenantId, callId, recent],
  );

  const alerts = await evaluateAlerts(db, now);
  const locked = alerts.find((a) => a.key === 'guardrail:locked_fact');
  const denied = alerts.find((a) => a.key === 'guardrail:denied_being_ai');
  assert.ok(locked && locked.severity === 'page');
  assert.ok(denied && denied.severity === 'page');

  // > 15 min later with no new hits, it clears
  const later = new Date(now.getTime() + 16 * 60_000);
  assert.equal((await evaluateAlerts(db, later)).some((a) => a.key.startsWith('guardrail:')), false);
});

test('03 §10 row 4: job queue oldest ready job > 60 s', async () => {
  const db = await makeDb();
  const now = new Date('2026-12-17T10:00:00Z');

  // 60 s old is not > 60 s
  await db.query(
    `insert into public.job_queue (kind, payload, status, run_at)
     values ('calls.reap', '{}'::jsonb, 'queued', $1)`,
    [new Date(now.getTime() - 60_000)],
  );
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === 'queue:oldest_ready'), false);

  // 61 s old triggers alert
  await db.query(
    `insert into public.job_queue (kind, payload, status, run_at)
     values ('automations.tick', '{}'::jsonb, 'queued', $1)`,
    [new Date(now.getTime() - 61_000)],
  );
  const alerts = await evaluateAlerts(db, now);
  const qAlert = alerts.find((a) => a.key === 'queue:oldest_ready');
  assert.ok(qAlert && qAlert.severity === 'warn');
});

test('03 §10 row 5: dead jobs trigger on any dead row and clear when resolved', async () => {
  const db = await makeDb();
  const now = new Date('2026-12-17T10:00:00Z');

  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === 'queue:dead_jobs'), false);

  const [job] = await db.query<{ id: number }>(
    `insert into public.job_queue (kind, payload, status, last_error)
     values ('webhook.deliver', '{"delivery_id":"00000000-0000-4000-8000-000000000001"}'::jsonb, 'dead', 'timeout')
     returning id`,
  );
  const alerts = await evaluateAlerts(db, now);
  const deadAlert = alerts.find((a) => a.key === 'queue:dead_jobs');
  assert.ok(deadAlert);
  assert.equal(deadAlert.severity, 'page');

  await db.query(`update public.job_queue set status = 'done' where id = $1`, [job!.id]);
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === 'queue:dead_jobs'), false);
});

test('03 §10 row 6: voice capacity used > 80%', async () => {
  const db = await makeDb();
  const now = new Date('2026-12-17T10:00:00Z');

  // 8 / 10 = 80% -> no alert; stale/draining workers ignored
  await db.query(
    `insert into public.worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('v-1', 'voice', 8, 10, false, $1),
            ('v-drain', 'voice', 9, 10, true, $1),
            ('v-stale', 'voice', 10, 10, false, $2)`,
    [now, new Date(now.getTime() - 120_000)],
  );
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === 'voice:capacity'), false);

  // 9 / 10 = 90% > 80% -> alert
  await db.query(`update public.worker_heartbeats set active_calls = 9 where worker_id = 'v-1'`);
  const alerts = await evaluateAlerts(db, now);
  const cap = alerts.find((a) => a.key === 'voice:capacity');
  assert.ok(cap && cap.severity === 'warn');
  assert.match(cap.text, /90%/);
});

test('03 §10 row 7: calls without a stream >= 3 in 10 min', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-17T10:00:00Z');
  const recent = new Date(now.getTime() - 3 * 60_000);

  // no_answer / provider_busy without stream do NOT count; 2 failed answered calls without stream < 3
  await insertCall(db, s, { status: 'no_answer', answeredAt: null, streamId: null, createdAt: recent, endedAt: recent });
  await insertCall(db, s, { status: 'failed', error: 'provider_busy:capacity', answeredAt: null, streamId: null, createdAt: recent, endedAt: recent });
  await insertCall(db, s, { status: 'failed', answeredAt: recent, streamId: null, createdAt: recent, endedAt: recent });
  await insertCall(db, s, { status: 'failed', answeredAt: recent, streamId: null, createdAt: recent, endedAt: recent });

  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === 'voice:no_stream'), false);

  // 3rd answered call without stream in 10 min -> page
  await insertCall(db, s, { status: 'failed', answeredAt: recent, streamId: null, createdAt: recent, endedAt: recent });
  const alerts = await evaluateAlerts(db, now);
  const noStream = alerts.find((a) => a.key === 'voice:no_stream');
  assert.ok(noStream && noStream.severity === 'page');
});

test('03 §10 row 8: client credits low or used up alerts via evaluateAlerts and credits.alert job', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const now = new Date('2026-12-17T10:00:00Z');

  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key.startsWith('credits:client:')), false);

  // Trigger low credits via ledger -> subscriptions.credit_alert = 'low'
  await db.query(
    `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref)
     values ($1, 'adjustment', 'monthly', -3800, 'test:low')`,
    [s.tenantId],
  );
  await creditAlert(deps, s.tenantId, 'low');
  assert.ok(deps.fake.realtime.some((e) => e.topic === `tenant:${s.tenantId}:live` && e.event === 'credits.updated'));
  assert.ok(deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));

  const alerts = await evaluateAlerts(db, now);
  const low = alerts.find((a) => a.key === `credits:client:${s.tenantId}`);
  assert.ok(low && low.severity === 'warn');

  // Top up back above low threshold -> clears
  await db.query(
    `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref)
     values ($1, 'topup', 'extra', 3000, 'test:topup')`,
    [s.tenantId],
  );
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key === `credits:client:${s.tenantId}`), false);
});

test('03 §10 row 9: credit request open > 2 hours counting 10:00 to 19:00 India time', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });

  // Created at 18:30 IST on Dec 16 (= 13:00 UTC)
  const created = new Date('2026-12-16T13:00:00Z');
  const [reqRow] = await db.query<{ id: string }>(
    `insert into public.credit_requests (tenant_id, requested_by, credits, status, created_at)
     values ($1, $2, 1000, 'open', $3)
     returning id`,
    [s.tenantId, s.adminId, created],
  );

  // At 11:00 IST on Dec 17 (= 05:30 UTC): 30m (Dec 16 18:30-19:00) + 60m (Dec 17 10:00-11:00) = 90m < 120m -> no alert
  const t90m = new Date('2026-12-17T05:30:00Z');
  assert.equal((await evaluateAlerts(db, t90m)).some((a) => a.key.startsWith('credits:request_overdue:')), false);

  // At 11:31 IST on Dec 17 (= 06:01 UTC): 30m + 91m = 121m > 120m -> alerts
  const t121m = new Date('2026-12-17T06:01:00Z');
  const alerts = await evaluateAlerts(db, t121m);
  const reqAlert = alerts.find((a) => a.key === `credits:request_overdue:${reqRow!.id}`);
  assert.ok(reqAlert && reqAlert.severity === 'warn');

  // Approving clears it
  await db.query(`update public.credit_requests set status = 'approved', decided_at = $2 where id = $1`, [reqRow!.id, t121m]);
  assert.equal((await evaluateAlerts(db, t121m)).some((a) => a.key.startsWith('credits:request_overdue:')), false);
});

test('03 §10 row 10: Plivo 1010 or HTTP 402 from Sarvam, Deepgram or OpenRouter pages the owner', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const now = new Date('2026-12-17T10:00:00Z');
  deps.fake.clock.set(now);

  // 1) Plivo 1010 via applyPlivoHangupAction
  const callId = await insertCall(db, s, { status: 'failed', outcome: 'error_callback', createdAt: now, endedAt: now });
  await applyPlivoHangupAction(deps, {
    callId,
    tenantId: s.tenantId,
    leadId: null,
    phoneNumberId: s.numberId,
    telephonyAccountId: s.accountId,
    causeCode: 1010,
    causeName: 'NO_BALANCE',
    now,
  });

  let alerts = await evaluateAlerts(db, now);
  const plivoAlert = alerts.find((a) => a.key === 'provider:no_money:plivo');
  assert.ok(plivoAlert && plivoAlert.severity === 'page');

  // 2) OpenRouter / Sarvam / Deepgram 402 via job_queue / calls.error
  await db.query(
    `insert into public.job_queue (kind, payload, status, last_error, created_at)
     values ('improve.evaluate', '{"call_id":"00000000-0000-4000-8000-000000000001"}'::jsonb, 'queued', 'openrouter 402', $1)`,
    [now],
  );
  await insertCall(db, s, { status: 'failed', error: 'sarvam tts 402', createdAt: now, endedAt: now });
  await insertCall(db, s, { status: 'failed', error: 'deepgram tts 402', createdAt: now, endedAt: now });

  alerts = await evaluateAlerts(db, now);
  assert.equal(alerts.find((a) => a.key === 'provider:no_money:openrouter')?.severity, 'page');
  assert.equal(alerts.find((a) => a.key === 'provider:no_money:sarvam')?.severity, 'page');
  assert.equal(alerts.find((a) => a.key === 'provider:no_money:deepgram')?.severity, 'page');
});

test('03 §10 row 11: leak with severity act (05 §8.4) triggers owner alert; watch-only leaks do not', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-17T10:00:00Z');
  const recent = new Date(now.getTime() - 60 * 60_000);

  // Watch-only leak (estimates_old) does not alert
  await db.query(
    `insert into public.provider_cost_events (idempotency_key, tenant_id, provider, service, purpose, quantity, cost_paise, source, occurred_at)
     values ('est-old-1', $1, 'sarvam', 'stt', 'voice_stt', 10, 100, 'estimated', $2)`,
    [s.tenantId, new Date(now.getTime() - 72 * 3_600_000)],
  );
  assert.equal((await evaluateAlerts(db, now)).some((a) => a.key.startsWith('leak:')), false);

  // 5 silent answered calls > 45 s -> silent_calls leak with severity 'act'
  for (let i = 0; i < 5; i++) {
    await insertCall(db, s, {
      status: 'completed',
      durationSec: 60,
      answeredAt: recent,
      endedAt: new Date(recent.getTime() + 60_000),
      createdAt: recent,
    });
  }

  const alerts = await evaluateAlerts(db, now);
  const actLeak = alerts.find((a) => a.key.startsWith('leak:silent_calls:'));
  assert.ok(actLeak);
  assert.equal(actLeak.severity, 'warn');
  assert.match(actLeak.text, /5 calls were paid for silence/);
});

test('syncAlerts and scheduleTick send notifyOwner once on start and once on end, and surface active alerts on GET /owner/overview', async () => {
  const db = await makeDb();
  const [owner] = await db.query<{ id: string }>(`insert into auth.users (email) values ('owner-health@example.test') returning id`);
  await db.query(`insert into platform_admins (user_id, role) values ($1, 'owner')`, [owner!.id]);

  const webhookPosts: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === 'https://hooks.example.test/owner') {
      webhookPosts.push(String(init?.body ?? ''));
      return new Response('ok', { status: 200 });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const base = fakeDeps();
    const deps = fakeDeps({ db, env: { ...base.env, ALERT_WEBHOOK_URL: 'https://hooks.example.test/owner' } });
    const t0 = new Date('2026-12-17T10:00:00Z');
    deps.fake.clock.set(t0);

    // Trigger dead job alert
    const [job] = await db.query<{ id: number }>(
      `insert into public.job_queue (kind, payload, status, last_error)
       values ('calls.reap', '{}'::jsonb, 'dead', 'boom')
       returning id`,
    );

    // Tick 1: starts -> 1 alert via notifyOwner (realtime + webhook)
    await scheduleTick(db, t0, deps);
    assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert').length, 1);
    assert.equal(webhookPosts.length, 1);

    // Tick 2 (20 s later, still active): no duplicate alert
    const t1 = new Date(t0.getTime() + 20_000);
    deps.fake.clock.set(t1);
    await scheduleTick(db, t1, deps);
    assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert').length, 1);
    assert.equal(webhookPosts.length, 1);

    // Overview API shows the active alert
    const app = buildServer(deps, { checkReplies: true });
    try {
      const token = deps.fake.signIn(owner!.id, { aal: 'aal2' });
      const res1 = await app.inject({ method: 'GET', url: '/api/v1/owner/overview', headers: { authorization: `Bearer ${token}` } });
      assert.equal(res1.statusCode, 200);
      const ov1 = PlatformOverview.parse(res1.json());
      assert.equal(ov1.alerts.length, 1);
      assert.equal(ov1.alerts[0]!.key, 'queue:dead_jobs');
      assert.equal(ov1.alerts[0]!.severity, 'page');

      // Resolve dead job -> Tick 3 (40 s after t0) sends resolved notification ONCE
      await db.query(`update public.job_queue set status = 'done' where id = $1`, [job!.id]);
      const t2 = new Date(t0.getTime() + 40_000);
      deps.fake.clock.set(t2);
      const res = await syncAlerts(deps, t2);
      assert.deepEqual(res, { started: 0, ended: 1, active: 0 });
      const alerts = deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
      assert.equal(alerts.length, 2);
      assert.match(JSON.stringify(alerts[1]!.payload), /Resolved/);
      assert.equal(webhookPosts.length, 2);

      // Tick 4 (50 s after t0): stays silent after resolution
      const t3 = new Date(t0.getTime() + 50_000);
      await syncAlerts(deps, t3);
      assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert').length, 2);
      assert.equal(webhookPosts.length, 2);

      // Overview API no longer shows it
      const res2 = await app.inject({ method: 'GET', url: '/api/v1/owner/overview', headers: { authorization: `Bearer ${token}` } });
      const ov2 = PlatformOverview.parse(res2.json());
      assert.equal(ov2.alerts.length, 0);
    } finally {
      await app.close();
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
