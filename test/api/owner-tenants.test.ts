import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createOwner } from '../../scripts/create-owner.ts';
import { buildServer } from '../../src/api/server.ts';
import { createTenant, goLive } from '../../src/api/routes/owner-tenants.ts';
import { TenantCreated, TenantDetail, TenantPage } from '../../src/contracts/api.ts';
import { ApiError } from '../../src/contracts/common.ts';
import { AppError } from '../../src/lib/errors.ts';
import { log } from '../../src/lib/log.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const shared = await makeDb();

const newUser = async (tag: string) => (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID().slice(0, 8)}@example.test`]))[0]!.id;
const platformAdmin = async (role: 'owner' | 'support') => { const id = await newUser(role); await shared.query('insert into platform_admins(user_id, role) values($1, $2)', [id, role]); return id; };
const owner = await platformAdmin('owner');
const support = await platformAdmin('support');
const planId = async (key: string) => (await shared.query<{ id: string }>('select id from plans where key = $1', [key]))[0]!.id;
const GROWTH = await planId('growth');

function setup() {
  const d = fakeDeps({ db: shared });
  const s = { d, invited: [] as string[], failInvite: false, app: buildServer(d, { checkReplies: true }) };
  // Like Supabase: a new address gets an account, and an invitation that fails leaves nothing.
  d.auth.invite = async (email) => {
    if (s.failInvite) throw new AppError('provider_error', 'Invite failed');
    s.invited.push(email);
    const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) on conflict (email) do update set email = excluded.email returning id', [email]);
    return { userId: u!.id, isNew: true };
  };
  return s;
}
type S = ReturnType<typeof setup>;
const call = (s: S, method: 'GET' | 'POST' | 'PATCH', url: string, user: string, body?: unknown, o: { aal?: 'aal1' | 'aal2'; key?: string } = {}) => s.app.inject({
  method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user, { aal: o.aal })}`, ...(o.key ? { 'idempotency-key': o.key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}),
});
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const tag = () => randomUUID().slice(0, 8);
const newBody = (over: Record<string, unknown> = {}) => {
  const t = tag();
  return { name: `Acme ${t}`, slug: `acme-${t}`, industry: 'education', default_language: 'te-IN', admin: { email: `asha-${t}@example.test`, full_name: 'Asha Rao', phone_e164: '+919000000011' }, plan_id: GROWTH, plan_overrides: {}, template_key: null, ...over };
};
const create = async (s: S, over: Record<string, unknown> = {}) => {
  const r = await call(s, 'POST', '/api/v1/owner/tenants', owner, newBody(over));
  assert.equal(r.statusCode, 200, r.body);
  return TenantCreated.parse(r.json());
};
const audits = (tenantId: string, action: string) => shared.query<{ actor_user_id: string; actor_kind: string; detail: { old: Record<string, unknown> | null; new: Record<string, unknown> } }>(
  'select actor_user_id, actor_kind, detail from audit_log where tenant_id = $1 and action = $2 order by id', [tenantId, action]);
const one = async <T>(text: string, params: unknown[]) => (await shared.query<T>(text, params))[0]!;

// ---------- creating a client ----------
test('POST /owner/tenants with a plan: the plan and this client\'s overrides become its limits, first month\'s credits and one invoice line, all in one go', async () => {
  const s = setup();
  const body = newBody({ plan_overrides: { monthly_credits: 5000, limits: { max_concurrent_calls: 12, inbound_reserved_lines: 3 } } });
  const r = await call(s, 'POST', '/api/v1/owner/tenants', owner, body);
  assert.equal(r.statusCode, 200, r.body);
  const out = TenantCreated.parse(r.json());
  assert.equal(out.invite_sent, true);
  assert.deepEqual(s.invited, [body.admin.email]);

  const t = await one<{ name: string; slug: string; status: string; timezone: string; default_language: string; industry: string; created_by: string }>('select * from tenants where id = $1', [out.tenant_id]);
  assert.deepEqual([t.name, t.slug, t.status, t.timezone, t.default_language, t.industry, t.created_by], [body.name, body.slug, 'onboarding', 'Asia/Kolkata', 'te-IN', 'education', owner]);
  const m = await one<{ user_id: string; role: string }>('select user_id, role from memberships where tenant_id = $1', [out.tenant_id]);
  assert.deepEqual([m.user_id, m.role], [out.admin_user_id, 'admin']);
  const p = await one<{ full_name: string; phone_e164: string; must_change_password: boolean }>('select * from user_profiles where user_id = $1', [out.admin_user_id]);
  assert.deepEqual([p.full_name, p.phone_e164, p.must_change_password], ['Asha Rao', '+919000000011', true]);

  const plan = await one<{ monthly_price_paise: number; limits: { features: string[]; max_users: number } }>('select monthly_price_paise, limits from plans where id = $1', [GROWTH]);
  const sub = await one<{ plan_id: string; plan_name: string; monthly_credits: number; monthly_left: number; overrides: unknown }>('select * from subscriptions where tenant_id = $1', [out.tenant_id]);
  assert.deepEqual([sub.plan_id, sub.plan_name, sub.monthly_credits, sub.monthly_left], [GROWTH, 'Growth', 5000, 5000]);
  assert.deepEqual(sub.overrides, body.plan_overrides);
  const l = await one<{ max_concurrent_calls: number; inbound_reserved_lines: number; max_users: number; features: string[] }>('select * from tenant_limits where tenant_id = $1', [out.tenant_id]);
  assert.deepEqual([l.max_concurrent_calls, l.inbound_reserved_lines, l.max_users], [12, 3, plan.limits.max_users]);
  assert.deepEqual(l.features, plan.limits.features);
  const inv = await shared.query<{ amount_paise: number; kind: string }>('select amount_paise, kind from revenue_ledger where tenant_id = $1', [out.tenant_id]);
  assert.deepEqual(inv, [{ amount_paise: plan.monthly_price_paise, kind: 'subscription' }]);

  const [a, ...more] = await audits(out.tenant_id, 'tenant.create');
  assert.equal(more.length, 0);
  assert.deepEqual([a!.actor_user_id, a!.actor_kind, a!.detail.old, a!.detail.new.slug, a!.detail.new.plan_id], [owner, 'platform_admin', null, body.slug, GROWTH]);
});

test('plan_id null: no subscription, no invoice, no credits, every call blocked with no_credits, everything else works', async () => {
  const s = setup();
  const { tenant_id } = await create(s, { plan_id: null });
  for (const t of ['subscriptions', 'revenue_ledger', 'credit_ledger']) assert.equal((await shared.query(`select 1 from ${t} where tenant_id = $1`, [tenant_id])).length, 0, t);
  assert.equal((await shared.query('select 1 from tenant_limits where tenant_id = $1', [tenant_id])).length, 1);
  assert.equal((await shared.query('select 1 from memberships where tenant_id = $1', [tenant_id])).length, 1);
  // Everything else works: the client can be set live, and the only thing that stops a call is credits.
  const r = await call(s, 'PATCH', `/api/v1/owner/tenants/${tenant_id}`, owner, { status: 'active', kyc_status: 'verified', reason: 'Papers received' });
  assert.equal(r.statusCode, 200, r.body);
  const why = await one<{ r: string }>(`select app.dial_block_reason($1, $2, $3, 'promotional') as r`, [tenant_id, randomUUID(), randomUUID()]);
  assert.equal(why.r, 'no_credits');
});

test('if the invitation fails nothing is left behind, and the same request works the next time', async () => {
  const s = setup();
  const body = newBody();
  s.failInvite = true;
  assert.equal(await code(call(s, 'POST', '/api/v1/owner/tenants', owner, body)), 'provider_error');
  assert.equal((await shared.query('select 1 from tenants where slug = $1', [body.slug])).length, 0);
  assert.equal((await shared.query('select 1 from subscriptions s join tenants t on t.id = s.tenant_id where t.slug = $1', [body.slug])).length, 0);
  s.failInvite = false;
  const r = await call(s, 'POST', '/api/v1/owner/tenants', owner, body);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await shared.query('select 1 from tenants where slug = $1', [body.slug])).length, 1);
});

test('a failure after the invitation (bad limits in the overrides) rolls the whole client back', async () => {
  const s = setup();
  const body = newBody({ plan_overrides: { limits: { max_concurrent_calls: 2, inbound_reserved_lines: 2 } } });
  assert.equal(await code(call(s, 'POST', '/api/v1/owner/tenants', owner, body)), 'validation_failed');
  assert.equal((await shared.query('select 1 from tenants where slug = $1', [body.slug])).length, 0);
  assert.equal((await shared.query(`select 1 from revenue_ledger r where r.note = 'Growth' and r.ref like 'cycle:%' and not exists (select 1 from tenants t where t.id = r.tenant_id)`)).length, 0);
  const ok = await call(s, 'POST', '/api/v1/owner/tenants', owner, { ...body, plan_overrides: {} });
  assert.equal(ok.statusCode, 200, ok.body); // the unused auth user from the first try is simply reused
});

test('a used slug and a double click give one client', async () => {
  const s = setup();
  const body = newBody();
  await create(s, body);
  const invitedBefore = s.invited.length;
  assert.equal(await code(call(s, 'POST', '/api/v1/owner/tenants', owner, { ...body, admin: { ...body.admin, email: `other-${tag()}@example.test` } })), 'conflict');
  assert.equal(s.invited.length, invitedBefore); // refused before anyone is invited

  const twin = newBody();
  const both = await Promise.all([call(s, 'POST', '/api/v1/owner/tenants', owner, twin), call(s, 'POST', '/api/v1/owner/tenants', owner, twin)]);
  assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409]);
  assert.equal((await shared.query('select 1 from tenants where slug = $1', [twin.slug])).length, 1);
  assert.equal((await shared.query('select 1 from memberships m join tenants t on t.id = m.tenant_id where t.slug = $1', [twin.slug])).length, 1);
});

test('the same Idempotency-Key gives the same answer, not a second client', async () => {
  const s = setup();
  const body = newBody();
  const key = `key-${tag()}-aaaa`;
  const first = await call(s, 'POST', '/api/v1/owner/tenants', owner, body, { key });
  const again = await call(s, 'POST', '/api/v1/owner/tenants', owner, body, { key });
  assert.deepEqual([first.statusCode, again.statusCode], [200, 200]);
  assert.deepEqual(again.json(), first.json());
  assert.equal((await shared.query('select 1 from tenants where slug = $1', [body.slug])).length, 1);
});

test('an existing account is reused without another invitation', async () => {
  const s = setup();
  const email = `known-${tag()}@example.test`;
  const known = (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [email]))[0]!.id;
  const out = await create(s, { admin: { email: email.toUpperCase(), full_name: 'Known Person' } });
  assert.equal(out.admin_user_id, known);
  assert.equal(out.invite_sent, false);
  assert.equal(s.invited.length, 0);
});

// ---------- who may call ----------
test('a client\'s own admin gets 404 on every owner route, and support may read but never write', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const id = t.tenantId;
  const routes: Array<['GET' | 'POST' | 'PATCH', string, unknown]> = [
    ['GET', '/api/v1/owner/tenants', undefined],
    ['POST', '/api/v1/owner/tenants', newBody()],
    ['GET', `/api/v1/owner/tenants/${id}`, undefined],
    ['PATCH', `/api/v1/owner/tenants/${id}`, { name: 'Renamed', reason: 'Because' }],
    ['PATCH', `/api/v1/owner/tenants/${id}/limits`, { max_users: 4 }],
    ['POST', `/api/v1/owner/tenants/${id}/admins`, { email: `x-${tag()}@example.test`, full_name: 'X', role: 'admin' }],
    ['PATCH', `/api/v1/owner/tenants/${id}/members/${t.supervisorId}`, { disabled: true }],
  ];
  for (const [m, url, body] of routes) assert.equal(await code(call(s, m, url, t.adminId, body)), 'not_found', `${m} ${url}`);
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/tenants', support)), 200);
  assert.equal(await code(call(s, 'GET', `/api/v1/owner/tenants/${id}`, support)), 200);
  for (const [m, url, body] of routes.filter(([m]) => m !== 'GET')) assert.equal(await code(call(s, m, url, support, body)), 'forbidden', `${m} ${url}`);
  assert.equal((await s.app.inject({ method: 'GET', url: '/api/v1/owner/tenants' })).statusCode, 401);
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/tenants', owner, undefined, { aal: 'aal1' })), 'forbidden'); // two-step sign-in is mandatory
});

// ---------- reading ----------
test('GET /owner/tenants pages newest first; money is shown to the owner and hidden from support', async () => {
  const s = setup();
  const made = [await create(s), await create(s), await create(s)];
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20 && (i === 0 || cursor); i++) {
    const r = await call(s, 'GET', `/api/v1/owner/tenants?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, owner);
    assert.equal(r.statusCode, 200, r.body);
    const pg = TenantPage.parse(r.json());
    assert.ok(pg.items.length <= 2);
    seen.push(...pg.items.map((x) => x.id));
    cursor = pg.next_cursor;
  }
  assert.equal(new Set(seen).size, seen.length); // nobody twice
  for (const m of made) assert.ok(seen.includes(m.tenant_id));
  assert.ok(seen.indexOf(made[2]!.tenant_id) < seen.indexOf(made[0]!.tenant_id)); // newest first

  const mine = TenantPage.parse((await call(s, 'GET', '/api/v1/owner/tenants?limit=200', owner)).json()).items.find((x) => x.id === made[0]!.tenant_id)!;
  assert.deepEqual([mine.plan_name, mine.status, mine.kyc_status, mine.credits_left, mine.credit_alert, mine.open_request, mine.active_calls], ['Growth', 'onboarding', 'pending', 4000, 'none', false, 0]);
  assert.deepEqual(Object.keys(mine.money_30d ?? {}).sort(), ['cost_paise', 'margin_pct', 'revenue_paise']);
  const theirs = TenantPage.parse((await call(s, 'GET', '/api/v1/owner/tenants?limit=200', support)).json()).items.find((x) => x.id === made[0]!.tenant_id)!;
  assert.equal(theirs.money_30d, null);
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/tenants?cursor=not-a-cursor', owner)), 'validation_failed');
});

test('GET /owner/tenants/:id: tenant, limits, subscription, numbers, users and the go-live checklist', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const r = await call(s, 'GET', `/api/v1/owner/tenants/${t.tenantId}`, owner);
  assert.equal(r.statusCode, 200, r.body);
  const d = TenantDetail.parse(r.json());
  assert.equal(d.tenant.id, t.tenantId);
  assert.equal(d.subscription?.plan_name, 'Growth');
  assert.equal(d.limits.max_concurrent_calls, 10);
  assert.deepEqual(d.numbers.map((n) => n.id), [t.numberId]);
  assert.deepEqual(d.users.map((u) => u.user_id).sort(), [t.adminId, t.supervisorId].sort());
  assert.deepEqual(d.go_live.map((g) => g.key), ['kyc', 'dlt_entity', 'number', 'a2p_declared', 'credits', 'live_agent', 'test_call']);
  assert.equal(await code(call(s, 'GET', `/api/v1/owner/tenants/${randomUUID()}`, owner)), 'not_found');
  assert.equal(await code(call(s, 'GET', '/api/v1/owner/tenants/not-an-id', owner)), 'validation_failed');
});

test('goLive: each step is done exactly when 02 §4.2 says', async () => {
  const t = await seedTenant(shared, { leads: 0 });
  const state = async () => Object.fromEntries((await goLive(shared, t.tenantId)).map((g) => [g.key, g.done]));
  assert.deepEqual(await state(), { kyc: true, dlt_entity: false, number: true, a2p_declared: true, credits: true, live_agent: true, test_call: false });
  await shared.query(`update tenants set dlt_entity_id = 'E1' where id = $1`, [t.tenantId]);
  await shared.query(`insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
                      values($1, 'outbound', $2, $3, $4, $5, 'main', '+919000000077', 'completed')`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId]);
  await shared.query('update phone_numbers set a2p_declared_at = null where id = $1', [t.numberId]);
  assert.deepEqual(await state(), { kyc: true, dlt_entity: true, number: true, a2p_declared: false, credits: true, live_agent: true, test_call: true });
  await shared.query(`update phone_numbers set status = 'paused' where id = $1`, [t.numberId]);
  await shared.query(`update tenants set kyc_status = 'rejected' where id = $1`, [t.tenantId]);
  await shared.query('update subscriptions set monthly_left = 0 where tenant_id = $1', [t.tenantId]);
  await shared.query('update agents set live_version_id = null where id = $1', [t.agentId]);
  assert.deepEqual(await state(), { kyc: false, dlt_entity: true, number: false, a2p_declared: false, credits: false, live_agent: false, test_call: true });
  for (const g of await goLive(shared, t.tenantId)) assert.ok(g.hint.length > 0);
});

// ---------- changing ----------
test('PATCH /owner/tenants/:id changes the fields, needs a reason, and logs old and new values', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const before = await one<{ name: string; industry: string; dlt_entity_id: string | null; kyc_status: string }>('select name, industry, dlt_entity_id, kyc_status from tenants where id = $1', [t.tenantId]);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}`, owner, { name: 'New Name' })), 'validation_failed'); // no reason
  const r = await call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}`, owner, { name: 'New Name', industry: 'healthcare', dlt_entity_id: 'DLT-9', kyc_status: 'rejected', reason: 'Papers did not match' });
  assert.equal(r.statusCode, 200, r.body);
  const after = await one<{ name: string; industry: string; dlt_entity_id: string; kyc_status: string }>('select name, industry, dlt_entity_id, kyc_status from tenants where id = $1', [t.tenantId]);
  assert.deepEqual(after, { name: 'New Name', industry: 'healthcare', dlt_entity_id: 'DLT-9', kyc_status: 'rejected' });
  const [a] = await audits(t.tenantId, 'tenant.update');
  assert.deepEqual(a!.detail.old, before);
  assert.deepEqual(a!.detail.new, after);
  assert.equal(a!.actor_user_id, owner);
  assert.equal(await code(call(s, 'PATCH', `/api/v1/owner/tenants/${randomUUID()}`, owner, { name: 'Nope Nope', reason: 'Because' })), 'not_found');
});

test('suspending pauses running campaigns and leaves live calls alone; going live again does not restart them', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const camp = async (status: string) => (await one<{ id: string }>(`insert into campaigns(mission, tenant_id, name, agent_id, phone_number_id, status) values('main', $1, 'c', $2, $3, $4) returning id`, [t.tenantId, t.agentId, t.numberId, status])).id;
  const running = await camp('running');
  const draft = await camp('draft');
  const liveCall = (await one<{ id: string }>(`insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
    values($1, 'outbound', $2, $3, $4, $5, 'main', '+919000000078', 'in_progress') returning id`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId])).id;
  const r = await call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}`, owner, { status: 'suspended', reason: 'Payment overdue' });
  assert.equal(r.statusCode, 200, r.body);
  const st = async (id: string) => (await one<{ status: string; pause_reason: string | null }>('select status, pause_reason from campaigns where id = $1', [id]));
  assert.deepEqual(await st(running), { status: 'paused', pause_reason: 'compliance' });
  assert.equal((await st(draft)).status, 'draft');
  assert.equal((await one<{ status: string }>('select status from calls where id = $1', [liveCall])).status, 'in_progress');
  await call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}`, owner, { status: 'active', reason: 'Paid' });
  assert.equal((await st(running)).status, 'paused');
});

test('PATCH limits: lowering below live calls ends nothing; reserved lines stay below the maximum; old and new are logged', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  for (const n of [1, 2]) await shared.query(`insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
    values($1, 'outbound', $2, $3, $4, $5, 'main', $6, 'in_progress')`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+91900000008${n}`]);
  const patch = (b: unknown) => call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}/limits`, owner, b);
  const lim = () => one<{ max_concurrent_calls: number; inbound_reserved_lines: number; max_users: number }>('select max_concurrent_calls, inbound_reserved_lines, max_users from tenant_limits where tenant_id = $1', [t.tenantId]);

  assert.equal((await patch({ max_concurrent_calls: 1, inbound_reserved_lines: 0 })).statusCode, 200);
  assert.deepEqual((await lim()).max_concurrent_calls, 1);
  assert.equal((await shared.query(`select 1 from calls where tenant_id = $1 and status = 'in_progress'`, [t.tenantId])).length, 2);

  assert.equal(await code(patch({ inbound_reserved_lines: 1 })), 'validation_failed'); // 1 is not below 1
  assert.equal(await code(patch({ max_concurrent_calls: 6, inbound_reserved_lines: 6 })), 'validation_failed');
  assert.equal(await code(patch({ max_concurrent_calls: 0 })), 200);
  assert.equal(await code(patch({ max_concurrent_calls: 6, inbound_reserved_lines: 5 })), 200);
  assert.equal(await code(patch({ max_concurrent_calls: 5 })), 'validation_failed'); // would leave 5 reserved of 5, checked against what is stored
  assert.deepEqual(await lim(), { max_concurrent_calls: 6, inbound_reserved_lines: 5, max_users: 10 });
  assert.equal(await code(patch({ max_call_seconds: 5 })), 'validation_failed');

  const log1 = await audits(t.tenantId, 'limits.update');
  assert.deepEqual([log1[0]!.detail.old, log1[0]!.detail.new], [{ max_concurrent_calls: 10, inbound_reserved_lines: 2 }, { max_concurrent_calls: 1, inbound_reserved_lines: 0 }]);
});

// ---------- people ----------
test('POST /owner/tenants/:id/admins invites another admin; PATCH members disables anyone but the last admin', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const email = `second-${tag()}@example.test`;
  const r = await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/admins`, owner, { email, full_name: 'Second Admin', role: 'admin' });
  assert.equal(r.statusCode, 200, r.body);
  const id = (r.json() as { id: string }).id;
  assert.deepEqual(s.invited, [email]);
  assert.equal((await one<{ role: string }>('select role from memberships where tenant_id = $1 and user_id = $2', [t.tenantId, id])).role, 'admin');
  assert.equal((await audits(t.tenantId, 'member.invite')).length, 1);

  const patch = (user: string, b: unknown) => call(s, 'PATCH', `/api/v1/owner/tenants/${t.tenantId}/members/${user}`, owner, b);
  assert.equal((await patch(t.supervisorId, { disabled: true })).statusCode, 200);
  assert.ok((await one<{ disabled_at: Date | null }>('select disabled_at from memberships where tenant_id = $1 and user_id = $2', [t.tenantId, t.supervisorId])).disabled_at);
  assert.deepEqual(s.d.fake.signedOut, [t.supervisorId]);
  assert.equal((await patch(id, { disabled: true })).statusCode, 200);       // one admin of two
  assert.equal(await code(patch(t.adminId, { disabled: true })), 'conflict'); // the last active admin
  assert.equal(await code(patch(t.adminId, { role: 'viewer' })), 'conflict');
  assert.equal(await code(patch(randomUUID(), { disabled: true })), 'not_found');
  const other = await seedTenant(shared, { leads: 0 });
  assert.equal(await code(patch(other.adminId, { disabled: true })), 'not_found'); // another client's person

  const [u] = await audits(t.tenantId, 'member.update');
  assert.deepEqual([u!.detail.old, u!.detail.new], [{ role: 'supervisor', disabled: false, available_for_transfer: false }, { role: 'supervisor', disabled: true, available_for_transfer: false }]);
});

// ---------- the first owner ----------
test('createOwner invites the address and makes it a platform owner; running it again is harmless', async () => {
  const d = fakeDeps({ db: shared });
  const email = `boss-${tag()}@example.test`;
  const invited: string[] = [];
  d.auth.invite = async (e) => { invited.push(e); const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [e]); return { userId: u!.id, isNew: true }; };
  const a = await createOwner(d, email.toUpperCase());
  assert.deepEqual(invited, [email]);
  assert.equal((await one<{ role: string }>('select role from platform_admins where user_id = $1', [a.userId])).role, 'owner');
  const b = await createOwner(d, email);
  assert.equal(b.userId, a.userId);
  assert.equal(invited.length, 1);
  assert.equal((await shared.query('select 1 from platform_admins where user_id = $1', [a.userId])).length, 1);
  await shared.query(`update platform_admins set role = 'support' where user_id = $1`, [a.userId]);
  await createOwner(d, email);
  assert.equal((await one<{ role: string }>('select role from platform_admins where user_id = $1', [a.userId])).role, 'owner'); // asking for an owner makes an owner
});

test('createTenant can be used without the web server', async () => {
  const d = fakeDeps({ db: shared });
  d.auth.invite = async (e) => { const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [e]); return { userId: u!.id, isNew: true }; };
  const out = await createTenant(d, { ...newBody(), plan_overrides: {}, timezone: 'Asia/Kolkata' } as never, owner);
  assert.equal((await shared.query('select 1 from tenants where id = $1', [out.tenant_id])).length, 1);
});
