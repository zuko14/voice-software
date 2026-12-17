import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { preview } from '../../src/dialer/campaigns.ts';
import { dispatchOnce } from '../../src/dialer/dispatcher.ts';
import { upsertLeads } from '../../src/leads/dedupe.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { createPlivo } from '../../src/telephony/plivo.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let plivo: FakePlivo;
let baseUrl: string;
const baseClock = new Date('2026-12-15T07:00:00Z'); // Tue 12:30 IST

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_CAMP_TEST', authToken: 'plivo-camp-secret' });
  baseUrl = await plivo.start();
});

after(async () => {
  await plivo.stop();
});

beforeEach(async () => {
  plivo.requests = [];
  plivo.calls.clear();
  plivo.nextFault = null;
  await db.query(`update public.campaigns set status = 'paused' where status in ('running', 'scheduled')`);
  await db.query(`update public.calls set status = 'completed' where status in ('dialing', 'ringing', 'in_progress', 'transferring')`);
});

async function setup(opts: { features?: string[]; leads?: number } = {}) {
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date(baseClock));
  deps.telephony = createPlivo(deps, { baseUrl });

  const s = await seedTenant(db, { leads: opts.leads ?? 0 });
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into public.secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  const [existingAcc] = await db.query<{ id: string }>(`select id from public.telephony_accounts where auth_id = $1`, [plivo.authId]);
  if (existingAcc) {
    await db.query(`update public.phone_numbers set telephony_account_id = $1 where id = $2`, [existingAcc.id, s.numberId]);
    s.accountId = existingAcc.id;
  }
  await db.query(
    `update public.telephony_accounts
     set auth_id = $1, secret_id = $2, max_concurrent_calls = 100, bucket_capacity = 100, tokens = 100, refill_per_sec = 50, refilled_at = $3, paused_until = null
     where id = $4`,
    [plivo.authId, sec!.id, deps.now(), s.accountId],
  );
  await db.query(
    `update public.tenant_limits set max_concurrent_calls = 50, max_daily_calls = 5000${opts.features ? ', features = $2::text[]' : ''} where tenant_id = $1`,
    opts.features ? [s.tenantId, opts.features] : [s.tenantId],
  );

  const tpl = structuredClone(getTemplate('education')!.spec);
  tpl.missions.push({
    ...tpl.missions[0]!,
    id: 'fee_reminder',
    label: 'Fee Reminder',
    direction: 'outbound',
    purpose: 'service',
  });
  const verId = randomUUID();
  await db.query(
    `insert into public.agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4::jsonb, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update public.agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  const app = buildServer(deps, { checkReplies: true });
  return { deps, app, s, tpl, mission: tpl.missions[0]!.id };
}

function baseSave(ctx: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown> = {}) {
  return {
    name: 'December Batch',
    kind: 'bulk',
    mission: ctx.mission,
    brief: 'Invite parents to weekend trial',
    agent_id: ctx.s.agentId,
    phone_number_id: ctx.s.numberId,
    priority: 5,
    max_concurrent: 10,
    timezone: 'Asia/Kolkata',
    window_start: '10:00',
    window_end: '20:00',
    days_of_week: [1, 2, 3, 4, 5, 6],
    blackout_dates: [],
    retry_policy: { max_attempts: 4, no_answer_min: [60, 240, 1440], busy_min: [15, 60, 240], failed_min: [10, 60] },
    starts_at: null,
    ends_at: null,
    pilot_size: 20,
    max_new_per_day: null,
    missed_call_template_id: null,
    audience: {},
    ...over,
  };
}

async function api(
  ctx: Awaited<ReturnType<typeof setup>>,
  userId: string,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const token = ctx.deps.fake.signIn(userId);
  return ctx.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': ctx.s.tenantId, ...headers },
    payload,
  });
}

async function makeBatch(tenantId: string, label: string, phones: string[], opts: { consent?: string; dnc?: string[] } = {}) {
  const [b] = await db.query<{ id: string }>(
    `insert into public.lead_batches (tenant_id, source, label, consent_basis, consent_note, status)
     values ($1, 'csv', $2, $3, 'CSV upload', 'ready') returning id`,
    [tenantId, label, opts.consent ?? 'explicit'],
  );
  await upsertLeads(db, {
    tenantId,
    batchId: b!.id,
    consent: { basis: opts.consent ?? 'explicit', at: new Date(baseClock), proof: 'CSV upload' },
    rows: phones.map((p, i) => ({ phone: p, name: `Lead ${i + 1}`, attributes: {} })),
  });
  for (const dncPhone of opts.dnc ?? []) {
    await db.query(`insert into public.dnc_registry (tenant_id, phone_e164, reason) values ($1, $2, 'caller_request') on conflict do nothing`, [tenantId, dncPhone]);
  }
  return b!.id;
}

test('preview counts reasons with dial_block_reason in < 2 s for 10,000 leads, computes credits range, and never refuses low credits', async () => {
  const ctx = await setup();
  const [b] = await db.query<{ id: string }>(
    `insert into public.lead_batches (tenant_id, source, label, consent_basis, consent_note, status)
     values ($1, 'csv', 'Big 10k', 'explicit', 'Import', 'ready') returning id`,
    [ctx.s.tenantId],
  );
  // Insert 10,000 leads: 9,850 callable, 100 DNC, 50 invalid
  await db.query(
    `insert into public.leads (tenant_id, phone_e164, name, batch_id, consent_basis, consent_at, stage)
     select $1, '+9197' || lpad(g::text, 8, '0'), 'Bulk ' || g, $2, 'explicit', $3::timestamptz,
            case when g > 9950 then 'invalid' else 'new' end
     from generate_series(1, 10000) g`,
    [ctx.s.tenantId, b!.id, baseClock],
  );
  await db.query(
    `insert into public.dnc_registry (tenant_id, phone_e164, reason)
     select $1, '+9197' || lpad(g::text, 8, '0'), 'admin' from generate_series(9851, 9950) g`,
    [ctx.s.tenantId],
  );

  // Set credits to 100 (too few, but preview must succeed with enough: false)
  await db.query(`update public.subscriptions set monthly_left = 100, extra_left = 0 where tenant_id = $1`, [ctx.s.tenantId]);

  const t0 = performance.now();
  const res = await preview(db, ctx.s.tenantId, baseSave(ctx, { window_start: '08:00', window_end: '22:00', audience: { batch_ids: [b!.id] } }) as never, baseClock);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 2000, `10k preview took ${elapsedMs.toFixed(0)} ms (limit 2000 ms)`);
  assert.equal(res.total, 10000);
  assert.equal(res.callable_now, 9850);
  assert.deepEqual(
    res.blocked.slice().sort((a, b) => a.reason.localeCompare(b.reason)),
    [
      { reason: 'dnc', count: 100 },
      { reason: 'lead_invalid', count: 50 },
    ],
  );
  assert.deepEqual(res.window, { start: '10:00', end: '21:00', clamped: true });
  assert.equal(res.credits.available, 100);
  assert.equal(res.credits.enough, false);
  assert.equal(res.eta.limited_by, 'credits');
  // Before 20 settled calls: 3 to 4 credits per expected connected call (9850 * 0.45 = 4432.5)
  assert.ok(res.credits.low >= 13_000 && res.credits.low <= 13_500, `low=${res.credits.low}`);
  assert.ok(res.credits.high >= 17_500 && res.credits.high <= 18_000, `high=${res.credits.high}`);

  // Insert 20 settled connected calls (6 credits each) + 25 unanswered calls -> connectRate ~0.444, avg 6 credits ±25%
  for (let i = 0; i < 45; i++) {
    const answered = i < 20;
    await db.query(
      `insert into public.calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, answered_at, credits_used, credits_settled_at, created_at)
       values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        ctx.s.tenantId,
        ctx.s.agentId,
        ctx.s.agentVersionId,
        ctx.s.numberId,
        ctx.s.accountId,
        ctx.mission,
        `+9196000000${String(i).padStart(2, '0')}`,
        answered ? 'completed' : 'no_answer',
        answered ? baseClock : null,
        answered ? 6 : 0,
        answered ? baseClock : null,
        baseClock,
      ],
    );
  }
  const res2 = await preview(db, ctx.s.tenantId, baseSave(ctx, { audience: { batch_ids: [b!.id] } }) as never, baseClock);
  // 9850 * (20/45) * 6 = 26266.7; ±25% -> ~19700 .. ~32833
  assert.ok(res2.credits.low >= 19_000 && res2.credits.low <= 20_500, `low2=${res2.credits.low}`);
  assert.ok(res2.credits.high >= 32_000 && res2.credits.high <= 33_500, `high2=${res2.credits.high}`);
});

test('POST/GET/PATCH campaigns: clamps window, copies purpose, enforces wave & file row order, and restricts edits while running', async () => {
  const ctx = await setup();
  const b1 = await makeBatch(ctx.s.tenantId, 'Monday List', ['+919811111101', '+919811111102', '+919811111103']);
  // Overlap phone +919811111103 in b2 -> stays in b1 (wave 1)
  const b2 = await makeBatch(ctx.s.tenantId, 'Old List', ['+919811111103', '+919811111104']);
  const b3 = await makeBatch(ctx.s.tenantId, 'Extra List', ['+919811111105']);

  // Client tries to pass purpose: 'service' for a promotional mission & wide hours 07:00-23:00
  const createRes = await api(
    ctx,
    ctx.s.supervisorId,
    'POST',
    '/api/v1/campaigns',
    baseSave(ctx, {
      purpose: 'service',
      window_start: '07:00',
      window_end: '23:00',
      pilot_size: null,
      audience: { batch_ids: [b1, b2] },
    }),
    { 'idempotency-key': 'camp-create-1' },
  );
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json<{ id: string; window: { start: string; end: string; clamped: boolean } }>();
  assert.deepEqual(created.window, { start: '10:00', end: '21:00', clamped: true });

  // Double-click Idempotency-Key returns same id
  const createReplay = await api(
    ctx,
    ctx.s.supervisorId,
    'POST',
    '/api/v1/campaigns',
    baseSave(ctx, {
      purpose: 'service',
      window_start: '07:00',
      window_end: '23:00',
      pilot_size: null,
      audience: { batch_ids: [b1, b2] },
    }),
    { 'idempotency-key': 'camp-create-1' },
  );
  assert.equal(createReplay.statusCode, 200);
  assert.equal(createReplay.json<{ id: string }>().id, created.id);

  // Detail shows clamped settings and copied purpose ('promotional')
  const detail = await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns/${created.id}`);
  assert.equal(detail.statusCode, 200);
  const d = detail.json<{ campaign: { purpose: string; total: number; pending: number }; settings: { window_start: string; window_end: string }; batches: Array<{ wave: number; label: string; total: number }> }>();
  assert.equal(d.campaign.purpose, 'promotional');
  assert.equal(d.campaign.total, 4);
  assert.equal(d.settings.window_start, '10:00');
  assert.equal(d.settings.window_end, '21:00');
  assert.deepEqual(
    d.batches.map((b) => ({ wave: b.wave, total: b.total })),
    [
      { wave: 1, total: 3 },
      { wave: 2, total: 1 },
    ],
  );

  // Launch campaign -> next_attempt_at preserves file row order (launchAt + row ms)
  const launchRes = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${created.id}/action`, { action: 'launch' });
  assert.equal(launchRes.statusCode, 200);
  assert.equal(launchRes.json().status, 'running');

  const wave1Rows = await db.query<{ phone_e164: string; wave: number; next_attempt_at: Date }>(
    `select l.phone_e164, cl.wave, cl.next_attempt_at
     from public.campaign_leads cl join public.leads l on l.id = cl.lead_id
     where cl.campaign_id = $1
     order by cl.wave, cl.next_attempt_at`,
    [created.id],
  );
  assert.deepEqual(
    wave1Rows.map((r) => [r.phone_e164, r.wave]),
    [
      ['+919811111101', 1],
      ['+919811111102', 1],
      ['+919811111103', 1],
      ['+919811111104', 2],
    ],
  );
  assert.equal(wave1Rows[1]!.next_attempt_at.getTime() - wave1Rows[0]!.next_attempt_at.getTime(), 1);
  assert.equal(wave1Rows[2]!.next_attempt_at.getTime() - wave1Rows[1]!.next_attempt_at.getTime(), 1);

  // Running campaign CANNOT change mission or caller ID -> 409 conflict
  const badPatch = await api(
    ctx,
    ctx.s.supervisorId,
    'PATCH',
    `/api/v1/campaigns/${created.id}`,
    baseSave(ctx, { mission: 'fee_reminder', window_start: '11:00', window_end: '19:00' }),
  );
  assert.equal(badPatch.statusCode, 409);

  // Running campaign CAN change lines, hours, and add leads via audience
  const okPatch = await api(
    ctx,
    ctx.s.supervisorId,
    'PATCH',
    `/api/v1/campaigns/${created.id}`,
    baseSave(ctx, { max_concurrent: 15, window_start: '09:00', window_end: '19:00', audience: { batch_ids: [b3] } }),
  );
  assert.equal(okPatch.statusCode, 200);
  assert.deepEqual(okPatch.json().window, { start: '10:00', end: '19:00', clamped: true });
  const afterPatch = await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns/${created.id}`);
  assert.equal(afterPatch.json().campaign.total, 5);
  assert.equal(afterPatch.json().settings.max_concurrent, 15);
});

test('launch checks feature, live agent, allowed number, callable leads, 0 credits, 8:55 pm carry-over, and version purpose isolation', async () => {
  // 1. Missing campaigns feature -> 403 forbidden
  const noFeat = await setup({ features: ['inbound'] });
  const fRes = await api(noFeat, noFeat.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(noFeat));
  assert.equal(fRes.statusCode, 403);
  assert.equal(fRes.json().error.code, 'forbidden');

  const ctx = await setup();
  const b = await makeBatch(ctx.s.tenantId, 'Valid Batch', ['+919822222201', '+919822222202']);

  // Create promotional campaign
  const cRes = await api(
    ctx,
    ctx.s.supervisorId,
    'POST',
    '/api/v1/campaigns',
    baseSave(ctx, { window_start: '10:00', window_end: '21:00', pilot_size: null, audience: { batch_ids: [b] } }),
  );
  const campId = cRes.json<{ id: string }>().id;

  // Launch with 0 credits -> 402 no_credits
  await db.query(`update public.subscriptions set monthly_left = 0, extra_left = 0 where tenant_id = $1`, [ctx.s.tenantId]);
  const noCred = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'launch' });
  assert.equal(noCred.statusCode, 402);
  assert.equal(noCred.json().error.code, 'no_credits');
  await db.query(`update public.subscriptions set monthly_left = 5000 where tenant_id = $1`, [ctx.s.tenantId]);

  // Launch with unpublished agent -> 422
  await db.query(`update public.agents set live_version_id = null where id = $1`, [ctx.s.agentId]);
  const noAgent = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'launch' });
  assert.equal(noAgent.statusCode, 422);
  await db.query(`update public.agents set live_version_id = $2 where id = $1`, [ctx.s.agentId, ctx.s.agentVersionId]);

  // Launch with wrong number series for promotional (1600) -> blocked
  const [svcNum] = await db.query<{ id: string }>(
    `insert into public.phone_numbers (telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at)
     values ($1, $2, '+911600999001', '1600', 'service', '2026-11-01') returning id`,
    [ctx.s.accountId, ctx.s.tenantId],
  );
  const badNumCamp = (
    await api(ctx, ctx.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(ctx, { phone_number_id: svcNum!.id, audience: { batch_ids: [b] } }))
  ).json<{ id: string }>().id;
  const badNumLaunch = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${badNumCamp}/action`, { action: 'launch' });
  assert.equal(badNumLaunch.statusCode, 409);
  assert.equal(badNumLaunch.json().error.code, 'call_blocked');

  // Empty/un-callable batch -> 422 validation_failed
  const emptyCamp = (await api(ctx, ctx.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(ctx, { audience: {} }))).json<{ id: string }>().id;
  const emptyLaunch = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${emptyCamp}/action`, { action: 'launch' });
  assert.equal(emptyLaunch.statusCode, 422);

  // Launch at 8:55 pm IST (15:25 UTC) -> carries over eta_at to next morning
  ctx.deps.fake.clock.set(new Date('2026-12-15T15:25:00Z')); // Tue 20:55 IST
  const nightLaunch = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'launch' });
  assert.equal(nightLaunch.statusCode, 200);
  const row = nightLaunch.json<{ status: string; eta_at: string | null }>();
  assert.equal(row.status, 'running');
  assert.ok(row.eta_at);

  // Changing the mission's purpose in a new live version does NOT change the running campaign's purpose
  const newSpec = structuredClone(ctx.tpl);
  newSpec.missions[0]!.purpose = 'service';
  const v3 = randomUUID();
  await db.query(
    `insert into public.agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 3, 'published', $4::jsonb, 'h-v3')`,
    [v3, ctx.s.tenantId, ctx.s.agentId, JSON.stringify(newSpec)],
  );
  await db.query(`update public.agents set live_version_id = $2 where id = $1`, [ctx.s.agentId, v3]);

  const viewerId = (await db.query<{ id: string }>(`insert into auth.users(email) values($1) returning id`, [`viewer-${randomUUID()}@example.test`]))[0]!.id;
  await db.query(`insert into public.memberships (tenant_id, user_id, role) values ($1, $2, 'viewer')`, [ctx.s.tenantId, viewerId]);
  const afterV3 = await api(ctx, viewerId, 'GET', `/api/v1/campaigns/${campId}`);
  assert.equal(afterV3.statusCode, 200);
  assert.equal(afterV3.json().campaign.purpose, 'promotional');
});

test('pilot_size pauses after N calls, resume clears it (and fails on 0 credits), cancel leaves live calls, completion & detail breakdowns', async () => {
  const ctx = await setup();
  // Seed voice heartbeat so dispatchOnce can dial
  await db.query(
    `insert into public.worker_heartbeats (worker_id, service, capacity, active_calls, draining, seen_at)
     values ('voice-camp-1', 'voice', 50, 0, false, $1::timestamptz)
     on conflict (worker_id) do update set seen_at = $1::timestamptz, active_calls = 0, draining = false`,
    [ctx.deps.now()],
  );

  // Create batch of 30 leads
  const phones = Array.from({ length: 30 }, (_, i) => `+91983333${String(i).padStart(4, '0')}`);
  const b = await makeBatch(ctx.s.tenantId, 'Pilot 30', phones);
  const campId = (
    await api(
      ctx,
      ctx.s.supervisorId,
      'POST',
      '/api/v1/campaigns',
      baseSave(ctx, { max_concurrent: 20, pilot_size: 20, audience: { batch_ids: [b] } }),
    )
  ).json<{ id: string }>().id;

  await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'launch' });
  ctx.deps.fake.clock.advance(1000); // next_attempt_at = launch + 0..29 ms; 1s tick puts all rows due

  // First dispatch claims 20 leads (CLAIM_LIMIT = 20 = pilot_size)
  const d1 = await dispatchOnce(ctx.deps);
  assert.equal(d1.claimed, 20);
  assert.equal(d1.placed, 20);

  // Finish those 20 calls: 5 answered (1 win), 15 no_answer
  const pilotCalls = await db.query<{ id: string; campaign_lead_id: string }>(
    `select id, campaign_lead_id from public.calls where campaign_id = $1`,
    [campId],
  );
  assert.equal(pilotCalls.length, 20);
  const winKey = ctx.tpl.outcomes.find((o) => o.win)!.key;

  for (let i = 0; i < pilotCalls.length; i++) {
    const c = pilotCalls[i]!;
    if (i < 5) {
      const outcome = i === 0 ? winKey : 'not_interested';
      await db.query(
        `update public.calls set status = 'completed', stream_id = 'stream-' || $1, answered_at = $2, ended_at = $2, outcome = $3, recording_path = $4 where id = $1`,
        [c.id, ctx.deps.now(), outcome, `recordings/${ctx.s.tenantId}/${c.id}.wav`],
      );
      await db.query(`update public.campaign_leads set state = 'done', outcome = $2 where id = $1`, [c.campaign_lead_id, outcome]);
      await db.query(
        `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, campaign_id, call_id)
         values ($1, 'call', 'monthly', -3, $2, $3, $4)`,
        [ctx.s.tenantId, `call:${c.id}`, campId, c.id],
      );
    } else {
      await db.query(`update public.calls set status = 'no_answer', ended_at = $2 where id = $1`, [c.id, ctx.deps.now()]);
      await db.query(
        `update public.campaign_leads set state = 'retry_wait', next_attempt_at = $2 where id = $1`,
        [c.campaign_lead_id, new Date(ctx.deps.now().getTime() + 3_600_000)],
      );
    }
  }

  // Next dispatch triggers claim_dials pilot pause!
  const d2 = await dispatchOnce(ctx.deps);
  assert.equal(d2.claimed, 0);

  const det1 = (await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns/${campId}`)).json<{
    campaign: { status: string; pause_reason: string | null; pending: number; done: number; wins: number };
    credits_used: number;
    waiting: Array<{ reason: string; count: number }>;
    pilot: { size: number; called: number; answered: number; wins: number; to_listen: string[] } | null;
  }>();
  assert.equal(det1.campaign.status, 'paused');
  assert.equal(det1.campaign.pause_reason, 'pilot');
  assert.equal(det1.credits_used, 15);
  assert.equal(det1.pilot?.size, 20);
  assert.equal(det1.pilot?.called, 20);
  assert.equal(det1.pilot?.answered, 5);
  assert.equal(det1.pilot?.wins, 1);
  assert.equal(det1.pilot?.to_listen.length, 5);
  // Waiting adds up to everyone not finished: 10 pending (first_call) + 15 retry_wait (no_answer) = 25
  const waitSum = det1.waiting.reduce((s, w) => s + w.count, 0);
  assert.equal(waitSum, 25);
  assert.equal(det1.campaign.pending, 25);

  // Resume with 0 credits -> 402 no_credits
  await db.query(`update public.subscriptions set monthly_left = 0, extra_left = 0 where tenant_id = $1`, [ctx.s.tenantId]);
  const resNoCred = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'resume' });
  assert.equal(resNoCred.statusCode, 402);
  await db.query(`update public.subscriptions set monthly_left = 5000 where tenant_id = $1`, [ctx.s.tenantId]);

  // Resume clears pilot_size and resumes remaining 10 leads
  const resumed = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'resume' });
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.json().status, 'running');
  assert.equal(resumed.json().pause_reason, null);

  const d3 = await dispatchOnce(ctx.deps);
  assert.equal(d3.claimed, 10);

  // Cancel lets the 10 live calls stay dialing/in_call and marks the 15 retry_wait rows canceled
  const canceled = await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${campId}/action`, { action: 'cancel' });
  assert.equal(canceled.statusCode, 200);
  assert.equal(canceled.json().status, 'canceled');
  assert.equal(canceled.json().active, 10);

  // Also test automatic completion when nothing is pending or active on a running bulk campaign
  const bDone = await makeBatch(ctx.s.tenantId, 'Done Batch', ['+919844444401']);
  const cDoneId = (
    await api(ctx, ctx.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(ctx, { pilot_size: null, audience: { batch_ids: [bDone] } }))
  ).json<{ id: string }>().id;
  await api(ctx, ctx.s.supervisorId, 'POST', `/api/v1/campaigns/${cDoneId}/action`, { action: 'launch' });
  await db.query(`update public.campaign_leads set state = 'done' where campaign_id = $1`, [cDoneId]);
  await dispatchOnce(ctx.deps);
  const doneRow = (await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns/${cDoneId}`)).json<{ campaign: { status: string } }>();
  assert.equal(doneRow.campaign.status, 'completed');
});

test('GET /api/v1/campaigns pages newest first and CampaignDetail.waiting covers all 6 waiting reasons', async () => {
  const ctx = await setup();
  const b = await makeBatch(ctx.s.tenantId, 'Wait Batch', [
    '+919855550001',
    '+919855550002',
    '+919855550003',
    '+919855550004',
    '+919855550005',
    '+919855550006',
  ]);
  const c1 = (await api(ctx, ctx.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(ctx, { name: 'First', audience: { batch_ids: [b] } }))).json<{ id: string }>().id;
  ctx.deps.fake.clock.advance(5000);
  const c2 = (await api(ctx, ctx.s.supervisorId, 'POST', '/api/v1/campaigns', baseSave(ctx, { name: 'Second', audience: {} }))).json<{ id: string }>().id;

  const p1 = (await api(ctx, ctx.s.adminId, 'GET', '/api/v1/campaigns?limit=1')).json<{ items: Array<{ id: string }>; next_cursor: string | null }>();
  assert.equal(p1.items.length, 1);
  assert.equal(p1.items[0]!.id, c2);
  assert.ok(p1.next_cursor);
  const p2 = (await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns?limit=1&cursor=${encodeURIComponent(p1.next_cursor!)}`)).json<{ items: Array<{ id: string }> }>();
  assert.equal(p2.items[0]!.id, c1);

  const clRows = await db.query<{ id: string; lead_id: string }>(
    `select id, lead_id from public.campaign_leads where campaign_id = $1 order by next_attempt_at`,
    [c1],
  );
  const mkCall = async (idx: number, status: string, outcome: string | null) => {
    const [call] = await db.query<{ id: string }>(
      `insert into public.calls (tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome)
       values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [ctx.s.tenantId, c1, clRows[idx]!.id, clRows[idx]!.lead_id, ctx.s.agentId, ctx.s.agentVersionId, ctx.s.numberId, ctx.s.accountId, ctx.mission, `+91985555000${idx + 1}`, status, outcome],
    );
    return call!.id;
  };
  // 0: pending (first_call), 1: no_answer, 2: busy, 3: failed, 4: callback, 5: line_dropped
  const cNoAns = await mkCall(1, 'no_answer', 'no_response');
  const cBusy = await mkCall(2, 'busy', null);
  const cFail = await mkCall(3, 'failed', 'error_callback');
  const cCb = await mkCall(4, 'completed', 'callback');
  const cDrop = await mkCall(5, 'completed', 'incomplete');
  await db.query(`update public.campaign_leads set state = 'retry_wait', last_call_id = $2 where id = $1`, [clRows[1]!.id, cNoAns]);
  await db.query(`update public.campaign_leads set state = 'retry_wait', last_call_id = $2 where id = $1`, [clRows[2]!.id, cBusy]);
  await db.query(`update public.campaign_leads set state = 'retry_wait', last_call_id = $2 where id = $1`, [clRows[3]!.id, cFail]);
  await db.query(`update public.campaign_leads set state = 'callback_wait', last_call_id = $2 where id = $1`, [clRows[4]!.id, cCb]);
  await db.query(`update public.campaign_leads set state = 'callback_wait', last_call_id = $2 where id = $1`, [clRows[5]!.id, cDrop]);

  const det = (await api(ctx, ctx.s.adminId, 'GET', `/api/v1/campaigns/${c1}`)).json<{
    campaign: { pending: number };
    waiting: Array<{ reason: string; count: number; next_at: string | null }>;
  }>();
  assert.equal(det.campaign.pending, 6);
  const reasons = new Map(det.waiting.map((w) => [w.reason, w.count]));
  assert.deepEqual(Object.fromEntries(reasons), {
    first_call: 1,
    no_answer: 1,
    busy: 1,
    failed: 1,
    callback: 1,
    line_dropped: 1,
  });
});
