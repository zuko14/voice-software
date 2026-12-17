import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { callNow } from '../../src/dialer/call-now.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createPlivo } from '../../src/telephony/plivo.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let plivo: FakePlivo;
let baseUrl: string;
const baseClock = new Date('2026-12-15T07:00:00Z'); // Tue 12:30 IST (inside legal hours)

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_CALL_NOW_TEST', authToken: 'plivo-call-now-secret' });
  baseUrl = await plivo.start();
});

after(async () => {
  await plivo.stop();
});

beforeEach(async () => {
  plivo.requests = [];
  plivo.calls.clear();
  plivo.nextFault = null;
  await db.query(`update public.calls set status = 'completed' where status in ('dialing', 'ringing', 'in_progress', 'transferring')`);
  await db.query(`update public.compliance_rules set inquiry_valid_days = 7 where purpose = 'promotional'`);
});

async function setup(opts: {
  maxConcurrent?: number;
  reservedLines?: number;
  maxDailyCalls?: number;
  acctMax?: number;
  seriesMax?: Record<string, number>;
  tokens?: number;
  mayTransfer?: boolean;
  serviceMission?: boolean;
  inboundOnlyMission?: boolean;
} = {}) {
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date(baseClock));
  deps.telephony = createPlivo(deps, { baseUrl });

  const s = await seedTenant(db, { leads: 2 });
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into public.secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  const [existingAcc] = await db.query<{ id: string }>(`select id from public.telephony_accounts where auth_id = $1`, [plivo.authId]);
  if (existingAcc) {
    await db.query(`update public.phone_numbers set telephony_account_id = $1 where id = $2`, [existingAcc.id, s.numberId]);
    s.accountId = existingAcc.id;
  }
  await db.query(
    `update public.telephony_accounts
     set auth_id = $1, secret_id = $2, max_concurrent_calls = $3, series_max = $4::jsonb,
         bucket_capacity = 50, tokens = $5, refill_per_sec = 50, refilled_at = $6, paused_until = null
     where id = $7`,
    [
      plivo.authId,
      sec!.id,
      opts.acctMax ?? 50,
      JSON.stringify(opts.seriesMax ?? {}),
      opts.tokens ?? 50,
      deps.now(),
      s.accountId,
    ],
  );

  await db.query(
    `update public.tenant_limits
     set max_concurrent_calls = $2, inbound_reserved_lines = $3, max_daily_calls = $4
     where tenant_id = $1`,
    [s.tenantId, opts.maxConcurrent ?? 20, opts.reservedLines ?? 0, opts.maxDailyCalls ?? 5000],
  );

  const tpl = structuredClone(getTemplate('education')!.spec);
  if (opts.mayTransfer) tpl.transfer = { enabled: true, to: '+919876500000', when: ['asks for human'] };
  if (opts.serviceMission) {
    tpl.missions.push({
      ...tpl.missions[0]!,
      id: 'support_followup',
      label: 'Support Follow-up',
      direction: 'outbound',
      purpose: 'service',
    });
  }
  if (opts.inboundOnlyMission) {
    tpl.missions.push({
      ...tpl.missions[0]!,
      id: 'inbound_desk',
      label: 'Inbound Desk',
      direction: 'inbound',
      purpose: 'service',
    });
  }

  const verId = randomUUID();
  await db.query(
    `insert into public.agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4::jsonb, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update public.agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  const app = buildServer(deps, { checkReplies: true });
  return { deps, app, s, mission: tpl.missions[0]!.id };
}

async function req(
  ctx: Awaited<ReturnType<typeof setup>>,
  userId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const token = ctx.deps.fake.signIn(userId);
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/calls',
    headers: {
      authorization: `Bearer ${token}`,
      'x-tenant-id': ctx.s.tenantId,
      ...headers,
    },
    payload: body,
  });
}

test('POST /api/v1/calls places a single outbound call, reserves credits, audits call.allowed, and sends Plivo request', async () => {
  const ctx = await setup();
  const res = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '9876543210',
    name: 'Asha Rao',
    consent_basis: 'explicit',
    consent_note: 'Asked for callback via WhatsApp',
  });
  assert.equal(res.statusCode, 200);
  const { id } = res.json<{ id: string }>();
  assert.ok(id);

  const [call] = await db.query<{
    direction: string;
    status: string;
    customer_phone: string;
    mission: string;
    agent_id: string;
    agent_version_id: string;
    phone_number_id: string;
    reserved_credits: number;
    provider_request_id: string | null;
    lead_id: string | null;
  }>(`select direction, status, customer_phone, mission, agent_id, agent_version_id, phone_number_id, reserved_credits, provider_request_id, lead_id from public.calls where id = $1`, [id]);

  assert.equal(call?.direction, 'outbound');
  assert.equal(call?.status, 'dialing');
  assert.equal(call?.customer_phone, '+919876543210');
  assert.equal(call?.mission, ctx.mission);
  assert.equal(call?.agent_id, ctx.s.agentId);
  assert.equal(call?.agent_version_id, ctx.s.agentVersionId);
  assert.equal(call?.phone_number_id, ctx.s.numberId);
  assert.ok((call?.reserved_credits ?? 0) > 0);
  assert.ok(call?.provider_request_id);
  assert.ok(call?.lead_id);

  const [lead] = await db.query<{ name: string; consent_basis: string; consent_proof: string }>(
    `select name, consent_basis, consent_proof from public.leads where id = $1`,
    [call!.lead_id],
  );
  assert.equal(lead?.name, 'Asha Rao');
  assert.equal(lead?.consent_basis, 'explicit');
  assert.equal(lead?.consent_proof, 'Asked for callback via WhatsApp');

  const audits = await db.query<{ action: string; detail: { purpose?: string; consent_basis?: string } }>(
    `select action, detail from public.audit_log where tenant_id = $1 and action = 'call.allowed'`,
    [ctx.s.tenantId],
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.detail?.purpose, 'promotional');
  assert.equal(audits[0]?.detail?.consent_basis, 'explicit');

  const placeReqs = plivo.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/Call/'));
  assert.equal(placeReqs.length, 1);
  const plivoBody = placeReqs[0]!.body as Record<string, unknown>;
  assert.equal(plivoBody.to, '+919876543210');
  assert.equal(plivoBody.machine_detection, undefined);
});

test('purpose comes from the mission: service mission cannot use 140 number, works with 1600 number, inbound mission rejected', async () => {
  const ctx = await setup({ serviceMission: true, inboundOnlyMission: true });

  // Service mission on 140 number -> call_blocked + number_series_not_allowed
  const blocked = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: 'support_followup',
    phone_number_id: ctx.s.numberId,
    phone: '+919876543211',
    name: 'Kiran',
    consent_basis: 'existing_customer',
    consent_note: 'Existing student query',
  });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error.code, 'call_blocked');
  assert.equal(blocked.json().error.details.reason, 'number_series_not_allowed');
  assert.equal(
    blocked.json().error.message,
    "This caller ID isn't approved for this type of call. Ask your account manager for a 140-series number.",
  );

  // Add a 1600 service number and verify it succeeds
  const [svcNum] = await db.query<{ id: string }>(
    `insert into public.phone_numbers (telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at)
     values ($1, $2, $3, '1600', 'service', '2026-11-01') returning id`,
    [ctx.s.accountId, ctx.s.tenantId, `+911600${randomUUID().slice(0, 6).replace(/[^0-9]/g, '1').padEnd(6, '1')}`],
  );
  const ok = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: 'support_followup',
    phone_number_id: svcNum!.id,
    phone: '+919876543211',
    name: 'Kiran',
    consent_basis: 'existing_customer',
    consent_note: 'Existing student query',
  });
  assert.equal(ok.statusCode, 200);

  // Inbound-only mission cannot dial out
  const inboundOnly = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: 'inbound_desk',
    phone_number_id: svcNum!.id,
    phone: '+919876543212',
    name: 'Meera',
    consent_basis: 'explicit',
    consent_note: 'Inbound test',
  });
  assert.equal(inboundOnly.statusCode, 422);
  assert.equal(inboundOnly.json().error.code, 'validation_failed');
});

test('blocked reasons return call_blocked with exact screen text of 06 §7 and no_credits returns 402', async () => {
  const ctx = await setup();

  // 1. DNC
  await db.query(`insert into public.dnc_registry (tenant_id, phone_e164, reason) values ($1, '+919876543220', 'caller_request')`, [ctx.s.tenantId]);
  const dncRes = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543220',
    name: 'DNC Person',
    consent_basis: 'explicit',
    consent_note: 'Test DNC',
  });
  assert.equal(dncRes.statusCode, 409);
  assert.equal(dncRes.json().error.code, 'call_blocked');
  assert.equal(dncRes.json().error.details.reason, 'dnc');
  assert.equal(dncRes.json().error.message, "This person asked not to be called. We can't dial them.");

  // 2. Outside legal hours (23:30 IST = 18:00 UTC)
  ctx.deps.fake.clock.set(new Date('2026-12-15T18:00:00Z'));
  const hoursRes = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543221',
    name: 'Late Person',
    consent_basis: 'explicit',
    consent_note: 'Test hours',
  });
  assert.equal(hoursRes.statusCode, 409);
  assert.equal(hoursRes.json().error.code, 'call_blocked');
  assert.equal(hoursRes.json().error.details.reason, 'outside_legal_hours');
  assert.equal(hoursRes.json().error.message, "Calls to this person are allowed only between the legal hours. We'll try in the next window.");
  ctx.deps.fake.clock.set(new Date(baseClock));

  // 3. A2P not declared
  await db.query(`update public.phone_numbers set a2p_declared_at = null where id = $1`, [ctx.s.numberId]);
  const a2pRes = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543222',
    name: 'A2P Test',
    consent_basis: 'explicit',
    consent_note: 'Test A2P',
  });
  assert.equal(a2pRes.statusCode, 409);
  assert.equal(a2pRes.json().error.code, 'call_blocked');
  assert.equal(a2pRes.json().error.details.reason, 'a2p_not_declared');
  assert.equal(a2pRes.json().error.message, "This number hasn't been declared for automated calling yet. Your account manager is handling it.");
  await db.query(`update public.phone_numbers set a2p_declared_at = '2026-11-01' where id = $1`, [ctx.s.numberId]);

  // 4. Inquiry expired (via inquiry_valid_days = -1 and carrier_dnd_scrub = false so DND-clear doesn't bypass inquiry check)
  await db.query(`update public.compliance_rules set inquiry_valid_days = -1 where purpose = 'promotional'`);
  await db.query(`update public.phone_numbers set carrier_dnd_scrub = false where id = $1`, [ctx.s.numberId]);
  const inqRes = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543223',
    name: 'Old Inquiry',
    consent_basis: 'digital_inquiry',
    consent_note: 'Submitted web form',
  });
  assert.equal(inqRes.statusCode, 409);
  assert.equal(inqRes.json().error.code, 'call_blocked');
  assert.equal(inqRes.json().error.details.reason, 'inquiry_expired');
  assert.equal(inqRes.json().error.message, 'This enquiry is more than 7 days old. Get fresh consent before calling.');
  await db.query(`update public.compliance_rules set inquiry_valid_days = 7 where purpose = 'promotional'`);
  await db.query(`update public.phone_numbers set carrier_dnd_scrub = true where id = $1`, [ctx.s.numberId]);

  // 5. No credits (all credits held or zero)
  await db.query(`update public.subscriptions set monthly_left = 0, extra_left = 0 where tenant_id = $1`, [ctx.s.tenantId]);
  const credRes = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543224',
    name: 'No Credits',
    consent_basis: 'explicit',
    consent_note: 'Test credits',
  });
  assert.equal(credRes.statusCode, 402);
  assert.equal(credRes.json().error.code, 'no_credits');
  assert.equal(
    credRes.json().error.message,
    'Your credits are used up. Calling is paused and nothing is lost. Ask for more credits and your campaigns go on.',
  );

  // Blocked calls never dialed Plivo
  assert.equal(plivo.requests.length, 0);
});

test('double click with Idempotency-Key places one call; person already on a call returns conflict', async () => {
  const ctx = await setup();
  const payload = {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543230',
    name: 'Double Click',
    consent_basis: 'explicit',
    consent_note: 'Asked for info',
  };

  // Concurrent double click with same Idempotency-Key
  const [r1, r2] = await Promise.all([
    req(ctx, ctx.s.supervisorId, payload, { 'idempotency-key': 'call-now-double-click-1' }),
    req(ctx, ctx.s.supervisorId, payload, { 'idempotency-key': 'call-now-double-click-1' }),
  ]);
  const statuses = [r1.statusCode, r2.statusCode].sort();
  // Either both return 200 (replay) or one wins 200 and concurrent in-flight gets 409 conflict
  assert.ok(statuses[0] === 200 || statuses[1] === 200);
  const firstId = (r1.statusCode === 200 ? r1 : r2).json<{ id: string }>().id;

  // Sequential replay with same key returns the exact same id without placing a second call
  const r3 = await req(ctx, ctx.s.supervisorId, payload, { 'idempotency-key': 'call-now-double-click-1' });
  assert.equal(r3.statusCode, 200);
  assert.equal(r3.json<{ id: string }>().id, firstId);
  assert.equal(plivo.requests.filter((r) => r.method === 'POST').length, 1);

  // Calling the same person again (different key / no key) while call is active -> 409 conflict
  const dup = await req(ctx, ctx.s.supervisorId, payload, { 'idempotency-key': 'call-now-different-key' });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error.code, 'conflict');
});

test('enforces same capacity and daily caps as campaigns', async () => {
  // Inbound reserved lines cap: max_concurrent=2, inbound_reserved_lines=1 -> at most 1 outbound call
  const ctx = await setup({ maxConcurrent: 2, reservedLines: 1 });
  const r1 = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543240',
    name: 'Caller 1',
    consent_basis: 'explicit',
    consent_note: 'Consent 1',
  });
  assert.equal(r1.statusCode, 200);

  const r2 = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543241',
    name: 'Caller 2',
    consent_basis: 'explicit',
    consent_note: 'Consent 2',
  });
  assert.equal(r2.statusCode, 503);
  assert.equal(r2.json().error.code, 'no_capacity');

  // Series cap
  await db.query(`update public.calls set status = 'completed' where id = $1`, [r1.json<{ id: string }>().id]);
  await db.query(`update public.tenant_limits set max_concurrent_calls = 10, inbound_reserved_lines = 0 where tenant_id = $1`, [ctx.s.tenantId]);
  await db.query(`update public.telephony_accounts set series_max = '{"140":1}'::jsonb where id = $1`, [ctx.s.accountId]);
  const r3 = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543242',
    name: 'Caller 3',
    consent_basis: 'explicit',
    consent_note: 'Consent 3',
  });
  assert.equal(r3.statusCode, 200);
  const r4 = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543243',
    name: 'Caller 4',
    consent_basis: 'explicit',
    consent_note: 'Consent 4',
  });
  assert.equal(r4.statusCode, 503);
  assert.equal(r4.json().error.code, 'no_capacity');

  // Daily call limit
  await db.query(`update public.calls set status = 'completed' where id = $1`, [r3.json<{ id: string }>().id]);
  await db.query(`update public.telephony_accounts set series_max = '{}'::jsonb where id = $1`, [ctx.s.accountId]);
  await db.query(`update public.tenant_limits set max_daily_calls = 2 where tenant_id = $1`, [ctx.s.tenantId]);
  const r5 = await req(ctx, ctx.s.supervisorId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543244',
    name: 'Caller 5',
    consent_basis: 'explicit',
    consent_note: 'Consent 5',
  });
  assert.equal(r5.statusCode, 409);
  assert.equal(r5.json().error.code, 'limit_reached');
});

test('takes advisory lock 4207001, handles RBAC and Plivo failure cleanly', async () => {
  const ctx = await setup();

  // RBAC: viewer & telecaller refused
  const telecallerId = (await db.query<{ id: string }>(`insert into auth.users(email) values($1) returning id`, [`tc-${randomUUID()}@example.test`]))[0]!.id;
  await db.query(`insert into public.memberships (tenant_id, user_id, role) values ($1, $2, 'telecaller')`, [ctx.s.tenantId, telecallerId]);
  const tcRes = await req(ctx, telecallerId, {
    agent_id: ctx.s.agentId,
    mission: ctx.mission,
    phone_number_id: ctx.s.numberId,
    phone: '+919876543250',
    name: 'Blocked Role',
    consent_basis: 'explicit',
    consent_note: 'Role test',
  });
  assert.equal(tcRes.statusCode, 403);
  assert.equal(tcRes.json().error.code, 'forbidden');

  // Lock 4207001 test: hold 4207001 in another tx, then verify callNow waits for release and sees the committed call
  let releaseLock!: () => void;
  const lockHeld = new Promise<void>((r) => {
    releaseLock = r;
  });
  let acquired = false;
  const blocker = db.tx(async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(4207001)`);
    acquired = true;
    await lockHeld;
  });
  while (!acquired) await new Promise((r) => setTimeout(r, 10));

  let callDone = false;
  const pendingCall = callNow(
    ctx.deps,
    ctx.s.tenantId,
    {
      agent_id: ctx.s.agentId,
      mission: ctx.mission,
      phone_number_id: ctx.s.numberId,
      phone: '+919876543251',
      name: 'Locked Person',
      consent_basis: 'explicit',
      consent_note: 'Lock test',
    },
    ctx.s.supervisorId,
  ).then((res) => {
    callDone = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(callDone, false, 'callNow must wait on pg_advisory_xact_lock(4207001)');
  releaseLock();
  await blocker;
  const lockedOut = await pendingCall;
  assert.ok(lockedOut.id);

  // Plivo 429 fault -> pauses account, fails call (releasing credits), returns provider_error
  plivo.nextFault = { kind: 'rate_limit', retryAfterSec: 60 };
  await assert.rejects(
    callNow(
      ctx.deps,
      ctx.s.tenantId,
      {
        agent_id: ctx.s.agentId,
        mission: ctx.mission,
        phone_number_id: ctx.s.numberId,
        phone: '+919876543252',
        name: 'Plivo Fail',
        consent_basis: 'explicit',
        consent_note: 'Fault test',
      },
      ctx.s.supervisorId,
    ),
    (e: unknown) => e instanceof AppError && e.code === 'provider_error',
  );
  const [acc] = await db.query<{ paused_until: Date | null }>(`select paused_until from public.telephony_accounts where id = $1`, [ctx.s.accountId]);
  assert.ok(acc?.paused_until && acc.paused_until.getTime() > ctx.deps.now().getTime());
  const [failedCall] = await db.query<{ status: string; reserved_credits: number }>(
    `select status, reserved_credits from public.calls where tenant_id = $1 and customer_phone = '+919876543252'`,
    [ctx.s.tenantId],
  );
  assert.equal(failedCall?.status, 'failed');
  assert.equal(failedCall?.reserved_credits, 0);
});
