import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { rollCycles } from '../../src/billing/cycle.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { log } from '../../src/lib/log.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const shared = await makeDb();
const deps = fakeDeps({ db: shared });
const one = async <T>(text: string, params: unknown[] = []) => (await shared.query<T>(text, params))[0]!;

// Closed clients are skipped by app.roll_cycles, so each test counts only its own.
afterEach(async () => { await shared.query(`update tenants set status = 'closed'`); });

const GROWTH = (await one<{ id: string }>(`select id from plans where key = 'growth'`)).id;
const tenant = async () => (await one<{ id: string }>(`insert into tenants(name, slug, status) values('Cycle test', $1, 'active') returning id`, [`c-${randomUUID().slice(0, 8)}`])).id;
const start = (t: string, today: string, overrides: object = {}) => shared.query(`select app.assign_plan($1, $2, $3::jsonb, 'now', $4::date)`, [t, GROWTH, JSON.stringify(overrides), today]);
const pay = (t: string) => shared.query(`update revenue_ledger set paid_at = now() where tenant_id = $1 and kind = 'subscription' and paid_at is null`, [t]);
const sub = (t: string) => one<{ status: string; cycle_no: number; cycle_start: string; cycle_end: string; monthly_left: number; extra_left: number; plan_name: string }>(
  'select status, cycle_no, cycle_start::text, cycle_end::text, monthly_left, extra_left, plan_name from subscriptions where tenant_id = $1', [t]);
const count = async (t: string, kind: string) => (await one<{ n: number }>('select count(*)::int as n from credit_ledger where tenant_id = $1 and kind = $2', [t, kind])).n;
const ledger = (t: string, kind: string, bucket: string, credits: number, ref: string) =>
  shared.query(`insert into credit_ledger(tenant_id, kind, bucket, credits, ref) values($1, $2, $3, $4, $5)`, [t, kind, bucket, credits, ref]);
const at = (iso: string) => new Date(iso); // 06:00 UTC is 11:30 in India, so the date is the same there

test('a month renews once, even when two workers ask at the same moment, and again asking changes nothing', async () => {
  const t = await tenant();
  await start(t, '2027-01-01');
  await pay(t);
  const T = at('2027-02-01T06:00:00Z');
  const [a, b] = await Promise.all([rollCycles(deps, T), rollCycles(deps, T)]);
  assert.equal(a.renewed + b.renewed, 1);
  assert.deepEqual(await sub(t), { status: 'active', cycle_no: 1, cycle_start: '2027-02-01', cycle_end: '2027-03-01', monthly_left: 4000, extra_left: 0, plan_name: 'Growth' });
  assert.equal(await count(t, 'monthly_grant'), 2);
  assert.equal((await one<{ n: number }>(`select count(*)::int as n from revenue_ledger where tenant_id = $1 and kind = 'subscription'`, [t])).n, 2);
  assert.deepEqual(await rollCycles(deps, T), { renewed: 0, pastDue: 0, ended: 0, resumed: 0 });
});

test('a worker that was off for three days renews once; one that was off for months opens only the month that contains today', async () => {
  const a = await tenant();
  await start(a, '2027-01-01'); await pay(a);
  assert.equal((await rollCycles(deps, at('2027-02-04T06:00:00Z'))).renewed, 1);
  assert.deepEqual([(await sub(a)).cycle_no, (await sub(a)).cycle_start, await count(a, 'monthly_grant')], [1, '2027-02-01', 2]);

  const b = await tenant();
  await start(b, '2027-01-01'); await pay(b);
  assert.equal((await rollCycles(deps, at('2027-05-20T06:00:00Z'))).renewed, 1); // a's February invoice is unpaid, so a is past_due, not renewed
  const sb = await sub(b);
  assert.deepEqual([sb.cycle_no, sb.cycle_start, sb.cycle_end, sb.monthly_left], [4, '2027-05-01', '2027-06-01', 4000]);
  assert.equal(await count(b, 'monthly_grant'), 2, 'one grant for the whole absence, not one per missed month');
});

test('a month that starts on the 31st stays on the end of the month', async () => {
  const t = await tenant();
  await start(t, '2027-01-31');
  assert.equal((await sub(t)).cycle_end, '2027-02-28');
  await pay(t);
  await rollCycles(deps, at('2027-02-28T06:00:00Z'));
  assert.deepEqual([(await sub(t)).cycle_start, (await sub(t)).cycle_end], ['2027-02-28', '2027-03-31']);
  await pay(t);
  await rollCycles(deps, at('2027-03-31T06:00:00Z'));
  assert.deepEqual([(await sub(t)).cycle_start, (await sub(t)).cycle_end], ['2027-03-31', '2027-04-30']); // not the 28th
});

test('the client\'s own time zone decides when the month is over', async () => {
  const t = await tenant();
  await shared.query(`update tenants set timezone = 'America/New_York' where id = $1`, [t]);
  await start(t, '2027-01-01');
  await pay(t);
  assert.equal((await rollCycles(deps, at('2027-02-01T03:00:00Z'))).renewed, 0); // still 31 January evening in New York
  assert.equal((await rollCycles(deps, at('2027-02-01T06:00:00Z'))).renewed, 1);
});

test('unused monthly credits above the rollover cap end; extra credits stay', async () => {
  const keep = await tenant();
  const none = await tenant();
  await start(keep, '2027-01-01', { rollover_credits_cap: 500 }); await pay(keep);
  await start(none, '2027-01-01'); await pay(none);
  for (const t of [keep, none]) {
    await ledger(t, 'adjustment', 'monthly', -3000, 'use-1'); // 1,000 of 4,000 left
    await ledger(t, 'topup', 'extra', 700, 'pack-1');
  }
  await rollCycles(deps, at('2027-02-01T06:00:00Z'));
  assert.deepEqual([(await sub(keep)).monthly_left, (await sub(keep)).extra_left], [4500, 700]);
  assert.deepEqual([(await sub(none)).monthly_left, (await sub(none)).extra_left], [4000, 700]);
  assert.equal((await one<{ credits: number }>(`select credits from credit_ledger where tenant_id = $1 and kind = 'monthly_expire'`, [keep])).credits, -500);
  assert.equal((await one<{ credits: number }>(`select credits from credit_ledger where tenant_id = $1 and kind = 'monthly_expire'`, [none])).credits, -1000);
});

test('an unpaid invoice stops the renewal: past_due, no new monthly credits, extra credits still there; paying starts a new month', async () => {
  const t = await tenant();
  await start(t, '2027-01-01'); // never paid
  await ledger(t, 'topup', 'extra', 300, 'pack-1');
  assert.deepEqual(await rollCycles(deps, at('2027-02-01T06:00:00Z')), { renewed: 0, pastDue: 1, ended: 0, resumed: 0 });
  assert.deepEqual(await sub(t), { status: 'past_due', cycle_no: 0, cycle_start: '2027-01-01', cycle_end: '2027-02-01', monthly_left: 0, extra_left: 300, plan_name: 'Growth' });
  assert.equal(await count(t, 'monthly_grant'), 1);
  assert.deepEqual(await rollCycles(deps, at('2027-02-02T06:00:00Z')), { renewed: 0, pastDue: 0, ended: 0, resumed: 0 }); // said once

  await pay(t);
  assert.equal((await rollCycles(deps, at('2027-02-10T06:00:00Z'))).renewed, 1);
  assert.deepEqual(await sub(t), { status: 'active', cycle_no: 0, cycle_start: '2027-02-10', cycle_end: '2027-03-10', monthly_left: 4000, extra_left: 300, plan_name: 'Growth' }); // the month starts the day it was paid
});

test('a client that does not renew ends, once, with its monthly credits', async () => {
  const t = await tenant();
  await start(t, '2027-01-01');
  await pay(t);
  await shared.query('update subscriptions set auto_renew = false where tenant_id = $1', [t]);
  assert.deepEqual(await rollCycles(deps, at('2027-02-01T06:00:00Z')), { renewed: 0, pastDue: 0, ended: 1, resumed: 0 });
  assert.deepEqual([(await sub(t)).status, (await sub(t)).monthly_left], ['ended', 0]);
  assert.deepEqual(await rollCycles(deps, at('2027-03-01T06:00:00Z')), { renewed: 0, pastDue: 0, ended: 0, resumed: 0 });
});

test('the plan scheduled for the next cycle starts at the renewal, with its own exceptions', async () => {
  const t = await tenant();
  const scale = (await one<{ id: string }>(`select id from plans where key = 'scale'`)).id;
  await start(t, '2027-01-01'); await pay(t);
  await shared.query(`update subscriptions set next_plan_id = $2, next_overrides = '{"monthly_credits": 15000}' where tenant_id = $1`, [t, scale]);
  await rollCycles(deps, at('2027-02-01T06:00:00Z'));
  const s = await sub(t);
  assert.deepEqual([s.plan_name, s.monthly_left], ['Scale', 15000]);
  assert.equal((await one<{ next_plan_id: string | null }>('select next_plan_id from subscriptions where tenant_id = $1', [t])).next_plan_id, null);
});

test('campaigns that stopped for credits go on after a renewal, per client, when the client wants it', async () => {
  const yes = await seedTenant(shared);
  const no = await seedTenant(shared);
  await shared.query('update subscriptions set resume_after_credits = false where tenant_id = $1', [no.tenantId]);
  const campaign = async (t: typeof yes) => (await one<{ id: string }>(
    `insert into campaigns(tenant_id, name, mission, agent_id, phone_number_id, status, pause_reason) values($1, 'Out of credits', 'default', $2, $3, 'paused', 'credits') returning id`, [t.tenantId, t.agentId, t.numberId])).id;
  const [cy, cn] = [await campaign(yes), await campaign(no)];
  for (const t of [yes, no]) await pay(t.tenantId);
  // seedTenant starts the cycle on the real today, so renew at its own end, not at a fixed date that time overtakes
  const { end } = await one<{ end: string }>('select max(cycle_end)::text as end from subscriptions where tenant_id = any($1::uuid[])', [[yes.tenantId, no.tenantId]]);
  const r = await rollCycles(deps, at(`${end}T06:00:00Z`));
  assert.deepEqual([r.renewed, r.resumed], [2, 1]);
  const status = (id: string) => one<{ status: string }>('select status from campaigns where id = $1', [id]).then((x) => x.status);
  assert.deepEqual([await status(cy), await status(cn)], ['running', 'paused']);
});

test('past_due and ended clients are not resumed', async () => {
  const t = await seedTenant(shared); // its invoice is not paid
  await shared.query(`insert into campaigns(tenant_id, name, mission, agent_id, phone_number_id, status, pause_reason) values($1, 'Out of credits', 'default', $2, $3, 'paused', 'credits')`, [t.tenantId, t.agentId, t.numberId]);
  assert.equal((await rollCycles(deps, at('2027-06-01T06:00:00Z'))).resumed, 0);
  assert.equal((await one<{ status: string }>(`select status from campaigns where tenant_id = $1`, [t.tenantId])).status, 'paused');
});

test('the job credits.cycle is registered, hourly, and does the same', async () => {
  const t = await tenant();
  await start(t, '2027-01-01'); await pay(t);
  deps.fake.clock.set(at('2027-02-01T06:00:00Z'));
  await handlers['credits.cycle']!({}, { deps, tenantId: null, attempt: 1, signal: new AbortController().signal });
  assert.equal((await sub(t)).cycle_no, 1);
  await scheduleTick(shared, at('2027-02-01T06:10:00Z'));
  await scheduleTick(shared, at('2027-02-01T06:40:00Z'));
  assert.equal((await one<{ n: number }>(`select count(*)::int as n from job_queue where kind = 'credits.cycle' and dedupe_key = 'credits.cycle@2027-02-01T06'`)).n, 1);
});
