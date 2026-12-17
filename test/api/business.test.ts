import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { createTask } from '../../src/omni/tasks.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addViewer(tenantId: string) {
  const tag = randomUUID().slice(0, 8);
  const [u] = await db.query<{ id: string }>(`insert into auth.users(email) values($1) returning id`, [`viewer-${tag}@example.test`]);
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, 'viewer')`, [tenantId, u!.id]);
  return u!.id;
}

test('GET /business and PATCH /business enforce admin-only writes, validation, audit log, and affect task due times', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const viewer = await addViewer(s.tenantId);
  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T07:00:00Z') }); // Mon 12:30 IST
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': s.tenantId });

  // Viewer can read defaults
  const get1 = await app.inject({ method: 'GET', url: '/api/v1/business', headers: h(viewer) });
  assert.equal(get1.statusCode, 200);
  const b1 = get1.json();
  assert.equal(b1.timezone, 'Asia/Kolkata');
  assert.equal(b1.work_start, '10:00');
  assert.equal(b1.work_end, '19:00');
  assert.deepEqual(b1.work_days, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(b1.closed_dates, []);

  // Supervisor & viewer cannot change business hours
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/v1/business', headers: h(s.supervisorId), payload: { work_end: '18:00' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/v1/business', headers: h(viewer), payload: { work_end: '18:00' } })).statusCode, 403);

  // Invalid hours (start >= end) rejected
  assert.equal(
    (await app.inject({ method: 'PATCH', url: '/api/v1/business', headers: h(s.adminId), payload: { work_start: '18:00', work_end: '10:00' } })).statusCode,
    422,
  );

  // Admin updates hours, days (Mon-Fri), and closed dates (2026-12-15)
  const patchRes = await app.inject({
    method: 'PATCH',
    url: '/api/v1/business',
    headers: h(s.adminId),
    payload: { work_start: '09:30', work_end: '17:30', work_days: [1, 2, 3, 4, 5], closed_dates: ['2026-12-15'] },
  });
  assert.equal(patchRes.statusCode, 200);

  const get2 = await app.inject({ method: 'GET', url: '/api/v1/business', headers: h(s.supervisorId) });
  assert.equal(get2.statusCode, 200);
  assert.deepEqual(get2.json(), {
    name: b1.name,
    timezone: 'Asia/Kolkata',
    work_start: '09:30',
    work_end: '17:30',
    work_days: [1, 2, 3, 4, 5],
    closed_dates: ['2026-12-15'],
  });

  // Audited with actor and old/new values
  const [aud] = await db.query<{ actor_user_id: string; action: string; detail: { old: unknown; new: unknown } }>(
    `select actor_user_id, action, detail from audit_log where tenant_id = $1 and action = 'business.update' order by id desc limit 1`,
    [s.tenantId],
  );
  assert.ok(aud);
  assert.equal(aud.actor_user_id, s.adminId);
  assert.ok(aud.detail.old && aud.detail.new);

  // Subsequent question task on Mon 2026-12-14 skips closed Tue 2026-12-15 and lands on Wed 2026-12-16 09:30 IST (04:00 UTC)
  const tId = await createTask(deps, {
    tenantId: s.tenantId,
    kind: 'question',
    title: 'Fee question',
    detail: 'What is the fee?',
    leadId: s.leadIds[0]!,
    callId: null,
  });
  const [tRow] = await db.query<{ due_at: Date }>(`select due_at from tasks where id = $1`, [tId]);
  assert.equal(tRow!.due_at.toISOString(), '2026-12-16T04:00:00.000Z');
});
