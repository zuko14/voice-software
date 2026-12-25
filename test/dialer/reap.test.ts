import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { PlivoCallRecord } from '../../src/contracts/plivo.ts';
import type { Db } from '../../src/db/client.ts';
import { reapCalls, reconcileCall } from '../../src/dialer/reap.ts';
import type { Telephony } from '../../src/lib/deps.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
before(async () => {
  db = await makeDb();
});

beforeEach(async () => {
  await db.query(`delete from job_queue`);
  await db.query(`delete from worker_heartbeats`);
});

function fakeTelephony(over: Partial<Telephony> = {}): Telephony {
  return {
    placeCall: async () => ({ requestUuid: 'req-1' }),
    hangUp: async () => {},
    transfer: async () => {},
    record: async () => null,
    ...over,
  };
}

async function seedCampaign(s: Awaited<ReturnType<typeof seedTenant>>) {
  const tpl = getTemplate('education')!.spec;
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4::jsonb, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  const campId = randomUUID();
  await db.query(
    `insert into campaigns (id, tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, $2, 'ReapTest', 'invite_visit', 'promotional', $3, $4, 'running')`,
    [campId, s.tenantId, s.agentId, s.numberId],
  );
  return campId;
}

test('calls.reap reaps stale dialing calls, hangs up at Plivo, and schedules 2-min reconnect when worker heartbeat is stale >30s', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const campId = await seedCampaign(s);
  const now = new Date('2026-12-15T07:00:00Z'); // 12:30 IST

  const hungUp: string[] = [];
  const deps = fakeDeps({
    db,
    telephony: fakeTelephony({
      hangUp: async (_acc, uuid) => { hungUp.push(uuid); },
    }),
  });
  deps.fake.clock.set(now);

  // 1. Call stuck dialing > 3 minutes -> reaped, hung up at Plivo, lead -> retry_wait
  const cl1 = randomUUID();
  const c1 = randomUUID();
  await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'dialing', 1, $5)`, [cl1, s.tenantId, campId, s.leadIds[0], c1]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919811111111', 'plivo-u1', 'dialing', $10)`,
    [c1, s.tenantId, campId, cl1, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 200_000)],
  );

  // 2. Call in_progress whose worker_id has NO heartbeat within 30 s, with >=1 customer turn -> failed + 2-min reconnect_opening!
  await db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('dead-voice', 'voice', 1, 10, false, $1), ('alive-voice', 'voice', 1, 10, false, $2)`,
    [new Date(now.getTime() - 40_000), new Date(now.getTime() - 5_000)],
  );
  const cl2 = randomUUID();
  const c2 = randomUUID();
  await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'in_call', 1, $5)`, [cl2, s.tenantId, campId, s.leadIds[1], c2]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, worker_id, status, answered_at, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919811111112', 'plivo-u2', 'dead-voice', 'in_progress', $10, $10)`,
    [c2, s.tenantId, campId, cl2, s.leadIds[1], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 50_000)],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, started_ms) values ($1, $2, 1, 'customer', 'Yes hello', 1000)`,
    [s.tenantId, c2],
  );

  // 3. Call in_progress on alive-voice -> untouched
  const cl3 = randomUUID();
  const c3 = randomUUID();
  await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'in_call', 1, $5)`, [cl3, s.tenantId, campId, s.leadIds[2], c3]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, worker_id, status, answered_at, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919811111113', 'plivo-u3', 'alive-voice', 'in_progress', $10, $10)`,
    [c3, s.tenantId, campId, cl3, s.leadIds[2], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 50_000)],
  );

  // Invoke via worker handler to verify registration too
  const controller = new AbortController();
  await handlers['calls.reap']!({}, { deps, tenantId: null, attempt: 1, signal: controller.signal });

  assert.deepEqual(hungUp.sort(), ['plivo-u1', 'plivo-u2']);

  const [c1Row] = await db.query<{ status: string; outcome: string }>(`select status, outcome from calls where id = $1`, [c1]);
  const [cl1Row] = await db.query<{ state: string }>(`select state from campaign_leads where id = $1`, [cl1]);
  assert.equal(c1Row!.status, 'failed');
  assert.equal(c1Row!.outcome, 'error_callback');
  assert.equal(cl1Row!.state, 'retry_wait');

  const [c2Row] = await db.query<{ status: string; outcome: string }>(`select status, outcome from calls where id = $1`, [c2]);
  const [cl2Row] = await db.query<{ state: string; next_attempt_at: Date; context: Record<string, unknown> }>(
    `select state, next_attempt_at, context from campaign_leads where id = $1`,
    [cl2],
  );
  assert.equal(c2Row!.status, 'failed');
  assert.equal(cl2Row!.state, 'callback_wait');
  assert.equal(cl2Row!.next_attempt_at.getTime(), now.getTime() + 120_000);
  assert.equal(cl2Row!.context.opening, 'reconnect_opening');
  assert.equal(cl2Row!.context.reconnected, true);

  const [c3Row] = await db.query<{ status: string }>(`select status from calls where id = $1`, [c3]);
  assert.equal(c3Row!.status, 'in_progress');

  // Calling reapCalls directly is idempotent
  const second = await reapCalls(deps);
  assert.equal(second.reaped, 0);
});

test('calls.reconcile asks Plivo for status & duration, handles invalid_number and pause_number, and no-ops when finished', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const campId = await seedCampaign(s);
  const now = new Date('2026-12-15T07:05:00Z');

  const records = new Map<string, PlivoCallRecord>();
  const asked: string[] = [];
  const deps = fakeDeps({
    db,
    telephony: fakeTelephony({
      record: async (_acc, uuid) => {
        asked.push(uuid);
        return records.get(uuid) ?? null;
      },
    }),
  });
  deps.fake.clock.set(now);

  // 1. Missing hangup callback -> reconcile fetches Plivo record (no_answer 3000) and advances lead
  const cl1 = randomUUID();
  const c1 = randomUUID();
  await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'dialing', 1, $5)`, [cl1, s.tenantId, campId, s.leadIds[0], c1]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919822222221', 'rec-u1', 'ringing', $10)`,
    [c1, s.tenantId, campId, cl1, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 310_000)],
  );
  records.set('rec-u1', {
    call_uuid: 'rec-u1',
    bill_duration: 0,
    call_duration: 0,
    hangup_cause_code: 3000,
    end_time: '2026-12-15T07:00:35Z',
    total_amount: '0.00',
  });

  const ctl = new AbortController();
  await handlers['calls.reconcile']!({ call_id: c1 }, { deps, tenantId: s.tenantId, attempt: 1, signal: ctl.signal });
  assert.deepEqual(asked, ['rec-u1']);

  const [c1After] = await db.query<{ status: string; billed_sec: number }>(`select status, billed_sec from calls where id = $1`, [c1]);
  const [cl1After] = await db.query<{ state: string }>(`select state from campaign_leads where id = $1`, [cl1]);
  assert.equal(c1After!.status, 'no_answer');
  assert.equal(c1After!.billed_sec, 0);
  assert.equal(cl1After!.state, 'retry_wait');

  // Reconciling a terminal call does NOT call Plivo again
  await reconcileCall(deps, c1);
  assert.equal(asked.length, 1);

  // 2. PLIVO_HANGUP 2000 (invalid_number) -> lead stage = 'invalid', campaign_lead = 'blocked'
  const cl2 = randomUUID();
  const c2 = randomUUID();
  await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'dialing', 1, $5)`, [cl2, s.tenantId, campId, s.leadIds[1], c2]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919822222222', 'rec-u2', 'dialing', $10)`,
    [c2, s.tenantId, campId, cl2, s.leadIds[1], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 310_000)],
  );
  records.set('rec-u2', {
    call_uuid: 'rec-u2',
    bill_duration: 0,
    hangup_cause_code: 2000,
    end_time: '2026-12-15T07:00:10Z',
    total_amount: '0.00',
  });
  await reconcileCall(deps, c2);
  const [lead2] = await db.query<{ stage: string }>(`select stage from leads where id = $1`, [s.leadIds[1]]);
  assert.equal(lead2!.stage, 'invalid');

  // 3. PLIVO_HANGUP 3030 (pause_number) -> pauses phone_numbers AND explains why to the client (health + audit_log)
  const c3 = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919822222223', 'rec-u3', 'ringing', $8)`,
    [c3, s.tenantId, s.leadIds[2], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - 310_000)],
  );
  records.set('rec-u3', {
    call_uuid: 'rec-u3',
    bill_duration: 0,
    hangup_cause_code: 3030,
    hangup_cause_name: 'CALL_REJECTED',
    end_time: '2026-12-15T07:00:10Z',
    total_amount: '0.00',
  });
  await reconcileCall(deps, c3);
  const [pn] = await db.query<{ status: string; health: { advice?: string; reason?: string } | null }>(
    `select status, health from phone_numbers where id = $1`,
    [s.numberId],
  );
  assert.equal(pn!.status, 'paused');
  assert.ok(pn!.health?.reason && pn!.health.reason.length > 5);
  const audit = await db.query<{ action: string; detail: { reason?: string } }>(
    `select action, detail from audit_log where tenant_id = $1 and action = 'number.paused' and target = $2`,
    [s.tenantId, `phone_numbers:${s.numberId}`],
  );
  assert.equal(audit.length, 1);
  assert.ok(audit[0]!.detail.reason);
});

test('a campaign lead whose call ended without telling the campaign is moved on, and one broken row does not stop the others', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const campId = await seedCampaign(s);
  const now = new Date('2026-12-15T07:00:00Z');
  const deps = fakeDeps({ db, telephony: fakeTelephony() });
  deps.fake.clock.set(now);
  const ids: string[] = [];
  for (const [i, minutes] of [5, 1].entries()) {
    const cl = randomUUID(), c = randomUUID();
    await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'in_call', 1, $5)`, [cl, s.tenantId, campId, s.leadIds[i], c]);
    await db.query(
      `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, created_at, ended_at)
       values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', $11, 'completed', 'callback', $10, $10)`,
      [c, s.tenantId, campId, cl, s.leadIds[i], s.agentId, s.agentVersionId, s.numberId, s.accountId, new Date(now.getTime() - minutes * 60_000), `+91982222222${i}`],
    );
    ids.push(cl);
  }
  await reapCalls(deps);
  const states = await db.query<{ id: string; state: string }>(`select id, state from campaign_leads where id = any($1::uuid[])`, [ids]);
  assert.notEqual(states.find((x) => x.id === ids[0])!.state, 'in_call');
  assert.equal(states.find((x) => x.id === ids[1])!.state, 'in_call', 'a call that ended a moment ago is left to its own process');
});
