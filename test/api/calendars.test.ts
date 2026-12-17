import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addUser(tenantId: string, role: 'viewer' | 'telecaller' | 'supervisor' | 'admin') {
  const tag = randomUUID().slice(0, 8);
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`${role}-${tag}@example.test`],
  );
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, $3)`, [tenantId, u!.id, role]);
  return u!.id;
}

test('calendars and slots routes enforce roles, validation, timezone, and closed dates', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const other = await seedTenant(db, { leads: 1 });
  const viewer = await addUser(s.tenantId, 'viewer');

  const deps = fakeDeps({ db, now: () => new Date('2026-12-15T06:00:00Z') });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string, tid = s.tenantId) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': tid });

  // Supervisor cannot create calendar (admin only)
  const forbidden = await app.inject({
    method: 'POST',
    url: '/api/v1/calendars',
    headers: h(s.supervisorId),
    payload: { name: 'Main', timezone: 'Asia/Kolkata', slot_minutes: 30, capacity: 2, weekly_hours: { '3': [['10:00', '12:00']] }, closed_dates: [] },
  });
  assert.equal(forbidden.statusCode, 403);

  // Admin creates calendar
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/calendars',
    headers: h(s.adminId),
    payload: {
      name: 'Kukatpally Branch',
      timezone: 'Asia/Kolkata',
      slot_minutes: 60,
      capacity: 2,
      weekly_hours: { '3': [['10:00', '12:00']] },
      closed_dates: [],
    },
  });
  assert.equal(created.statusCode, 200);
  const calId = created.json().id as string;

  // Viewer lists calendars and fetches slots
  const list = await app.inject({ method: 'GET', url: '/api/v1/calendars', headers: h(viewer) });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().items.length, 1);

  const slotsRes = await app.inject({
    method: 'GET',
    url: `/api/v1/calendars/${calId}/slots?from=2026-12-16T00:00:00Z&to=2026-12-17T00:00:00Z`,
    headers: h(viewer),
  });
  assert.equal(slotsRes.statusCode, 200);
  assert.equal(slotsRes.json().items.length, 2);

  // Cross-tenant isolation
  assert.equal(
    (await app.inject({ method: 'GET', url: `/api/v1/calendars/${calId}/slots?from=2026-12-16T00:00:00Z&to=2026-12-17T00:00:00Z`, headers: h(other.adminId, other.tenantId) })).statusCode,
    404,
  );

  // Admin updates closed_dates
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/v1/calendars/${calId}`,
    headers: h(s.adminId),
    payload: {
      name: 'Kukatpally Branch',
      timezone: 'Asia/Kolkata',
      slot_minutes: 60,
      capacity: 2,
      weekly_hours: { '3': [['10:00', '12:00']] },
      closed_dates: ['2026-12-16'],
    },
  });
  assert.equal(patched.statusCode, 200);

  const afterClose = await app.inject({
    method: 'GET',
    url: `/api/v1/calendars/${calId}/slots?from=2026-12-16T00:00:00Z&to=2026-12-17T00:00:00Z`,
    headers: h(viewer),
  });
  assert.equal(afterClose.json().items.length, 0);
});

test('staff can add, list, and move bookings with the same room capacity check', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const viewer = await addUser(s.tenantId, 'viewer');

  const deps = fakeDeps({ db, now: () => new Date('2026-12-15T06:00:00Z') });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string, tid = s.tenantId) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': tid });

  const calRes = await app.inject({
    method: 'POST',
    url: '/api/v1/calendars',
    headers: h(s.adminId),
    payload: {
      name: 'Dr. Rao',
      timezone: 'Asia/Kolkata',
      slot_minutes: 60,
      capacity: 3,
      weekly_hours: { '3': [['10:00', '13:00']] },
      closed_dates: [],
    },
  });
  const calId = calRes.json().id as string;

  // Add party of 2 at 10:00 IST (04:30Z)
  const b1 = await app.inject({
    method: 'POST',
    url: '/api/v1/appointments',
    headers: { ...h(s.supervisorId), 'idempotency-key': 'appt-create-1' },
    payload: {
      calendar_id: calId,
      starts_at: '2026-12-16T04:30:00Z',
      party_size: 2,
      phone: '9876543210',
      name: 'Meera',
      note: 'Checkup',
    },
  });
  assert.equal(b1.statusCode, 200);
  const b1Id = b1.json().id as string;

  // Idempotent replay
  const b1Replay = await app.inject({
    method: 'POST',
    url: '/api/v1/appointments',
    headers: { ...h(s.supervisorId), 'idempotency-key': 'appt-create-1' },
    payload: {
      calendar_id: calId,
      starts_at: '2026-12-16T04:30:00Z',
      party_size: 2,
      phone: '9876543210',
      name: 'Meera',
      note: 'Checkup',
    },
  });
  assert.equal(b1Replay.statusCode, 200);
  assert.equal(b1Replay.json().id, b1Id);

  // Adding party of 2 to the same 10:00 slot exceeds capacity 3 -> 409 conflict
  const over = await app.inject({
    method: 'POST',
    url: '/api/v1/appointments',
    headers: h(s.supervisorId),
    payload: {
      calendar_id: calId,
      starts_at: '2026-12-16T04:30:00Z',
      party_size: 2,
      phone: '9876543211',
      name: 'Vikram',
    },
  });
  assert.equal(over.statusCode, 409);

  // Add party of 2 to 11:00 IST (05:30Z) -> succeeds
  const b2 = await app.inject({
    method: 'POST',
    url: '/api/v1/appointments',
    headers: h(s.supervisorId),
    payload: {
      calendar_id: calId,
      starts_at: '2026-12-16T05:30:00Z',
      party_size: 2,
      phone: '9876543211',
      name: 'Vikram',
    },
  });
  assert.equal(b2.statusCode, 200);
  const b2Id = b2.json().id as string;

  // Moving b2 (party 2) into 10:00 IST (already has party 2 out of 3) must fail 409
  const badMove = await app.inject({
    method: 'PATCH',
    url: `/api/v1/appointments/${b2Id}`,
    headers: h(s.supervisorId),
    payload: { starts_at: '2026-12-16T04:30:00Z' },
  });
  assert.equal(badMove.statusCode, 409);

  // Moving b2 into 12:00 IST (06:30Z, empty) succeeds
  const goodMove = await app.inject({
    method: 'PATCH',
    url: `/api/v1/appointments/${b2Id}`,
    headers: h(s.supervisorId),
    payload: { starts_at: '2026-12-16T06:30:00Z' },
  });
  assert.equal(goodMove.statusCode, 200);

  // Viewer sees masked phone in GET /appointments
  const page = await app.inject({ method: 'GET', url: '/api/v1/appointments', headers: h(viewer) });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().items.length, 2);
  assert.ok(page.json().items[0].phone.includes('******'));
});
