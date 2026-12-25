import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { Db } from '../../src/db/client.ts';
import { createToolState, runTool } from '../../src/voice/tools/index.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

function makeSpec(calendars: Array<{ key: string; label: string; calendar_id: string }>): AgentSpec {
  const sysLines: Record<string, { text: { 'en-IN': string }; who: 'engine' | 'model' }> = {
    opening: { text: { 'en-IN': 'Hello from Bright Clinic.' }, who: 'engine' },
    still_there: { text: { 'en-IN': 'Are you still there?' }, who: 'engine' },
    silence_end: { text: { 'en-IN': 'Goodbye.' }, who: 'engine' },
    error: { text: { 'en-IN': 'Sorry, we will call back.' }, who: 'engine' },
    ack: { text: { 'en-IN': 'Okay.' }, who: 'engine' },
    ack_2: { text: { 'en-IN': 'Got it.' }, who: 'engine' },
    ack_question: { text: { 'en-IN': 'Good question.' }, who: 'engine' },
    one_moment: { text: { 'en-IN': 'One moment please.' }, who: 'engine' },
    ask_repeat: { text: { 'en-IN': 'Could you say that again?' }, who: 'engine' },
    use_keypad: { text: { 'en-IN': 'Please type it and press hash.' }, who: 'engine' },
    team_callback: { text: { 'en-IN': 'Our team will call you back.' }, who: 'engine' },
    lines_busy: { text: { 'en-IN': 'All lines are busy.' }, who: 'engine' },
    dnc: { text: { 'en-IN': 'We will not call again.' }, who: 'engine' },
    transfer: { text: { 'en-IN': 'Connecting you now.' }, who: 'engine' },
    i_am_ai: { text: { 'en-IN': 'I am an AI assistant.' }, who: 'engine' },
    time_limit: { text: { 'en-IN': 'We are out of time.' }, who: 'engine' },
    reconnect_opening: { text: { 'en-IN': 'Calling back from earlier.' }, who: 'engine' },
    machine_message: { text: { 'en-IN': 'Please call us back.' }, who: 'engine' },
  };
  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'Clinic assistant', style: 'warm' },
    business: { name: 'Bright Clinic', summary: 'Dental clinic' },
    languages: ['en-IN'],
    voices: { 'en-IN': { stt: { provider: 'deepgram', model: 'nova-3' }, tts: { provider: 'deepgram', model: 'aura-2', voice: 'aura-2-thalia-en', pace: 1 } } },
    fields: [],
    missions: [
      {
        id: 'reminder',
        label: 'Appointment reminder',
        direction: 'outbound',
        purpose: 'service',
        objective: 'Remind patient of upcoming visit',
        opening: 'opening',
        flow: [
          { id: 'remind_step', goal: 'Remind and confirm', collects: [], say: [], tools: ['find_slots', 'book_slot', 'cancel_booking', 'lookup_record', 'create_ticket'], answer_kind: 'free', max_asks: 2 },
        ],
        outcomes: ['confirmed', 'rescheduled'],
        default_inbound: false,
      },
      {
        id: 'promo_camp',
        label: 'Whitening offer',
        direction: 'outbound',
        purpose: 'promotional',
        objective: 'Offer dental whitening camp',
        opening: 'opening',
        flow: [{ id: 'promo_step', goal: 'Pitch offer', collects: [], say: [], tools: [], answer_kind: 'free', max_asks: 2 }],
        outcomes: ['interested'],
        default_inbound: false,
      },
      {
        id: 'support',
        label: 'General support',
        direction: 'both',
        purpose: 'service',
        objective: 'Answer questions and book visits',
        opening: 'opening',
        flow: [{ id: 'help', goal: 'Help caller', collects: [], say: [], tools: ['find_slots', 'book_slot', 'lookup_record', 'create_ticket'], answer_kind: 'free', max_asks: 2 }],
        outcomes: ['resolved'],
        default_inbound: true,
      },
    ],
    lines: sysLines,
    outcomes: [
      { key: 'confirmed', label: 'Confirmed', win: true, needs: [] },
      { key: 'rescheduled', label: 'Rescheduled', win: true, needs: [] },
      { key: 'interested', label: 'Interested', win: true, needs: [] },
      { key: 'resolved', label: 'Resolved', win: true, needs: [] },
    ],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
    calendars,
  });
}

async function seedCalAndCall(calDefs: Array<{ key: string; label: string; capacity?: number; weeklyHours?: Record<string, [string, string][]> }>) {
  const s = await seedTenant(db, { leads: 2 });
  const cals: Array<{ key: string; label: string; calendar_id: string }> = [];
  for (const cd of calDefs) {
    const [row] = await db.query<{ id: string }>(
      `insert into calendars (tenant_id, name, timezone, slot_minutes, capacity, weekly_hours)
       values ($1, $2, 'Asia/Kolkata', 30, $3, $4::jsonb) returning id`,
      [
        s.tenantId,
        cd.label,
        cd.capacity ?? 2,
        JSON.stringify(cd.weeklyHours ?? { '3': [['10:00', '13:00'], ['17:00', '20:00']] }),
      ],
    );
    cals.push({ key: cd.key, label: cd.label, calendar_id: row!.id });
  }
  const [callRow] = await db.query<{ id: string }>(
    `insert into calls(tenant_id,direction,lead_id,agent_id,agent_version_id,phone_number_id,telephony_account_id,mission,customer_phone,status)
     values($1,'inbound',$2,$3,$4,$5,$6,'support','+919876543210','in_progress') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  await db.query(`update leads set name = 'Ananya', phone_e164 = '+919876543210', attributes = '{"plan":"gold","city":"Hyderabad"}'::jsonb where id = $1`, [s.leadIds[0]]);
  await db.query(`update leads set name = 'Rohan', phone_e164 = '+919111111111', attributes = '{"plan":"vip","secret":"other"}'::jsonb where id = $1`, [s.leadIds[1]]);
  return { ...s, callId: callRow!.id, calendars: cals, spec: makeSpec(cals) };
}

test('runTool validates TOOL_ARGS and calendar matching ("Dr. Rao", "the Kukatpally branch", unclear -> asks)', async () => {
  const env = await seedCalAndCall([
    { key: 'dr_rao', label: 'Dr. Rao' },
    { key: 'kukatpally', label: 'Kukatpally Branch' },
  ]);
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-15T06:00:00Z'));
  const state = createToolState('support');

  // Bad TOOL_ARGS
  const bad = await runTool(
    { name: 'find_slots', args: { calendar: 'dr_rao', day: 'not-a-date', part: 'evening', party: '1' } },
    { tenantId: env.tenantId, callId: env.callId, leadId: env.leadIds[0]!, committed: true, deps, spec: env.spec, state },
  );
  assert.equal(bad.ok, false);

  // "dr_rao" resolves to dr_rao and returns at most 3 slots
  const rao = await runTool(
    { name: 'find_slots', args: { calendar: 'dr_rao', day: '2026-12-16', part: 'evening', party: '1' } },
    { tenantId: env.tenantId, callId: env.callId, leadId: env.leadIds[0]!, committed: true, deps, spec: env.spec, state },
  );
  assert.equal(rao.ok, true);
  const raoParsed = JSON.parse(rao.text);
  assert.equal(raoParsed.calendar, 'dr_rao');
  assert.ok(raoParsed.slots.length > 0 && raoParsed.slots.length <= 3);

  // "kukatpally_branch" resolves to Kukatpally Branch
  const kuk = await runTool(
    { name: 'find_slots', args: { calendar: 'kukatpally_branch', day: '2026-12-16', part: 'morning', party: '1' } },
    { tenantId: env.tenantId, callId: env.callId, leadId: env.leadIds[0]!, committed: true, deps, spec: env.spec, state },
  );
  assert.equal(kuk.ok, true);
  assert.equal(JSON.parse(kuk.text).calendar, 'kukatpally');

  // Unclear calendar -> asks which one
  const unclear = await runTool(
    { name: 'find_slots', args: { calendar: 'any', day: '2026-12-16', part: 'morning', party: '1' } },
    { tenantId: env.tenantId, callId: env.callId, leadId: env.leadIds[0]!, committed: true, deps, spec: env.spec, state },
  );
  assert.equal(unclear.ok, false);
  assert.match(unclear.text, /Dr\. Rao/i);
  assert.match(unclear.text, /Kukatpally Branch/i);
});

test('book_slot refuses unoffered times, runs hold -> confirm, handles expired holds, and is idempotent on repeat', async () => {
  const env = await seedCalAndCall([{ key: 'main', label: 'Main Clinic', capacity: 2 }]);
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-15T06:00:00Z'));
  const state = createToolState('support');
  const turns = ['I need an appointment tomorrow evening'];
  const ctx = {
    tenantId: env.tenantId,
    callId: env.callId,
    leadId: env.leadIds[0]!,
    committed: true as const,
    deps,
    spec: env.spec,
    phone: '+919876543210',
    customerTurns: turns,
    state,
  };

  // Start time that find_slots did not return is refused
  const unoffered = await runTool(
    { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-16T03:07:00+05:30', party: '1' } },
    ctx,
  );
  assert.equal(unoffered.ok, false);
  assert.match(unoffered.text, /find_slots/i);

  // Single calendar fills in automatically even with generic key
  const found = await runTool(
    { name: 'find_slots', args: { calendar: 'default', day: '2026-12-16', part: 'evening', party: '2' } },
    ctx,
  );
  assert.equal(found.ok, true);
  const firstSlot = JSON.parse(found.text).slots[0].starts_at as string;

  // Step 1: hold_slot
  const held = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(held.ok, true);
  assert.equal(JSON.parse(held.text).status, 'held');

  // Cannot confirm before customer speaks again
  const premature = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(JSON.parse(premature.text).status, 'held');

  // Advance clock past 3 minutes -> expired hold is never confirmed
  deps.fake.clock.advance(185_000);
  turns.push('yes confirm it');
  const expiredRes = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(expiredRes.ok, false);
  assert.match(expiredRes.text, /expired/i);

  // Re-hold and confirm after customer says yes
  const held2 = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(held2.ok, true);
  assert.equal(JSON.parse(held2.text).status, 'held');

  turns.push('yes please book it');
  const confirmed = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(confirmed.ok, true);
  assert.equal(JSON.parse(confirmed.text).status, 'confirmed');

  // Repeating the same booking in one call changes nothing (1 confirmed row)
  const repeat = await runTool(
    { name: 'book_slot', args: { calendar: 'default', starts_at: firstSlot, party: '2' } },
    ctx,
  );
  assert.equal(repeat.ok, true);
  assert.equal(JSON.parse(repeat.text).already_confirmed, true);

  const countRows = await db.query<{ n: number }>(
    `select count(*)::int as n from appointments where tenant_id = $1 and call_id = $2 and status = 'confirmed'`,
    [env.tenantId, env.callId],
  );
  assert.equal(countRows[0]?.n, 1);
});

test('lookup_record, cancel_booking, create_ticket, and switch_mission obey scope and 05 §3.1 rules', async () => {
  const env = await seedCalAndCall([{ key: 'main', label: 'Main Clinic' }]);
  const deps = fakeDeps({ db, now: () => new Date('2026-12-15T06:00:00Z') });
  const calId = env.calendars[0]!.calendar_id;

  // Create one booking for caller (leadIds[0]) and one for another lead (leadIds[1])
  const [ownAppt] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, '2026-12-16T11:30:00Z', 1, 'confirmed') returning id`,
    [env.tenantId, calId, env.leadIds[0]],
  );
  const [otherAppt] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, '2026-12-16T12:00:00Z', 1, 'confirmed') returning id`,
    [env.tenantId, calId, env.leadIds[1]],
  );

  const ctx = {
    tenantId: env.tenantId,
    callId: env.callId,
    leadId: env.leadIds[0]!,
    committed: true as const,
    deps,
    spec: env.spec,
    phone: '+919876543210',
    direction: 'outbound' as const,
    mission: 'reminder',
    customerTurns: ['Tell me my details and bookings'],
    state: createToolState('reminder'),
  };

  // lookup_record reads caller's own attributes and bookings only
  const prof = await runTool({ name: 'lookup_record', args: { about: 'profile' } }, ctx);
  assert.equal(prof.ok, true);
  assert.match(prof.text, /Hyderabad/);
  assert.doesNotMatch(prof.text, /Rohan|vip/);

  const bks = await runTool({ name: 'lookup_record', args: { about: 'bookings' } }, ctx);
  assert.equal(bks.ok, true);
  assert.match(bks.text, new RegExp(ownAppt!.id));
  assert.doesNotMatch(bks.text, new RegExp(otherAppt!.id));

  // cancel_booking refuses another caller's appointment id
  const cancelOther = await runTool({ name: 'cancel_booking', args: { booking: otherAppt!.id } }, ctx);
  assert.equal(cancelOther.ok, false);
  const [stillConfirmed] = await db.query<{ status: string }>(`select status from appointments where id = $1`, [otherAppt!.id]);
  assert.equal(stillConfirmed?.status, 'confirmed');

  // a visit that already happened is not a booking to cancel: the one left is found without asking which
  const [past] = await db.query<{ id: string }>(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, '2026-12-10T11:30:00Z', 1, 'confirmed') returning id`,
    [env.tenantId, calId, env.leadIds[0]],
  );
  assert.equal((await runTool({ name: 'cancel_booking', args: { booking: past!.id } }, ctx)).ok, false);

  // cancel_booking cancels caller's own appointment
  const cancelOwn = await runTool({ name: 'cancel_booking', args: { booking: ownAppt!.id } }, ctx);
  assert.equal(cancelOwn.ok, true);
  const [nowCanceled] = await db.query<{ status: string }>(`select status from appointments where id = $1`, [ownAppt!.id]);
  assert.equal(nowCanceled?.status, 'canceled');

  // create_ticket calls createTask
  const ticket = await runTool({ name: 'create_ticket', args: { kind: 'complaint', detail: 'Waiting room AC is broken' } }, ctx);
  assert.equal(ticket.ok, true);
  const [taskRow] = await db.query<{ kind: string; detail: string }>(
    `select kind, detail from tasks where tenant_id = $1 and call_id = $2`,
    [env.tenantId, env.callId],
  );
  assert.equal(taskRow?.kind, 'complaint');
  assert.equal(taskRow?.detail, 'Waiting room AC is broken');

  // When a slot is full, book_slot offers the 2 nearest available slots
  const slotFullCal = env.calendars[0]!.calendar_id;
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, party_size, status)
     values ($1, $2, $3, '2026-12-16T11:30:00Z', 2, 'confirmed')`,
    [env.tenantId, slotFullCal, env.leadIds[1]],
  );
  const fullState = createToolState('support');
  // Seed offeredSlots for 17:00 IST (11:30Z) as if find_slots returned it just before someone else took it
  const slot1700 = new Date('2026-12-16T11:30:00Z');
  fullState.offeredSlots.set(slotFullCal, new Set([slot1700.getTime()]));
  const fullResp = await runTool(
    { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-16T17:00:00+05:30', party: '1' } },
    { ...ctx, state: fullState },
  );
  assert.equal(fullResp.ok, false);
  const fullJson = JSON.parse(fullResp.text);
  assert.equal(fullJson.reason, 'slot_full');
  assert.equal(fullJson.nearest.length, 2);

  // switch_mission obeys 05 §3.1: outbound service mission cannot switch to promotional
  const badSwitch = await runTool({ name: 'switch_mission', args: { mission: 'promo_camp' } }, ctx);
  assert.equal(badSwitch.ok, false);

  // Can switch to another non-promotional mission up to twice
  const sw1 = await runTool({ name: 'switch_mission', args: { mission: 'support' } }, ctx);
  assert.equal(sw1.ok, true);
  const sw2 = await runTool({ name: 'switch_mission', args: { mission: 'reminder' } }, ctx);
  assert.equal(sw2.ok, true);
  const sw3 = await runTool({ name: 'switch_mission', args: { mission: 'support' } }, ctx);
  assert.equal(sw3.ok, false);
});
