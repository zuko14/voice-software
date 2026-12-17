// Ported from docs/tools/schema-check.mjs: row-level security, and what withTenant() guarantees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withTenant } from '../../src/db/tenant.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

type Rows = Promise<any[]>;
const db = await makeDb();
const q = (s: string, p?: unknown[]): Rows => db.query(s, p);
const one = async (s: string, p?: unknown[]): Promise<any> => (await q(s, p))[0];
const as = (uid: string, fn: (x: (s: string, p?: unknown[]) => Rows) => Promise<any>) =>
  withTenant(db, { userId: uid, tenantId: null }, (tx) => fn((s, p) => tx.query(s, p)));
const u = async (e: string): Promise<string> => (await one('insert into auth.users(email) values($1) returning id', [e])).id;

const A = await seedTenant(db, { leads: 30 }), B = await seedTenant(db, { leads: 0 });
const T1 = A.tenantId, T2 = B.tenantId, a = A.adminId, b = B.adminId, sup = A.supervisorId, g1 = A.agentId, L = A.leadIds;
const owner = await u('owner'), tele = await u('telecaller'), helper = await u('helper');
await q('insert into platform_admins(user_id) values($1)', [owner]);
await q(`insert into memberships(tenant_id,user_id,role) values($1,$2,'telecaller')`, [T1, tele]);
await q('insert into platform_admins(user_id) values($1)', [helper]);
await q(`insert into support_sessions(admin_user_id,tenant_id,reason) values($1,$2,'helping')`, [helper, T1]);

// ---- withTenant

test('withTenant runs as authenticated with the caller as auth.uid(), and carries the tenant in the claims', async () => {
  const seen = await withTenant(db, { userId: a, tenantId: T1 }, async (tx) => ({
    role: (await tx.query('select current_user u'))[0],
    uid: (await tx.query('select auth.uid() id'))[0],
    claims: (await tx.query(`select current_setting('request.jwt.claims') c`))[0],
  }));
  assert.deepEqual(seen.role, { u: 'authenticated' });
  assert.deepEqual(seen.uid, { id: a });
  assert.deepEqual(JSON.parse((seen.claims as { c: string }).c), { sub: a, role: 'authenticated', tenant_id: T1 });
});

test('after withTenant returns, or throws, the same connection is no longer authenticated and has no user', async () => {
  const back = async () => ({ role: (await one('select current_user u')).u, uid: (await one('select auth.uid() id')).id });
  await withTenant(db, { userId: a, tenantId: T1 }, async () => {});
  assert.deepEqual(await back(), { role: 'postgres', uid: null });
  await assert.rejects(withTenant(db, { userId: a, tenantId: T1 }, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(await back(), { role: 'postgres', uid: null });
});

test('a failing handler writes nothing', async () => {
  const before = (await one('select count(*)::int c from leads where tenant_id=$1', [T1])).c;
  await assert.rejects(withTenant(db, { userId: a, tenantId: T1 }, async (tx) => {
    await tx.query(`insert into leads(tenant_id,phone_e164) values($1,'+919999999990')`, [T1]);
    throw new Error('boom');
  }), /boom/);
  assert.equal((await one('select count(*)::int c from leads where tenant_id=$1', [T1])).c, before);
});

// ---- row-level security

test('every public table has row-level security on', async () => {
  const off = await q(`select tablename from pg_tables where schemaname='public' and not rowsecurity`);
  assert.deepEqual(off, [], 'RLS is off on: ' + off.map((t) => t.tablename).join(', '));
  assert.ok((await q(`select 1 from pg_tables where schemaname='public'`)).length > 50, 'the loop saw the tables');
});

test('a client sees only its own rows; the platform owner sees all', async () => {
  assert.equal((await as(a, (x) => x('select * from leads'))).length, 30); assert.equal((await as(b, (x) => x('select * from leads'))).length, 0);
  assert.equal((await as(b, (x) => x('select * from tenants'))).length, 1); assert.equal((await as(owner, (x) => x('select * from tenants'))).length, 2);
  assert.equal((await as(owner, (x) => x('select * from leads'))).length, 30);
});

test('secrets, queues, ledgers and the dialer are closed to a user session', async () => {
  await assert.rejects(as(a, (x) => x('select * from secrets')), /permission denied/);
  await assert.rejects(as(a, (x) => x('select * from job_queue')), /permission denied/);
  await assert.rejects(as(a, (x) => x(`insert into credit_ledger(tenant_id,kind,bucket,credits,ref) values('${T1}','topup','extra',1,'h')`)), /permission denied/);
  await assert.rejects(as(a, (x) => x(`update subscriptions set extra_left=999`)), /permission denied/);
  await assert.rejects(as(a, (x) => x(`select * from app.claim_dials(1)`)), /permission denied/);
  await assert.rejects(as(a, (x) => x(`delete from dnc_registry`)), /permission denied/);
  for (const f of ['auth_id', 'secret_id', 'series_max']) assert.ok(!(await as(a, (x) => x('select * from telephony_accounts'))).some((r: any) => f in r), 'a client never sees the Plivo account');
});

test('writes are limited by role and by tenant', async () => {
  await assert.rejects(as(sup, (x) => x(`insert into agents(tenant_id,name) values('${T1}','h')`)), /row-level security/);
  await assert.rejects(as(a, (x) => x(`insert into leads(tenant_id,phone_e164) values('${T2}','+919999999999')`)), /row-level security/);
  assert.equal((await as(a, (x) => x(`update tenant_limits set max_concurrent_calls=999 returning 1`))).length, 0);
  await as(a, (x) => x(`update memberships set available_for_transfer=true where user_id='${a}' returning 1`));
  await assert.rejects(as(sup, (x) => x(`update memberships set role='admin' where user_id='${sup}'`)), /permission denied/);
});

test('an admin edits a draft agent and its chunks (trigger functions run as definer)', async () => {
  await as(a, (x) => x(`insert into knowledge_chunks(tenant_id,agent_id,class,topic,content) values('${T1}','${g1}','verified','t','c')`));
  assert.equal((await one('select knowledge_revision k from agents where id=$1', [g1])).k, 1);
  await assert.rejects(as(a, (x) => x(`insert into knowledge_chunks(tenant_id,agent_id,class,topic,content) values('${T1}','${g1}','conditional','t','c')`)), /check/);
});

test('a user session can audit and enqueue for its own client only', async () => {
  await as(a, (x) => x(`select app.audit('${T1}','lead.update','leads:1')`)); await as(a, (x) => x(`select app.enqueue_job('a.b','{}','${T1}')`));
  await assert.rejects(as(a, (x) => x(`select app.audit('${T2}','x','y')`)), /not a member/); await assert.rejects(as(a, (x) => x(`select app.enqueue_job('a.b','{}','${T2}')`)), /not a member/);
  assert.equal((await one(`select actor_user_id u from audit_log order by id desc limit 1`)).u, a);
});

test('a job whose worker dies on its last attempt becomes dead', async () => {
  await q(`update job_queue set status='running', attempts=8, lease_until=now()-interval '1 s' where kind='a.b'`); await q(`select * from app.claim_jobs('w3',5)`);
  assert.equal((await one(`select status from job_queue where kind='a.b'`)).status, 'dead');
});

test('stage changes are stamped, other edits are not', async () => {
  await q(`update leads set stage_at='2020-01-01' where id=$1`, [L[7]]); await as(a, (x) => x(`update leads set name='n' where id='${L[7]}'`)); assert.equal((await one('select stage_at from leads where id=$1', [L[7]])).stage_at.getUTCFullYear(), 2020);
  await as(a, (x) => x(`update leads set stage='interested' where id='${L[7]}'`)); assert.notEqual((await one('select stage_at from leads where id=$1', [L[7]])).stage_at.getUTCFullYear(), 2020);
});

test('a telecaller changes only their own leads', async () => {
  await q('update leads set assigned_to=$1 where id=$2', [tele, L[5]]);
  assert.equal((await as(tele, (x) => x(`update leads set name='mine' where id='${L[5]}' returning 1`))).length, 1); assert.equal((await as(tele, (x) => x(`update leads set name='x' where id='${L[6]}' returning 1`))).length, 0);
});

// ---- Realtime: live audio is for admins and supervisors; platform staff need an open support session

const hears = (uid: string, topic: string) => withTenant(db, { userId: uid, tenantId: null }, async (tx) => {
  await tx.query(`select set_config('realtime.topic',$1,true)`, [topic]);
  return (await tx.query('select 1 from realtime.messages')).length === 1;
});

test('who hears which Realtime channel', async () => {
  await q(`insert into realtime.messages(extension,payload) values('broadcast','{}')`); await q('grant select on realtime.messages to authenticated');
  const audio = `call:${T1}:x:audio`, live = `tenant:${T1}:live`, words = `tenant:${T1}:monitor`;
  assert.deepEqual([await hears(a, words), await hears(sup, words), await hears(tele, words), await hears(b, words), await hears(owner, words), await hears(helper, words)], [true, true, false, false, false, true]);
  assert.deepEqual([await hears(a, audio), await hears(sup, audio), await hears(tele, audio), await hears(b, audio), await hears(owner, audio), await hears(helper, audio)], [true, true, false, false, false, true]);
  assert.deepEqual([await hears(tele, live), await hears(b, live), await hears(owner, live), await hears(helper, live)], [true, false, false, true]);
});

// ---- our own money is for the owner's eyes only

test('who may look at plans, revenue, costs, rates, hosting and bills', async () => {
  const C = await seedTenant(db), u4 = C.adminId, sup4 = C.supervisorId, helper2 = await u('h2'), view = await u('v'), tele4 = await u('t4');
  await q(`insert into platform_admins(user_id,role) values($1,'support')`, [helper2]);
  for (const [id, role] of [[view, 'viewer'], [tele4, 'telecaller']] as const) await q('insert into memberships(tenant_id,user_id,role) values($1,$2,$3)', [C.tenantId, id, role]);
  await q(`insert into fx_rates(day,usd_inr) values('2026-12-10',90)`);
  await q(`select app.record_costs($1)`, [JSON.stringify([{ idempotency_key: 'plivo:r1', tenant_id: C.tenantId, provider: 'plivo', service: 'telephony', purpose: 'call', source: 'provider_reported', occurred_at: '2026-12-15T07:00:00Z', cost_paise: 38 }])]);
  await q(`insert into monthly_infra_costs(month,vendor,amount_paise) values('2026-12-01','render',310000)`);
  await q(`insert into provider_bills(provider,period_start,period_end,invoice_no,amount_paise) values('plivo','2026-12-01','2026-12-31','P1',3800)`);
  for (const t of ['plans', 'revenue_ledger', 'provider_cost_events', 'provider_rates', 'fx_rates', 'monthly_infra_costs', 'provider_bills']) {
    assert.ok((await as(owner, (x) => x('select * from ' + t))).length > 0, 'the owner sees ' + t);
    for (const [who, id] of Object.entries({ admin: u4, supervisor: sup4, telecaller: tele4, viewer: view, support: helper2 })) {
      assert.equal((await as(id, (x) => x('select * from ' + t))).length, 0, who + ' must not see ' + t);
      await assert.rejects(as(id, (x) => x(`delete from ${t}`)), /permission denied/);
    }
  }
  assert.equal(await hears(owner, 'platform:live'), true); for (const id of [u4, sup4, helper2]) assert.equal(await hears(id, 'platform:live'), false, 'credit requests of other clients stay private');
  for (const id of [u4, sup4, tele4, view]) { const row = (await as(id, (x) => x('select * from subscriptions')))[0]; assert.equal(row.tenant_id, C.tenantId, 'own plan only'); assert.ok(!Object.keys(row).some((k) => /margin|cost|internal/.test(k))); }
  const clientCols = await q(`select table_name||'.'||column_name c from information_schema.columns where table_schema='public' and column_name ~ '(cost|margin|usd_)' and table_name not in ('plans','provider_cost_events','provider_rates','fx_rates','monthly_infra_costs','provider_bills')`); assert.deepEqual(clientCols, [], 'no cost column in any table a client can read');
  for (const f of [`app.pnl('2026-12-01','2026-12-02')`, `app.grant_credits('${C.tenantId}','topup',1000,0,'free')`, `app.assign_plan('${C.tenantId}','${C.planId}')`, `app.record_costs('[]')`, `app.consume_credits('${C.tenantId}','refund',1,'x')`, `app.approve_credit_request('${randomUUID()}',5,0,null)`]) await assert.rejects(as(u4, (x) => x('select ' + f)), /permission denied/, f);
  await as(owner, (x) => x(`update plans set active=false where key='starter'`)); assert.equal((await one(`select active a from plans where key='starter'`)).a, false); assert.equal((await as(helper2, (x) => x(`update plans set active=true where key='starter' returning 1`))).length, 0, 'support cannot change a plan');
});
