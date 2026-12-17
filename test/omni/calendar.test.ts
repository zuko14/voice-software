import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import {
  nearestSlots,
  releaseCallHolds,
  resolveCalendar,
  resolveTimePhrase,
  slots,
} from '../../src/omni/calendar.ts';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function makeCalendar(
  tenantId: string,
  o: Partial<{
    name: string;
    timezone: string;
    slotMinutes: number;
    capacity: number;
    weeklyHours: Record<string, [string, string][]>;
    closedDates: string[];
  }> = {},
) {
  const [row] = await db.query<{ id: string }>(
    `insert into calendars (tenant_id, name, timezone, slot_minutes, capacity, weekly_hours, closed_dates)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::date[])
     returning id`,
    [
      tenantId,
      o.name ?? 'Main Clinic',
      o.timezone ?? 'Asia/Kolkata',
      o.slotMinutes ?? 30,
      o.capacity ?? 1,
      JSON.stringify(
        o.weeklyHours ?? {
          '1': [['10:00', '12:00'], ['17:00', '19:00']],
          '2': [['10:00', '12:00'], ['17:00', '19:00']],
          '3': [['10:00', '12:00'], ['17:00', '19:00']],
          '4': [['10:00', '12:00'], ['17:00', '19:00']],
          '5': [['10:00', '12:00'], ['17:00', '19:00']],
        },
      ),
      o.closedDates ?? [],
    ],
  );
  return row!.id;
}

test('slots respect weekly hours, closed dates, and calendar timezone', async () => {
  const s = await seedTenant(db, { leads: 1 });
  // 2026-12-16 is Wednesday (ISO 3), 2026-12-17 is Thursday (ISO 4), 2026-12-20 is Sunday (ISO 7, closed)
  const calId = await makeCalendar(s.tenantId, {
    timezone: 'Asia/Kolkata',
    slotMinutes: 60,
    capacity: 2,
    weeklyHours: {
      '3': [['10:00', '12:00'], ['17:00', '18:00']],
      '4': [['09:00', '11:00']],
    },
    closedDates: ['2026-12-17'],
  });

  // Query from 2026-12-16T00:00+05:30 to 2026-12-21T00:00+05:30
  const from = new Date('2026-12-15T18:30:00Z');
  const to = new Date('2026-12-20T18:30:00Z');
  const list = await slots(db, calId, from, to);

  // Only Wed 16 Dec (10:00, 11:00, 17:00 IST) should appear; Thu 17 is closed; Fri/Sat/Sun have no weekly hours
  assert.deepEqual(
    list.map((x) => ({ at: x.starts_at.toISOString(), free: x.free })),
    [
      { at: '2026-12-16T04:30:00.000Z', free: 2 }, // 10:00 IST
      { at: '2026-12-16T05:30:00.000Z', free: 2 }, // 11:00 IST
      { at: '2026-12-16T11:30:00.000Z', free: 2 }, // 17:00 IST
    ],
  );

  // Non-IST timezone check: America/New_York (UTC-5 in December)
  const nyCal = await makeCalendar(s.tenantId, {
    name: 'NY Studio',
    timezone: 'America/New_York',
    slotMinutes: 60,
    capacity: 1,
    weeklyHours: { '3': [['17:00', '18:00']] },
  });
  const nySlots = await slots(db, nyCal, new Date('2026-12-16T00:00:00Z'), new Date('2026-12-17T06:00:00Z'));
  assert.equal(nySlots.length, 1);
  assert.equal(nySlots[0]!.starts_at.toISOString(), '2026-12-16T22:00:00.000Z'); // 17:00 EST = 22:00 UTC
});

test('"Tomorrow at 5" is read as 17:00 in the calendar timezone', () => {
  const now = new Date('2026-12-15T06:00:00Z'); // 11:30 IST on 2026-12-15
  const resolved = resolveTimePhrase('Tomorrow at 5', now, 'Asia/Kolkata');
  assert.ok(resolved);
  assert.equal(resolved.toISOString(), '2026-12-16T11:30:00.000Z'); // 2026-12-16 17:00+05:30

  const nyResolved = resolveTimePhrase('tomorrow at 5', new Date('2026-12-15T15:00:00Z'), 'America/New_York');
  assert.ok(nyResolved);
  assert.equal(nyResolved.toISOString(), '2026-12-16T22:00:00.000Z'); // 2026-12-16 17:00-05:00
});

test('a party of 6 requires 6 free seats', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const calId = await makeCalendar(s.tenantId, {
    capacity: 8,
    weeklyHours: { '3': [['17:00', '19:00']] },
    slotMinutes: 60,
  });
  const slotTime = new Date('2026-12-16T11:30:00Z'); // 17:00 IST

  // First hold takes 3 seats -> 5 free
  const [h1] = await db.query<{ id: string | null }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, null, 3, 180) as id`,
    [s.tenantId, calId, slotTime.toISOString(), s.leadIds[0]],
  );
  assert.ok(h1?.id);

  // Party of 6 must fail (only 5 seats left)
  const [h2] = await db.query<{ id: string | null }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, null, 6, 180) as id`,
    [s.tenantId, calId, slotTime.toISOString(), s.leadIds[1]],
  );
  assert.equal(h2?.id, null);

  // Party of 5 succeeds (exact fit)
  const [h3] = await db.query<{ id: string | null }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, null, 5, 180) as id`,
    [s.tenantId, calId, slotTime.toISOString(), s.leadIds[1]],
  );
  assert.ok(h3?.id);

  const daySlots = await slots(db, calId, new Date('2026-12-16T00:00:00Z'), new Date('2026-12-17T00:00:00Z'));
  assert.equal(daySlots.find((x) => x.starts_at.getTime() === slotTime.getTime())?.free, 0);
});

test('20 concurrent attempts on the last seat: 1 wins and the rest get the 2 nearest slots', async () => {
  const s = await seedTenant(db, { leads: 20 });
  const calId = await makeCalendar(s.tenantId, {
    capacity: 1,
    slotMinutes: 30,
    weeklyHours: { '3': [['16:00', '19:00']] },
  });
  const target = new Date('2026-12-16T11:30:00Z'); // 17:00 IST

  const outcomes = await Promise.all(
    s.leadIds.map((leadId) =>
      db.tx(async (tx) => {
        const [r] = await tx.query<{ id: string | null }>(
          `select app.hold_slot($1, $2, $3::timestamptz, $4, null, 1, 180) as id`,
          [s.tenantId, calId, target.toISOString(), leadId],
        );
        if (r?.id) return { won: true as const, id: r.id };
        const near = await nearestSlots(tx, calId, target, { party: 1, limit: 2, now: new Date('2026-12-16T00:00:00Z') });
        return { won: false as const, nearest: near };
      }),
    ),
  );

  const winners = outcomes.filter((o) => o.won);
  const losers = outcomes.filter((o) => !o.won);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 19);
  for (const loser of losers) {
    assert.equal(loser.nearest.length, 2);
    assert.ok(loser.nearest.every((x) => x.starts_at.getTime() !== target.getTime()));
    // Nearest to 17:00 with 30-min slots are 16:30 (11:00Z) and 17:30 (12:00Z)
    const times = loser.nearest.map((x) => x.starts_at.toISOString()).sort();
    assert.deepEqual(times, ['2026-12-16T11:00:00.000Z', '2026-12-16T12:00:00.000Z']);
  }
});

test('hold ends after 3 minutes or when the call ends, and an expired hold is never confirmed', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const calId = await makeCalendar(s.tenantId, {
    capacity: 1,
    slotMinutes: 30,
    weeklyHours: { '3': [['10:00', '12:00']] },
  });
  const slotAt = new Date('2026-12-16T04:30:00Z'); // 10:00 IST

  const [call1] = await db.query<{ id: string }>(
    `insert into calls(tenant_id,direction,agent_id,agent_version_id,phone_number_id,telephony_account_id,mission,customer_phone,status)
     values($1,'outbound',$2,$3,$4,$5,'invite','+919876543210','in_progress') returning id`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );

  // Hold created with 180s expiry; simulate 3 minutes passing
  const [hold1] = await db.query<{ id: string }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, $5, 1, 180) as id`,
    [s.tenantId, calId, slotAt.toISOString(), s.leadIds[0], call1!.id],
  );
  assert.ok(hold1?.id);

  // Expire the hold (> 3 min elapsed)
  await db.query(`update appointments set hold_expires_at = now() - interval '1 second' where id = $1`, [hold1!.id]);

  // Expired hold cannot be confirmed
  const [conf] = await db.query<{ ok: boolean }>(`select app.confirm_slot($1, $2) as ok`, [s.tenantId, hold1!.id]);
  assert.equal(conf?.ok, false);

  // Seat is free again
  const avail = await slots(db, calId, new Date('2026-12-16T00:00:00Z'), new Date('2026-12-16T12:00:00Z'));
  assert.equal(avail.find((x) => x.starts_at.getTime() === slotAt.getTime())?.free, 1);

  // Hold during a call is released when the call ends
  const [hold2] = await db.query<{ id: string }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, $5, 1, 180) as id`,
    [s.tenantId, calId, slotAt.toISOString(), s.leadIds[1], call1!.id],
  );
  assert.ok(hold2?.id);
  const released = await releaseCallHolds(db, s.tenantId, call1!.id);
  assert.equal(released, 1);

  const [rowAfter] = await db.query<{ status: string }>(`select status from appointments where id = $1`, [hold2!.id]);
  assert.equal(rowAfter?.status, 'canceled');
  const [confAfterEnd] = await db.query<{ ok: boolean }>(`select app.confirm_slot($1, $2) as ok`, [s.tenantId, hold2!.id]);
  assert.equal(confAfterEnd?.ok, false);
});

test('resolveCalendar matches "Dr. Rao" and "the Kukatpally branch" and asks when unclear', () => {
  const spec = {
    calendars: [
      { key: 'dr_rao', label: 'Dr. Rao', calendar_id: '11111111-1111-4111-8111-111111111111' },
      { key: 'kukatpally', label: 'Kukatpally Branch', calendar_id: '22222222-2222-4222-8222-222222222222' },
    ],
  } as AgentSpec;

  const r1 = resolveCalendar(spec, 'Dr. Rao');
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.calendar.key, 'dr_rao');

  const r2 = resolveCalendar(spec, 'the Kukatpally branch');
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.calendar.key, 'kukatpally');

  const r3 = resolveCalendar(spec, 'branch');
  assert.equal(r3.ok, false);
  if (!r3.ok) {
    assert.match(r3.message, /Dr\. Rao/);
    assert.match(r3.message, /Kukatpally Branch/);
  }
});
