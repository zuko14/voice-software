import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { tick } from '../../src/dialer/automations.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addUser(tenantId: string, role: 'viewer' | 'telecaller' | 'supervisor' | 'admin') {
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`auto-${role}-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, $3)`, [tenantId, u!.id, role]);
  return u!.id;
}

test('automations API enforces RBAC, plan feature gating, CRUD, added_7d stats, and 7-day preview', async () => {
  const s = await seedTenant(db, { leads: 7 });
  const other = await seedTenant(db, { leads: 1 });
  const viewer = await addUser(s.tenantId, 'viewer');
  const telecaller = await addUser(s.tenantId, 'telecaller');

  let now = new Date('2026-12-20T06:00:00Z');
  const deps = fakeDeps({ db, now: () => now });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string, tid = s.tenantId) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': tid });

  // Create an automation campaign
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, kind, mission, purpose, agent_id, phone_number_id, status, timezone, window_start, window_end, days_of_week)
     values ($1, 'Reminders', 'automation', 'invite_visit', 'promotional', $2, $3, 'running', 'Asia/Kolkata', '09:00', '21:00', '{1,2,3,4,5,6,7}')
     returning id`,
    [s.tenantId, s.agentId, s.numberId],
  );

  // Calendar + 6 confirmed bookings in next 7 days + 1 canceled + 1 beyond 7 days
  const [cal] = await db.query<{ id: string }>(
    `insert into calendars (tenant_id, name, timezone) values ($1, 'Kukatpally', 'Asia/Kolkata') returning id`,
    [s.tenantId],
  );
  for (let i = 0; i < 6; i++) {
    const startsAt = new Date(now.getTime() + (i + 1) * 24 * 3_600_000);
    await db.query(
      `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
       values ($1, $2, $3, $4, 'confirmed', $5)`,
      [s.tenantId, cal!.id, s.leadIds[i], startsAt, new Date(now.getTime() - 2 * 86_400_000)],
    );
  }
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'canceled', $5)`,
    [s.tenantId, cal!.id, s.leadIds[6], new Date(now.getTime() + 2 * 86_400_000), new Date(now.getTime() - 2 * 86_400_000)],
  );
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, 'confirmed', $5)`,
    [s.tenantId, cal!.id, s.leadIds[6], new Date(now.getTime() + 10 * 86_400_000), new Date(now.getTime() - 2 * 86_400_000)],
  );

  const payload = {
    name: 'Day before visit',
    campaign_id: camp!.id,
    enabled: true,
    config: { trigger: 'before_booking' as const, minutes: 1440, calendar_ids: [cal!.id] },
  };

  // RBAC checks
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(viewer) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(telecaller) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/automations', headers: h(s.supervisorId), payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/automations/preview', headers: h(s.supervisorId), payload })).statusCode, 403);

  // Preview shows 6 in next_7_days and max 5 in sample (excludes canceled & >7 days)
  const prevRes = await app.inject({ method: 'POST', url: '/api/v1/automations/preview', headers: h(s.adminId), payload });
  assert.equal(prevRes.statusCode, 200);
  assert.equal(prevRes.json().next_7_days, 6);
  assert.equal(prevRes.json().sample.length, 5);
  assert.ok(prevRes.json().sample[0].because.length > 0);

  // Preview date_field skips unreadable dates without guessing
  await db.query(`update leads set attributes = '{"fee_due":"5/1/27"}'::jsonb where id = $1`, [s.leadIds[0]]);
  await db.query(`update leads set attributes = '{"fee_due":"soon"}'::jsonb where id = $1`, [s.leadIds[1]]);
  now = new Date('2027-01-01T00:00:00Z');
  const prevDateRes = await app.inject({
    method: 'POST',
    url: '/api/v1/automations/preview',
    headers: h(s.adminId),
    payload: {
      name: 'Fee reminder',
      campaign_id: camp!.id,
      enabled: true,
      config: { trigger: 'date_field', field: 'fee_due', days: 3, at: '09:00' },
    },
  });
  assert.equal(prevDateRes.statusCode, 200);
  assert.equal(prevDateRes.json().next_7_days, 1);

  // Reset clock and create automation
  now = new Date('2026-12-20T06:00:00Z');
  const createRes = await app.inject({ method: 'POST', url: '/api/v1/automations', headers: h(s.adminId), payload });
  assert.equal(createRes.statusCode, 200);
  const autoId = createRes.json().id as string;

  // Run tick so 1st booking is added
  const tRes = await tick(deps);
  assert.equal(tRes.added, 1);

  // Supervisor can GET list and sees added_7d=1, last_run_at set
  const listRes = await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(s.supervisorId) });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().items.length, 1);
  assert.equal(listRes.json().items[0].added_7d, 1);
  assert.ok(listRes.json().items[0].last_run_at);

  // Cross-tenant cannot read or mutate
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(other.supervisorId, other.tenantId) })).json().items.length, 0);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/automations/${autoId}`, headers: h(other.adminId, other.tenantId), payload })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/automations/${autoId}`, headers: h(other.adminId, other.tenantId) })).statusCode, 404);

  // PATCH works
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/automations/${autoId}`,
    headers: h(s.adminId),
    payload: { ...payload, enabled: false },
  });
  assert.equal(patchRes.statusCode, 200);

  // Plan without 'automations' feature can GET, gets 403 on writes/preview
  await db.query(`update tenant_limits set features = array['campaigns']::text[] where tenant_id = $1`, [s.tenantId]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(s.supervisorId) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/automations', headers: h(s.adminId), payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/automations/${autoId}`, headers: h(s.adminId), payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/automations/${autoId}`, headers: h(s.adminId) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/automations/preview', headers: h(s.adminId), payload })).statusCode, 403);

  // Re-enable feature and DELETE
  await db.query(`update tenant_limits set features = array['campaigns','automations']::text[] where tenant_id = $1`, [s.tenantId]);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/automations/${autoId}`, headers: h(s.adminId) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/automations', headers: h(s.supervisorId) })).json().items.length, 0);

  // Preview works for after_booking, booking_no_show, and stage_reached
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status)
     values ($1, $2, $3, $4, 'completed')`,
    [s.tenantId, cal!.id, s.leadIds[0], new Date(now.getTime() + 12 * 3_600_000)],
  );
  await db.query(
    `insert into appointments (tenant_id, calendar_id, lead_id, starts_at, status)
     values ($1, $2, $3, $4, 'no_show')`,
    [s.tenantId, cal!.id, s.leadIds[1], new Date(now.getTime() + 12 * 3_600_000)],
  );
  await db.query(`update leads set stage = 'booked' where id = $1`, [s.leadIds[2]]);
  await db.query(`update leads set stage_at = $2 where id = $1`, [s.leadIds[2], now]);

  const pAfter = await app.inject({
    method: 'POST',
    url: '/api/v1/automations/preview',
    headers: h(s.adminId),
    payload: { name: 'Feedback', campaign_id: camp!.id, enabled: true, config: { trigger: 'after_booking', minutes: 60, calendar_ids: [] } },
  });
  assert.equal(pAfter.statusCode, 200);
  assert.equal(pAfter.json().next_7_days, 1);

  const pNoShow = await app.inject({
    method: 'POST',
    url: '/api/v1/automations/preview',
    headers: h(s.adminId),
    payload: { name: 'Missed', campaign_id: camp!.id, enabled: true, config: { trigger: 'booking_no_show', minutes: 30 } },
  });
  assert.equal(pNoShow.statusCode, 200);
  assert.equal(pNoShow.json().next_7_days, 1);

  const pStage = await app.inject({
    method: 'POST',
    url: '/api/v1/automations/preview',
    headers: h(s.adminId),
    payload: { name: 'Stage', campaign_id: camp!.id, enabled: true, config: { trigger: 'stage_reached', stage: 'booked', minutes: 120 } },
  });
  assert.equal(pStage.statusCode, 200);
  assert.equal(pStage.json().next_7_days, 1);
});
