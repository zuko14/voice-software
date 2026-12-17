import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { MemberList } from '../../src/contracts/api.ts';
import { inviteMember } from '../../src/api/auth.ts';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();

function setup() {
  const d = fakeDeps({ db: shared });
  const invited: string[] = [];
  // The fake auth service must create the account the way Supabase does, or the membership has no user to point at.
  d.auth.invite = async (email) => {
    invited.push(email);
    const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [email]);
    return { userId: u!.id, isNew: true };
  };
  return { d, app: buildServer(d, { checkReplies: true }), invited };
}
type Setup = ReturnType<typeof setup>;
const call = (s: Setup, method: 'GET' | 'POST' | 'PATCH', url: string, user: string, tenant: string, body?: unknown) => s.app.inject({
  method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user)}`, 'x-tenant-id': tenant }, ...(body !== undefined ? { payload: body as object } : {}),
});
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const email = (tag: string) => `${tag}-${randomUUID().slice(0, 8)}@example.test`;
const member = async (tenantId: string, role: string) => {
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [email(role)]);
  await shared.query('insert into memberships(tenant_id,user_id,role) values($1,$2,$3)', [tenantId, u!.id, role]);
  return u!.id;
};
const row = async (tenantId: string, userId: string) => (await shared.query<{ role: string; disabled_at: Date | null; available_for_transfer: boolean }>(
  'select role, disabled_at, available_for_transfer from memberships where tenant_id = $1 and user_id = $2', [tenantId, userId]))[0];
const limit = (tenantId: string, n: number) => shared.query('update tenant_limits set max_users = $2 where tenant_id = $1', [tenantId, n]);
const audits = async (tenantId: string, action: string) => (await shared.query<{ target: string }>('select target from audit_log where tenant_id = $1 and action = $2', [tenantId, action])).map((r) => r.target);

// ---------- list ----------
test('GET /members: this client\'s people only, with email, role and whether they are disabled', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const other = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  await shared.query(`insert into user_profiles(user_id, full_name, phone_e164) values($1, 'Ravi', '+919000000001')`, [tele]);
  await shared.query('update memberships set disabled_at = now() where tenant_id = $1 and user_id = $2', [t.tenantId, tele]);

  const viewer = await member(t.tenantId, 'viewer');
  const r = await call(s, 'GET', '/api/v1/members', viewer, t.tenantId);
  assert.equal(r.statusCode, 200);
  const list = MemberList.parse(r.json());
  const ids = list.items.map((m) => m.user_id).sort();
  assert.deepEqual(ids, [t.adminId, t.supervisorId, tele, viewer].sort());
  assert.ok(!ids.includes(other.adminId));
  const ravi = list.items.find((m) => m.user_id === tele)!;
  assert.deepEqual([ravi.full_name, ravi.phone_e164, ravi.role, ravi.disabled, ravi.available_for_transfer], ['Ravi', '+919000000001', 'telecaller', true, false]);
  assert.match(ravi.email, /^telecaller-.*@example\.test$/);
  assert.equal(list.items.find((m) => m.user_id === t.adminId)!.full_name, '');                             // no profile yet
});

// ---------- invite ----------
test('POST /members: a new email gets an invitation, a membership and a profile that must change its password; the admin sees it audited', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const addr = email('new');
  const r = await call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { email: addr, full_name: 'Meena', phone_e164: '+919000000002', role: 'supervisor' });
  assert.equal(r.statusCode, 200);
  const { id } = Created.parse(r.json());
  assert.deepEqual(s.invited, [addr]);
  assert.equal((await row(t.tenantId, id))?.role, 'supervisor');
  const [p] = await shared.query<{ full_name: string; phone_e164: string; must_change_password: boolean }>('select full_name, phone_e164, must_change_password from user_profiles where user_id = $1', [id]);
  assert.deepEqual(p, { full_name: 'Meena', phone_e164: '+919000000002', must_change_password: true });
  assert.deepEqual(await audits(t.tenantId, 'member.invite'), [id]);
});

test('POST /members: an email that already has an account only gets a membership', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const other = await seedTenant(shared, { leads: 0 });
  const [{ email: known }] = (await shared.query<{ email: string }>('select email from auth.users where id = $1', [other.supervisorId])) as [{ email: string }];
  await shared.query(`insert into user_profiles(user_id, full_name, must_change_password) values($1, 'Existing', false)`, [other.supervisorId]);

  const r = await call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { email: known.toUpperCase(), full_name: 'Someone Else', role: 'viewer' });
  assert.equal(r.statusCode, 200);
  assert.equal(Created.parse(r.json()).id, other.supervisorId);
  assert.deepEqual(s.invited, []);                                                                          // no second account, no email
  assert.equal((await row(t.tenantId, other.supervisorId))?.role, 'viewer');
  const [p] = await shared.query<{ full_name: string; must_change_password: boolean }>('select full_name, must_change_password from user_profiles where user_id = $1', [other.supervisorId]);
  assert.deepEqual(p, { full_name: 'Existing', must_change_password: false });                              // their own profile is not touched
  assert.equal((await row(other.tenantId, other.supervisorId))?.role, 'supervisor');                        // and their other client is unchanged

  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { email: known, full_name: 'Again', role: 'viewer' })), 'conflict'); // already on this team
});

test('POST /members: past max_users is limit_reached, and nothing is sent or stored; disabled people do not count', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });                                                          // admin + supervisor
  const gone = await member(t.tenantId, 'viewer');
  await shared.query('update memberships set disabled_at = now() where user_id = $1', [gone]);
  await limit(t.tenantId, 2);
  const body = (tag: string) => ({ email: email(tag), full_name: 'P', role: 'viewer' });
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, body('over'))), 'limit_reached');
  assert.deepEqual(s.invited, []);
  await limit(t.tenantId, 3);
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, body('fits'))), 200);
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, body('over2'))), 'limit_reached');
});

test('POST /members: admins only; a bad email or role is rejected', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const ok = { email: email('x'), full_name: 'X', role: 'viewer' };
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.supervisorId, t.tenantId, ok)), 'forbidden');
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { ...ok, email: 'not-an-email' })), 'validation_failed');
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { ...ok, role: 'owner' })), 'validation_failed');
  assert.deepEqual(s.invited, []);
});

test('inviteMember(deps, tenantId, body, by) returns the user id', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const id = await inviteMember(s.d, t.tenantId, { email: email('direct'), full_name: 'Direct', role: 'telecaller' }, t.adminId);
  assert.equal((await row(t.tenantId, id))?.role, 'telecaller');
});

// ---------- patch ----------
test('PATCH /members/:user_id: an admin changes a role; an unknown person is 404', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  const r = await call(s, 'PATCH', `/api/v1/members/${tele}`, t.adminId, t.tenantId, { role: 'supervisor' });
  assert.deepEqual([r.statusCode, r.json()], [200, { ok: true }]);
  assert.equal((await row(t.tenantId, tele))?.role, 'supervisor');
  assert.deepEqual(await audits(t.tenantId, 'member.update'), [tele]);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${randomUUID()}`, t.adminId, t.tenantId, { role: 'viewer' })), 'not_found');
  const stranger = (await seedTenant(shared, { leads: 0 })).supervisorId;                                    // a person of another client
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${stranger}`, t.adminId, t.tenantId, { role: 'viewer' })), 'not_found');
});

test('disabling a member refuses them on their next request and signs them out; a sign-out that is not built does not break it', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  assert.equal(await code(call(s, 'GET', '/api/v1/members', tele, t.tenantId)), 200);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, t.adminId, t.tenantId, { disabled: true })), 200);
  assert.notEqual((await row(t.tenantId, tele))?.disabled_at, null);
  assert.deepEqual(s.d.fake.signedOut, [tele]);
  assert.equal(await code(call(s, 'GET', '/api/v1/members', tele, t.tenantId)), 'not_found');               // same token, next request

  // the real adapter throws until it is built (P0-06): the member is still disabled
  s.d.auth.signOutEverywhere = async () => { throw new Error('signOutEverywhere is not built'); };
  const tele2 = await member(t.tenantId, 'viewer');
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele2}`, t.adminId, t.tenantId, { disabled: true })), 200);
  assert.equal(await code(call(s, 'GET', '/api/v1/members', tele2, t.tenantId)), 'not_found');

  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, t.adminId, t.tenantId, { disabled: false })), 200); // and back
  assert.equal((await row(t.tenantId, tele))?.disabled_at, null);
  assert.equal(await code(call(s, 'GET', '/api/v1/members', tele, t.tenantId)), 200);
});

test('enabling a disabled member also respects max_users', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const gone = await member(t.tenantId, 'viewer');
  await shared.query('update memberships set disabled_at = now() where user_id = $1', [gone]);
  await limit(t.tenantId, 2);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${gone}`, t.adminId, t.tenantId, { disabled: false })), 'limit_reached');
  assert.notEqual((await row(t.tenantId, gone))?.disabled_at, null);
});

test('the last admin cannot be disabled or demoted, by anyone, including themselves', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });                                                          // one admin
  for (const body of [{ disabled: true }, { role: 'supervisor' }, { role: 'viewer', disabled: true }]) {
    assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${t.adminId}`, t.adminId, t.tenantId, body)), 'conflict', JSON.stringify(body));
  }
  assert.deepEqual([(await row(t.tenantId, t.adminId))?.role, (await row(t.tenantId, t.adminId))?.disabled_at], ['admin', null]);
  assert.deepEqual(s.d.fake.signedOut, []);

  const second = await member(t.tenantId, 'admin');                                                          // now there are two
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${second}`, t.adminId, t.tenantId, { role: 'viewer' })), 200);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${t.adminId}`, t.adminId, t.tenantId, { disabled: true })), 'conflict'); // the first is the last again
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${t.adminId}`, t.adminId, t.tenantId, { available_for_transfer: true })), 200); // other changes are fine
});

test('a person with a role of telecaller or more sets their own availability, and nothing else', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  const viewer = await member(t.tenantId, 'viewer');
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, tele, t.tenantId, { available_for_transfer: true })), 200);
  assert.equal((await row(t.tenantId, tele))?.available_for_transfer, true);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, tele, t.tenantId, { role: 'admin' })), 'forbidden');
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, tele, t.tenantId, { disabled: true, available_for_transfer: false })), 'forbidden');
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${t.supervisorId}`, tele, t.tenantId, { available_for_transfer: true })), 'forbidden'); // not someone else's
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${viewer}`, viewer, t.tenantId, { available_for_transfer: true })), 'forbidden');
  assert.equal((await row(t.tenantId, tele))?.role, 'telecaller');
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, t.adminId, t.tenantId, { available_for_transfer: false })), 200); // an admin may set it for anyone
});

test('a suspended client\'s team cannot be changed', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const tele = await member(t.tenantId, 'telecaller');
  await shared.query(`update tenants set status = 'suspended' where id = $1`, [t.tenantId]);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/members/${tele}`, t.adminId, t.tenantId, { role: 'viewer' })), 'tenant_suspended');
  assert.equal(await code(call(s, 'POST', '/api/v1/members', t.adminId, t.tenantId, { email: email('s'), full_name: 'S', role: 'viewer' })), 'tenant_suspended');
  assert.equal(await code(call(s, 'GET', '/api/v1/members', t.adminId, t.tenantId)), 200);
});
