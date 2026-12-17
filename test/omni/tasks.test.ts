import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { LiveEvent, WebhookEnvelope } from '../../src/contracts/events.ts';
import type { Db } from '../../src/db/client.ts';
import { createTask } from '../../src/omni/tasks.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addTelecaller(tenantId: string, name = 'Tele') {
  const tag = randomUUID().slice(0, 8);
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`tele-${tag}@example.test`],
  );
  await db.query(`insert into user_profiles(user_id, full_name) values($1, $2)`, [u!.id, name]);
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, 'telecaller')`, [tenantId, u!.id]);
  return u!.id;
}

async function addCall(s: Awaited<ReturnType<typeof seedTenant>>, leadId: string) {
  const [c] = await db.query<{ id: string }>(
    `insert into calls(tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
     values($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543210', 'completed')
     returning id`,
    [s.tenantId, leadId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  return c!.id;
}

test('createTask follows 05 §6.5 due times, working hours, closed dates, and urgency rules', async () => {
  const s = await seedTenant(db, { leads: 2 });
  // Mon 2026-12-14 12:30 IST (07:00 UTC), default working hours 10:00-19:00 IST Mon-Sat
  await db.query(
    `update tenants set work_start = '10:00', work_end = '19:00', work_days = '{1,2,3,4,5,6}', closed_dates = array['2026-12-16'::date] where id = $1`,
    [s.tenantId],
  );
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-14T07:00:00Z')); // Mon 12:30 IST

  // 1. hot_lead: +15 min (12:45 IST), urgent = true
  const c1 = await addCall(s, s.leadIds[0]!);
  const tHot = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'hot_lead',
    title: 'Call Ravi',
    detail: 'Score 92',
    leadId: s.leadIds[0]!,
    callId: c1,
  });
  assert.ok(tHot);
  const [rHot] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tHot]);
  assert.equal(rHot!.due_at.toISOString(), '2026-12-14T07:15:00.000Z');
  assert.equal(rHot!.urgent, true);

  // 2. complaint: +2 h (14:30 IST), urgent = true
  const tComp = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'complaint',
    title: 'Complaint',
    detail: 'Billing issue',
    leadId: s.leadIds[0]!,
    callId: c1,
  });
  const [rComp] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tComp]);
  assert.equal(rComp!.due_at.toISOString(), '2026-12-14T09:00:00.000Z');
  assert.equal(rComp!.urgent, true);

  // 3. question & ticket: next day (Tue 2026-12-15 12:30 IST), urgent = false
  const tQ = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'question',
    title: 'Unknown question',
    detail: 'Parking?',
    leadId: s.leadIds[0]!,
    callId: c1,
  });
  const [rQ] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tQ]);
  assert.equal(rQ!.due_at.toISOString(), '2026-12-15T07:00:00.000Z');
  assert.equal(rQ!.urgent, false);

  const tTicket = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'ticket',
    title: 'Order lookup failed',
    detail: 'Timeout',
    leadId: s.leadIds[0]!,
    callId: c1,
  });
  const [rTicket] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tTicket]);
  assert.equal(rTicket!.due_at.toISOString(), '2026-12-15T07:00:00.000Z');
  assert.equal(rTicket!.urgent, false);

  // 4. callback: within 2 h -> urgent true; > 2 h and on closed date -> moved to Thu 2026-12-17 10:00 IST (04:30 UTC), urgent false
  const tCbSoon = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'callback',
    title: 'Callback soon',
    detail: 'In 1h',
    leadId: s.leadIds[0]!,
    callId: c1,
    dueAt: new Date('2026-12-14T08:00:00Z'),
  });
  const [rCbSoon] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tCbSoon]);
  assert.equal(rCbSoon!.due_at.toISOString(), '2026-12-14T08:00:00.000Z');
  assert.equal(rCbSoon!.urgent, true);

  const c2 = await addCall(s, s.leadIds[1]!);
  const tCbClosed = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'callback',
    title: 'Callback on closed date',
    detail: 'Wed afternoon',
    leadId: s.leadIds[1]!,
    callId: c2,
    dueAt: new Date('2026-12-16T07:00:00Z'), // Wed is in closed_dates!
  });
  const [rCbClosed] = await db.query<{ due_at: Date; urgent: boolean }>(`select due_at, urgent from tasks where id = $1`, [tCbClosed]);
  assert.equal(rCbClosed!.due_at.toISOString(), '2026-12-17T04:30:00.000Z'); // Thu 10:00 IST
  assert.equal(rCbClosed!.urgent, false);

  // 5. check_result: today -> urgent true; tomorrow -> urgent false
  const tCheckToday = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'check_result',
    title: 'Check phone',
    detail: 'Disagreed',
    leadId: s.leadIds[0]!,
    callId: c1,
    dueAt: new Date('2026-12-14T11:00:00Z'), // Mon 16:30 IST
  });
  const [rCheckToday] = await db.query<{ urgent: boolean }>(`select urgent from tasks where id = $1`, [tCheckToday]);
  assert.equal(rCheckToday!.urgent, true);

  const tCheckLater = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'check_result',
    title: 'Check date',
    detail: 'Disagreed',
    leadId: s.leadIds[1]!,
    callId: c2,
    dueAt: new Date('2026-12-15T10:00:00Z'), // Tue
  });
  const [rCheckLater] = await db.query<{ urgent: boolean }>(`select urgent from tasks where id = $1`, [tCheckLater]);
  assert.equal(rCheckLater!.urgent, false);

  // 6. Late night (18:55 IST) hot_lead (+15m = 19:10 IST > work_end) -> moves to next working day 10:00 IST; Sat 18:55 -> Mon 10:00 (skips Sun)
  deps.fake.clock.set(new Date('2026-12-19T13:25:00Z')); // Sat 18:55 IST
  const c3 = await addCall(s, s.leadIds[1]!);
  const tSatNight = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'hot_lead',
    title: 'Sat night hot lead',
    detail: 'High score',
    leadId: s.leadIds[1]!,
    callId: c3,
  });
  const [rSatNight] = await db.query<{ due_at: Date }>(`select due_at from tasks where id = $1`, [tSatNight]);
  assert.equal(rSatNight!.due_at.toISOString(), '2026-12-21T04:30:00.000Z'); // Mon 10:00 IST
});

test('createTask assignment: lead assignee first, else active telecaller with fewest open tasks, else null', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T07:00:00Z') });

  // No telecallers yet -> assigned_to is null
  const c0 = await addCall(s, s.leadIds[0]!);
  const t0 = await createTask(deps, { tenantId: s.tenantId, kind: 'question', title: 'No telecaller', detail: '', leadId: s.leadIds[0]!, callId: c0 });
  assert.equal((await db.query<{ assigned_to: string | null }>(`select assigned_to from tasks where id = $1`, [t0]))[0]!.assigned_to, null);

  // Add two telecallers: tele1 and tele2
  const tele1 = await addTelecaller(s.tenantId, 'Tele One');
  const tele2 = await addTelecaller(s.tenantId, 'Tele Two');

  // Give tele1 1 open task and 1 done task; tele2 has 2 done tasks (0 open) -> tele2 should get next unassigned lead's task
  await db.query(`insert into tasks(tenant_id, kind, title, assigned_to, status) values($1, 'ticket', 'Open 1', $2, 'open')`, [s.tenantId, tele1]);
  await db.query(`insert into tasks(tenant_id, kind, title, assigned_to, status) values($1, 'ticket', 'Done A', $2, 'done')`, [s.tenantId, tele2]);
  await db.query(`insert into tasks(tenant_id, kind, title, assigned_to, status) values($1, 'ticket', 'Done B', $2, 'done')`, [s.tenantId, tele2]);

  const c1 = await addCall(s, s.leadIds[1]!);
  const t1 = await createTask(deps, { tenantId: s.tenantId, kind: 'ticket', title: 'Balanced', detail: '', leadId: s.leadIds[1]!, callId: c1 });
  assert.equal((await db.query<{ assigned_to: string | null }>(`select assigned_to from tasks where id = $1`, [t1]))[0]!.assigned_to, tele2);

  // Lead 2 has assigned_to = tele1 -> even if tele1 has more open tasks, lead's own telecaller wins
  await db.query(`update leads set assigned_to = $2 where id = $1`, [s.leadIds[2], tele1]);
  await db.query(`insert into tasks(tenant_id, kind, title, assigned_to, status) values($1, 'ticket', 'Open 2', $2, 'open')`, [s.tenantId, tele1]);
  const c2 = await addCall(s, s.leadIds[2]!);
  const t2 = await createTask(deps, { tenantId: s.tenantId, kind: 'hot_lead', title: 'Lead owner', detail: '', leadId: s.leadIds[2]!, callId: c2 });
  assert.equal((await db.query<{ assigned_to: string | null }>(`select assigned_to from tasks where id = $1`, [t2]))[0]!.assigned_to, tele1);
});

test('createTask dedupes (call_id, kind), sends Realtime task.created without PII, emits webhook, and lead erasure clears task words', async () => {
  const s = await seedTenant(db, { leads: 1 });
  await db.query(`update leads set name = 'Sita Devi' where id = $1`, [s.leadIds[0]]);
  await db.query(`update tenant_limits set features = array_append(features, 'webhooks') where tenant_id = $1`, [s.tenantId]);
  const [sec] = await db.query<{ id: string }>(`insert into secrets(tenant_id, kind, ciphertext) values($1, 'webhook_signing', 'enc') returning id`, [s.tenantId]);
  const [ep] = await db.query<{ id: string }>(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled) values($1, 'https://crm.example.test/hook', array['task.created'], $2, true) returning id`,
    [s.tenantId, sec!.id],
  );

  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T07:00:00Z') });
  const callId = await addCall(s, s.leadIds[0]!);

  // Non-urgent task: no Realtime, no webhook
  const qId = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'question',
    title: 'Question from Sita Devi (+919000000001)',
    detail: 'Asked about hostel fee',
    leadId: s.leadIds[0]!,
    callId,
  });
  assert.ok(qId);
  assert.equal(deps.fake.realtime.length, 0);
  assert.equal((await db.query(`select 1 from webhook_deliveries where tenant_id = $1`, [s.tenantId])).length, 0);

  // Urgent task: Realtime (no name/phone) + webhook delivery & job
  const uId = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'hot_lead',
    title: 'Call back Sita Devi (+919000000001)',
    detail: 'Very interested in batch',
    leadId: s.leadIds[0]!,
    callId,
  });
  assert.ok(uId);

  // Repeated job / call+kind makes no second task and no second Realtime/webhook
  const dup = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'hot_lead',
    title: 'Duplicate hot lead',
    detail: 'Should be ignored',
    leadId: s.leadIds[0]!,
    callId,
  });
  assert.equal(dup, null);

  assert.equal(deps.fake.realtime.length, 1);
  const rt = deps.fake.realtime[0]!;
  assert.equal(rt.topic, `tenant:${s.tenantId}:live`);
  assert.equal(rt.event, 'task.created');
  const parsedRt = LiveEvent.parse(rt.payload);
  assert.equal(parsedRt.type, 'task.created');
  const rtStr = JSON.stringify(rt.payload);
  assert.ok(!rtStr.includes('Sita'), 'Realtime payload must not contain lead name');
  assert.ok(!rtStr.includes('9000000001'), 'Realtime payload must not contain phone number');

  const deliveries = await db.query<{ id: string; endpoint_id: string; event: string; payload: unknown }>(
    `select id, endpoint_id, event, payload from webhook_deliveries where tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.endpoint_id, ep!.id);
  assert.equal(deliveries[0]!.event, 'task.created');
  const env = WebhookEnvelope.parse(deliveries[0]!.payload);
  assert.equal(env.type, 'task.created');
  assert.equal(env.data.task_id, uId);

  const jobs = await db.query<{ kind: string; payload: { delivery_id: string } }>(
    `select kind, payload from job_queue where tenant_id = $1 and kind = 'webhook.deliver'`,
    [s.tenantId],
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.delivery_id, deliveries[0]!.id);

  // Erasing the lead clears the words in all its tasks
  await db.query(`update leads set deleted_at = now(), name = '', attributes = '{}' where id = $1`, [s.leadIds[0]]);
  const wiped = await db.query<{ title: string; detail: string }>(`select title, detail from tasks where lead_id = $1`, [s.leadIds[0]]);
  assert.equal(wiped.length, 2);
  for (const row of wiped) {
    assert.ok(!row.title.includes('Sita'), 'erased task title must not retain lead name');
    assert.ok(!row.title.includes('9000000001'), 'erased task title must not retain phone');
    assert.equal(row.detail, '');
  }
});

test('createTask keeps check_result urgent after hours, skips disabled lead assignee, and blanks erased lead words', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const teleActive = await addTelecaller(s.tenantId, 'Active Tele');
  const teleDisabled = await addTelecaller(s.tenantId, 'Disabled Tele');
  await db.query(`update memberships set disabled_at = now() where tenant_id = $1 and user_id = $2`, [s.tenantId, teleDisabled]);
  await db.query(`update leads set assigned_to = $2 where id = $1`, [s.leadIds[0], teleDisabled]);
  await db.query(`update leads set deleted_at = now(), name = '' where id = $1`, [s.leadIds[1]]);

  // 19:15 IST (13:45 UTC) is after work_end (19:00), so check_result due_at clamps to tomorrow 10:00 IST,
  // while target is today -> urgent stays true.
  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T13:45:00Z') });
  const c1 = await addCall(s, s.leadIds[0]!);
  const tCheck = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'check_result',
    title: 'Check phone after hours',
    detail: 'Verify phone',
    leadId: s.leadIds[0]!,
    callId: c1,
  });
  const [row1] = await db.query<{ due_at: Date; urgent: boolean; assigned_to: string | null }>(
    `select due_at, urgent, assigned_to from tasks where id = $1`,
    [tCheck],
  );
  assert.equal(row1!.due_at.toISOString(), '2026-12-15T04:30:00.000Z'); // Tue 10:00 IST
  assert.equal(row1!.urgent, true);
  assert.equal(row1!.assigned_to, teleActive);

  // Creating a task for an already-erased lead writes '[erased]' and empty detail
  const c2 = await addCall(s, s.leadIds[1]!);
  const tErased = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'question',
    title: 'Secret Name',
    detail: 'Secret Detail',
    leadId: s.leadIds[1]!,
    callId: c2,
  });
  const [row2] = await db.query<{ title: string; detail: string }>(`select title, detail from tasks where id = $1`, [tErased]);
  assert.equal(row2!.title, '[erased]');
  assert.equal(row2!.detail, '');
});
