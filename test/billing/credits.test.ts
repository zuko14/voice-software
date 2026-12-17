import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { CreditHistory, CreditsSummary, CreditUsage, GrantResult } from '../../src/contracts/billing.ts';
import { askCredits, creditAlert, creditHistory, creditHistoryCsv, creditsSummary, creditUsage, decideRequest, giveBack, useCredits } from '../../src/billing/credits.ts';
import type { Db } from '../../src/db/client.ts';
import { AppError } from '../../src/lib/errors.ts';
import { log } from '../../src/lib/log.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const db = await makeDb();
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const one = async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params))[0]!;
const NOW = new Date('2026-12-15T07:00:00Z');
const sub = (t: string) => one<{ monthly_left: number; extra_left: number; reserved: number; credit_alert: string }>('select monthly_left, extra_left, reserved, credit_alert from subscriptions where tenant_id = $1', [t]);
const left = async (t: string) => { const s = await sub(t); return s.monthly_left + s.extra_left; };
/** Leaves exactly `n` credits (all in the monthly bucket, as a renewal would). */
const leave = async (t: string, n: number) => {
  const s = await sub(t);
  const extra = s.extra_left;
  await db.query(`select app.consume_credits($1, 'adjustment', $2, $3, false)`, [t, s.monthly_left + extra - n, `drain:${randomUUID()}`]);
  assert.equal(await left(t), n);
};
const ledger = (t: string, kind?: string) => db.query<{ kind: string; bucket: string; credits: number; ref: string; agent_id: string | null; campaign_id: string | null; mission: string | null; note: string }>(
  `select kind, bucket, credits, ref, agent_id, campaign_id, mission, note from credit_ledger where tenant_id = $1 ${kind ? 'and kind = $2' : ''} order by id`, kind ? [t, kind] : [t]);
const newTenantWithoutPlan = async () => (await one<{ id: string }>(`insert into tenants(name, slug, status) values('No plan', $1, 'active') returning id`, [`np-${randomUUID().slice(0, 8)}`])).id;
const setTerms = (t: string, terms: Record<string, number>) => db.query(`update subscriptions set ${Object.keys(terms).map((k, i) => `${k} = $${i + 2}`).join(', ')} where tenant_id = $1`, [t, ...Object.values(terms)]);

type Seed = Awaited<ReturnType<typeof seedTenant>>;
let phoneSeq = 0;
/** One settled call in the ledger and the calls table, as P4-06 will leave it. */
async function settledCall(t: Seed, o: { credits?: number; seconds?: number; lead?: string | null; agent?: string; campaign?: string | null; mission?: string; at?: string; settled?: boolean } = {}) {
  const credits = o.credits ?? 4;
  const id = (await one<{ id: string }>(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, lead_id, campaign_id, duration_sec, billed_sec,
                       credits_used, credits_settled_at, answered_at, created_at)
     values($1, 'outbound', $2, $3, $4, $5, $6, $7, 'completed', $8, $9, $10, $10, $11, $12::timestamptz, $12::timestamptz, $12::timestamptz) returning id`,
    [t.tenantId, o.agent ?? t.agentId, t.agentVersionId, t.numberId, t.accountId, o.mission ?? 'default', `+9170${String(++phoneSeq).padStart(8, '0')}`, o.lead === undefined ? t.leadIds[0] : o.lead, o.campaign ?? null,
      o.seconds ?? 120, o.settled === false ? null : credits, o.at ?? '2026-12-15T05:00:00Z'])).id;
  await db.query(`insert into credit_ledger(tenant_id, kind, bucket, credits, ref, agent_id, campaign_id, mission, call_id, created_at)
                  values($1, 'call', 'monthly', $2, $3, $4, $5, $6, $7, $8::timestamptz)`, [t.tenantId, -credits, `call:${id}`, o.agent ?? t.agentId, o.campaign ?? null, o.mission ?? 'default', id, o.at ?? '2026-12-15T05:00:00Z']);
  return id;
}
/** A ledger row on a chosen day (useCredits writes the database's own clock, which tests must not depend on). */
const ledgerRow = (t: Seed, o: { kind: 'ocr' | 'sms' | 'whatsapp'; credits: number; at: string; agent?: string | null }) => db.query(
  `insert into credit_ledger(tenant_id, kind, bucket, credits, ref, agent_id, created_at) values($1, $2, 'monthly', $3, $4, $5, $6::timestamptz)`,
  [t.tenantId, o.kind, -o.credits, `${o.kind}:${randomUUID()}`, o.agent ?? null, o.at]);
const inDecember = (t: Seed) => db.query(`update subscriptions set cycle_start = '2026-12-01', cycle_end = '2027-01-01' where tenant_id = $1`, [t.tenantId]);
const newAgent = async (t: Seed, name: string) => (await one<{ id: string }>('insert into agents(tenant_id, name) values($1, $2) returning id', [t.tenantId, name])).id;
const newCampaign = async (t: Seed, name: string, status = 'running', reason: string | null = null) => (await one<{ id: string }>(
  `insert into campaigns(tenant_id, name, mission, purpose, agent_id, phone_number_id, status, pause_reason) values($1, $2, 'default', 'promotional', $3, $4, $5, $6) returning id`,
  [t.tenantId, name, t.agentId, t.numberId, status, reason])).id;
const campaign = (id: string) => one<{ status: string; pause_reason: string | null }>('select status, pause_reason from campaigns where id = $1', [id]);

// ---------- useCredits and giveBack ----------
test('useCredits charges the weight in the client\'s own terms, once per reference, and records what it was for', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await setTerms(t.tenantId, { credits_per_ocr_page: 2, credits_per_sms: 3, credits_per_whatsapp: 1, credits_per_chat_reply: 0 });
  const agent = await newAgent(t, 'Second');
  const campaignId = await newCampaign(t, 'Diwali');
  const before = await left(t.tenantId);
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b1:p1', agentId: agent, campaignId, mission: 'collect' });
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b1:p1' }); // the same page again
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'sms', ref: 'message:m1' });
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'whatsapp', ref: 'message:m2' });
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'chat', ref: 'chat:c1' }); // weight 0: free, nothing written
  assert.equal(await left(t.tenantId), before - 2 - 3 - 1);
  const rows = await ledger(t.tenantId);
  const ocr = rows.find((r) => r.kind === 'ocr')!;
  assert.deepEqual([ocr.credits, ocr.agent_id, ocr.campaign_id, ocr.mission], [-2, agent, campaignId, 'collect']);
  assert.equal(rows.filter((r) => r.kind === 'chat').length, 0);
});

test('useCredits throws no_credits when what is left (minus what live calls hold) is less than the weight, and writes nothing', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await setTerms(t.tenantId, { credits_per_ocr_page: 5 });
  await leave(t.tenantId, 8);
  await db.query('update subscriptions set reserved = 4 where tenant_id = $1', [t.tenantId]); // held by calls in progress
  const rows = (await ledger(t.tenantId)).length;
  await assert.rejects(useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b:1' }), (e: unknown) => e instanceof AppError && e.code === 'no_credits');
  assert.equal((await ledger(t.tenantId)).length, rows);
  await db.query('update subscriptions set reserved = 0 where tenant_id = $1', [t.tenantId]);
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b:1' });
  assert.equal(await left(t.tenantId), 3);
});

test('a client with no plan has no credits to use', async () => {
  const d = fakeDeps({ db });
  await assert.rejects(useCredits(d.db, { tenantId: await newTenantWithoutPlan(), kind: 'sms', ref: 'message:x' }), (e: unknown) => e instanceof AppError && e.code === 'no_credits');
});

test('giveBack returns what a thing cost, once per reference, and never more than was charged', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await setTerms(t.tenantId, { credits_per_ocr_page: 2 });
  const before = await left(t.tenantId);
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b:p' });
  await giveBack(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b:p' });
  assert.equal(await left(t.tenantId), before);
  await giveBack(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:b:p' }); // a second click, a retried job
  assert.equal(await left(t.tenantId), before);
  await giveBack(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:never:charged' });
  await giveBack(d.db, { tenantId: t.tenantId, kind: 'sms', ref: 'message:never' });
  assert.equal(await left(t.tenantId), before);
  assert.equal((await ledger(t.tenantId, 'refund')).length, 1);
});

// ---------- the summary ----------
test('a new client sees its plan, its credits and the packs, and nothing of what we pay', async () => {
  const t = await seedTenant(db);
  const s = CreditsSummary.parse(await creditsSummary(db, t.tenantId, NOW));
  assert.equal(s.plan_name, 'Growth');
  assert.equal(s.status, 'active');
  assert.deepEqual([s.monthly_credits, s.monthly_left, s.extra_left, s.in_use, s.available, s.used_this_month, s.alert], [4000, 4000, 0, 0, 4000, 0, 'none']);
  assert.equal(s.est_minutes_left, 2000); // 4000 credits × 30 s
  assert.equal(s.est_calls_left, null);
  assert.equal(s.days_left, null);
  assert.equal(s.next_plan_name, null);
  assert.equal(s.open_request, null);
  assert.deepEqual(s.terms, { rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1, credits_per_ocr_page: 1, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 0 });
  assert.deepEqual(s.packs.map((p) => p.credits), [500, 2000, 10000]);
  assert.ok(s.limits.features.includes('campaigns') && s.limits.max_concurrent_calls === 10);
  assert.match(s.renews_on!, /^\d{4}-\d{2}-\d{2}$/);
  const keys = JSON.stringify(s).match(/"[a-z_]+":/g)!.join('');
  assert.doesNotMatch(keys, /cost|margin|token|target/);
});

test('available is monthly plus extra minus what live calls hold; in_use says what is held; a debt shows as negative extra', async () => {
  const t = await seedTenant(db);
  await db.query('update subscriptions set reserved = 30 where tenant_id = $1', [t.tenantId]);
  let s = await creditsSummary(db, t.tenantId, NOW);
  assert.deepEqual([s.in_use, s.available], [30, 3970]);
  await db.query(`select app.grant_credits($1, 'adjustment', -100, 0, $2)`, [t.tenantId, `adj:${randomUUID()}`]); // more taken back than there is extra: a debt
  s = await creditsSummary(db, t.tenantId, NOW);
  assert.equal(s.extra_left, -100);
  assert.equal(s.available, 3870);
});

test('the alert follows the balance: low under 15% of the month, zero at nothing', async () => {
  const t = await seedTenant(db);
  await leave(t.tenantId, 600);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).alert, 'none');
  await leave(t.tenantId, 599);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).alert, 'low'); // 15% of 4000 is 600
  await leave(t.tenantId, 0);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).alert, 'zero');
});

test('est_calls_left stays null below 20 settled calls, then divides by the client\'s own average of its last 200', async () => {
  const t = await seedTenant(db);
  await inDecember(t);
  for (let i = 0; i < 19; i++) await settledCall(t, { credits: 5 });
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).est_calls_left, null);
  await settledCall(t, { credits: 5 });
  const s = await creditsSummary(db, t.tenantId, NOW);
  assert.equal(s.est_calls_left, Math.floor(s.available / 5));
  assert.equal(s.used_this_month, 100);
});

test('a call that never connected does not count towards the 20, nor lowers the average', async () => {
  const t = await seedTenant(db);
  for (let i = 0; i < 19; i++) await settledCall(t, { credits: 4 });
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, credits_used, credits_settled_at)
     select $1, 'outbound', $2, $3, $4, $5, 'default', '+9170' || lpad((900000 + g)::text, 8, '0'), 'no_answer', 0, now() from generate_series(1, 30) g`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId]);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).est_calls_left, null);
});

test('days_left is the balance over the average daily use of the last 7 days, null when nothing was used', async () => {
  const t = await seedTenant(db);
  await inDecember(t);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).days_left, null);
  await leave(t.tenantId, 700);
  await settledCall(t, { credits: 140, at: '2026-12-12T05:00:00Z' }); // 140 credits in 7 days = 20 a day
  await settledCall(t, { credits: 50, at: '2026-12-01T05:00:00Z' }); // older than a week: not part of the pace
  const s = await creditsSummary(db, t.tenantId, NOW);
  assert.equal(s.days_left, Math.floor((await left(t.tenantId)) / 20));
});

test('active_calls and calls_today count this client\'s calls only', async () => {
  const t = await seedTenant(db);
  const other = await seedTenant(db);
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, created_at)
     values($1, 'outbound', $2, $3, $4, $5, 'default', '+917000000001', 'in_progress', $6::timestamptz), ($1, 'outbound', $2, $3, $4, $5, 'default', '+917000000002', 'completed', $6::timestamptz),
           ($1, 'outbound', $2, $3, $4, $5, 'default', '+917000000003', 'completed', '2026-12-10T05:00:00Z')`, [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, '2026-12-15T05:00:00Z']);
  const s = await creditsSummary(db, t.tenantId, NOW);
  assert.deepEqual([s.active_calls, s.calls_today], [1, 2]);
  assert.deepEqual([(await creditsSummary(db, other.tenantId, NOW)).active_calls, (await creditsSummary(db, other.tenantId, NOW)).calls_today], [0, 0]);
});

test('before a plan starts the summary says so, with zeroes and no terms', async () => {
  const s = CreditsSummary.parse(await creditsSummary(db, await newTenantWithoutPlan(), NOW));
  assert.deepEqual([s.status, s.plan_name, s.monthly_price_paise, s.terms, s.monthly_credits, s.available, s.est_minutes_left, s.renews_on], ['not_started', null, null, null, 0, 0, 0, null]);
});

test('the open request, with the name of who asked, is part of the summary', async () => {
  const t = await seedTenant(db);
  await db.query(`insert into user_profiles(user_id, full_name) values($1, 'Meera Iyer') on conflict (user_id) do update set full_name = 'Meera Iyer'`, [t.supervisorId]);
  const r = await askCredits(fakeDeps({ db }), { tenantId: t.tenantId, userId: t.supervisorId, body: { credits: 2000, note: 'Diwali rush', resume_campaigns: true } });
  const s = await creditsSummary(db, t.tenantId, NOW);
  assert.deepEqual(s.open_request, r);
  assert.deepEqual([r.status, r.credits, r.note, r.requested_by_name, r.granted_credits], ['open', 2000, 'Diwali rush', 'Meera Iyer', null]);
});

// ---------- asking ----------
test('a second request while one is open replaces its amount and note; one row, same id', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  const a = await askCredits(d, { tenantId: t.tenantId, userId: t.supervisorId, body: { credits: 500, note: 'first', resume_campaigns: true } });
  const b = await askCredits(d, { tenantId: t.tenantId, userId: t.adminId, body: { credits: null, note: 'call me', resume_campaigns: false } });
  assert.equal(b.id, a.id);
  assert.deepEqual([b.credits, b.note, b.resume_campaigns], [null, 'call me', false]);
  assert.equal((await one<{ n: number }>(`select count(*)::int as n from credit_requests where tenant_id = $1`, [t.tenantId])).n, 1);
});

test('a new request tells the owner at once, with the client\'s name and no phone number', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await askCredits(d, { tenantId: t.tenantId, userId: t.supervisorId, body: { credits: 2000, note: 'Call +919876543210 please', resume_campaigns: true } });
  const e = d.fake.realtime.find((x) => x.topic === 'platform:live')!;
  assert.equal(e.event, 'alert');
  const text = (e.payload as { text: string }).text;
  assert.match(text, /2,000 credits/);
  assert.match(text, new RegExp((await one<{ name: string }>('select name from tenants where id = $1', [t.tenantId])).name));
  assert.doesNotMatch(text, /9876543210/);
});

// ---------- the owner's answer ----------
const approve = (over: Record<string, unknown> = {}) => ({ action: 'approve' as const, credits: 2000, amount_paise: 560_000, gst_paise: 100_800, invoice_no: 'INV-9', payment_ref: 'UTR123', paid: true, reply: 'Done, thank you', ...over });
async function openRequest(t: Seed, o: { credits?: number | null; resume?: boolean } = {}) {
  const r = await askCredits(fakeDeps({ db }), { tenantId: t.tenantId, userId: t.supervisorId, body: { credits: o.credits === undefined ? 2000 : o.credits, note: '', resume_campaigns: o.resume ?? true } });
  return r.id;
}
const request = (id: string) => one<{ status: string; granted_credits: number | null; reply: string; decided_by: string | null }>('select status, granted_credits, reply, decided_by from credit_requests where id = $1', [id]);
const owner = async () => (await one<{ id: string }>(`insert into auth.users(email) values($1) returning id`, [`owner-${randomUUID().slice(0, 8)}@example.test`])).id;

test('approving gives the credits, writes the invoice line and closes the request in one go, then restarts the campaigns that stopped for credits', async () => {
  const t = await seedTenant(db);
  const by = await owner();
  const d = fakeDeps({ db });
  const stopped = await newCampaign(t, 'Stopped for credits', 'paused', 'credits');
  const byUser = await newCampaign(t, 'Stopped by a person', 'paused', 'user');
  const id = await openRequest(t);
  const before = await left(t.tenantId);
  const r = GrantResult.parse(await decideRequest(d, id, approve(), by));
  assert.deepEqual(r, { added: true, credits_left: before + 2000, resumed_campaigns: 1 });
  assert.deepEqual(await campaign(stopped), { status: 'running', pause_reason: null });
  assert.deepEqual(await campaign(byUser), { status: 'paused', pause_reason: 'user' });
  assert.deepEqual(await request(id), { status: 'approved', granted_credits: 2000, reply: 'Done, thank you', decided_by: by });
  const pay = await one<{ amount_paise: number; gst_paise: number; invoice_no: string; payment_ref: string; paid: boolean }>(
    `select amount_paise, gst_paise, invoice_no, payment_ref, paid_at is not null as paid from revenue_ledger where tenant_id = $1 and kind = 'topup'`, [t.tenantId]);
  assert.deepEqual(pay, { amount_paise: 560_000, gst_paise: 100_800, invoice_no: 'INV-9', payment_ref: 'UTR123', paid: true });
  assert.deepEqual(d.fake.realtime.filter((e) => e.topic === `tenant:${t.tenantId}:live`).map((e) => e.payload), [{ type: 'credits.updated', alert: 'none' }]);
  const audit = await one<{ actor_user_id: string; detail: { new: { credits: number } } }>(`select actor_user_id, detail from audit_log where tenant_id = $1 and action = 'credit.request.approve'`, [t.tenantId]);
  assert.deepEqual([audit.actor_user_id, audit.detail.new.credits], [by, 2000]);
});

test('campaigns stay stopped when the client did not want them restarted', async () => {
  const t = await seedTenant(db);
  const c = await newCampaign(t, 'Stopped for credits', 'paused', 'credits');
  const r = await decideRequest(fakeDeps({ db }), await openRequest(t, { resume: false }), approve(), await owner());
  assert.deepEqual([r.added, r.resumed_campaigns], [true, 0]);
  assert.equal((await campaign(c)).status, 'paused');
});

test('approving twice, or by two owners at the same moment, gives the credits once; the other reply says added: false', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  const id = await openRequest(t);
  const before = await left(t.tenantId);
  const [a, b] = await Promise.all([decideRequest(d, id, approve(), await owner()), decideRequest(d, id, approve({ invoice_no: 'INV-10' }), await owner())]);
  assert.deepEqual([a.added, b.added].sort(), [false, true]);
  assert.equal(await left(t.tenantId), before + 2000);
  const again = await decideRequest(d, id, approve(), await owner());
  assert.deepEqual([again.added, again.credits_left, again.resumed_campaigns], [false, before + 2000, 0]);
  assert.equal((await one<{ n: number }>(`select count(*)::int as n from revenue_ledger where tenant_id = $1 and kind = 'topup'`, [t.tenantId])).n, 1);
});

test('the credits stay given if restarting the campaigns fails: it is a second step', async () => {
  const t = await seedTenant(db);
  await newCampaign(t, 'Stopped for credits', 'paused', 'credits');
  const id = await openRequest(t);
  const flaky: Db = {
    query: (text, params) => (/resume_credit_paused/.test(text) ? Promise.reject(new Error('boom')) : db.query(text, params)),
    tx: (fn) => db.tx((tx) => fn({ query: (text, params) => (/resume_credit_paused/.test(text) ? Promise.reject(new Error('boom')) : tx.query(text, params)), tx: tx.tx })),
  };
  const before = await left(t.tenantId);
  const r = await decideRequest(fakeDeps({ db: flaky }), id, approve(), await owner());
  assert.deepEqual([r.added, r.credits_left, r.resumed_campaigns], [true, before + 2000, 0]);
  assert.equal((await request(id)).status, 'approved');
});

test('declining needs words the client can read, adds nothing, and cannot undo an approval', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  const by = await owner();
  const id = await openRequest(t);
  const before = await left(t.tenantId);
  const r = await decideRequest(d, id, { action: 'decline', reply: 'Please pay the open invoice first' }, by);
  assert.deepEqual(r, { added: false, credits_left: before, resumed_campaigns: 0 });
  assert.deepEqual(await request(id), { status: 'declined', granted_credits: null, reply: 'Please pay the open invoice first', decided_by: by });
  const ok = await openRequest(t);
  await decideRequest(d, ok, approve(), by);
  const late = await decideRequest(d, ok, { action: 'decline', reply: 'Changed my mind' }, by);
  assert.equal(late.added, false);
  assert.equal((await request(ok)).status, 'approved');
  await assert.rejects(decideRequest(d, randomUUID(), approve(), by), (e: unknown) => e instanceof AppError && e.code === 'not_found');
});

test('the client sees the owner\'s reply after a decline, through the summary', async () => {
  const t = await seedTenant(db);
  await decideRequest(fakeDeps({ db }), await openRequest(t), { action: 'decline', reply: 'Please pay the open invoice first' }, await owner());
  const s = await creditsSummary(db, t.tenantId, NOW);
  assert.deepEqual([s.open_request?.status, s.open_request?.reply], ['declined', 'Please pay the open invoice first']);
  // asking again starts a fresh request
  const again = await askCredits(fakeDeps({ db }), { tenantId: t.tenantId, userId: t.supervisorId, body: { credits: 500, note: '', resume_campaigns: true } });
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).open_request?.id, again.id);
});

// ---------- the alert job ----------
const runAlerts = async (d: ReturnType<typeof fakeDeps>, tenantId: string) => {
  const jobs = await db.query<{ id: number; payload: { level: 'low' | 'zero' } }>(`select id, payload from job_queue where kind = 'credits.alert' and tenant_id = $1 and status = 'queued' order by id`, [tenantId]);
  for (const j of jobs) {
    await db.query(`update job_queue set status = 'running', worker_id = 'test', lease_until = now() + interval '1 minute' where id = $1`, [j.id]);
    await handlers['credits.alert']!(j.payload, { deps: d, tenantId, attempt: 1, signal: new AbortController().signal });
    await db.query(`select app.finish_job($1, 'test')`, [j.id]);
  }
  return jobs.length;
};
const mine = (d: ReturnType<typeof fakeDeps>, tenantId: string) => ({ client: d.fake.realtime.filter((e) => e.topic === `tenant:${tenantId}:live`), owner: d.fake.realtime.filter((e) => e.topic === 'platform:live') });

test('running low: the client\'s bar is told, the owner gets one message; the job is wired into the worker', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await leave(t.tenantId, 100);
  assert.equal(await runAlerts(d, t.tenantId), 1);
  const m = mine(d, t.tenantId);
  assert.deepEqual(m.client.map((e) => e.payload), [{ type: 'credits.updated', alert: 'low' }]);
  assert.equal(m.owner.length, 1);
  assert.match((m.owner[0]!.payload as { text: string }).text, /low/i);
});

test('used up: a different, stronger message, once', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await leave(t.tenantId, 0);
  await runAlerts(d, t.tenantId);
  const m = mine(d, t.tenantId);
  assert.deepEqual(m.client.map((e) => e.payload), [{ type: 'credits.updated', alert: 'zero' }]);
  assert.equal(m.owner.length, 1);
  assert.match((m.owner[0]!.payload as { text: string; severity: string }).text, /used up|zero|no credits/i);
});

test('a job that finds the balance already above its level tells nobody', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await leave(t.tenantId, 100);
  await db.query(`select app.grant_credits($1, 'topup', 5000, 0, $2)`, [t.tenantId, `r:${randomUUID()}`]); // a renewal or a top-up came first
  await runAlerts(d, t.tenantId);
  assert.deepEqual(d.fake.realtime.filter((e) => e.topic === 'platform:live' || e.topic === `tenant:${t.tenantId}:live`), []);
});

test('filling up and running low again alerts again, even inside the hour and with the webhook on', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  const e = Object.assign(d, { env: { ...d.env, ALERT_WEBHOOK_URL: 'https://chat.example.test/hook' } });
  const posts: string[] = [];
  globalThis.fetch = (async (_u: string, init: RequestInit) => { posts.push(String(init.body)); return new Response('ok'); }) as typeof fetch;
  await leave(t.tenantId, 100);
  await runAlerts(e, t.tenantId);
  await db.query(`select app.grant_credits($1, 'topup', 5000, 0, $2)`, [t.tenantId, `r:${randomUUID()}`]);
  await leave(t.tenantId, 90);
  assert.equal(await runAlerts(e, t.tenantId), 1);
  assert.equal(mine(d, t.tenantId).client.length, 2);
  assert.equal(posts.length, 2);
});

test('creditAlert is a no-op for a client that does not exist any more', async () => {
  await creditAlert(fakeDeps({ db }), randomUUID(), 'zero');
});

// ---------- usage ----------
// Rows are written on chosen days (settledCall, ledgerRow): the database's own clock must not decide what a test sees.
const D = { from: '2026-12-01', to: '2026-12-31' };
test('usage by agent, campaign, mission, channel and day each add up to the same total', async () => {
  const t = await seedTenant(db);
  const second = await newAgent(t, 'Telugu helper');
  const diwali = await newCampaign(t, 'Diwali');
  await settledCall(t, { credits: 4, seconds: 100, campaign: diwali, mission: 'sell', at: '2026-12-02T05:00:00Z' });
  await settledCall(t, { credits: 6, seconds: 150, agent: second, mission: 'collect', at: '2026-12-02T09:00:00Z' });
  await settledCall(t, { credits: 3, seconds: 70, campaign: diwali, at: '2026-12-09T05:00:00Z' });
  await settledCall(t, { credits: 9, at: '2026-11-20T05:00:00Z' }); // another month
  await ledgerRow(t, { kind: 'ocr', credits: 2, at: '2026-12-09T06:00:00Z', agent: t.agentId });
  await ledgerRow(t, { kind: 'sms', credits: 1, at: '2026-12-15T06:00:00Z' });
  for (const by of ['agent', 'campaign', 'mission', 'channel', 'day'] as const) {
    const u = CreditUsage.parse(await creditUsage(db, t.tenantId, { ...D, by }));
    assert.equal(u.items.reduce((n, i) => n + i.credits, 0), u.total, by);
    assert.equal(u.total, 4 + 6 + 3 + 2 + 1, by);
  }
  const rows = async (by: 'agent' | 'campaign' | 'mission' | 'channel' | 'day') => (await creditUsage(db, t.tenantId, { ...D, by })).items;
  assert.deepEqual((await rows('agent')).map((i) => [i.label, i.credits]), [['Ira', 9], ['Telugu helper', 6], ['No agent', 1]]);
  assert.deepEqual((await rows('channel')).map((i) => [i.key, i.credits]), [['call', 13], ['ocr', 2], ['sms', 1]]);
  assert.deepEqual((await rows('channel'))[0], { key: 'call', label: 'Calls', credits: 13, calls: 3, minutes: 5.3 }); // 100 + 150 + 70 = 320 s
  assert.deepEqual((await rows('day')).map((i) => [i.key, i.credits]).sort(), [['2026-12-02', 10], ['2026-12-09', 5], ['2026-12-15', 1]]);
  const byCampaign = await rows('campaign');
  assert.equal(byCampaign.find((i) => i.label === 'Diwali')!.credits, 7);
  assert.equal(byCampaign.find((i) => i.label === 'No campaign')!.credits, 6 + 2 + 1);
  assert.deepEqual((await rows('mission')).map((i) => [i.label, i.credits]).sort(), [['collect', 6], ['default', 3], ['sell', 4], ['Not set', 3]].sort());
});

test('a refunded photo is not counted as used, and days outside the dates are left out', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:r:1' });
  await useCredits(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:r:2' });
  await giveBack(d.db, { tenantId: t.tenantId, kind: 'ocr', ref: 'ocr:r:1' });
  const ever = { from: '2000-01-01', to: '2099-12-31' };
  assert.equal((await creditUsage(db, t.tenantId, { ...ever, by: 'channel' })).total, 1);
  assert.equal((await creditUsage(db, t.tenantId, { from: '2026-01-01', to: '2026-01-31', by: 'channel' })).total, 0);
  await db.query(`update subscriptions set cycle_start = '2000-01-01' where tenant_id = $1`, [t.tenantId]);
  assert.equal((await creditsSummary(db, t.tenantId, NOW)).used_this_month, 1);
});

// ---------- history ----------
test('every credit says what it was for: the lead\'s name for a supervisor, no name for a viewer', async () => {
  const t = await seedTenant(db);
  await db.query(`update leads set name = 'Ravi' where id = $1`, [t.leadIds[0]]);
  await settledCall(t, { credits: 5, seconds: 130 });
  await settledCall(t, { credits: 1, seconds: 45, lead: null });
  const seen = await creditHistory(db, t.tenantId, { limit: 50, kind: 'call' }, { names: true });
  assert.deepEqual(seen.items.map((i) => i.what), ['Call, 45 s', 'Call with Ravi, 2 min 10 s']);
  const blind = await creditHistory(db, t.tenantId, { limit: 50, kind: 'call' }, { names: false });
  assert.deepEqual(blind.items.map((i) => i.what), ['Call, 45 s', 'Call, 2 min 10 s']);
  assert.doesNotMatch(JSON.stringify(blind), /Ravi/);
  CreditHistory.parse(seen);
});

test('history is newest first, pages without gaps or repeats, and filters by kind and date', async () => {
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  for (let i = 0; i < 7; i++) await useCredits(d.db, { tenantId: t.tenantId, kind: 'sms', ref: `message:h${i}` });
  await settledCall(t, { at: '2026-11-03T05:00:00Z' });
  const seen: number[] = [];
  let cursor: string | undefined;
  do {
    const p = await creditHistory(db, t.tenantId, { limit: 3, ...(cursor ? { cursor } : {}), kind: 'sms' }, { names: true });
    seen.push(...p.items.map((i) => i.id));
    cursor = p.next_cursor ?? undefined;
  } while (cursor);
  assert.equal(seen.length, 7);
  assert.deepEqual(seen, [...seen].sort((a, b) => b - a));
  assert.equal(new Set(seen).size, 7);
  const november = await creditHistory(db, t.tenantId, { limit: 50, from: '2026-11-01', to: '2026-11-30' }, { names: true });
  assert.deepEqual(november.items.map((i) => i.kind), ['call']);
  await assert.rejects(creditHistory(db, t.tenantId, { limit: 3, cursor: 'garbage' }, { names: true }), (e: unknown) => e instanceof AppError && e.code === 'validation_failed');
});

test('history never shows another client\'s rows', async () => {
  const a = await seedTenant(db);
  const b = await seedTenant(db);
  await settledCall(b);
  const mineOnly = await creditHistory(db, a.tenantId, { limit: 200 }, { names: true });
  assert.ok(mineOnly.items.every((i) => i.kind === 'monthly_grant'));
});

test('the CSV has a header and one row per credit; a typed note cannot start a formula in a spreadsheet', async () => {
  const t = await seedTenant(db);
  await settledCall(t, { credits: 2, seconds: 61 });
  await db.query(`select app.grant_credits($1, 'adjustment', 5, 0, $2, null, null, null, false, $3)`, [t.tenantId, `adj:${randomUUID()}`, '=HYPERLINK("http://evil.test","x"), "quoted"']);
  const lines = (await creditHistoryCsv(db, t.tenantId, { limit: 50 }, { names: true })).trim().split('\r\n');
  assert.equal(lines[0], 'Date,What,Credits,Bucket,Kind,Note');
  assert.equal(lines.length, 4); // header, the adjustment, the call, the monthly grant
  assert.ok(lines[1]!.endsWith(`"'=HYPERLINK(""http://evil.test"",""x""), ""quoted"""`), lines[1]); // starts with ' and is quoted: commas and quotes stay inside one cell
  assert.match(lines[2]!, /,"Call with Lead, 1 min 1 s",-2,monthly,call,$/);
  assert.match(lines[3]!, /Growth/);
});
