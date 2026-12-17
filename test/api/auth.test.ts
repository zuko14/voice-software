import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError, TenantRole } from '../../src/contracts/common.ts';
import { Me } from '../../src/contracts/api.ts';
import { authenticate, requireTenant, ROLE_RANK } from '../../src/api/auth.ts';
import { buildServer } from '../../src/api/server.ts';
import { route } from '../../src/api/route.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();

function setup() {
  const d = fakeDeps({ db: shared });
  const app = buildServer(d, { checkReplies: true });
  return { d, app };
}
type Setup = ReturnType<typeof setup>;
const call = (s: Setup, method: 'GET' | 'POST' | 'PATCH', url: string, o: { user?: string; aal?: 'aal1' | 'aal2'; tenant?: string; body?: unknown } = {}) => s.app.inject({
  method, url,
  headers: { ...(o.user ? { authorization: `Bearer ${s.d.fake.signIn(o.user, { aal: o.aal ?? 'aal2' })}` } : {}), ...(o.tenant ? { 'x-tenant-id': o.tenant } : {}) },
  ...(o.body !== undefined ? { payload: o.body as object } : {}),
});
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };

const newUser = async (tag: string) => (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID()}@example.test`]))[0]!.id;
const member = async (tenantId: string, role: string) => {
  const id = await newUser(role);
  await shared.query('insert into memberships(tenant_id,user_id,role) values($1,$2,$3)', [tenantId, id, role]);
  return id;
};

// ---------- authenticate ----------
test('authenticate: needs a Bearer token the auth service accepts, and returns who and how strongly', async () => {
  const d = fakeDeps({ db: shared });
  const user = await newUser('a');
  const bad = async (h: string | undefined) => assert.rejects(authenticate(d, h), { code: 'unauthorized' });
  await bad(undefined);
  await bad('');
  await bad('Basic abc');
  await bad('Bearer not-a-token');
  assert.deepEqual(await authenticate(d, `Bearer ${d.fake.signIn(user, { aal: 'aal1' })}`), { userId: user, aal: 'aal1' });
  assert.deepEqual(await authenticate(d, `bearer ${d.fake.signIn(user)}`), { userId: user, aal: 'aal2' });
});

test('ROLE_RANK: viewer 0, telecaller 1, supervisor 2, admin 3', () => {
  assert.deepEqual(ROLE_RANK, { viewer: 0, telecaller: 1, supervisor: 2, admin: 3 });
  assert.deepEqual(Object.keys(ROLE_RANK).sort(), [...TenantRole.options].sort());
});

// ---------- requireTenant ----------
test('requireTenant: a client you are not in is 404, never 403; roles are compared by rank', async () => {
  const d = fakeDeps({ db: shared });
  const t = await seedTenant(shared, { leads: 0 });
  const other = await seedTenant(shared, { leads: 0 });
  const stranger = await newUser('stranger');

  assert.equal(await requireTenant(d, t.adminId, t.tenantId, 'viewer'), 'admin');
  assert.equal(await requireTenant(d, t.supervisorId, t.tenantId, 'supervisor'), 'supervisor');
  await assert.rejects(requireTenant(d, t.supervisorId, t.tenantId, 'admin'), { code: 'forbidden' });
  await assert.rejects(requireTenant(d, stranger, t.tenantId, 'viewer'), { code: 'not_found' });          // not a member
  await assert.rejects(requireTenant(d, t.adminId, other.tenantId, 'viewer'), { code: 'not_found' });     // member of another client only
  await assert.rejects(requireTenant(d, t.adminId, randomUUID(), 'viewer'), { code: 'not_found' });       // does not exist: same answer
  await assert.rejects(requireTenant(d, t.adminId, undefined, 'viewer'), { code: 'validation_failed' });
  await assert.rejects(requireTenant(d, t.adminId, 'nope', 'viewer'), { code: 'validation_failed' });
});

test('requireTenant: membership is read every time, so a disabled member is refused on the next request', async () => {
  const d = fakeDeps({ db: shared });
  const t = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  assert.equal(await requireTenant(d, tele, t.tenantId, 'telecaller'), 'telecaller');
  await shared.query('update memberships set disabled_at = now() where user_id = $1', [tele]);
  await assert.rejects(requireTenant(d, tele, t.tenantId, 'telecaller'), { code: 'not_found' });
  await shared.query('update memberships set disabled_at = null, role = $2 where user_id = $1', [tele, 'viewer']);
  assert.equal(await requireTenant(d, tele, t.tenantId, 'viewer'), 'viewer');                              // and a change of role is seen at once
});

test('requireTenant: a suspended client can be read, not written; a closed one is refused', async () => {
  const d = fakeDeps({ db: shared });
  const t = await seedTenant(shared, { leads: 0 });
  await shared.query(`update tenants set status = 'suspended' where id = $1`, [t.tenantId]);
  assert.equal(await requireTenant(d, t.adminId, t.tenantId, 'viewer', false), 'admin');
  await assert.rejects(requireTenant(d, t.adminId, t.tenantId, 'viewer'), { code: 'tenant_suspended' });
  await assert.rejects(requireTenant(d, t.adminId, t.tenantId, 'viewer', true), { code: 'tenant_suspended' });
  await shared.query(`update tenants set status = 'closed' where id = $1`, [t.tenantId]);
  await assert.rejects(requireTenant(d, t.adminId, t.tenantId, 'viewer', false), { code: 'forbidden' });
});

// ---------- through the server ----------
test('server: wrong client is 404 with the standard error body; a suspended client reads with GET and is refused on writes', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const other = await seedTenant(shared, { leads: 0 });
  route(s.app, { method: 'GET', url: '/api/v1/t/read', auth: 'viewer', handler: async () => ({ ok: true }) });
  route(s.app, { method: 'POST', url: '/api/v1/t/write', auth: 'viewer', handler: async () => ({ ok: true }) });

  const r = await call(s, 'GET', '/api/v1/t/read', { user: t.adminId, tenant: other.tenantId });
  assert.equal(r.statusCode, 404);
  assert.equal(ApiError.parse(r.json()).error.code, 'not_found');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/read', { user: t.adminId, tenant: t.tenantId })), 200);

  await shared.query(`update tenants set status = 'suspended' where id = $1`, [t.tenantId]);
  assert.equal(await code(call(s, 'GET', '/api/v1/t/read', { user: t.adminId, tenant: t.tenantId })), 200);
  assert.equal(await code(call(s, 'POST', '/api/v1/t/write', { user: t.adminId, tenant: t.tenantId })), 'tenant_suspended');
  assert.equal(await code(call(s, 'GET', '/api/v1/members', { user: t.adminId, tenant: t.tenantId })), 200);
});

test('server: /api/v1/owner/* needs two-step sign-in', async () => {
  const s = setup();
  const owner = await newUser('owner');
  await shared.query(`insert into platform_admins(user_id, role) values($1, 'owner')`, [owner]);
  route(s.app, { method: 'GET', url: '/api/v1/owner/probe', auth: 'platform', handler: async () => ({ ok: true }) });
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/probe', { user: owner, aal: 'aal1' })), 'forbidden');
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/probe', { user: owner, aal: 'aal2' })), 200);
});

// ---------- /me ----------
test('GET /me: who you are, your clients with their status and plan features, and your platform role', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const gone = await seedTenant(shared, { leads: 0 });
  await shared.query(`update memberships set disabled_at = now() where tenant_id = $1 and user_id = $2`, [gone.tenantId, gone.adminId]);
  await shared.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, 'viewer')`, [gone.tenantId, t.adminId]);
  await shared.query(`insert into user_profiles(user_id, full_name, must_change_password) values($1, 'Asha Rao', false)`, [t.adminId]);

  const r = await call(s, 'GET', '/api/v1/me', { user: t.adminId, aal: 'aal1' });
  assert.equal(r.statusCode, 200);
  const me = Me.parse(r.json());
  assert.equal(me.user_id, t.adminId);
  assert.match(me.email, /^admin-.*@example\.test$/);
  assert.equal(me.full_name, 'Asha Rao');
  assert.equal(me.must_change_password, false);
  assert.equal(me.platform_role, null);
  const mine = me.memberships.find((m) => m.tenant_id === t.tenantId)!;
  assert.equal(mine.role, 'admin');
  assert.equal(mine.status, 'active');
  assert.ok(mine.features.includes('campaigns'));
  assert.equal(me.memberships.length, 2);
  assert.ok(me.memberships.every((m) => m.tenant_name.length > 0));

  const noMembership = (await Me.parse((await call(s, 'GET', '/api/v1/me', { user: gone.adminId })).json())).memberships;
  assert.deepEqual(noMembership, []);                                                                       // disabled in its only client

  await shared.query(`insert into platform_admins(user_id, role) values($1, 'support')`, [gone.adminId]);
  assert.equal(Me.parse((await call(s, 'GET', '/api/v1/me', { user: gone.adminId })).json()).platform_role, 'support');
  assert.equal(await code(call(s, 'GET', '/api/v1/me')), 'unauthorized');
});

test('must_change_password blocks everything except /me and /me/password; setting one clears it', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const fresh = await member(t.tenantId, 'admin');
  await shared.query(`insert into user_profiles(user_id, full_name) values($1, 'New Person')`, [fresh]); // default: must change

  const me = Me.parse((await call(s, 'GET', '/api/v1/me', { user: fresh })).json());
  assert.equal(me.must_change_password, true);
  const blocked = await call(s, 'GET', '/api/v1/members', { user: fresh, tenant: t.tenantId });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.json().error.details.reason, 'must_change_password');
  assert.equal(await code(call(s, 'POST', '/api/v1/members', { user: fresh, tenant: t.tenantId, body: { email: 'x@example.test', full_name: 'X', role: 'viewer' } })), 'forbidden');

  assert.equal(await code(call(s, 'POST', '/api/v1/me/password', { user: fresh, body: { new_password: 'short' } })), 'validation_failed');
  assert.equal(await code(call(s, 'GET', '/api/v1/members', { user: fresh, tenant: t.tenantId })), 'forbidden'); // a failed attempt changes nothing

  const ok = await call(s, 'POST', '/api/v1/me/password', { user: fresh, body: { new_password: 'a-long-enough-test-password' } });
  assert.deepEqual([ok.statusCode, ok.json()], [200, { ok: true }]);
  assert.deepEqual(s.d.fake.passwords, [{ userId: fresh, password: 'a-long-enough-test-password' }]);
  assert.equal(Me.parse((await call(s, 'GET', '/api/v1/me', { user: fresh })).json()).must_change_password, false);
  assert.equal(await code(call(s, 'GET', '/api/v1/members', { user: fresh, tenant: t.tenantId })), 200);
  assert.equal(JSON.stringify(ok.json()).includes('a-long-enough'), false);
});
