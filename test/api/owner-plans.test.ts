import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { AuditPage } from '../../src/contracts/api.ts';
import { PlanAssigned, PlanList, PlatformSettings } from '../../src/contracts/billing.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { log } from '../../src/lib/log.ts';
import { assignPlan, listPlans } from '../../src/billing/plans.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const shared = await makeDb();

const newUser = async (tag: string) => (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID().slice(0, 8)}@example.test`]))[0]!.id;
const platformAdmin = async (role: 'owner' | 'support') => { const id = await newUser(role); await shared.query('insert into platform_admins(user_id, role) values($1, $2)', [id, role]); return id; };
const owner = await platformAdmin('owner');
const support = await platformAdmin('support');
const tag = () => randomUUID().slice(0, 8);
const one = async <T>(text: string, params: unknown[] = []) => (await shared.query<T>(text, params))[0]!;

function setup() {
  const d = fakeDeps({ db: shared });
  return { d, app: buildServer(d, { checkReplies: true }) };
}
type S = ReturnType<typeof setup>;
const call = (s: S, method: 'GET' | 'POST' | 'PATCH', url: string, user: string, body?: unknown, o: { aal?: 'aal1' | 'aal2'; tenant?: string } = {}) => s.app.inject({
  method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user, { aal: o.aal })}`, ...(o.tenant ? { 'x-tenant-id': o.tenant } : {}) }, ...(body !== undefined ? { payload: body as object } : {}),
});
type Res = Awaited<ReturnType<typeof call>>;
const code = (r: Res) => (r.statusCode < 300 ? r.statusCode : ApiError.parse(r.json()).error.code);
const ok = (r: Res) => { assert.equal(r.statusCode, 200, r.body); return r.json(); };
const audits = (tenantId: string | null, action: string) => shared.query<{ actor_user_id: string; actor_kind: string; target: string; detail: { old: Record<string, any> | null; new: Record<string, any> | null; [k: string]: unknown } }>(
  `select actor_user_id, actor_kind, target, detail from audit_log where tenant_id is not distinct from $1 and action = $2 order by id`, [tenantId, action]);

const planBody = (over: Record<string, unknown> = {}) => ({
  key: `p${tag()}`, name: 'Test plan', monthly_price_paise: 499_900, monthly_credits: 2000, rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1,
  credits_per_ocr_page: 1, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 0,
  limits: { max_concurrent_calls: 5, inbound_reserved_lines: 1, max_users: 4, features: ['campaigns', 'inbound'] }, target_margin_pct: 55, internal_note: 'only for the owner', active: true, ...over,
});
const makePlan = async (s: S, over: Record<string, unknown> = {}) => {
  const body = planBody(over);
  const { id } = Created.parse(ok(await call(s, 'POST', '/api/v1/owner/plans', owner, body)));
  return { id, body };
};
const GROWTH = (await one<{ id: string }>(`select id from plans where key = 'growth'`)).id;
const newTenant = async () => (await one<{ id: string }>(`insert into tenants(name, slug, status) values('Plans test', $1, 'active') returning id`, [`pl-${tag()}`])).id;
const sub = (t: string) => one<Record<string, any>>(`select plan_id, plan_name, status, monthly_price_paise, monthly_credits, overrides, next_plan_id, monthly_left, cycle_start::text as cycle_start from subscriptions where tenant_id = $1`, [t]);
const limits = (t: string) => one<Record<string, any>>('select max_concurrent_calls, inbound_reserved_lines, max_users, features from tenant_limits where tenant_id = $1', [t]);
const invoices = async (t: string) => (await one<{ n: number }>(`select count(*)::int as n from revenue_ledger where tenant_id = $1 and kind = 'subscription' and canceled_at is null`, [t])).n;
const ledgerRows = async (t: string) => (await one<{ n: number }>('select count(*)::int as n from credit_ledger where tenant_id = $1', [t])).n;

// ---------- who may open these ----------
test('only the owner opens any of these routes: support and a client admin get 404; an owner without the second step gets 403', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const { id } = await makePlan(s);
  const routes: Array<['GET' | 'POST' | 'PATCH', string, unknown]> = [
    ['GET', '/api/v1/owner/plans', undefined],
    ['POST', '/api/v1/owner/plans', planBody()],
    ['PATCH', `/api/v1/owner/plans/${id}`, planBody()],
    ['GET', '/api/v1/owner/settings', undefined],
    ['PATCH', '/api/v1/owner/settings', { contact_whatsapp: null, contact_phone: null, contact_email: null, payment_note: 'x', low_credit_pct: 15, credit_packs: [] }],
    ['POST', `/api/v1/owner/tenants/${t.tenantId}/plan`, { plan_id: GROWTH, overrides: {}, when: 'now' }],
    ['PATCH', `/api/v1/owner/tenants/${t.tenantId}/subscription`, { auto_renew: false }],
  ];
  for (const [m, url, body] of routes) {
    assert.equal(code(await call(s, m, url, support, body)), 'not_found', `support ${m} ${url}`);
    assert.equal(code(await call(s, m, url, t.adminId, body)), 'not_found', `client admin ${m} ${url}`);
    assert.equal(code(await call(s, m, url, owner, body, { aal: 'aal1' })), 'forbidden', `no second step ${m} ${url}`);
  }
  assert.equal((await one<{ n: number }>('select count(*)::int as n from plans where id = $1 and name = $2', [id, 'Test plan'])).n, 1, 'nothing was changed by those');
});

// ---------- plans ----------
test('POST /owner/plans saves a whole plan; the key is unique; a missing field is refused', async () => {
  const s = setup();
  const { id, body } = await makePlan(s);
  const row = await one<Record<string, any>>('select * from plans where id = $1', [id]);
  assert.deepEqual([row.key, row.monthly_price_paise, row.monthly_credits, row.target_margin_pct, row.internal_note, row.active], [body.key, 499_900, 2000, 55, 'only for the owner', true]);
  assert.deepEqual(row.limits, body.limits);
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/plans', owner, planBody({ key: body.key }))), 'conflict');
  const { name: _, ...partial } = planBody();
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/plans', owner, partial)), 'validation_failed');
  const a = (await audits(null, 'plan.create')).find((r) => r.target === `plans:${id}`);
  assert.ok(a && a.actor_kind === 'platform_admin' && a.actor_user_id === owner && a.target === `plans:${id}`);
});

test('GET /owner/plans lists every plan with its client count; archived ones are marked, not removed', async () => {
  const s = setup();
  const { id } = await makePlan(s);
  const t = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  const list = PlanList.parse(ok(await call(s, 'GET', '/api/v1/owner/plans', owner)));
  const mine = list.items.find((p) => p.id === id)!;
  assert.deepEqual([mine.clients, mine.cost_per_minute_paise, mine.internal_note, mine.target_margin_pct], [1, null, 'only for the owner', 55]);
  assert.ok(list.items.some((p) => p.key === 'growth') && list.items.some((p) => p.key === 'starter'));
  assert.deepEqual((await listPlans(s.d)).items.map((p) => p.id), list.items.map((p) => p.id));
});

test('the plan\'s measured cost per minute: what we paid for its clients in 30 days, over their connected minutes', async () => {
  const s = setup();
  const { id } = await makePlan(s);
  const t = await seedTenant(shared);
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  const day = '2026-12-10T07:00:00Z';
  await shared.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at)
     values($1, 'outbound', $2, $3, $4, $5, 'default', '+919000000001', 'completed', 600, $6, $6)`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, day]);
  await shared.query(`insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at) values($1, $2, 'plivo', 'telephony', 'call', 120, 'computed', $3)`, [`k-${tag()}`, t.tenantId, day]);
  const mine = PlanList.parse(ok(await call(s, 'GET', '/api/v1/owner/plans', owner))).items.find((p) => p.id === id)!;
  assert.equal(mine.cost_per_minute_paise, 12); // 120 paise over 10 minutes
  assert.equal(mine.clients, 1);
});

test('PATCH /owner/plans/:id changes the plan and nobody who already has it; a new client gets the new terms', async () => {
  const s = setup();
  const { id, body } = await makePlan(s);
  const old = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${old}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  const before = [await sub(old), await limits(old)];

  ok(await call(s, 'PATCH', `/api/v1/owner/plans/${id}`, owner, { ...body, key: body.key, monthly_price_paise: 799_900, monthly_credits: 3000, limits: { ...body.limits, max_concurrent_calls: 9 }, target_margin_pct: 40 }));
  assert.deepEqual([await sub(old), await limits(old)], before, 'an existing client is not changed');

  const fresh = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${fresh}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  assert.deepEqual([(await sub(fresh)).monthly_price_paise, (await sub(fresh)).monthly_credits, (await limits(fresh)).max_concurrent_calls], [799_900, 3000, 9]);
  assert.deepEqual([(await sub(old)).monthly_price_paise, (await sub(old)).monthly_credits], [499_900, 2000]);

  const a = (await audits(null, 'plan.update')).find((r) => r.target === `plans:${id}`); // our margin is in this row, so it belongs to no client's log
  assert.ok(a && a.detail.old?.monthly_price_paise === 499_900 && a.detail.new?.monthly_price_paise === 799_900 && a.detail.old?.target_margin_pct === 55 && a.detail.new?.target_margin_pct === 40);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/plans/${randomUUID()}`, owner, planBody())), 'not_found');
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/plans/${(await makePlan(s)).id}`, owner, { ...planBody(), key: body.key })), 'conflict');
});

test('archiving a plan that clients use is allowed; they keep it, and it can no longer be given to a new client', async () => {
  const s = setup();
  const { id, body } = await makePlan(s);
  const t = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  ok(await call(s, 'PATCH', `/api/v1/owner/plans/${id}`, owner, { ...body, active: false }));
  const row = PlanList.parse(ok(await call(s, 'GET', '/api/v1/owner/plans', owner))).items.find((p) => p.id === id)!;
  assert.deepEqual([row.active, row.clients], [false, 1]);
  assert.deepEqual([(await sub(t)).plan_id, (await sub(t)).status], [id, 'active']);
  assert.equal(code(await call(s, 'POST', `/api/v1/owner/tenants/${await newTenant()}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' })), 'validation_failed');
});

// ---------- assigning a plan ----------
test('assigning a plan starts the month: one invoice, the credits, the limits; the exceptions are kept as typed', async () => {
  const s = setup();
  const t = await newTenant();
  const overrides = { monthly_credits: 5000, limits: { max_concurrent_calls: 12, inbound_reserved_lines: 3 } };
  const r = PlanAssigned.parse(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: GROWTH, overrides, when: 'now' })));
  assert.equal(r.result, 'started');
  const x = await sub(t);
  assert.deepEqual([x.plan_name, x.monthly_credits, x.monthly_left, x.monthly_price_paise, x.cycle_start, x.overrides], ['Growth', 5000, 5000, 999_900, '2026-12-15', overrides]);
  assert.deepEqual([(await limits(t)).max_concurrent_calls, (await limits(t)).inbound_reserved_lines, (await limits(t)).max_users], [12, 3, 10]);
  assert.equal(await invoices(t), 1);
  const [a] = await audits(t, 'plan.assign');
  assert.ok(a && a.actor_kind === 'platform_admin' && a.detail.old === null && a.detail.new?.plan_id === GROWTH && a.detail.new?.result === 'started');
  assert.equal(JSON.stringify(a).includes('internal_note') || JSON.stringify(a).includes('target_margin'), false, 'a client can read this log');
});

test('the same plan with the same exceptions is unchanged: no new invoice, no new credits, whatever the day', async () => {
  const s = setup();
  const t = await newTenant();
  const body = { plan_id: GROWTH, overrides: { monthly_credits: 4500 }, when: 'now' };
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, body));
  const [inv, rows] = [await invoices(t), await ledgerRows(t)];
  assert.equal(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, body)).result, 'unchanged');
  s.d.fake.clock.advance(10 * 86_400_000); // ten days into the month, "assign Growth again" must not restart it
  assert.equal(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, body)).result, 'unchanged');
  assert.deepEqual([await invoices(t), await ledgerRows(t), (await sub(t)).cycle_start], [inv, rows, '2026-12-15']);
  assert.equal((await audits(t, 'plan.assign')).length, 1, 'nothing changed, nothing to log');
  // other exceptions or another plan is a change
  assert.equal(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { ...body, overrides: { monthly_credits: 6000 } })).result, 'started');
  assert.equal((await sub(t)).monthly_credits, 6000);
});

test('"from the next cycle" only schedules: nothing is invoiced or granted now', async () => {
  const s = setup();
  const t = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: GROWTH, overrides: {}, when: 'now' }));
  const scale = (await one<{ id: string }>(`select id from plans where key = 'scale'`)).id;
  const [inv, rows] = [await invoices(t), await ledgerRows(t)];
  assert.equal(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: scale, overrides: { monthly_credits: 20000 }, when: 'next_cycle' })).result, 'scheduled');
  assert.deepEqual([(await sub(t)).plan_name, (await sub(t)).next_plan_id, await invoices(t), await ledgerRows(t)], ['Growth', scale, inv, rows]);
  assert.equal((await audits(t, 'plan.assign')).at(-1)!.detail.new?.result, 'scheduled');
});

test('a plan that would leave no line for callers is refused and nothing changes', async () => {
  const s = setup();
  const t = await newTenant();
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: GROWTH, overrides: {}, when: 'now' }));
  const before = [await sub(t), await limits(t), await invoices(t)];
  assert.equal(code(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: GROWTH, overrides: { limits: { max_concurrent_calls: 4, inbound_reserved_lines: 4 } }, when: 'now' })), 'validation_failed');
  assert.deepEqual([await sub(t), await limits(t), await invoices(t)], before);
});

test('assign: unknown client, unknown plan and unknown exception names are refused', async () => {
  const s = setup();
  const t = await newTenant();
  const url = `/api/v1/owner/tenants/${t}/plan`;
  assert.equal(code(await call(s, 'POST', `/api/v1/owner/tenants/${randomUUID()}/plan`, owner, { plan_id: GROWTH, overrides: {}, when: 'now' })), 'not_found');
  assert.equal(code(await call(s, 'POST', url, owner, { plan_id: randomUUID(), overrides: {}, when: 'now' })), 'validation_failed');
  assert.equal(code(await call(s, 'POST', url, owner, { plan_id: GROWTH, overrides: { target_margin_pct: 1 }, when: 'now' })), 'validation_failed'); // a plan's own margin is not a client exception
  assert.equal(code(await call(s, 'POST', url, owner, { plan_id: GROWTH, overrides: {} })), 'validation_failed');
  assert.equal((await one<{ n: number }>('select count(*)::int as n from subscriptions where tenant_id = $1', [t])).n, 0);
});

test('assignPlan is callable by other code with the same rules', async () => {
  const d = fakeDeps({ db: shared });
  const t = await newTenant();
  assert.deepEqual(await assignPlan(d, t, { plan_id: GROWTH, overrides: {}, when: 'now' }, owner), { result: 'started' });
  assert.deepEqual(await assignPlan(d, t, { plan_id: GROWTH, overrides: {}, when: 'now' }, owner), { result: 'unchanged' });
});

// ---------- subscription ----------
test('PATCH /owner/tenants/:id/subscription changes the four switches and logs old and new', async () => {
  const s = setup();
  const t = await newTenant();
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/tenants/${t}/subscription`, owner, { auto_renew: false })), 'not_found'); // no plan yet
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t}/plan`, owner, { plan_id: GROWTH, overrides: {}, when: 'now' }));
  ok(await call(s, 'PATCH', `/api/v1/owner/tenants/${t}/subscription`, owner, { auto_renew: false, inbound_zero_mode: 'message', inbound_grace_credits: 0, resume_after_credits: false }));
  const x = await one<Record<string, any>>('select auto_renew, inbound_zero_mode, inbound_grace_credits, resume_after_credits from subscriptions where tenant_id = $1', [t]);
  assert.deepEqual(x, { auto_renew: false, inbound_zero_mode: 'message', inbound_grace_credits: 0, resume_after_credits: false });
  const [a] = await audits(t, 'subscription.update');
  assert.deepEqual([a!.detail.old, a!.detail.new], [{ auto_renew: true, inbound_zero_mode: 'grace', inbound_grace_credits: 20, resume_after_credits: true }, { auto_renew: false, inbound_zero_mode: 'message', inbound_grace_credits: 0, resume_after_credits: false }]);
  ok(await call(s, 'PATCH', `/api/v1/owner/tenants/${t}/subscription`, owner, { inbound_grace_credits: 50 })); // only what is sent
  assert.deepEqual([(await one<any>('select auto_renew, inbound_grace_credits from subscriptions where tenant_id = $1', [t]))], [{ auto_renew: false, inbound_grace_credits: 50 }]);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/tenants/${randomUUID()}/subscription`, owner, { auto_renew: true })), 'not_found');
});

// ---------- settings ----------
test('settings: read, then replace as a whole; the change is logged and bad values are refused', async () => {
  const s = setup();
  const was = PlatformSettings.parse(ok(await call(s, 'GET', '/api/v1/owner/settings', owner)));
  assert.equal(was.low_credit_pct, 15);
  const next = { contact_whatsapp: '+919000000010', contact_phone: '+919000000011', contact_email: 'help@example.test', payment_note: 'UPI to the number above, then press Request', low_credit_pct: 20, credit_packs: [{ credits: 1000, price_paise: 300_000 }] };
  ok(await call(s, 'PATCH', '/api/v1/owner/settings', owner, next));
  assert.deepEqual(PlatformSettings.parse(ok(await call(s, 'GET', '/api/v1/owner/settings', owner))), next);
  const [a] = await audits(null, 'settings.update');
  assert.ok(a && a.detail.old?.low_credit_pct === 15 && a.detail.new?.low_credit_pct === 20);
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/settings', owner, { ...next, low_credit_pct: 95 })), 'validation_failed');
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/settings', owner, { ...next, contact_phone: '12345' })), 'validation_failed');
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/settings', owner, { ...next, credit_packs: Array.from({ length: 7 }, () => ({ credits: 1, price_paise: 1 })) })), 'validation_failed');
  assert.equal(PlatformSettings.parse(ok(await call(s, 'GET', '/api/v1/owner/settings', owner))).low_credit_pct, 20);
});

// ---------- what clients may see ----------
test('no reply a client can open carries a plan\'s margin, note or cost; the client\'s own price is its own', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const { id } = await makePlan(s, { internal_note: 'SECRET-NOTE-0xBEEF', target_margin_pct: 61 });
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/plan`, owner, { plan_id: id, overrides: {}, when: 'now' }));
  for (const url of ['/api/v1/me', '/api/v1/members', '/api/v1/numbers', '/api/v1/audit?limit=200']) {
    const r = await call(s, 'GET', url, t.adminId, undefined, { tenant: t.tenantId });
    assert.equal(r.statusCode, 200, `${url} ${r.body}`);
    assert.doesNotMatch(r.body, /SECRET-NOTE|target_margin|internal_note|cost_per_minute|margin_pct/, url);
  }
  assert.ok(AuditPage.parse(ok(await call(s, 'GET', '/api/v1/audit?limit=200', t.adminId, undefined, { tenant: t.tenantId }))).items.some((i) => i.action === 'plan.assign'));
});
