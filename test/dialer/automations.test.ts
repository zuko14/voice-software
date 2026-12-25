import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { Db } from '../../src/db/client.ts';
import { dueNow, tick } from '../../src/dialer/automations.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import type { Llm } from '../../src/lib/deps.ts';
import { signStream } from '../../src/telephony/stream-token.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

beforeEach(async () => {
  await db.query(`update automations set enabled = false where enabled = true`);
  await db.query(`update campaigns set status = 'paused' where status = 'running'`);
});

async function makeAutomationCampaign(
  s: Awaited<ReturnType<typeof seedTenant>>,
  opts: { status?: 'running' | 'paused'; name?: string } = {},
) {
  const [c] = await db.query<{ id: string }>(
    `insert into campaigns (
       tenant_id, name, kind, mission, purpose, agent_id, phone_number_id,
       status, timezone, window_start, window_end, days_of_week
     ) values ($1, $2, 'automation', 'invite_visit', 'promotional', $3, $4, $5, 'Asia/Kolkata', '09:00', '21:00', '{1,2,3,4,5,6,7}')
     returning id`,
    [s.tenantId, opts.name ?? 'AutoCamp', s.agentId, s.numberId, opts.status ?? 'running'],
  );
  return c!.id;
}

async function makeCalendar(s: Awaited<ReturnType<typeof seedTenant>>, name = 'Main', tz = 'Asia/Kolkata') {
  const [cal] = await db.query<{ id: string }>(
    `insert into calendars (tenant_id, name, timezone, slot_minutes, capacity)
     values ($1, $2, $3, 30, 5) returning id`,
    [s.tenantId, name, tz],
  );
  return cal!.id;
}

async function insertAutomation(
  s: Awaited<ReturnType<typeof seedTenant>>,
  campaignId: string,
  config: Record<string, unknown>,
  opts: { name?: string; enabled?: boolean } = {},
) {
  const [a] = await db.query<{ id: string }>(
    `insert into automations (tenant_id, name, trigger, config, campaign_id, enabled)
     values ($1, $2, $3, $4::jsonb, $5, $6) returning id`,
    [s.tenantId, opts.name ?? 'Test Automation', config.trigger, JSON.stringify(config), campaignId, opts.enabled ?? true],
  );
  return a!.id;
}

test('before_booking reminds confirmed bookings, skips newly created ones, and handles moves and cancellations', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const campId = await makeAutomationCampaign(s);
  const calA = await makeCalendar(s, 'Kukatpally');
  const calB = await makeCalendar(s, 'Madhapur');
  const autoId = await insertAutomation(s, campId, {
    trigger: 'before_booking',
    minutes: 120,
    calendar_ids: [calA],
  });

  // Booking 1: confirmed on calA, created 6h before slot (eligible at T - 2h)
  const slot1 = new Date('2026-12-20T10:00:00Z');
  const createdEarly = new Date('2026-12-20T04:00:00Z');
  const [b1] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status, created_at)
     values ($1, $2, $3, $4, 1, 'confirmed', $5) returning id`,
    [s.tenantId, calA, s.leadIds[0], slot1, createdEarly],
  );

  // Booking 2: confirmed on calA, created only 60 min before slot (made in last `minutes` -> must NOT remind)
  const slot2 = new Date('2026-12-20T10:00:00Z');
  const createdRecent = new Date('2026-12-20T09:00:00Z');
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status, created_at)
     values ($1, $2, $3, $4, 1, 'confirmed', $5)`,
    [s.tenantId, calA, s.leadIds[1], slot2, createdRecent],
  );

  // Booking 3: confirmed on calB (filtered out by calendar_ids)
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status, created_at)
     values ($1, $2, $3, $4, 1, 'confirmed', $5)`,
    [s.tenantId, calB, s.leadIds[2], slot1, createdEarly],
  );

  const dueBefore = await dueNow(db, { id: autoId, tenantId: s.tenantId, config: { trigger: 'before_booking', minutes: 120, calendar_ids: [calA] } }, new Date('2026-12-20T07:59:00Z'));
  assert.equal(dueBefore.length, 0);

  const atRemind = new Date('2026-12-20T08:00:00Z');
  const due = await dueNow(db, { id: autoId, tenantId: s.tenantId, config: { trigger: 'before_booking', minutes: 120, calendar_ids: [calA] } }, atRemind);
  assert.equal(due.length, 1);
  assert.equal(due[0]!.leadId, s.leadIds[0]);
  assert.equal(due[0]!.subject, `appointment:${b1!.id}:${slot1.toISOString()}`);
  assert.ok(due[0]!.context.context?.includes('Kukatpally'));

  // Run tick -> adds lead 0 to campaign_leads
  let now = atRemind;
  const deps = fakeDeps({ db, now: () => now });
  const r1 = await tick(deps);
  assert.deepEqual(r1, { added: 1, skippedLate: 0 });

  // Move booking b1 to next day -> old waiting row is canceled, new time is reminded when due
  const movedSlot = new Date('2026-12-21T10:00:00Z');
  await db.query(`update appointments set starts_at = $2 where id = $1`, [b1!.id, movedSlot]);

  now = new Date('2026-12-21T07:00:00Z'); // not yet 2h before movedSlot
  const rMoveEarly = await tick(deps);
  assert.deepEqual(rMoveEarly, { added: 0, skippedLate: 0 });

  const [oldCl] = await db.query<{ state: string }>(
    `select state from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [campId, s.leadIds[0]],
  );
  assert.equal(oldCl!.state, 'canceled');

  now = new Date('2026-12-21T08:00:00Z'); // 2h before movedSlot
  const rMoveDue = await tick(deps);
  assert.deepEqual(rMoveDue, { added: 1, skippedLate: 0 });

  const [newCl] = await db.query<{ state: string; context: Record<string, string> }>(
    `select state, context from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [campId, s.leadIds[0]],
  );
  assert.equal(newCl!.state, 'pending');
  assert.equal(newCl!.context.starts_at, movedSlot.toISOString());

  // Cancel booking b1 -> waiting campaign_leads row is removed/canceled and not reminded
  await db.query(`update appointments set status = 'canceled' where id = $1`, [b1!.id]);
  now = new Date('2026-12-21T08:05:00Z');
  await tick(deps);
  const [canceledCl] = await db.query<{ state: string }>(
    `select state from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [campId, s.leadIds[0]],
  );
  assert.equal(canceledCl!.state, 'canceled');
});

test('after_booking and booking_no_show fire at starts_at + minutes for their statuses', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const campId = await makeAutomationCampaign(s);
  const cal = await makeCalendar(s, 'Clinic');

  const afterId = await insertAutomation(s, campId, {
    trigger: 'after_booking',
    minutes: 60,
    calendar_ids: [],
  });
  const noShowId = await insertAutomation(s, campId, {
    trigger: 'booking_no_show',
    minutes: 30,
  });

  const slot = new Date('2026-12-20T09:00:00Z');
  const [bAfter] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, $4, 1, 'completed') returning id`,
    [s.tenantId, cal, s.leadIds[0], slot],
  );
  const [bNoShow] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, $4, 1, 'no_show') returning id`,
    [s.tenantId, cal, s.leadIds[1], slot],
  );

  // At +30m only booking_no_show is due
  const t30 = new Date('2026-12-20T09:30:00Z');
  const dueNoShow = await dueNow(db, { id: noShowId, tenantId: s.tenantId, config: { trigger: 'booking_no_show', minutes: 30 } }, t30);
  assert.equal(dueNoShow.length, 1);
  assert.equal(dueNoShow[0]!.subject, `no_show:${bNoShow!.id}`);
  assert.equal(dueNoShow[0]!.leadId, s.leadIds[1]);

  const dueAfterEarly = await dueNow(db, { id: afterId, tenantId: s.tenantId, config: { trigger: 'after_booking', minutes: 60, calendar_ids: [] } }, t30);
  assert.equal(dueAfterEarly.length, 0);

  // At +60m after_booking is due
  const t60 = new Date('2026-12-20T10:00:00Z');
  const dueAfter = await dueNow(db, { id: afterId, tenantId: s.tenantId, config: { trigger: 'after_booking', minutes: 60, calendar_ids: [] } }, t60);
  assert.equal(dueAfter.length, 1);
  assert.equal(dueAfter[0]!.subject, `after:${bAfter!.id}`);
  assert.equal(dueAfter[0]!.leadId, s.leadIds[0]);
});

test('date_field handles "3 days before" across month end at 00:10 local time, reads 5/1/27 as 5 Jan, and lists unreadable dates without guessing', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const campId = await makeAutomationCampaign(s);
  const autoId = await insertAutomation(s, campId, {
    trigger: 'date_field',
    field: 'fee_due',
    days: 3,
    at: '00:10',
  });

  // Lead 0: 2027-02-01 -> 3 days before = 2027-01-29 at 00:10 IST = 2027-01-28T18:40:00Z
  await db.query(`update leads set attributes = '{"fee_due":"2027-02-01"}'::jsonb where id = $1`, [s.leadIds[0]]);
  // Lead 1: "5/1/27" -> 5 Jan 2027 -> 3 days before = 2027-01-02 at 00:10 IST = 2027-01-01T18:40:00Z
  await db.query(`update leads set attributes = '{"fee_due":"5/1/27"}'::jsonb where id = $1`, [s.leadIds[1]]);
  // Lead 2: unreadable -> never guessed, listed in audit_log
  await db.query(`update leads set attributes = '{"fee_due":"next tuesday maybe"}'::jsonb where id = $1`, [s.leadIds[2]]);

  // Check 5/1/27 is 5 Jan 2027 (not May 1!)
  const jan2Early = new Date('2027-01-01T18:39:00Z'); // 00:09 IST on Jan 2
  const jan2Due = new Date('2027-01-01T18:40:00Z'); // 00:10 IST on Jan 2
  assert.equal((await dueNow(db, { id: autoId, tenantId: s.tenantId, config: { trigger: 'date_field', field: 'fee_due', days: 3, at: '00:10' } }, jan2Early)).length, 0);
  const jan2List = await dueNow(db, { id: autoId, tenantId: s.tenantId, config: { trigger: 'date_field', field: 'fee_due', days: 3, at: '00:10' } }, jan2Due);
  assert.equal(jan2List.length, 1);
  assert.equal(jan2List[0]!.leadId, s.leadIds[1]);
  assert.equal(jan2List[0]!.subject, `lead:${s.leadIds[1]}:2027-01-05`);

  // Check month-end crossing at 00:10 IST (2027-02-01 minus 3 days = 2027-01-29 00:10 IST)
  const jan29Early = new Date('2027-01-28T18:39:00Z');
  const jan29Due = new Date('2027-01-28T18:40:00Z');
  const dueEarly = await dueNow(db, { id: autoId, tenantId: s.tenantId, config: { trigger: 'date_field', field: 'fee_due', days: 3, at: '00:10' } }, jan29Early);
  assert.ok(!dueEarly.some((x) => x.leadId === s.leadIds[0]));

  const deps = fakeDeps({ db, now: () => jan29Due });
  const res = await tick(deps);
  // Lead 1 was 27 days ago (> 6h late -> skippedLate: 1), Lead 0 is right on time (added: 1), Lead 2 is unreadable (listed)
  assert.deepEqual(res, { added: 1, skippedLate: 1 });

  const unreadableLogs = await db.query<{ action: string; detail: { lead_id: string; field: string; value: string } }>(
    `select action, detail from audit_log where tenant_id = $1 and action = 'automation.unreadable_date'`,
    [s.tenantId],
  );
  assert.equal(unreadableLogs.length, 1);
  assert.equal(unreadableLogs[0]!.detail.lead_id, s.leadIds[2]);
  assert.equal(unreadableLogs[0]!.detail.value, 'next tuesday maybe');

  const lateLogs = await db.query<{ action: string; detail: { lead_id: string } }>(
    `select action, detail from audit_log where tenant_id = $1 and action = 'automation.skipped_late'`,
    [s.tenantId],
  );
  assert.equal(lateLogs.length, 1);
  assert.equal(lateLogs[0]!.detail.lead_id, s.leadIds[1]);

  // Second tick does not re-add or re-log unreadable/late
  const res2 = await tick(deps);
  assert.deepEqual(res2, { added: 0, skippedLate: 0 });
  const unreadableLogs2 = await db.query(`select 1 from audit_log where tenant_id = $1 and action = 'automation.unreadable_date'`, [s.tenantId]);
  assert.equal(unreadableLogs2.length, 1);

  // Next month's due date for Lead 0 calls again (p_restart = true) even if Lead 0's previous row was 'done'
  await db.query(`update campaign_leads set state = 'done' where campaign_id = $1 and lead_id = $2`, [campId, s.leadIds[0]]);
  await db.query(`update leads set attributes = '{"fee_due":"2027-03-01"}'::jsonb where id = $1`, [s.leadIds[0]]);
  // 2027-03-01 minus 3 days = 2027-02-26 at 00:10 IST = 2027-02-25T18:40:00Z
  const depsNext = fakeDeps({ db, now: () => new Date('2027-02-25T18:40:00Z') });
  const resNext = await tick(depsNext);
  assert.deepEqual(resNext, { added: 1, skippedLate: 0 });
  const [restarted] = await db.query<{ state: string; attempts: number }>(
    `select state, attempts from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [campId, s.leadIds[0]],
  );
  assert.equal(restarted!.state, 'pending');
  assert.equal(restarted!.attempts, 0);
});

test('stage_reached triggers at stage_at + minutes, deduplicates concurrent ticks, respects paused campaigns and automations feature, and runs via worker', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const campId = await makeAutomationCampaign(s, { status: 'running' });
  await insertAutomation(s, campId, {
    trigger: 'stage_reached',
    stage: 'interested',
    minutes: 15,
  });

  const stageAt = new Date('2026-12-20T10:00:00Z');
  await db.query(`update leads set stage = 'interested' where id = $1`, [s.leadIds[0]]);
  await db.query(`update leads set stage_at = $2 where id = $1`, [s.leadIds[0], stageAt]);

  // Paused campaign adds nobody
  await db.query(`update campaigns set status = 'paused' where id = $1`, [campId]);
  const dueAt = new Date('2026-12-20T10:15:00Z');
  const deps = fakeDeps({ db, now: () => dueAt });
  assert.deepEqual(await tick(deps), { added: 0, skippedLate: 0 });

  // Running campaign + two concurrent ticks add person exactly once
  await db.query(`update campaigns set status = 'running' where id = $1`, [campId]);
  const [a, b] = await Promise.all([tick(deps), tick(deps)]);
  assert.equal(a.added + b.added, 1);

  // Worker handler runs automations.tick and scheduleTick enqueues it
  await db.query(`update leads set stage = 'interested' where id = $1`, [s.leadIds[1]]);
  await db.query(`update leads set stage_at = $2 where id = $1`, [s.leadIds[1], stageAt]);
  await handlers['automations.tick']!({}, { deps, tenantId: null, attempt: 1, signal: new AbortController().signal });
  const clRows = await db.query<{ lead_id: string }>(`select lead_id from campaign_leads where campaign_id = $1`, [campId]);
  assert.equal(clRows.length, 2);

  await scheduleTick(db, new Date('2026-12-20T10:16:00Z'));
  const jobs = await db.query<{ kind: string }>(`select kind from job_queue where kind = 'automations.tick'`);
  assert.ok(jobs.length >= 1);

  // Tenant without automations feature does not run automations
  const starter = await seedTenant(db, { leads: 1 });
  await db.query(`update tenant_limits set features = array['campaigns']::text[] where tenant_id = $1`, [starter.tenantId]);
  const starterCamp = await makeAutomationCampaign(starter, { status: 'running', name: 'StarterAuto' });
  await insertAutomation(starter, starterCamp, { trigger: 'stage_reached', stage: 'interested', minutes: 15 });
  await db.query(`update leads set stage = 'interested' where id = $1`, [starter.leadIds[0]]);
  await db.query(`update leads set stage_at = $2 where id = $1`, [starter.leadIds[0], stageAt]);
  const starterTick = await tick(deps);
  assert.deepEqual(starterTick, { added: 0, skippedLate: 0 });

  // Negative days in date_field (e.g. days = -2 -> 2 days AFTER the date) & invalid calendar dates rejected
  const negId = await insertAutomation(s, campId, { trigger: 'date_field', field: 'renewal', days: -2, at: '09:00' }, { name: 'AfterRenewal' });
  await db.query(`update leads set attributes = '{"renewal":"28/02/2027"}'::jsonb where id = $1`, [s.leadIds[0]]);
  await db.query(`update leads set attributes = '{"renewal":"31/02/2027"}'::jsonb where id = $1`, [s.leadIds[1]]); // invalid Feb 31
  const negDue = await dueNow(db, { id: negId, tenantId: s.tenantId, config: { trigger: 'date_field', field: 'renewal', days: -2, at: '09:00' } }, new Date('2027-03-02T03:30:00Z')); // 09:00 IST on Mar 2
  assert.equal(negDue.length, 1);
  assert.equal(negDue[0]!.leadId, s.leadIds[0]);
  assert.equal(negDue[0]!.subject, `lead:${s.leadIds[0]}:2027-02-28`);
  void randomUUID;
});

test('before_booking skips appointments already in the past (<6h after due), cancels moved/canceled bookings on any campaign kind, and voice server puts automation context into the call first message', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const cal = await makeCalendar(s, 'Main');

  // Bulk campaign attached to an automation -> cancellation still cancels waiting rows
  const [bulkCamp] = await db.query<{ id: string }>(
    `insert into campaigns (
       tenant_id, name, kind, mission, purpose, agent_id, phone_number_id,
       status, timezone, window_start, window_end, days_of_week
     ) values ($1, 'BulkAuto', 'bulk', 'invite_visit', 'promotional', $2, $3, 'running', 'Asia/Kolkata', '09:00', '21:00', '{1,2,3,4,5,6,7}')
     returning id`,
    [s.tenantId, s.agentId, s.numberId],
  );
  await insertAutomation(s, bulkCamp!.id, { trigger: 'before_booking', minutes: 60, calendar_ids: [cal] });

  // Booking 0: slot at 10:00Z, reminder due at 09:00Z, but tick runs at 10:15Z (only 75m after 09:00Z, yet appointment already passed!)
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'confirmed', $5)`,
    [s.tenantId, cal, s.leadIds[0], new Date('2026-12-22T10:00:00Z'), new Date('2026-12-22T06:00:00Z')],
  );
  // Booking 1: slot at 08:30 IST (03:00Z), reminder due at 07:30 IST (02:00Z), window opens at 09:00 IST -> nextAllowed >= starts_at!
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'confirmed', $5)`,
    [s.tenantId, cal, s.leadIds[1], new Date('2026-12-22T03:00:00Z'), new Date('2026-12-22T01:00:00Z')],
  );
  // Booking 2: future slot at 12:00Z, reminder due at 11:00Z -> added at 11:00Z, then canceled -> waiting row must be canceled
  const [bFuture] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'confirmed', $5) returning id`,
    [s.tenantId, cal, s.leadIds[2], new Date('2026-12-22T12:00:00Z'), new Date('2026-12-22T06:00:00Z')],
  );

  let now = new Date('2026-12-22T10:15:00Z');
  const deps = fakeDeps({ db, now: () => now });
  const rPast = await tick(deps);
  assert.deepEqual(rPast, { added: 0, skippedLate: 2 });

  const lateLogs = await db.query<{ detail: { lead_id: string } }>(
    `select detail from audit_log where tenant_id = $1 and action = 'automation.skipped_late'`,
    [s.tenantId],
  );
  assert.equal(lateLogs.length, 2);

  now = new Date('2026-12-22T11:00:00Z');
  const rFuture = await tick(deps);
  assert.deepEqual(rFuture, { added: 1, skippedLate: 0 });

  // Cancel bFuture and tick -> bulkCamp's waiting campaign_leads row is canceled!
  await db.query(`update appointments set status = 'canceled' where id = $1`, [bFuture!.id]);
  await tick(deps);
  const [clCanceled] = await db.query<{ state: string }>(
    `select state from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [bulkCamp!.id, s.leadIds[2]],
  );
  assert.equal(clCanceled!.state, 'canceled');

  // Re-add lead 2 with automation context and verify voice server passes it into the call's first message (callContext)
  const [bNew] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'confirmed', $5) returning id`,
    [s.tenantId, cal, s.leadIds[2], new Date('2026-12-23T12:00:00Z'), new Date('2026-12-22T06:00:00Z')],
  );
  now = new Date('2026-12-23T11:00:00Z');
  await tick(deps);
  const [clRow] = await db.query<{ id: string; context: Record<string, string> }>(
    `select id, context from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [bulkCamp!.id, s.leadIds[2]],
  );
  assert.ok(clRow!.context.context?.includes('Main'));

  const tpl = getTemplate('education')!;
  const spec = structuredClone(tpl.spec);
  spec.turn_taking.hello_wait_ms = 0;
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4, 'h-auto')`,
    [verId, s.tenantId, s.agentId, JSON.stringify(spec)],
  );

  const callId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, campaign_id, campaign_lead_id,
       agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status
     ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'invite_visit', '+919876543212', 'dialing')`,
    [callId, s.tenantId, s.leadIds[2], bulkCamp!.id, clRow!.id, s.agentId, verId, s.numberId, s.accountId],
  );

  const plivo = new FakePlivo({ authId: `MA_${s.accountId.slice(0, 8)}`, authToken: 'tok-auto-voice' });
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, s.accountId]);

  const seenFirstMessages: string[] = [];
  let onSttEvent: ((e: { type: 'final' | 'end_of_turn'; text: string; confidence?: number; language?: 'en-IN' }) => void) | null = null;
  const vDeps = fakeDeps({ db, now: () => now });
  const llm: Llm = {
    async *stream(o) {
      const msg = o.messages.find((m) => m.role === 'user')?.content;
      seenFirstMessages.push(typeof msg === 'string' ? msg : '');
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ text: 'See you then.' }],
        fields: Object.fromEntries(spec.fields.map((f) => [f.key, null])),
        intent: 'goodbye',
        tool: null,
        outcome: 'visit_booked',
        end_call: true,
      });
    },
    async json() { throw new Error('unused'); },
    async embed() { return []; },
    async generationCost() { return null; },
  };
  vDeps.llm = llm;

  const srv = buildVoiceServer(vDeps, {
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(320, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: typeof onSttEvent }) => {
      onSttEvent = o.onEvent;
      return { write() {}, setLanguage() {}, async close() {} };
    }) as never,
    speed: { warmStart: false, hedge: false, earlyThinking: false },
  });
  const baseUrl = await srv.listen(0, '127.0.0.1');
  try {
    const token = signStream(vDeps.env.STREAM_SIGNING_KEY, callId, now);
    const stream = await plivo.connectStream(`${baseUrl.replace('http', 'ws')}/media/${token}`, { callId, streamId: `st-${callId}` });
    await stream.waitFor((list) => list.some((m) => m.event === 'checkpoint'));
    for (const m of stream.received) {
      if (m.event === 'checkpoint') stream.sendEvent({ event: 'playedStream', name: m.name });
    }
    await new Promise((r) => setTimeout(r, 30));
    onSttEvent!({ type: 'final', text: 'Hello?', confidence: 0.99, language: 'en-IN' });
    onSttEvent!({ type: 'end_of_turn', text: 'Hello?' });
    for (let i = 0; i < 40 && seenFirstMessages.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await stream.close();
  } finally {
    await srv.close();
    await plivo.stop().catch(() => {});
  }

  assert.ok(seenFirstMessages.length >= 1, 'LLM was called');
  assert.ok(seenFirstMessages[0]!.includes(clRow!.context.context!), `first message must include automation context: ${seenFirstMessages[0]}`);
  void bNew;
});

test('an automation that breaks does not stop the others, and a person it could not add is tried again', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const now = new Date('2026-12-20T08:00:00Z');
  await db.query(`update leads set stage = 'interested' where tenant_id = $1`, [s.tenantId]);
  await db.query(`update leads set stage_at = $2 where tenant_id = $1`, [s.tenantId, new Date(now.getTime() - 30 * 60_000)]);
  const cfg = { trigger: 'stage_reached', stage: 'interested', minutes: 10 };
  const [a, b] = [await insertAutomation(s, await makeAutomationCampaign(s, { name: 'A' }), cfg), await insertAutomation(s, await makeAutomationCampaign(s, { name: 'B' }), cfg)];
  let broken = true;
  const wrap = (d: Db): Db => ({
    query: (async (q: string, p?: unknown[]) => { if (broken && /app\.add_campaign_lead/.test(q) && p?.[2] === s.leadIds[0]) throw new Error('lock timeout'); return d.query(q, p); }) as Db['query'],
    tx: (fn) => d.tx((x) => fn(wrap(x))),
  });
  const deps = fakeDeps({ db: wrap(db) });
  deps.fake.clock.set(now);
  await tick(deps);
  broken = false;
  await tick(deps);
  const rows = await db.query<{ n: number }>(`select count(*)::int as n from campaign_leads where tenant_id = $1`, [s.tenantId]);
  assert.equal(rows[0]!.n, 4, 'both people reach both campaigns');
  assert.ok(a && b);
});
