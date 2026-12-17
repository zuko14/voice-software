import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { Db } from '../../src/db/client.ts';
import { promiseCallback } from '../../src/dialer/callbacks.ts';
import { answerRateByHour, handleCallEnded, nextLeadState } from '../../src/dialer/retry.ts';
import type { CallWindow } from '../../src/lib/time.ts';
import { localParts } from '../../src/lib/time.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

const POLICY = {
  max_attempts: 4,
  no_answer_min: [60, 240, 1440],
  busy_min: [15, 60, 240],
  failed_min: [10, 60],
};

const WINDOW: CallWindow = {
  timezone: 'Asia/Kolkata',
  start: '10:00',
  end: '20:00',
  days: [1, 2, 3, 4, 5, 6],
  blackout: [],
};

let db: Db;
before(async () => {
  db = await makeDb();
});

beforeEach(async () => {
  await db.query(`delete from job_queue`);
});

test('05 §6.3 rows 1-2: win, not_interested, wrong_person, transferred -> done; dnc -> done and blocks other campaigns', async () => {
  const now = new Date('2026-12-15T06:00:00Z'); // 11:30 IST
  const lead = { attempts: 1, reconnected: false, lastLocalHour: 11 };

  for (const r of [
    { status: 'completed', outcome: 'visit_booked', win: true, callbackAt: null, customerTurns: 3, saidGoodbye: true },
    { status: 'completed', outcome: 'not_interested', win: false, callbackAt: null, customerTurns: 2, saidGoodbye: true },
    { status: 'completed', outcome: 'wrong_person', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: true },
    { status: 'completed', outcome: 'transferred', win: false, callbackAt: null, customerTurns: 2, saidGoodbye: true },
    { status: 'completed', outcome: 'dnc', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: false },
  ]) {
    const next = nextLeadState(r, lead, POLICY, WINDOW, now);
    assert.equal(next.state, 'done', r.outcome);
    assert.equal(next.next_attempt_at, null, r.outcome);
    assert.equal(next.opening, 'opening');
  }

  // DB integration: dnc via handleCallEnded adds to dnc_registry and blocks other open campaign_leads
  const s = await seedTenant(db, { leads: 2 });
  const tpl = getTemplate('education')!.spec;
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4::jsonb, 'h2')`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);

  const c1 = randomUUID();
  const c2 = randomUUID();
  await db.query(
    `insert into campaigns (id, tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, $3, 'C1', 'invite_visit', 'promotional', $4, $5, 'running'),
            ($2, $3, 'C2', 'invite_visit', 'promotional', $4, $5, 'running')`,
    [c1, c2, s.tenantId, s.agentId, s.numberId],
  );
  const cl1 = randomUUID();
  const cl2 = randomUUID();
  await db.query(
    `insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $3, $4, $6, 'in_call', 1), ($2, $3, $5, $6, 'pending', 0)`,
    [cl1, cl2, s.tenantId, c1, c2, s.leadIds[0]],
  );
  const callId = randomUUID();
  const [leadRow] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [s.leadIds[0]]);
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, ended_by)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', $10, 'completed', 'dnc', 'agent')`,
    [callId, s.tenantId, c1, cl1, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId, leadRow!.phone_e164],
  );
  await db.query(`update campaign_leads set last_call_id = $1 where id = $2`, [callId, cl1]);

  const deps = fakeDeps({ db });
  await handleCallEnded(deps, callId);

  const [cl1After] = await db.query<{ state: string; outcome: string }>(`select state, outcome from campaign_leads where id = $1`, [cl1]);
  const [cl2After] = await db.query<{ state: string; block_reason: string }>(`select state, block_reason from campaign_leads where id = $1`, [cl2]);
  const dnc = await db.query(`select 1 from dnc_registry where tenant_id = $1 and phone_e164 = $2`, [s.tenantId, leadRow!.phone_e164]);
  assert.equal(cl1After!.state, 'done');
  assert.equal(cl1After!.outcome, 'dnc');
  assert.equal(cl2After!.state, 'blocked');
  assert.equal(cl2After!.block_reason, 'dnc');
  assert.equal(dnc.length, 1);
});

test('05 §6.3 rows 3-4: callback at 11:50 pm moves to next opening; "tomorrow" at 00:10 uses local date', () => {
  // 11:50 pm IST on Tue 2026-12-15 -> Wed 2026-12-16 10:00 IST (04:30 UTC)
  const now = new Date('2026-12-15T10:00:00Z'); // 15:30 IST
  const cbLate = new Date('2026-12-15T18:20:00Z'); // 23:50 IST on Dec 15
  const rLate = nextLeadState(
    { status: 'completed', outcome: 'callback', win: false, callbackAt: cbLate, customerTurns: 2, saidGoodbye: true },
    { attempts: 1, reconnected: false, lastLocalHour: 15 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(rLate.state, 'callback_wait');
  assert.equal(rLate.opening, 'opening');
  assert.deepEqual(localParts(rLate.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-16', time: '10:00', isoDay: 3 });

  // 00:10 IST on Wed 2026-12-16 is still 2026-12-15T18:40:00Z in UTC!
  // Callback without a time ("tomorrow" / next day same hour) MUST use local date Dec 16 -> Dec 17, moved into 10:00 IST!
  const at0010Ist = new Date('2026-12-15T18:40:00Z');
  const rNoTime = nextLeadState(
    { status: 'completed', outcome: 'callback', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: true },
    { attempts: 1, reconnected: false, lastLocalHour: 0 },
    POLICY,
    WINDOW,
    at0010Ist,
  );
  assert.equal(rNoTime.state, 'retry_wait');
  assert.equal(rNoTime.opening, 'opening');
  assert.deepEqual(localParts(rNoTime.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-17', time: '10:00', isoDay: 4 });

  // Daytime callback without a time: 14:30 IST on Tue Dec 15 -> 14:30 IST on Wed Dec 16
  const at1430Ist = new Date('2026-12-15T09:00:00Z');
  const rDay = nextLeadState(
    { status: 'completed', outcome: 'callback', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: true },
    { attempts: 1, reconnected: false, lastLocalHour: 14 },
    POLICY,
    WINDOW,
    at1430Ist,
  );
  assert.equal(rDay.state, 'retry_wait');
  assert.deepEqual(localParts(rDay.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-16', time: '14:30', isoDay: 3 });
});

test('05 §6.3 row 5 & §6.7: no_answer and machine respect 3h separation, best answer rate, and >=30 dials threshold', async () => {
  const now = new Date('2026-12-15T04:30:00Z'); // 10:00 IST

  // Fewer than 30 dials in hour 14 (0.95) -> ignored! Hour 16 (50 dials, 0.45) beats hour 17 (40 dials, 0.20)
  const wWithLowSample = {
    ...WINDOW,
    hours: [
      { hour: 14, dials: 29, rate: 0.95 },
      { hour: 16, dials: 50, rate: 0.45 },
      { hour: 17, dials: 40, rate: 0.2 },
    ],
  };
  const resBest = nextLeadState(
    { status: 'no_answer', outcome: null, win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 1, reconnected: false, lastLocalHour: 10 },
    POLICY,
    wWithLowSample,
    now,
  );
  assert.equal(resBest.state, 'retry_wait');
  assert.equal(resBest.opening, 'opening');
  assert.deepEqual(localParts(resBest.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-15', time: '16:00', isoDay: 2 });

  // All hours < 30 dials -> rates ignored -> earliest hour >= 3h from lastLocalHour (10 -> 13:00 IST)
  const resLowOnly = nextLeadState(
    { status: 'completed', outcome: 'machine', win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 1, reconnected: false, lastLocalHour: 10 },
    POLICY,
    { ...WINDOW, hours: [{ hour: 19, dials: 15, rate: 0.99 }] },
    now,
  );
  assert.equal(resLowOnly.state, 'retry_wait');
  assert.deepEqual(localParts(resLowOnly.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-15', time: '13:00', isoDay: 2 });

  // Hour 11 has high rate, but is within 3h of lastLocalHour=10 -> excluded; picks hour 15 instead
  const res3h = nextLeadState(
    { status: 'no_answer', outcome: null, win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 1, reconnected: false, lastLocalHour: 10 },
    POLICY,
    { ...WINDOW, hours: [{ hour: 11, dials: 100, rate: 0.9 }, { hour: 15, dials: 100, rate: 0.3 }] },
    now,
  );
  assert.deepEqual(localParts(res3h.next_attempt_at!, 'Asia/Kolkata'), { date: '2026-12-15', time: '15:00', isoDay: 2 });

  // answerRateByHour computes rate from DB in client timezone
  const s = await seedTenant(db, { leads: 1 });
  // 2 dials at 11:00 IST (05:30Z): 1 answered, 1 unanswered -> rate 0.5
  for (const answered of [true, false]) {
    await db.query(
      `insert into calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, answered_at, created_at)
       values ($1, 'outbound', $2, $3, $4, $5, 'invite', '+919876543210', $6, $7, '2026-12-15T05:30:00Z')`,
      [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId, answered ? 'completed' : 'no_answer', answered ? '2026-12-15T05:30:10Z' : null],
    );
  }
  const rates = await answerRateByHour(db, s.tenantId);
  assert.deepEqual(rates, [{ hour: 11, dials: 2, rate: 0.5 }]);
});

test('05 §6.3 row 5 missed_call_template_id sends once on first unanswered call and never again in that campaign', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const tpl = getTemplate('education')!.spec;
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4::jsonb, 'h-mc')`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);

  const msgTplId = randomUUID();
  await db.query(
    `insert into message_templates (id, tenant_id, channel, name, language, body, variables)
     values ($1, $2, 'whatsapp', 'missed_call', 'en', 'Sorry we missed you, {{1}}', '{"name"}')`,
    [msgTplId, s.tenantId],
  );
  const campId = randomUUID();
  await db.query(
    `insert into campaigns (id, tenant_id, name, mission, purpose, agent_id, phone_number_id, status, missed_call_template_id)
     values ($1, $2, 'Missed', 'invite_visit', 'promotional', $3, $4, 'running', $5)`,
    [campId, s.tenantId, s.agentId, s.numberId, msgTplId],
  );
  const clId = randomUUID();
  await db.query(
    `insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $2, $3, $4, 'dialing', 1)`,
    [clId, s.tenantId, campId, s.leadIds[0]],
  );
  const [leadRow] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [s.leadIds[0]]);

  const call1 = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', $10, 'no_answer', '2026-12-15T05:30:00Z')`,
    [call1, s.tenantId, campId, clId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId, leadRow!.phone_e164],
  );
  await db.query(`update campaign_leads set last_call_id = $1 where id = $2`, [call1, clId]);

  const deps = fakeDeps({ db });
  await handleCallEnded(deps, call1);

  const msgs1 = await db.query<{ id: string }>(`select id from messages where tenant_id = $1 and lead_id = $2`, [s.tenantId, s.leadIds[0]]);
  const jobs1 = await db.query<{ id: number }>(`select id from job_queue where kind = 'message.send' and tenant_id = $1`, [s.tenantId]);
  assert.equal(msgs1.length, 1);
  assert.equal(jobs1.length, 1);

  // Second unanswered call in same campaign -> must NOT send missed_call_template_id again
  const call2 = randomUUID();
  await db.query(
    `update campaign_leads set state = 'dialing', attempts = 2, last_call_id = $2 where id = $1`,
    [clId, call2],
  );
  await db.query(
    `insert into calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', $10, 'no_answer', '2026-12-15T09:30:00Z')`,
    [call2, s.tenantId, campId, clId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId, leadRow!.phone_e164],
  );
  await handleCallEnded(deps, call2);

  const msgs2 = await db.query<{ id: string }>(`select id from messages where tenant_id = $1 and lead_id = $2`, [s.tenantId, s.leadIds[0]]);
  assert.equal(msgs2.length, 1);
});

test('05 §6.3 rows 6-9: busy, failed/error_callback, 2-min reconnect once, and exhausted at max_attempts', () => {
  const now = new Date('2026-12-15T06:00:00Z'); // 11:30 IST

  // Row 6: busy -> busy_min[attempt - 1]
  const busy = nextLeadState(
    { status: 'busy', outcome: null, win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 2, reconnected: false, lastLocalHour: 11 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(busy.state, 'retry_wait');
  assert.equal(busy.opening, 'opening');
  assert.equal(busy.next_attempt_at!.getTime(), now.getTime() + 60 * 60_000);

  // Row 7: failed / error_callback -> failed_min[attempt - 1]
  const failed = nextLeadState(
    { status: 'failed', outcome: 'error_callback', win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 1, reconnected: false, lastLocalHour: 11 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(failed.state, 'retry_wait');
  assert.equal(failed.opening, 'opening');
  assert.equal(failed.next_attempt_at!.getTime(), now.getTime() + 10 * 60_000);

  // Row 8: dropped after >= 1 customer turn without a goodbye -> callback_wait 2 min, reconnect_opening, ONCE
  const reconn = nextLeadState(
    { status: 'completed', outcome: 'incomplete', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: false },
    { attempts: 1, reconnected: false, lastLocalHour: 11 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(reconn.state, 'callback_wait');
  assert.equal(reconn.opening, 'reconnect_opening');
  assert.equal(reconn.next_attempt_at!.getTime(), now.getTime() + 2 * 60_000);

  // If already reconnected once, a second drop does NOT reconnect again
  const secondDrop = nextLeadState(
    { status: 'completed', outcome: 'incomplete', win: false, callbackAt: null, customerTurns: 1, saidGoodbye: false },
    { attempts: 2, reconnected: true, lastLocalHour: 11 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(secondDrop.state, 'retry_wait');
  assert.equal(secondDrop.opening, 'opening');

  // Row 9: attempts >= max_attempts -> exhausted
  const exh = nextLeadState(
    { status: 'no_answer', outcome: null, win: false, callbackAt: null, customerTurns: 0, saidGoodbye: false },
    { attempts: 4, reconnected: false, lastLocalHour: 11 },
    POLICY,
    WINDOW,
    now,
  );
  assert.equal(exh.state, 'exhausted');
  assert.equal(exh.next_attempt_at, null);
});

test('promiseCallback creates one callbacks campaign per agent+mission+number, falls back to allowed number or task, and keeps inbound callbacks', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const tpl = structuredClone(getTemplate('education')!.spec);
  tpl.missions = [
    { ...tpl.missions[0]!, id: 'invite_visit', direction: 'both', purpose: 'promotional' },
    { ...tpl.missions[0]!, id: 'support_cb', label: 'Support', direction: 'inbound', purpose: 'service', default_inbound: true },
  ];
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4::jsonb, 'h-cb')`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);

  const call1 = randomUUID();
  const call2 = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome)
     values ($1, $3, 'inbound', $4, $6, $7, $8, $9, 'invite_visit', '+919800000001', 'completed', 'callback'),
            ($2, $3, 'inbound', $5, $6, $7, $8, $9, 'invite_visit', '+919800000002', 'completed', 'callback')`,
    [call1, call2, s.tenantId, s.leadIds[0], s.leadIds[1], s.agentId, verId, s.numberId, s.accountId],
  );

  // 1. Promotional mission on 140 number -> creates one callbacks campaign and reuses it
  const lateAt = new Date('2026-12-15T18:20:00Z'); // 23:50 IST -> moved to 10:00 IST Dec 16
  const r1 = await promiseCallback(db, {
    tenantId: s.tenantId,
    leadId: s.leadIds[0]!,
    phoneNumberId: s.numberId,
    agentId: s.agentId,
    mission: 'invite_visit',
    at: lateAt,
    callId: call1,
  });
  assert.equal(r1, 'queued');

  const r2 = await promiseCallback(db, {
    tenantId: s.tenantId,
    leadId: s.leadIds[1]!,
    phoneNumberId: s.numberId,
    agentId: s.agentId,
    mission: 'invite_visit',
    at: new Date('2026-12-16T06:00:00Z'),
    callId: call2,
  });
  assert.equal(r2, 'queued');

  const camps = await db.query<{ id: string; kind: string }>(`select id, kind from campaigns where tenant_id = $1 and kind = 'callbacks'`, [s.tenantId]);
  assert.equal(camps.length, 1);

  const [cl1] = await db.query<{ state: string; next_attempt_at: Date }>(`select state, next_attempt_at from campaign_leads where campaign_id = $1 and lead_id = $2`, [camps[0]!.id, s.leadIds[0]]);
  assert.equal(cl1!.state, 'callback_wait');
  assert.deepEqual(localParts(cl1!.next_attempt_at, 'Asia/Kolkata'), { date: '2026-12-16', time: '10:00', isoDay: 3 });

  // 2. Service mission when tenant only has a 140 number -> cannot use 140 for service -> creates callback task
  const callSvc = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome)
     values ($1, $2, 'inbound', $3, $4, $5, $6, $7, 'support_cb', '+919800000003', 'completed', 'callback')`,
    [callSvc, s.tenantId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId],
  );
  const deps = fakeDeps({ db });
  await handleCallEnded(deps, callSvc, { callbackAt: new Date('2026-12-16T06:30:00Z') });

  const tasks = await db.query<{ kind: string; lead_id: string }>(`select kind, lead_id from tasks where call_id = $1`, [callSvc]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.kind, 'callback');
  assert.equal(tasks[0]!.lead_id, s.leadIds[0]);

  // 3. Inbound call ending with callback on a mission with an eligible 1600 number -> queued in callbacks campaign
  const svcNum = randomUUID();
  await db.query(
    `insert into phone_numbers (id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at)
     values ($1, $2, $3, '+911600123456', '1600', 'service', '2026-11-01')`,
    [svcNum, s.accountId, s.tenantId],
  );
  const callSvc2 = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome)
     values ($1, $2, 'inbound', $3, $4, $5, $6, $7, 'support_cb', '+919800000004', 'completed', 'callback')`,
    [callSvc2, s.tenantId, s.leadIds[1], s.agentId, verId, s.numberId, s.accountId],
  );
  await handleCallEnded(deps, callSvc2, { callbackAt: new Date('2026-12-16T07:00:00Z') });

  const svcCamps = await db.query<{ id: string; phone_number_id: string }>(
    `select id, phone_number_id from campaigns where tenant_id = $1 and kind = 'callbacks' and mission = 'support_cb'`,
    [s.tenantId],
  );
  assert.equal(svcCamps.length, 1);
  assert.equal(svcCamps[0]!.phone_number_id, svcNum);
});
