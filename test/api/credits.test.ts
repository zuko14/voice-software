import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { CreditHistory, CreditsSummary, CreditUsage, GrantResult, OwnerRequestPage, RequestRow, RevenuePage } from '../../src/contracts/billing.ts';
import { ApiError } from '../../src/contracts/common.ts';
import { log } from '../../src/lib/log.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const shared = await makeDb();
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const one = async <T>(text: string, params: unknown[] = []) => (await shared.query<T>(text, params))[0]!;
const newUser = async (tag: string) => (await one<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID().slice(0, 8)}@example.test`])).id;
const platformAdmin = async (role: 'owner' | 'support') => { const id = await newUser(role); await shared.query('insert into platform_admins(user_id, role) values($1, $2)', [id, role]); return id; };
const owner = await platformAdmin('owner');
const support = await platformAdmin('support');
const member = async (tenantId: string, role: 'telecaller' | 'viewer') => { const id = await newUser(role); await shared.query('insert into memberships(tenant_id, user_id, role) values($1, $2, $3)', [tenantId, id, role]); return id; };

function setup(over: { webhook?: string } = {}) {
  const d = fakeDeps({ db: shared });
  const deps = over.webhook ? Object.assign(d, { env: { ...d.env, ALERT_WEBHOOK_URL: over.webhook } }) : d;
  return { d: deps, app: buildServer(deps, { checkReplies: true }) };
}
type S = ReturnType<typeof setup>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const call = (s: S, method: Method, url: string, user: string, o: { body?: unknown; tenant?: string; aal?: 'aal1' | 'aal2'; key?: string } = {}) => s.app.inject({
  method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user, { aal: o.aal })}`, ...(o.tenant ? { 'x-tenant-id': o.tenant } : {}), ...(o.key ? { 'idempotency-key': o.key } : {}) },
  ...(o.body !== undefined ? { payload: o.body as object } : {}),
});
type Res = Awaited<ReturnType<typeof call>>;
const code = (r: Res) => (r.statusCode < 300 ? r.statusCode : ApiError.parse(r.json()).error.code);
const ok = (r: Res) => { assert.equal(r.statusCode, 200, r.body); return r.json(); };
const asTenant = (s: S, t: { tenantId: string }, user: string, method: Method, url: string, body?: unknown) => call(s, method, url, user, { tenant: t.tenantId, body });
const left = async (t: string) => { const s = await one<{ monthly_left: number; extra_left: number }>('select monthly_left, extra_left from subscriptions where tenant_id = $1', [t]); return s.monthly_left + s.extra_left; };
const topupBody = (over: Record<string, unknown> = {}) => ({ kind: 'topup', credits: 2000, amount_paise: 560_000, gst_paise: 100_800, invoice_no: 'INV-1', payment_ref: 'UTR-1', paid: true, ref: `grant-${randomUUID().slice(0, 8)}`, note: 'Diwali pack', ...over });
const approveBody = (over: Record<string, unknown> = {}) => ({ action: 'approve', credits: 2000, amount_paise: 560_000, gst_paise: 100_800, invoice_no: 'INV-2', payment_ref: 'UTR-2', paid: true, reply: 'Added', ...over });
const askBody = (over: Record<string, unknown> = {}) => ({ credits: 2000, note: 'Diwali rush', resume_campaigns: true, ...over });
const pausedForCredits = async (t: { tenantId: string; agentId: string; numberId: string }) => (await one<{ id: string }>(
  `insert into campaigns(tenant_id, name, mission, purpose, agent_id, phone_number_id, status, pause_reason) values($1, 'Paused', 'default', 'promotional', $2, $3, 'paused', 'credits') returning id`, [t.tenantId, t.agentId, t.numberId])).id;

// ---------- the client's side ----------
test('everybody in the team sees the summary; usage, history, asking and cancelling are for admins and supervisors', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const telecaller = await member(t.tenantId, 'telecaller');
  const viewer = await member(t.tenantId, 'viewer');
  for (const who of [t.adminId, t.supervisorId, telecaller, viewer]) CreditsSummary.parse(ok(await asTenant(s, t, who, 'GET', '/api/v1/credits')));
  const q = 'from=2026-12-01&to=2026-12-31';
  const guarded: Array<[Method, string, unknown]> = [
    ['GET', `/api/v1/credits/usage?${q}&by=day`, undefined], ['GET', '/api/v1/credits/history', undefined], ['GET', '/api/v1/credits/history.csv', undefined],
    ['POST', '/api/v1/credits/requests', askBody()], ['DELETE', `/api/v1/credits/requests/${randomUUID()}`, undefined],
  ];
  for (const who of [telecaller, viewer]) for (const [m, url, body] of guarded) assert.equal(code(await asTenant(s, t, who, m, url, body)), 'forbidden', `${m} ${url}`);
  assert.equal((await one<{ n: number }>('select count(*)::int as n from credit_requests where tenant_id = $1', [t.tenantId])).n, 0);
  CreditUsage.parse(ok(await asTenant(s, t, t.supervisorId, 'GET', `/api/v1/credits/usage?${q}&by=day`)));
  CreditHistory.parse(ok(await asTenant(s, t, t.supervisorId, 'GET', '/api/v1/credits/history?limit=5')));
});

test('someone outside the client reads nothing', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  for (const url of ['/api/v1/credits', '/api/v1/credits/history']) assert.notEqual(code(await call(s, 'GET', url, b.adminId, { tenant: a.tenantId })), 200);
});

test('a bad query is refused, with what is wrong', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  assert.equal(code(await asTenant(s, t, t.adminId, 'GET', '/api/v1/credits/usage?from=2026-12-01&to=2026-12-31&by=colour')), 'validation_failed');
  assert.equal(code(await asTenant(s, t, t.adminId, 'GET', '/api/v1/credits/history?cursor=%25%25')), 'validation_failed');
});

test('asking for credits: the owner hears within 2 seconds even when the chat tool is slow, and a second ask edits the first', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  globalThis.fetch = (async () => { await gate; return new Response('ok'); }) as typeof fetch; // the webhook answers only when the test lets it
  const s = setup({ webhook: 'https://chat.example.test/hook' });
  const t = await seedTenant(shared);
  const started = Date.now();
  const row = RequestRow.parse(ok(await asTenant(s, t, t.supervisorId, 'POST', '/api/v1/credits/requests', askBody())));
  assert.ok(Date.now() - started < 2000);
  const heard = s.d.fake.realtime.filter((e) => e.topic === 'platform:live');
  assert.equal(heard.length, 1);
  assert.match((heard[0]!.payload as { text: string }).text, /2,000 credits/);
  assert.deepEqual([row.status, row.credits, row.note, row.resume_campaigns], ['open', 2000, 'Diwali rush', true]);

  const second = RequestRow.parse(ok(await asTenant(s, t, t.adminId, 'POST', '/api/v1/credits/requests', askBody({ credits: null, note: 'please call me' }))));
  assert.equal(second.id, row.id);
  assert.deepEqual([second.credits, second.note], [null, 'please call me']);
  assert.equal(s.d.fake.realtime.filter((e) => e.topic === 'platform:live').length, 2); // the owner's panel sees the edit
  assert.match((s.d.fake.realtime.at(-1)!.payload as { text: string }).text, /contact/i);
  assert.equal(CreditsSummary.parse(ok(await asTenant(s, t, t.adminId, 'GET', '/api/v1/credits'))).open_request?.id, row.id);
  const entry = await one<{ actor_user_id: string; action: string }>(`select actor_user_id, action from audit_log where tenant_id = $1 and action = 'credit.request' order by id desc limit 1`, [t.tenantId]);
  assert.equal(entry.actor_user_id, t.adminId);
  release();
});

test('a request must be a sane amount and a short note', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  for (const body of [askBody({ credits: 0 }), askBody({ credits: -5 }), askBody({ credits: 1.5 }), askBody({ note: 'x'.repeat(501) }), askBody({ credits: 20_000_000 })]) {
    assert.equal(code(await asTenant(s, t, t.adminId, 'POST', '/api/v1/credits/requests', body)), 'validation_failed');
  }
});

test('cancelling: your own open request only; another client\'s, or one already answered, cannot be touched', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const other = await seedTenant(shared);
  const mine = RequestRow.parse(ok(await asTenant(s, t, t.supervisorId, 'POST', '/api/v1/credits/requests', askBody())));
  assert.equal(code(await asTenant(s, other, other.adminId, 'DELETE', `/api/v1/credits/requests/${mine.id}`)), 'not_found');
  assert.equal((await one<{ status: string }>('select status from credit_requests where id = $1', [mine.id])).status, 'open');
  ok(await asTenant(s, t, t.supervisorId, 'DELETE', `/api/v1/credits/requests/${mine.id}`));
  assert.equal((await one<{ status: string }>('select status from credit_requests where id = $1', [mine.id])).status, 'canceled');
  assert.equal(code(await asTenant(s, t, t.supervisorId, 'DELETE', `/api/v1/credits/requests/${mine.id}`)), 'conflict');
  assert.equal(code(await asTenant(s, t, t.supervisorId, 'DELETE', `/api/v1/credits/requests/${randomUUID()}`)), 'not_found');
  const again = RequestRow.parse(ok(await asTenant(s, t, t.supervisorId, 'POST', '/api/v1/credits/requests', askBody())));
  assert.notEqual(again.id, mine.id);
});

test('the history CSV is a download, for supervisors and up, filtered like the page', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  await shared.query(`select app.grant_credits($1, 'adjustment', 7, 0, $2, null, null, null, false, 'Welcome')`, [t.tenantId, `adj:${randomUUID()}`]);
  const r = await asTenant(s, t, t.supervisorId, 'GET', '/api/v1/credits/history.csv?kind=adjustment');
  assert.equal(r.statusCode, 200, r.body);
  assert.match(String(r.headers['content-type']), /^text\/csv/);
  assert.match(String(r.headers['content-disposition']), /attachment; filename="credits-.*\.csv"/);
  const lines = r.body.trim().split('\r\n');
  assert.equal(lines[0], 'Date,What,Credits,Bucket,Kind,Note');
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /,7,extra,adjustment,Welcome$/);
});

// ---------- the owner's side ----------
test('money routes belong to the owner: support and a client admin get 404; an owner without the second step gets 403', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const asked = RequestRow.parse(ok(await asTenant(s, t, t.adminId, 'POST', '/api/v1/credits/requests', askBody())));
  const routes: Array<[Method, string, unknown]> = [
    ['POST', `/api/v1/owner/tenants/${t.tenantId}/credits`, topupBody()],
    ['GET', '/api/v1/owner/credit-requests', undefined],
    ['POST', `/api/v1/owner/credit-requests/${asked.id}/decision`, approveBody()],
    ['GET', '/api/v1/owner/revenue', undefined],
    ['PATCH', '/api/v1/owner/revenue/1', { paid: true }],
  ];
  for (const [m, url, body] of routes) {
    assert.equal(code(await call(s, m, url, support, { body })), 'not_found', `support ${m} ${url}`);
    assert.equal(code(await call(s, m, url, t.adminId, { body })), 'not_found', `client admin ${m} ${url}`);
    assert.equal(code(await call(s, m, url, owner, { body, aal: 'aal1' })), 'forbidden', `no second step ${m} ${url}`);
  }
  assert.equal((await one<{ status: string }>('select status from credit_requests where id = $1', [asked.id])).status, 'open');
});

test('support may read a client\'s credit history, without the names of its customers', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  await shared.query(`update leads set name = 'Ravi' where id = $1`, [t.leadIds[0]]);
  await shared.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, lead_id, duration_sec, credits_used, credits_settled_at)
     values($1, 'outbound', $2, $3, $4, $5, 'default', '+917011111111', 'completed', $6, 130, 5, now())`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, t.leadIds[0]]);
  const callId = (await one<{ id: string }>('select id from calls where tenant_id = $1', [t.tenantId])).id;
  await shared.query(`insert into credit_ledger(tenant_id, kind, bucket, credits, ref, call_id) values($1, 'call', 'monthly', -5, $2, $3)`, [t.tenantId, `call:${callId}`, callId]);
  for (const who of [support, owner]) {
    const body = ok(await call(s, 'GET', `/api/v1/owner/tenants/${t.tenantId}/credits?kind=call`, who));
    CreditHistory.parse(body);
    assert.equal(body.items[0].what, 'Call, 2 min 10 s');
    assert.doesNotMatch(JSON.stringify(body), /Ravi/);
  }
  assert.equal(code(await call(s, 'GET', `/api/v1/owner/tenants/${t.tenantId}/credits`, t.adminId)), 'not_found');
});

test('a top-up adds credits and an invoice line once per reference, and says so the second time', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const before = await left(t.tenantId);
  const body = topupBody();
  const first = GrantResult.parse(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/credits`, owner, { body })));
  assert.deepEqual(first, { added: true, credits_left: before + 2000, resumed_campaigns: 0 });
  const again = GrantResult.parse(ok(await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/credits`, owner, { body })));
  assert.deepEqual(again, { added: false, credits_left: before + 2000, resumed_campaigns: 0 });
  const row = await one<{ amount_paise: number; gst_paise: number; invoice_no: string; paid: boolean }>(`select amount_paise, gst_paise, invoice_no, paid_at is not null as paid from revenue_ledger where tenant_id = $1 and kind = 'topup'`, [t.tenantId]);
  assert.deepEqual(row, { amount_paise: 560_000, gst_paise: 100_800, invoice_no: 'INV-1', paid: true });
  assert.deepEqual(s.d.fake.realtime.filter((e) => e.topic === `tenant:${t.tenantId}:live`).map((e) => e.payload), [{ type: 'credits.updated', alert: 'none' }]);
  const audit = await one<{ actor_user_id: string; detail: { new: { credits: number; ref: string } } }>(`select actor_user_id, detail from audit_log where tenant_id = $1 and action = 'credits.grant'`, [t.tenantId]);
  assert.deepEqual([audit.actor_user_id, audit.detail.new.credits, audit.detail.new.ref], [owner, 2000, body.ref]);
});

test('the same Idempotency-Key replays the first reply instead of running again', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const key = `key-${randomUUID()}`;
  const url = `/api/v1/owner/tenants/${t.tenantId}/credits`;
  const first = ok(await call(s, 'POST', url, owner, { body: topupBody({ ref: 'r-idem-1' }), key }));
  const replay = ok(await call(s, 'POST', url, owner, { body: topupBody({ ref: 'r-idem-1' }), key }));
  assert.deepEqual(replay, first);
  assert.equal(code(await call(s, 'POST', url, owner, { body: topupBody({ ref: 'r-idem-2' }), key })), 'conflict');
});

test('a purchase needs an invoice or a payment reference; taking back more than there is leaves a debt, not an error', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const url = `/api/v1/owner/tenants/${t.tenantId}/credits`;
  assert.equal(code(await call(s, 'POST', url, owner, { body: topupBody({ invoice_no: null, payment_ref: null }) })), 'validation_failed');
  assert.equal(code(await call(s, 'POST', url, owner, { body: topupBody({ invoice_no: null }) })), 200); // a payment reference alone is enough
  assert.equal(code(await call(s, 'POST', url, owner, { body: topupBody({ payment_ref: null, ref: 'only-invoice' }) })), 200);
  assert.equal(code(await call(s, 'POST', url, owner, { body: { kind: 'adjustment', credits: 0, amount_paise: 0, paid: false, ref: 'nothing' } })), 'validation_failed');
  const extra = (await one<{ extra_left: number }>('select extra_left from subscriptions where tenant_id = $1', [t.tenantId])).extra_left;
  const r = GrantResult.parse(ok(await call(s, 'POST', url, owner, { body: { kind: 'refund', credits: -(extra + 300), amount_paise: -100_000, paid: true, ref: 'refund-1', note: 'Wrong pack' } })));
  assert.equal(r.added, true);
  assert.equal((await one<{ extra_left: number }>('select extra_left from subscriptions where tenant_id = $1', [t.tenantId])).extra_left, -300);
  assert.equal(CreditsSummary.parse(ok(await asTenant(s, t, t.adminId, 'GET', '/api/v1/credits'))).extra_left, -300);
  assert.equal(code(await call(s, 'POST', `/api/v1/owner/tenants/${randomUUID()}/credits`, owner, { body: topupBody() })), 'not_found');
});

test('a grant restarts campaigns that stopped for credits, unless that client\'s subscription says not to', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  const ca = await pausedForCredits(a);
  const cb = await pausedForCredits(b);
  await shared.query('update subscriptions set resume_after_credits = false where tenant_id = $1', [b.tenantId]);
  assert.equal(GrantResult.parse(ok(await call(s, 'POST', `/api/v1/owner/tenants/${a.tenantId}/credits`, owner, { body: topupBody() }))).resumed_campaigns, 1);
  assert.equal(GrantResult.parse(ok(await call(s, 'POST', `/api/v1/owner/tenants/${b.tenantId}/credits`, owner, { body: topupBody() }))).resumed_campaigns, 0);
  assert.equal((await one<{ status: string }>('select status from campaigns where id = $1', [ca])).status, 'running');
  assert.equal((await one<{ status: string }>('select status from campaigns where id = $1', [cb])).status, 'paused');
});

test('the owner sees open requests first, oldest on top, with what is needed to answer; pages cover everything once', async () => {
  const s = setup();
  const t1 = await seedTenant(shared);
  const t2 = await seedTenant(shared);
  const t3 = await seedTenant(shared);
  await shared.query(`insert into user_profiles(user_id, phone_e164, must_change_password) values($1, '+919811122233', false) on conflict (user_id) do update set phone_e164 = '+919811122233', must_change_password = false`, [t2.supervisorId]);
  const r1 = RequestRow.parse(ok(await asTenant(s, t1, t1.adminId, 'POST', '/api/v1/credits/requests', askBody({ credits: 2000 }))));
  const r2 = RequestRow.parse(ok(await asTenant(s, t2, t2.supervisorId, 'POST', '/api/v1/credits/requests', askBody({ credits: 750 }))));
  const r3 = RequestRow.parse(ok(await asTenant(s, t3, t3.adminId, 'POST', '/api/v1/credits/requests', askBody({ credits: null }))));
  await shared.query(`update credit_requests set created_at = $2::timestamptz where id = $1`, [r1.id, '2026-12-14T10:00:00Z']);
  await shared.query(`update credit_requests set created_at = $2::timestamptz where id = $1`, [r2.id, '2026-12-14T09:00:00Z']);
  await shared.query(`update credit_requests set created_at = $2::timestamptz where id = $1`, [r3.id, '2026-12-14T11:00:00Z']);
  await pausedForCredits(t1);
  await shared.query(`insert into credit_ledger(tenant_id, kind, bucket, credits, ref, created_at) values($1, 'call', 'monthly', -40, $2, '2026-12-10T05:00:00Z'), ($1, 'call', 'monthly', -999, $3, '2026-10-01T05:00:00Z')`,
    [t1.tenantId, `call:${randomUUID()}`, `call:${randomUUID()}`]);
  await call(s, 'POST', `/api/v1/owner/credit-requests/${r3.id}/decision`, owner, { body: { action: 'decline', reply: 'Please pay first' } });

  const all: Array<ReturnType<typeof OwnerRequestPage.parse>['items'][number]> = [];
  let cursor = '';
  do {
    const p = OwnerRequestPage.parse(ok(await call(s, 'GET', `/api/v1/owner/credit-requests?limit=2${cursor ? `&cursor=${cursor}` : ''}`, owner)));
    all.push(...p.items);
    cursor = p.next_cursor ?? '';
  } while (cursor);
  assert.equal(new Set(all.map((x) => x.id)).size, all.length);
  const status = all.map((x) => x.status);
  const firstAnswered = status.findIndex((x) => x !== 'open');
  assert.ok(firstAnswered === -1 || status.slice(firstAnswered).every((x) => x !== 'open'), 'open requests come first');
  const mine = all.filter((x) => [r1.id, r2.id, r3.id].includes(x.id));
  assert.deepEqual(mine.map((x) => x.id), [r2.id, r1.id, r3.id]); // the two open ones, oldest first; then the answered one
  const row1 = mine.find((x) => x.id === r1.id)!;
  assert.deepEqual([row1.tenant_id, row1.credits, row1.plan_name, row1.paused_campaigns, row1.used_30d, row1.suggested_price_paise, row1.contact_phone], [t1.tenantId, 2000, 'Growth', 1, 40, 560_000, null]);
  assert.equal(row1.credits_left, await left(t1.tenantId));
  const row2 = mine.find((x) => x.id === r2.id)!;
  assert.deepEqual([row2.suggested_price_paise, row2.contact_phone], [Math.round(750 * 150_000 / 500), '+919811122233']); // priced from the nearest pack below
  assert.deepEqual([mine.find((x) => x.id === r3.id)!.suggested_price_paise, mine.find((x) => x.id === r3.id)!.status], [null, 'declined']);
  assert.equal(code(await call(s, 'GET', '/api/v1/owner/credit-requests?cursor=%25%25', owner)), 'validation_failed');
});

test('answering from the panel: approve once, decline with words; a repeat says added: false', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const paused = await pausedForCredits(t);
  const asked = RequestRow.parse(ok(await asTenant(s, t, t.supervisorId, 'POST', '/api/v1/credits/requests', askBody())));
  const url = `/api/v1/owner/credit-requests/${asked.id}/decision`;
  const before = await left(t.tenantId);
  assert.equal(code(await call(s, 'POST', url, owner, { body: { action: 'decline', reply: 'no' } })), 'validation_failed'); // the client must be able to read why
  assert.equal(code(await call(s, 'POST', url, owner, { body: approveBody({ credits: 0 }) })), 'validation_failed');
  assert.deepEqual(GrantResult.parse(ok(await call(s, 'POST', url, owner, { body: approveBody() }))), { added: true, credits_left: before + 2000, resumed_campaigns: 1 });
  assert.equal((await one<{ status: string }>('select status from campaigns where id = $1', [paused])).status, 'running');
  assert.deepEqual(GrantResult.parse(ok(await call(s, 'POST', url, owner, { body: approveBody({ invoice_no: 'INV-X' }) }))), { added: false, credits_left: before + 2000, resumed_campaigns: 0 });
  assert.equal(code(await call(s, 'POST', `/api/v1/owner/credit-requests/${randomUUID()}/decision`, owner, { body: approveBody() })), 'not_found');
  const next = RequestRow.parse(ok(await asTenant(s, t, t.supervisorId, 'POST', '/api/v1/credits/requests', askBody({ credits: 500 }))));
  const declined = GrantResult.parse(ok(await call(s, 'POST', `/api/v1/owner/credit-requests/${next.id}/decision`, owner, { body: { action: 'decline', reply: 'Please pay the open invoice first' } })));
  assert.deepEqual([declined.added, declined.credits_left], [false, before + 2000]);
  assert.equal(CreditsSummary.parse(ok(await asTenant(s, t, t.adminId, 'GET', '/api/v1/credits'))).open_request?.reply, 'Please pay the open invoice first');
});

test('revenue lists what clients owe and paid; paid and cancelled only go one way, and cancelling leaves the credits alone and says so', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  ok(await call(s, 'POST', `/api/v1/owner/tenants/${t.tenantId}/credits`, owner, { body: topupBody({ paid: false, ref: 'rev-1', invoice_no: 'INV-REV', payment_ref: null }) }));
  const credits = await left(t.tenantId);
  const listed = RevenuePage.parse(ok(await call(s, 'GET', `/api/v1/owner/revenue?tenant_id=${t.tenantId}&unpaid=true`, owner)));
  const row = listed.items.find((x) => x.kind === 'topup')!;
  assert.ok(row);
  assert.deepEqual([row.tenant_id, row.amount_paise, row.gst_paise, row.invoice_no, row.paid_at, row.canceled_at], [t.tenantId, 560_000, 100_800, 'INV-REV', null, null]);
  assert.match(row.tenant_name, /^t-/);
  const url = `/api/v1/owner/revenue/${row.id}`;
  assert.equal(code(await call(s, 'PATCH', url, owner, { body: { paid: false } })), 'validation_failed');
  assert.equal(code(await call(s, 'PATCH', url, owner, { body: { amount_paise: 1 } })), 200); // unknown keys are dropped: nothing about the amount can change
  ok(await call(s, 'PATCH', url, owner, { body: { paid: true, payment_ref: 'UTR-LATE', note: 'Paid by UPI' } }));
  const paid = await one<{ paid_at: Date; payment_ref: string; note: string; amount_paise: number }>('select paid_at, payment_ref, note, amount_paise from revenue_ledger where id = $1', [row.id]);
  assert.deepEqual([paid.payment_ref, paid.note, paid.amount_paise], ['UTR-LATE', 'Paid by UPI', 560_000]);
  s.d.fake.clock.advance(60_000);
  ok(await call(s, 'PATCH', url, owner, { body: { paid: true } }));
  assert.equal((await one<{ paid_at: Date }>('select paid_at from revenue_ledger where id = $1', [row.id])).paid_at.getTime(), paid.paid_at.getTime());
  assert.equal(RevenuePage.parse(ok(await call(s, 'GET', `/api/v1/owner/revenue?tenant_id=${t.tenantId}&unpaid=true`, owner))).items.filter((x) => x.kind === 'topup').length, 0); // the plan's own invoice is still open

  const done = ok(await call(s, 'PATCH', url, owner, { body: { canceled: true } }));
  assert.equal(done.ok, true);
  assert.match(done.note, /credits/i);
  assert.equal(await left(t.tenantId), credits);
  assert.notEqual((await one<{ canceled_at: Date | null }>('select canceled_at from revenue_ledger where id = $1', [row.id])).canceled_at, null);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/revenue/${999_999_999}`, owner, { body: { paid: true } })), 'not_found');
  const page = RevenuePage.parse(ok(await call(s, 'GET', `/api/v1/owner/revenue?tenant_id=${t.tenantId}`, owner)));
  assert.ok(page.items.some((x) => x.id === row.id && x.canceled_at !== null)); // a cancelled row stays visible
});
