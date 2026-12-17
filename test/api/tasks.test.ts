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

test('GET /tasks and PATCH /tasks/:id enforce telecaller own-only scope, urgency ordering, keyset paging, and closing metadata', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const other = await seedTenant(db, { leads: 1 });
  const teleA = await addUser(s.tenantId, 'telecaller');
  const teleB = await addUser(s.tenantId, 'telecaller');
  const viewer = await addUser(s.tenantId, 'viewer');

  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T07:00:00Z') });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string, tid = s.tenantId) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': tid });

  // Seed 4 tasks: 2 for teleA (one urgent later, one normal earlier), 1 for teleB, 1 unassigned urgent
  const [tA1] = await db.query<{ id: string }>(
    `insert into tasks(tenant_id, kind, title, detail, urgent, lead_id, assigned_to, due_at)
     values($1, 'question', 'Normal A1', 'd1', false, $2, $3, '2026-12-14T08:00:00Z') returning id`,
    [s.tenantId, s.leadIds[0], teleA],
  );
  const [tA2] = await db.query<{ id: string }>(
    `insert into tasks(tenant_id, kind, title, detail, urgent, lead_id, assigned_to, due_at)
     values($1, 'hot_lead', 'Urgent A2', 'd2', true, $2, $3, '2026-12-14T10:00:00Z') returning id`,
    [s.tenantId, s.leadIds[1], teleA],
  );
  const [tB1] = await db.query<{ id: string }>(
    `insert into tasks(tenant_id, kind, title, detail, urgent, lead_id, assigned_to, due_at)
     values($1, 'complaint', 'Urgent B1', 'd3', true, $2, $3, '2026-12-14T07:30:00Z') returning id`,
    [s.tenantId, s.leadIds[0], teleB],
  );
  const [tUn] = await db.query<{ id: string }>(
    `insert into tasks(tenant_id, kind, title, detail, urgent, lead_id, assigned_to, due_at)
     values($1, 'callback', 'Unassigned', 'd4', true, $2, null, '2026-12-14T07:15:00Z') returning id`,
    [s.tenantId, s.leadIds[1]],
  );

  // Viewer cannot read tasks
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: h(viewer) })).statusCode, 403);

  // Telecaller A sees only own tasks even with mine=false, urgent first!
  const resTeleA = await app.inject({ method: 'GET', url: '/api/v1/tasks?mine=false', headers: h(teleA) });
  assert.equal(resTeleA.statusCode, 200);
  const pageA = resTeleA.json();
  assert.deepEqual(pageA.items.map((x: { id: string }) => x.id), [tA2!.id, tA1!.id]);
  assert.ok(pageA.items[0].lead.phone_e164.startsWith('+91'));

  // Supervisor sees all 4 ordered urgent desc, due_at asc, and keyset paging works cleanly
  const p1 = await app.inject({ method: 'GET', url: '/api/v1/tasks?limit=2', headers: h(s.supervisorId) });
  assert.equal(p1.statusCode, 200);
  assert.deepEqual(p1.json().items.map((x: { id: string }) => x.id), [tUn!.id, tB1!.id]);
  assert.ok(p1.json().next_cursor);

  const p2 = await app.inject({
    method: 'GET',
    url: `/api/v1/tasks?limit=2&cursor=${encodeURIComponent(p1.json().next_cursor)}`,
    headers: h(s.supervisorId),
  });
  assert.equal(p2.statusCode, 200);
  assert.deepEqual(p2.json().items.map((x: { id: string }) => x.id), [tA2!.id, tA1!.id]);
  assert.equal(p2.json().next_cursor, null);

  // Supervisor with mine=true sees 0 (none assigned to supervisor)
  const resSupMine = await app.inject({ method: 'GET', url: '/api/v1/tasks?mine=true', headers: h(s.supervisorId) });
  assert.equal(resSupMine.json().items.length, 0);

  // Cross-tenant isolation
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: h(other.supervisorId, other.tenantId) })).json().items.length, 0);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA1!.id}`, headers: h(other.supervisorId, other.tenantId), payload: { status: 'done' } })).statusCode, 404);

  // Telecaller A cannot modify teleB's or unassigned task, and cannot reassign own task to teleB or null
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tB1!.id}`, headers: h(teleA), payload: { status: 'done' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tUn!.id}`, headers: h(teleA), payload: { status: 'done' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA1!.id}`, headers: h(teleA), payload: { assigned_to: teleB } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA1!.id}`, headers: h(teleA), payload: { assigned_to: null } })).statusCode, 403);

  // Telecaller A closes own task -> closed_by and closed_at written; reopening clears them
  const closeRes = await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA1!.id}`, headers: h(teleA), payload: { status: 'done' } });
  assert.equal(closeRes.statusCode, 200);
  const [closed] = await db.query<{ status: string; closed_by: string | null; closed_at: Date | null }>(
    `select status, closed_by, closed_at from tasks where id = $1`,
    [tA1!.id],
  );
  assert.equal(closed!.status, 'done');
  assert.equal(closed!.closed_by, teleA);
  assert.equal(closed!.closed_at!.toISOString(), '2026-12-14T07:00:00.000Z');

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA1!.id}`, headers: h(teleA), payload: { status: 'open' } })).statusCode, 200);
  const [reopened] = await db.query<{ status: string; closed_by: string | null; closed_at: Date | null }>(
    `select status, closed_by, closed_at from tasks where id = $1`,
    [tA1!.id],
  );
  assert.equal(reopened!.status, 'open');
  assert.equal(reopened!.closed_by, null);
  assert.equal(reopened!.closed_at, null);

  // Supervisor assigns tUn to teleB, then admin disables teleB -> teleB's open tasks become unassigned while done tasks stay closed
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tUn!.id}`, headers: h(s.supervisorId), payload: { assigned_to: teleB } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/members/${teleB}`, headers: h(s.adminId), payload: { disabled: true } })).statusCode, 200);

  const openForB = await db.query<{ id: string; assigned_to: string | null }>(`select id, assigned_to from tasks where id in ($1, $2)`, [tB1!.id, tUn!.id]);
  for (const r of openForB) assert.equal(r.assigned_to, null);

  // Re-assigning to disabled member fails validation
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${tA2!.id}`, headers: h(s.supervisorId), payload: { assigned_to: teleB } })).statusCode, 422);
});
