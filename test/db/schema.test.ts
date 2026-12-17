// Ported from docs/tools/schema-check.mjs (everything except row-level security, which is test/db/rls.test.ts).
// One database tells one story, so the tests below run in order and share state.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from '../../src/db/client.ts';
import { withTenant } from '../../src/db/tenant.ts';
import { migrate } from '../../scripts/migrate.ts';
import { emptyDb, makeDb, seedTenant } from '../helpers/db.ts';

type Rows = Promise<any[]>;
const db = await makeDb();
const q = (s: string, p?: unknown[]): Rows => db.query(s, p);
const one = async (s: string, p?: unknown[]): Promise<any> => (await q(s, p))[0];
const as = (uid: string, fn: (x: (s: string, p?: unknown[]) => Rows) => Promise<any>) =>
  withTenant(db, { userId: uid, tenantId: null }, (tx) => fn((s, p) => tx.query(s, p)));

// ---- the database layer itself

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'mig-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('every migration is recorded in app.schema_migrations, and a second run applies nothing', async () => {
  const files = readdirSync(new URL('../../supabase/migrations', import.meta.url).pathname).filter((f) => f.endsWith('.sql'));
  assert.equal((await one('select count(*)::int c from app.schema_migrations')).c, files.length);
  assert.deepEqual(await migrate(db, new URL('../../supabase/migrations', import.meta.url).pathname), []);
});

test('migrate: one transaction per file, under an advisory lock, in file order', async () => {
  const dir = tmp(); const d = await emptyDb();
  writeFileSync(join(dir, '0001_a.sql'), `create table a(x int); insert into a values (1);
    do $$ begin if not exists (select 1 from pg_locks where locktype='advisory' and pid=pg_backend_pid()) then raise exception 'no advisory lock'; end if; end $$;`);
  writeFileSync(join(dir, '0002_bad.sql'), `create table b(x int); select 1/0;`);
  writeFileSync(join(dir, '0003_never.sql'), `create table c(x int);`);
  await assert.rejects(migrate(d, dir), /division by zero/);
  assert.deepEqual(await d.query('select name from app.schema_migrations order by name'), [{ name: '0001_a.sql' }], 'the good file stays, the failed one is not recorded');
  assert.deepEqual(await d.query(`select to_regclass('b') b, to_regclass('c') c`), [{ b: null, c: null }], 'the failed file left nothing behind and the next did not run');
  writeFileSync(join(dir, '0002_bad.sql'), `create table b(x int);`);
  assert.deepEqual(await migrate(d, dir), ['0002_bad.sql', '0003_never.sql']);
});

test('migrate refuses to start when an applied file has changed', async () => {
  const dir = tmp(); const d = await emptyDb();
  writeFileSync(join(dir, '0001_a.sql'), 'create table a(x int);');
  await migrate(d, dir);
  writeFileSync(join(dir, '0001_a.sql'), 'create table a(x int, y int);');
  writeFileSync(join(dir, '0002_b.sql'), 'create table b(x int);');
  await assert.rejects(migrate(d, dir), /0001_a\.sql.*changed/);
  assert.deepEqual(await d.query('select name from app.schema_migrations'), [{ name: '0001_a.sql' }], 'nothing new was applied');
});

test('bigint and numeric come back as JS numbers; above MAX_SAFE_INTEGER they throw', async () => {
  assert.deepEqual(await q(`select 5::bigint a, 11.106::numeric(14,4) b, 3::int c`), [{ a: 5, b: 11.106, c: 3 }]);
  assert.deepEqual(await q(`select $1::bigint a`, ['9007199254740991']), [{ a: Number.MAX_SAFE_INTEGER }]);
  await assert.rejects(q(`select 9007199254740993::bigint a`), /MAX_SAFE_INTEGER/);
  await assert.rejects(q(`select 9007199254740993::numeric a`), /MAX_SAFE_INTEGER/);
  await assert.rejects(q(`select -9007199254740993::bigint a`), /MAX_SAFE_INTEGER/);
});

test('connect gives a Db without touching the network until the first query', async () => {
  const c = connect('postgres://u:p@127.0.0.1:1/none', { max: 1 }); // port 1: nothing listens, so this stays on this machine
  for (const f of ['query', 'tx', 'close'] as const) assert.equal(typeof c[f], 'function', f);
  await assert.rejects(c.query('select 1'));
  await c.close();
});

test('a nested tx is a savepoint: its failure does not undo the outer work', async () => {
  const d = await emptyDb(); await d.query('create table n(x int)');
  await d.tx(async (t) => {
    await t.query('insert into n values (1)');
    await assert.rejects(t.tx(async (t2) => { await t2.query('insert into n values (2)'); throw new Error('inner'); }), /inner/);
    await t.tx((t2) => t2.query('insert into n values (3)'));
  });
  assert.deepEqual(await d.query('select x from n order by x'), [{ x: 1 }, { x: 3 }]);
  await assert.rejects(d.tx(async (t) => { await t.query('insert into n values (4)'); throw new Error('outer'); }), /outer/);
  assert.equal((await d.query('select count(*)::int c from n'))[0]!.c, 2, 'a failed tx writes nothing');
});

test('seedTenant: a client that may be called, with Growth and all its credits', async () => {
  const s = await seedTenant(db);
  assert.equal(s.leadIds.length, 10);
  const growth = await one(`select monthly_credits m from plans where key='growth'`);
  assert.equal((await one('select monthly_left m from subscriptions where tenant_id=$1', [s.tenantId])).m, growth.m);
  assert.equal((await one('select app.dial_block_reason($1,$2,$3,$4,$5) r', [s.tenantId, s.leadIds[0], s.numberId, 'promotional', '2026-12-14T07:00:00Z'])).r, null);
  assert.deepEqual((await q(`select role from memberships where tenant_id=$1 order by role`, [s.tenantId])).map((r) => r.role), ['admin', 'supervisor']);
  assert.equal((await seedTenant(db, { leads: 0 })).leadIds.length, 0);
});

// ---- the story of schema-check.mjs

const u = async (e: string): Promise<string> => (await one('insert into auth.users(email) values($1) returning id', [e])).id;
const owner = await u('o'), a = await u('a'), b = await u('b'), sup = await u('s');
await q('insert into platform_admins(user_id) values($1)', [owner]);
const mk = async (slug: string, user: string): Promise<string> => {
  const t = (await one(`insert into tenants(name,slug,status,kyc_status) values('${slug}','${slug}','active','verified') returning id`)).id;
  await q(`insert into memberships(tenant_id,user_id,role) values($1,$2,'admin')`, [t, user]); return t;
};
const T1 = await mk('aa1', a), T2 = await mk('bb1', b);
await q(`insert into memberships(tenant_id,user_id,role) values($1,$2,'supervisor')`, [T1, sup]);
const sec = (await one(`insert into secrets(kind,ciphertext) values('plivo','x') returning id`)).id;
const acct = (await one(`insert into telephony_accounts(label,auth_id,secret_id,max_concurrent_calls,bucket_capacity,refill_per_sec) values('p','MA1',$1,10,5,3) returning id`, [sec])).id;
const num = async (t: string, series: string, decl: string | null, e: string, account = acct): Promise<string> =>
  (await one(`insert into phone_numbers(telephony_account_id,tenant_id,e164,series,purpose,a2p_declared_at,carrier_dnd_scrub) values($1,$2,$3,$4,'promotional',$5,true) returning id`, [account, t, e, series, decl])).id;
const n1 = await num(T1, '140', '2026-11-01', '+911401234567'), nBad = await num(T1, 'mobile', '2026-11-01', '+919000000001'), nUndecl = await num(T1, '140', null, '+911401234568');
const agent = async (t: string): Promise<[string, string]> => {
  const g = (await one(`insert into agents(tenant_id,name) values($1,'Ira') returning id`, [t])).id;
  const v = (await one(`insert into agent_versions(tenant_id,agent_id,version,status,spec,spec_hash) values($1,$2,1,'published','{}','h') returning id`, [t, g])).id;
  await q('update agents set live_version_id=$1 where id=$2', [v, g]); return [g, v];
};
const [g1, v1] = await agent(T1); const [g2] = await agent(T2);
const L: string[] = [];
const noon = '2026-12-14T07:00:00Z'; // Mon 12:30 IST
const gate = async (l: string, n: string, p: string, at: string) => (await one('select app.dial_block_reason($1,$2,$3,$4,$5) r', [T1, l, n, p, at])).r;
const plan = async (key: string, o: any = {}): Promise<string> =>
  (await one(`insert into plans(key,name,monthly_price_paise,monthly_credits,rollover_credits_cap,limits,target_margin_pct,internal_note) values($1,$1,$2,$3,$4,$5,55,'secret') returning id`, [key, o.price ?? 0, o.credits ?? 0, o.roll ?? 0, o.limits ?? {}])).id;
const assign = async (t: string, p: string, o: any = {}) => (await one('select app.assign_plan($1,$2,$3,$4,$5) r', [t, p, o.over ?? {}, o.when ?? 'now', o.today ?? null])).r;
const sub1 = (t: string) => one('select * from subscriptions where tenant_id=$1', [t]);
const claim = (at: string): Rows => q('select * from app.claim_dials(20,$1)', [at]);
let PBIG = '';
let r: any[] = [];

test('the schema holds its rules: frozen specs, tenant-safe foreign keys', async () => {
  const v = (await one(`select id from agent_versions where tenant_id=$1`, [T1])).id;
  await assert.rejects(q(`update agent_versions set spec='{"a":1}' where id=$1`, [v]), /immutable/);
  await assert.rejects(q(`insert into campaigns(mission,tenant_id,name,agent_id,phone_number_id) values('main',$1,'x',$2,$3)`, [T1, g2, n1]), /foreign key/);
});

test('dial_block_reason: credits, number series, A2P, hours, DNC, DND', async () => {
  for (let i = 0; i < 30; i++) L.push((await one(`insert into leads(tenant_id,phone_e164,name) values($1,$2,'L') returning id`, [T1, '+9198765432' + String(i).padStart(2, '0')])).id);
  assert.equal(await gate(L[0]!, n1, 'promotional', noon), 'no_credits', 'no plan = no calls');
  // a big private plan for the dialer tests, so credits do not interfere until the credit tests below
  PBIG = await plan('big', { credits: 1000000 }); assert.equal(await assign(T1, PBIG), 'started'); assert.equal(await assign(T1, PBIG), 'unchanged', 'double click');
  assert.equal((await sub1(T1)).monthly_left, 1000000);
  const grant = async (t: string, ref: string, credits: number, paise = 0, paid = false) => (await one(`select app.grant_credits($1,'topup',$2,$3,$4,null,null,null,$5) r`, [t, credits, paise, ref, paid])).r;
  assert.equal(await grant(T1, 'inv1', 100, 30000), true); assert.equal(await grant(T1, 'inv1', 100, 30000), false, 'same invoice twice adds credits once'); assert.equal((await sub1(T1)).extra_left, 100);
  await assert.rejects(q(`insert into credit_ledger(tenant_id,kind,bucket,credits,ref) values($1,'topup','extra',5,'inv1')`, [T1]), /unique/);
  await assert.rejects(q(`update credit_ledger set credits=1`), /append-only/); await assert.rejects(q(`delete from credit_ledger`), /append-only/);
  assert.equal(await gate(L[0]!, n1, 'promotional', noon), null);
  assert.equal(await gate(L[0]!, nBad, 'promotional', noon), 'number_series_not_allowed');
  assert.equal(await gate(L[0]!, nUndecl, 'promotional', noon), 'a2p_not_declared');
  assert.equal(await gate(L[0]!, n1, 'promotional', '2026-12-14T04:00:00Z'), 'outside_legal_hours'); // 09:30
  assert.equal(await gate(L[0]!, n1, 'promotional', '2026-12-14T15:30:00Z'), 'outside_legal_hours'); // 21:00 exact
  await q(`insert into dnc_registry(tenant_id,phone_e164,reason) values(null,'+919876543201','regulator')`);
  assert.equal(await gate(L[1]!, n1, 'promotional', noon), 'dnc');
  await q(`update leads set dnd_status='blocked' where id=$1`, [L[2]]); assert.equal(await gate(L[2]!, n1, 'promotional', noon), 'dnd_registered');
});

test('dial_block_reason: consent, customers and stale DND results', async () => {
  const nNoScrub = await num(T1, '140', '2026-11-01', '+911401234569'); await q('update phone_numbers set carrier_dnd_scrub=false where id=$1', [nNoScrub]);
  const setLead = (l: string, o: any) => q('update leads set consent_basis=$2, consent_at=$3, dnd_status=$4, dnd_checked_at=$5 where id=$1', [l, o.b, o.at ?? null, o.d ?? 'unknown', o.c ?? null]);
  const l3 = L[3]!;
  await setLead(l3, { b: 'digital_inquiry', at: '2026-12-13T07:00Z' }); assert.equal(await gate(l3, nNoScrub, 'promotional', noon), null, 'fresh enquiry');
  await setLead(l3, { b: 'digital_inquiry', at: '2026-12-01T07:00Z' }); assert.equal(await gate(l3, nNoScrub, 'promotional', noon), 'inquiry_expired');
  await setLead(l3, { b: 'existing_customer' }); assert.equal(await gate(l3, nNoScrub, 'promotional', noon), 'dnd_unchecked', 'a customer has not agreed to adverts');
  await setLead(l3, { b: 'none', d: 'clear', c: '2026-12-10' }); assert.equal(await gate(l3, nNoScrub, 'promotional', noon), null);
  await setLead(l3, { b: 'none', d: 'clear', c: '2026-01-10' }); assert.equal(await gate(l3, nNoScrub, 'promotional', noon), 'dnd_unchecked', 'stale DND result');
  const nServ = await num(T1, '1600', '2026-11-01', '+911600123456'); await setLead(l3, { b: 'digital_inquiry', at: '2026-12-01T07:00Z' });
  assert.equal(await gate(l3, nServ, 'service', noon), 'inquiry_expired'); await setLead(l3, { b: 'existing_customer' }); assert.equal(await gate(l3, nServ, 'service', noon), null);
  await setLead(l3, { b: 'none' });
});

let C = '';
test('claim_dials: tenant cap, list order, token bucket, windows', async () => {
  C = (await one(`insert into campaigns(mission,tenant_id,name,agent_id,phone_number_id,status,max_concurrent) values('main',$1,'c',$2,$3,'running',5) returning id`, [T1, g1, n1])).id;
  await q(`insert into campaign_leads(tenant_id,campaign_id,lead_id,next_attempt_at) select $1,$2,id,'2026-12-01'::timestamptz + row_number() over (order by phone_e164) * interval '1 ms' from leads where tenant_id=$1`, [T1, C]); // list order
  await q(`update tenant_limits set max_concurrent_calls=4 where tenant_id=$1`, [T1]);
  await q(`update telephony_accounts set tokens=5, refilled_at='2026-12-14T06:59:00Z'`);
  r = await claim(noon); assert.equal(r.length, 4, 'tenant cap'); assert.deepEqual(r.map((x) => L.indexOf(x.lead_id)).sort((x, y) => x - y), [0, 3, 4, 5], 'in list order, blocked people skipped');
  assert.equal((await claim(noon)).length, 0, 'full');
  await q(`update calls set status='completed'`); await q(`update tenant_limits set max_concurrent_calls=100`); await q('update campaigns set max_concurrent=100'); await q(`update telephony_accounts set max_concurrent_calls=100`);
  r = await claim(noon); assert.equal(r.length, 1, 'token bucket empty after 5: ' + r.length);
  r = await claim('2026-12-14T07:00:01Z'); assert.equal(r.length, 3, 'refill 3/s ' + r.length);
  assert.equal((await claim('2026-12-14T16:00:00Z')).length, 0, 'out of window');
  assert.equal((await claim('2026-12-13T07:00:00Z')).length, 0, 'sunday');
});

test('claim_dials: a sticky experiment split, and blocked people are recorded', async () => {
  const v1b = (await one(`insert into agent_versions(tenant_id,agent_id,version,status,spec,spec_hash) values($1,$2,2,'candidate','{}','h2') returning id`, [T1, g1])).id;
  await q(`insert into experiments(tenant_id,agent_id,control_version_id,candidate_version_id,candidate_share) values($1,$2,$3,$4,0.5)`, [T1, g1, v1, v1b]);
  await q(`update telephony_accounts set bucket_capacity=50, refilled_at='2026-12-14T07:00:01Z'`); r = await claim('2026-12-14T07:01:00Z');
  assert.ok(r.length > 0, 'claimed with an experiment running');
  const arms = await q(`select arm,count(*)::int c from calls where arm is not null group by 1`);
  assert.equal(arms.reduce((s, x) => s + x.c, 0), r.length, 'every call of the experiment says which arm it is');
  assert.deepEqual(await q(`select block_reason,count(*)::int c from campaign_leads where state='blocked' group by 1 order by 1`), [{ block_reason: 'dnc', c: 1 }, { block_reason: 'dnd_registered', c: 1 }]);
});

test('claim_dials: a promised callback goes first and low priority is not starved; stale calls are reaped', async () => {
  await q(`update calls set status='completed'`); await q(`update experiments set status='stopped'`); await q(`update campaign_leads set state='done'`);
  const hi = (await one(`insert into campaigns(mission,tenant_id,name,agent_id,phone_number_id,status,max_concurrent,priority) values('main',$1,'hi',$2,$3,'running',1,9) returning id`, [T1, g1, n1])).id;
  const lo = (await one(`insert into campaigns(mission,tenant_id,name,agent_id,phone_number_id,status,max_concurrent,priority) values('main',$1,'lo',$2,$3,'running',5,1) returning id`, [T1, g1, n1])).id;
  await q(`update compliance_rules set max_attempts_per_day=50`);
  for (let i = 3; i < 23; i++) await q(`insert into campaign_leads(tenant_id,campaign_id,lead_id,next_attempt_at) values($1,$2,$3,'2026-12-01')`, [T1, hi, L[i]]);
  await q(`insert into campaign_leads(tenant_id,campaign_id,lead_id,next_attempt_at,state) values($1,$2,$3,'2026-12-14T07:01:30Z','callback_wait'),($1,$2,$4,'2026-12-01','pending')`, [T1, lo, L[25], L[26]]);
  r = await claim('2026-12-14T07:01:40Z'); assert.equal(r[0].lead_id, L[25], 'callback first'); assert.equal(r.length, 3); assert.equal(r.filter((x) => x.campaign_id === lo).length, 2, 'low priority not starved');
  assert.equal((await one(`select app.reap_stale_calls(now()+interval '5 minutes') n`)).n, 3); assert.equal((await one(`select count(*)::int c from campaign_leads where state='retry_wait'`)).c, 3);
  await q(`update campaigns set status='paused' where id<>$1`, [C]);
});

test('credits used up pause the campaign, with one alert', async () => {
  await q(`update calls set status='completed'`); await q(`select app.consume_credits($1,'call',(select monthly_left+extra_left from subscriptions where tenant_id=$1),'all',false)`, [T1]);
  await q(`update campaign_leads set state='pending',next_attempt_at='2026-12-01' where campaign_id=$1 and state='done'`, [C]);
  await claim('2026-12-14T07:02:00Z'); assert.deepEqual(await one('select status,pause_reason from campaigns where id=$1', [C]), { status: 'paused', pause_reason: 'credits' });
  assert.equal((await sub1(T1)).credit_alert, 'zero'); assert.equal((await one(`select count(*)::int c from job_queue where kind='credits.alert' and tenant_id=$1 and payload->>'level'='zero'`, [T1])).c, 1, 'one alert');
  await q(`delete from job_queue`);
});

test('the job queue: dedupe, one worker per job, lease expiry, finish and fail by the owner only', async () => {
  await q(`select app.enqueue_job('x.y','{}',null,'k')`); assert.equal((await one(`select app.enqueue_job('x.y','{}',null,'k') r`)).r, null);
  let j = await q(`select * from app.claim_jobs('w1',5)`); assert.equal(j.length, 1); assert.equal((await q(`select * from app.claim_jobs('w2',5)`)).length, 0);
  await q(`update job_queue set lease_until=now()-interval '1 s'`); j = await q(`select * from app.claim_jobs('w2',5)`); assert.equal(j[0].worker_id, 'w2');
  assert.equal((await one(`select app.finish_job($1,'w1') r`, [j[0].id])).r, false); assert.equal((await one(`select app.fail_job($1,'w2','e') r`, [j[0].id])).r, 'queued');
});

test('slots: capacity, expiry of holds, party sizes, confirming twice', async () => {
  const cal = (await one(`insert into calendars(tenant_id,name,capacity) values($1,'c',2) returning id`, [T1])).id;
  const hold = async () => (await one(`select app.hold_slot($1,$2,'2026-12-20T10:00Z',null,null) r`, [T1, cal])).r;
  assert.ok(await hold()); assert.ok(await hold()); assert.equal(await hold(), null); await q(`update appointments set hold_expires_at=now()-interval '1 s' where id=(select id from appointments limit 1)`); assert.ok(await hold());
  const big = (await one(`insert into calendars(tenant_id,name,capacity) values($1,'tables',20) returning id`, [T1])).id;
  const party = async (n: number) => (await one(`select app.hold_slot($1,$2,'2026-12-20T14:00Z',null,null,$3) r`, [T1, big, n])).r;
  const p15 = await party(15); assert.ok(p15); assert.equal(await party(6), null, '15 + 6 > 20'); const p5 = await party(5); assert.ok(p5);
  const confirm = async (id: string) => (await one('select app.confirm_slot($1,$2) r', [T1, id])).r; assert.equal(await confirm(p15), true); assert.equal(await confirm(p15), true, 'twice is fine');
  await q(`update appointments set hold_expires_at=now()-interval '1 s' where id=$1`, [p5]); assert.equal(await confirm(p5), false, 'expired hold is not a booking');
});

// ---- several campaigns at the same time, on a fresh client

let T3 = '', acct3 = '', n3 = '', g3 = '', phone = 0;
const people = async (camp: string, n: number, extra: any = {}) => {
  for (let i = 0; i < n; i++) {
    const l = (await one(`insert into leads(tenant_id,phone_e164) values($1,$2) returning id`, [T3, '+9170000' + String(++phone).padStart(5, '0')])).id;
    await q('insert into campaign_leads(tenant_id,campaign_id,lead_id,next_attempt_at,wave) values($1,$2,$3,$4,$5)', [T3, camp, l, extra.at ?? '2026-12-01', extra.wave ?? 1]);
  }
};
const camp = async (name: string, o: any = {}): Promise<string> =>
  (await one(`insert into campaigns(tenant_id,name,agent_id,phone_number_id,status,max_concurrent,mission,pilot_size,max_new_per_day,starts_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [T3, name, g3, n3, o.status ?? 'running', o.lines ?? 10, o.mission ?? 'main', o.pilot ?? null, o.perDay ?? null, o.starts ?? null])).id;
const reset = async () => { await q(`update calls set status='completed' where tenant_id=$1`, [T3]); await q(`update campaign_leads set state='done' where tenant_id=$1`, [T3]); await q(`update campaigns set status='completed' where tenant_id=$1`, [T3]); };

test('two missions run side by side on the lines of one client', async () => {
  const u3 = await u('c3'); T3 = await mk('cc1', u3); await assign(T3, PBIG);
  acct3 = (await one(`insert into telephony_accounts(label,auth_id,secret_id,max_concurrent_calls,bucket_capacity,tokens,refill_per_sec) values('q','MA3',$1,500,500,500,50) returning id`, [sec])).id;
  n3 = await num(T3, '140', '2026-11-01', '+911409999999', acct3);
  [g3] = await agent(T3);
  await q('update tenant_limits set max_concurrent_calls=10, max_daily_calls=100000 where tenant_id=$1', [T3]); await q(`update campaigns set status='paused' where tenant_id<>$1`, [T3]);
  const fees = await camp('fee reminders', { mission: 'fee_reminder' }); await people(fees, 60, { at: '2026-11-01' });
  r = await claim('2026-12-14T07:10:00Z'); assert.equal(r.length, 10); assert.ok(r.every((x) => x.mission === 'fee_reminder'));
  const visits = await camp('visits', { mission: 'invite_visit' }); await people(visits, 60, { at: '2026-12-10' }); // starts later, and its rows are newer
  const mix: Record<string, number> = {};
  for (let i = 0; i < 10; i++) {
    await q(`update calls set status='completed' where id=(select id from calls where tenant_id=$1 and status='dialing' order by created_at, id limit 1)`, [T3]); // one line becomes free at a time
    r = await claim(new Date(Date.parse('2026-12-14T07:10:10Z') + i * 6000).toISOString()); assert.equal(r.length, 1); mix[r[0].mission] = (mix[r[0].mission] ?? 0) + 1;
  }
  const now2 = Object.fromEntries((await q(`select mission,count(*)::int c from calls where tenant_id=$1 and status='dialing' group by 1`, [T3])).map((x) => [x.mission, x.c]));
  assert.ok(now2.invite_visit >= 4 && now2.fee_reminder >= 4, 'two missions side by side: ' + JSON.stringify(now2));
});

test('lines kept free for people who call in; batches in order', async () => {
  await reset(); await q('update tenant_limits set inbound_reserved_lines=3 where tenant_id=$1', [T3]); const resv = await camp('reserve'); await people(resv, 20);
  assert.equal((await claim('2026-12-14T07:20:00Z')).length, 7, '3 of 10 lines stay free'); await q('update tenant_limits set inbound_reserved_lines=0 where tenant_id=$1', [T3]);
  await reset(); const waves = await camp('waves', { lines: 3 }); await people(waves, 3, { wave: 2, at: '2026-11-01' }); await people(waves, 3, { wave: 1, at: '2026-12-01' });
  await claim('2026-12-14T07:21:00Z'); assert.equal((await one('select max(wave) w from campaign_leads where state=$1 and campaign_id=$2', ['dialing', waves])).w, 1, 'batch 1 first');
});

test('a pilot: try 2 people, then wait for the admin; a promised callback is still kept', async () => {
  await reset(); const pilot = await camp('pilot', { pilot: 2 }); await people(pilot, 10); assert.equal((await claim('2026-12-14T07:22:00Z')).length, 2);
  assert.equal((await claim('2026-12-14T07:22:05Z')).length, 0); assert.equal((await one('select status from campaigns where id=$1', [pilot])).status, 'running', 'waits for live calls');
  await q(`update calls set status='completed' where tenant_id=$1`, [T3]); await q(`update campaign_leads set state='done' where campaign_id=$1 and state='dialing'`, [pilot]); await claim('2026-12-14T07:22:10Z');
  assert.deepEqual(await one('select status,pause_reason from campaigns where id=$1', [pilot]), { status: 'paused', pause_reason: 'pilot' });
  // a callback promised during the try-out is kept while everything else waits
  await q(`update campaign_leads set state='callback_wait', next_attempt_at='2026-12-14T07:22:12Z' where id=(select id from campaign_leads where campaign_id=$1 and state='done' limit 1)`, [pilot]);
  r = await claim('2026-12-14T07:22:15Z'); assert.equal(r.length, 1, 'only the promise'); assert.equal((await one('select attempts a from campaign_leads where id=$1', [r[0].campaign_lead_id])).a, 2);
  await q(`update calls set status='completed' where id=$1`, [r[0].call_id]); await q(`update campaign_leads set state='done' where id=$1`, [r[0].campaign_lead_id]);
  await q(`update campaigns set status='running',pause_reason=null,pilot_size=null where id=$1`, [pilot]); assert.equal((await claim('2026-12-14T07:22:20Z')).length, 8, 'the rest');
});

let sched = '';
test('new people per day; a scheduled campaign starts by itself; a finished person can be called for a new event', async () => {
  await reset(); const daily = await camp('daily', { perDay: 4 }); await people(daily, 9); assert.equal((await claim('2026-12-14T07:23:00Z')).length, 4); await q(`update calls set status='completed' where tenant_id=$1`, [T3]);
  assert.equal((await claim('2026-12-14T09:00:00Z')).length, 0); assert.equal((await claim('2026-12-15T07:00:00Z')).length, 4, 'next day');
  await reset(); sched = await camp('later', { status: 'scheduled', starts: '2026-12-15T08:00:00Z' }); await people(sched, 1); assert.equal((await claim('2026-12-15T07:59:00Z')).length, 0); r = await claim('2026-12-15T08:00:01Z'); assert.equal(r.length, 1, 'scheduled start');
  const add = async (re: boolean) => (await one('select app.add_campaign_lead($1,$2,$3,$4,1,$5,$6) r', [T3, sched, r[0].lead_id, '2026-12-15T09:00Z', '{"due":"2027-01-05"}', re])).r;
  assert.equal(await add(true), false, 'on the phone now: untouched'); await q(`update campaign_leads set state='done' where campaign_id=$1`, [sched]); assert.equal(await add(false), false); assert.equal(await add(true), true);
  assert.deepEqual(await one('select state,attempts from campaign_leads where campaign_id=$1', [sched]), { state: 'pending', attempts: 0 });
});

test('a long talk after a transfer is not a failure; inbound may ring twice from one number', async () => {
  await q(`update calls set status='transferring', answered_at=now() where id=$1`, [r[0].call_id]); assert.equal((await one(`select app.reap_stale_calls(now()+interval '40 minutes') n`)).n, 0);
  await one(`select app.reap_stale_calls(now()+interval '3 hours') n`); assert.deepEqual(await one('select status,outcome from calls where id=$1', [r[0].call_id]), { status: 'completed', outcome: 'transferred' });
  const [gv] = await q('select live_version_id v from agents where id=$1', [g3]);
  const inbound = () => q(`insert into calls(mission,tenant_id,direction,agent_id,agent_version_id,phone_number_id,telephony_account_id,customer_phone,status) values('main',$1,'inbound',$2,$3,$4,$5,'anonymous','in_progress')`, [T3, g3, gv.v, n3, acct3]);
  await inbound(); await inbound();
});

// ---- Plivo account rules

test('Plivo accounts: only Plivo, one row per account, defaults, one socket owns a call, series limits', async () => {
  await assert.rejects(q(`insert into telephony_accounts(provider,label,auth_id,secret_id) values('exotel','x','MA9',$1)`, [sec]), /check/, 'only Plivo');
  await assert.rejects(q(`insert into telephony_accounts(label,auth_id,secret_id) values('again','MA1',$1)`, [sec]), /unique/, 'one row per Plivo account');
  assert.deepEqual(await one(`insert into telephony_accounts(label,auth_id,secret_id) values('d','MA_default',$1) returning max_concurrent_calls m, refill_per_sec::float r, bucket_capacity::float b, amount_currency c`, [sec]), { m: 50, r: 1.8, b: 2, c: null }, '2 calls a second, 50 lines, currency not confirmed');
  // one socket owns a call: the second socket, on any instance, gets no row back (docs/06 section 5)
  const [w] = await q(`select id from calls where tenant_id=$1 limit 1`, [T3]); const takeSocket = async (s: string, wk: string) => (await q('update calls set stream_id=$1, worker_id=$2 where id=$3 and stream_id is null returning id', [s, wk, w.id])).length;
  assert.equal(await takeSocket('s-1', 'v1'), 1); assert.equal(await takeSocket('s-2', 'v2'), 0, 'second socket refused');
  await q(`update calls set provider_call_uuid='uuid-1', provider_request_id='req-1' where id=$1`, [w.id]); await assert.rejects(q(`update calls set provider_call_uuid='uuid-1' where id=$1`, [(await one('select id from calls where id<>$1 limit 1', [w.id])).id]), /unique/);
  // 140 numbers have their own limit inside the account
  await reset(); await q(`update telephony_accounts set series_max='{"140":3}' where id=$1`, [acct3]); const ser = await camp('series'); await people(ser, 9); assert.equal((await claim('2026-12-15T07:30:00Z')).length, 3, 'series limit'); await q(`update telephony_accounts set series_max='{}'`);
});

// ---- credits: plans, months, reservations (a fresh client with its own small plan)

let T4 = '', u4 = '', P20 = '', camp4 = '', rq = '', n4 = '', g4 = '', v4 = '', c1 = '', ph = 0;
const call = async (dir = 'outbound'): Promise<string> => (await one(`insert into calls(mission,tenant_id,direction,agent_id,agent_version_id,phone_number_id,telephony_account_id,customer_phone,status) values('visit',$1,$2,$3,$4,$5,$6,$7,'dialing') returning id`, [T4, dir, g4, v4, n4, acct3, '+9180000' + String(++ph).padStart(5, '0')])).id;
const reserve = async (c: string, s: number | null = null) => (await one('select app.reserve_call($1,$2) r', [c, s])).r;
const settle = async (c: string, s: number) => (await one('select app.settle_call($1,$2) r', [c, s])).r;
const bal = async (t: string) => { const s = await sub1(t); return [s.monthly_left, s.extra_left, s.reserved]; };
const endCall = (c: string, sec: number) => q(`update calls set status='completed', duration_sec=$2, answered_at=case when $2::int>0 then now() end, ended_at=now() where id=$1`, [c, sec]);
const use = async (kind: string, n: number, ref: string) => (await one('select app.consume_credits($1,$2,$3,$4) r', [T4, kind, n, ref])).r;

test('credits: the plan copies its limits and sets the first month', async () => {
  u4 = await u('c4'); T4 = await mk('dd1', u4); await q(`update campaigns set status='paused', pause_reason='user' where status in ('running','scheduled')`);
  P20 = await plan('tiny', { price: 100000, credits: 20, roll: 5, limits: { max_concurrent_calls: 10, max_call_seconds: 300, max_daily_calls: 100000, languages: ['te-IN'], features: ['campaigns'] } });
  await assign(T4, P20, { today: '2026-01-31' });
  assert.deepEqual(await one('select max_concurrent_calls m, languages l, max_users u from tenant_limits where tenant_id=$1', [T4]), { m: 10, l: ['te-IN'], u: 3 }, 'plan limits copied, others untouched');
  assert.deepEqual(await one(`select monthly_left m, extra_left e, cycle_end::text c from subscriptions where tenant_id=$1`, [T4]), { m: 20, e: 0, c: '2026-02-28' });
});

test('credits: the price of a call is ceil(seconds / 30), held first and settled once', async () => {
  n4 = await num(T4, '140', '2026-11-01', '+911407777777', acct3); [g4, v4] = await agent(T4);
  c1 = await call(); assert.equal(await reserve(c1), 300); assert.deepEqual(await bal(T4), [20, 0, 10], '300 s = 10 credits held'); await endCall(c1, 61); assert.deepEqual(await bal(T4), [20, 0, 4], 'after the call only what it can cost stays held');
  assert.equal((await one(`select count(*)::int c from job_queue where kind='calls.bill' and dedupe_key=$1`, [c1])).c, 1, 'billing job queued by the database itself');
  assert.equal(await settle(c1, 61), 3, '61 s = 3 pulses'); assert.equal(await settle(c1, 61), 0, 'settled once'); assert.deepEqual(await bal(T4), [17, 0, 0]);
  c1 = await call(); await reserve(c1); await q(`update calls set status='no_answer' where id=$1`, [c1]); assert.deepEqual(await bal(T4), [17, 0, 0], 'not answered = free, nothing stays held');
  c1 = await call(); await reserve(c1); await q(`update calls set created_at=now()-interval '10 minutes' where id=$1`, [c1]); await q('select app.reap_stale_calls()'); assert.deepEqual(await bal(T4), [17, 0, 0], 'a crashed call gives its credits back');
  for (const [s, n] of [[0, 0], [1, 1], [30, 1], [31, 2], [60, 2]] as const) { const k = await call(); await reserve(k); await endCall(k, s); if (s) assert.equal(await settle(k, s), n, s + ' s'); }
  assert.deepEqual(await bal(T4), [11, 0, 0]);
});

test('credits: ten calls at the same moment never hold more than there is', async () => {
  await q(`select app.grant_credits($1,'topup',2,0,'two')`, [T4]); const ten: string[] = []; for (let i = 0; i < 10; i++) ten.push(await call()); const secs: unknown[] = []; for (const k of ten) secs.push(await reserve(k));
  assert.deepEqual(secs, [300, 90, null, null, null, null, null, null, null, null], 'the second call gets what is left, the others none'); assert.deepEqual(await bal(T4), [11, 2, 13]);
  assert.equal(await reserve(ten[1]!, 1800), 90, 'a transfer cannot be extended without credits');
  await endCall(ten[0]!, 300); await settle(ten[0]!, 300); await endCall(ten[1]!, 92); assert.equal(await settle(ten[1]!, 92), 4, '2 s over the limit = one more pulse'); assert.deepEqual(await bal(T4), [0, -1, 0], 'monthly first, then extra, small overrun = debt');
  for (const k of ten.slice(2)) await q(`update calls set status='canceled' where id=$1`, [k]);
  assert.deepEqual(await q(`select bucket,sum(credits)::int c from credit_ledger where tenant_id=$1 group by 1 order by 1`, [T4]), [{ bucket: 'extra', c: -1 }, { bucket: 'monthly', c: 0 }], 'balances = sum of the ledger');
});

test('credits at zero: outbound refuses, inbound is answered up to the grace, then hears the message', async () => {
  c1 = await call(); assert.equal(await reserve(c1), null); let inb = await call('inbound'); assert.equal(await reserve(inb), 300, 'grace'); await q(`update calls set status='canceled' where id in ($1,$2)`, [c1, inb]);
  await q(`update subscriptions set inbound_zero_mode='message' where tenant_id=$1`, [T4]); inb = await call('inbound'); assert.equal(await reserve(inb), null, 'message mode'); await settle(inb, 0); await endCall(inb, 6);
  assert.equal((await one('select credits_used c from calls where id=$1', [inb])).c, 0, 'the busy message is free for the client'); assert.equal((await one(`select count(*)::int c from job_queue where kind='calls.bill' and dedupe_key=$1`, [inb])).c, 1, 'but its real cost is still fetched');
  const l4 = (await one(`insert into leads(tenant_id,phone_e164) values($1,'+919111111111') returning id`, [T4])).id;
  assert.equal((await one('select app.dial_block_reason($1,$2,$3,$4,$5) r', [T4, l4, n4, 'promotional', '2026-12-15T07:00Z'])).r, 'no_credits');
  camp4 = (await one(`insert into campaigns(mission,tenant_id,name,agent_id,phone_number_id,status,max_concurrent) values('visit',$1,'c',$2,$3,'running',10) returning id`, [T4, g4, n4])).id;
  for (let i = 0; i < 10; i++) { const l = (await one(`insert into leads(tenant_id,phone_e164) values($1,$2) returning id`, [T4, '+91922222222' + i])).id; await q(`insert into campaign_leads(tenant_id,campaign_id,lead_id,next_attempt_at) values($1,$2,$3,'2026-12-01')`, [T4, camp4, l]); }
  assert.equal((await claim('2026-12-15T07:40:00Z')).length, 0); assert.deepEqual(await one('select status,pause_reason from campaigns where id=$1', [camp4]), { status: 'paused', pause_reason: 'credits' });
  assert.equal((await one('select app.resume_credit_paused($1) n', [T4])).n, 0, 'no credits, no restart');
});

test('the client asks, the owner grants with one click, campaigns go on', async () => {
  const ask = (uid: string, t: string) => as(uid, (x) => x(`insert into credit_requests(tenant_id,requested_by,credits,note) values('${t}','${uid}',14,'more please')`));
  await ask(u4, T4); await assert.rejects(ask(u4, T4), /unique/, 'one open request'); await assert.rejects(ask(u4, T1), /row-level security/);
  await assert.rejects(as(u4, (x) => x(`update credit_requests set status='approved'`)), /permission denied/, 'nobody approves their own request'); await assert.rejects(as(u4, (x) => x(`insert into credit_requests(tenant_id,requested_by,credits,status,granted_credits) values('${T4}','${u4}',14,'approved',14)`)), /permission denied/);
  rq = (await one(`select id from credit_requests where tenant_id=$1`, [T4])).id; const approve = async () => (await one(`select app.approve_credit_request($1,14,42000,$2,'INV-7','UTR123',true,'Done') r`, [rq, owner])).r;
  assert.equal(await approve(), true); assert.equal(await approve(), false, 'two clicks grant once'); assert.deepEqual(await bal(T4), [0, 13, 0], '14 minus the debt of 1');
  assert.deepEqual(await one(`select amount_paise a, invoice_no i, payment_ref p, paid_at is not null paid from revenue_ledger where tenant_id=$1 and ref=$2`, [T4, 'request:' + rq]), { a: 42000, i: 'INV-7', p: 'UTR123', paid: true });
  assert.equal((await one('select app.resume_credit_paused($1) n', [T4])).n, 1);
  r = await claim('2026-12-15T07:41:00Z'); assert.deepEqual(r.map((x) => x.max_seconds), [300, 90], '13 credits: one full call and one short call, the other eight wait'); assert.equal((await one('select status from campaigns where id=$1', [camp4])).status, 'running', 'waiting for live calls is not a pause');
  assert.equal((await sub1(T4)).reserved, 13); for (const x of r) { await endCall(x.call_id, 30); await settle(x.call_id, 30); } assert.deepEqual(await bal(T4), [0, 11, 0]);
  assert.ok((await claim('2026-12-15T07:42:00Z')).length > 0, 'and they follow when credits are free again'); await q(`update calls set status='no_answer' where tenant_id=$1 and status='dialing'`, [T4]); await q(`update campaigns set status='paused',pause_reason='user' where id=$1`, [camp4]);
});

test('things that are not calls cost credits all or nothing, once', async () => {
  assert.equal(await use('ocr', 2, 'ocr:b:1'), true); assert.equal(await use('ocr', 2, 'ocr:b:1'), true, 'the job ran twice'); assert.deepEqual(await bal(T4), [0, 9, 0]); assert.equal(await use('whatsapp', 50, 'message:1'), false); assert.deepEqual(await bal(T4), [0, 9, 0], 'nothing written');
});

test('months: unpaid stops the renewal, paid renews, 31 January does not drift, monthly credits expire, extra stay', async () => {
  const roll = async (at: string) => (await q('select * from app.roll_cycles($1)', [at])).filter((x) => x.tenant_id === T4).map((x) => x.result);
  assert.deepEqual(await roll('2026-02-27T12:00Z'), [], 'not yet'); assert.deepEqual(await roll('2026-02-28T12:00Z'), ['past_due']); assert.deepEqual(await roll('2026-02-28T13:00Z'), [], 'told once'); assert.deepEqual(await bal(T4), [0, 9, 0], 'extra credits still work');
  await q(`update revenue_ledger set paid_at=now() where tenant_id=$1 and paid_at is null`, [T4]); assert.deepEqual(await roll('2026-03-03T12:00Z'), ['active']); let s4 = await sub1(T4); assert.deepEqual([s4.monthly_left, s4.extra_left, s4.status], [20, 9, 'active'], 'starts on the day of payment');
  await q(`update subscriptions set anchor_date='2026-01-31', cycle_no=1, cycle_start='2026-02-28', cycle_end='2026-03-31' where tenant_id=$1`, [T4]); await q(`update revenue_ledger set paid_at=now() where paid_at is null`);
  await use('call', 8, 'x1'); assert.deepEqual(await roll('2026-03-30T19:00Z'), ['active'], 'midnight in India, not in London'); assert.deepEqual(await one(`select cycle_start::text a, cycle_end::text b, monthly_left m, extra_left e from subscriptions where tenant_id=$1`, [T4]), { a: '2026-03-31', b: '2026-04-30', m: 25, e: 9 }, '12 left, 5 may stay, 20 new');
  await q(`update revenue_ledger set paid_at=now() where paid_at is null`); await assign(T4, PBIG, { when: 'next_cycle' }); assert.deepEqual(await roll('2026-07-10T12:00Z'), ['active'], 'after an outage'); s4 = await sub1(T4); assert.deepEqual([s4.plan_name, s4.cycle_no, s4.monthly_left], ['big', 5, 1000005], 'one month only, new plan');
  await use('call', 30, 'x2'); assert.equal(await assign(T4, P20, { over: { monthly_credits: 50, limits: { max_users: 7 } }, today: '2026-07-12' }), 'started'); assert.deepEqual(await bal(T4), [50, 9 + 999975, 0], 'free plan counts as paid: unused credits are kept as extra'); assert.equal((await one('select max_users u from tenant_limits where tenant_id=$1', [T4])).u, 7, 'exception for this client');
  await assign(T4, P20, { today: '2026-07-12' }); assert.deepEqual(await one(`select count(*) filter (where canceled_at is not null)::int c, count(*) filter (where canceled_at is null)::int o from revenue_ledger where tenant_id=$1 and on_date='2026-07-12'`, [T4]), { c: 1, o: 1 }, 'a wrong plan corrected the same day leaves one invoice');
  await assert.rejects(q(`update revenue_ledger set amount_paise=1 where tenant_id=$1`, [T4]), /append-only/); await assert.rejects(q('delete from revenue_ledger'), /append-only/); await assert.rejects(one('select app.assign_plan($1,$2)', [T4, T4]), /plan not available/);
  assert.equal((await one(`select count(*)::int c from (select l.tenant_id from credit_ledger l join subscriptions s using(tenant_id) group by 1,s.monthly_left,s.extra_left having sum(l.credits)<>s.monthly_left+s.extra_left) x`)).c, 0, 'every client: balance = ledger');
  assert.equal((await one(`select count(*)::int c from subscriptions s where s.reserved<>(select coalesce(sum(reserved_credits),0) from calls c where c.tenant_id=s.tenant_id)`)).c, 0, 'every client: held = held by its calls');
});

// ---- real cost: exact, once, and for the owner's eyes only

const cost = async (e: unknown[]) => (await one('select app.record_costs($1) n', [JSON.stringify(e)])).n;
const ev = (k: string, o: any) => ({ idempotency_key: k, tenant_id: T4, call_id: c1, provider: 'openrouter', service: 'llm', purpose: 'voice_turn', source: 'provider_reported', occurred_at: '2026-12-15T07:00:00Z', ...o });

test('real cost: every provider event counts once, at the rate of its day', async () => {
  await q(`insert into fx_rates(day,usd_inr) values('2026-12-10',90)`);
  assert.equal(await cost([ev('openrouter:g1', { usd_micros: 1234, tokens_in: 3500, tokens_cached: 3000, tokens_out: 40, model: 'm' }), ev('plivo:u1', { provider: 'plivo', service: 'telephony', purpose: 'call', cost_paise: 38, quantity: 61, raw_amount: '0.3800' }), ev('plivo:u1', { provider: 'plivo', service: 'telephony', purpose: 'call', cost_paise: 38 })]), 2, 'a double in one batch counts once');
  assert.equal(await cost([ev('openrouter:g1', { usd_micros: 1234 }), ev('plivo:u1', { provider: 'plivo', service: 'telephony', purpose: 'call', cost_paise: 38 })]), 0, 'a repeated event adds nothing');
  assert.deepEqual(await one(`select cost_paise::float c, usd_micros u, usd_inr_rate::float r from provider_cost_events where idempotency_key='openrouter:g1'`), { c: 11.106, u: 1234, r: 90 }, 'dollars kept, rupees at the rate of that day');
  await q(`insert into fx_rates(day,usd_inr) values('2026-12-15',100)`); assert.equal((await one(`select cost_paise::float c from provider_cost_events where idempotency_key='openrouter:g1'`)).c, 11.106, 'a new rate never changes an old row');
  assert.equal(await cost([ev('openrouter:g2', { usd_micros: 900, source: 'estimated', purpose: 'voice_speculative_wasted' })]), 1); assert.equal(await cost([ev('openrouter:g2', { usd_micros: 500, purpose: 'voice_speculative_wasted' })]), 1, 'the real figure replaces the estimate');
  assert.equal(await cost([ev('openrouter:g2', { usd_micros: 900, source: 'estimated' })]), 0); assert.equal((await one(`select usd_micros u from provider_cost_events where idempotency_key='openrouter:g2'`)).u, 500, 'never the other way round');
  await assert.rejects(cost([ev('bad', {})]), /null value|check/, 'a cost without an amount is refused');
});

test('profit and loss: per client, hosting shared by connected minutes, our own tests on nobody', async () => {
  await cost([ev('spike:1', { tenant_id: null, usd_micros: 1000000 })]); // our own test
  await q(`insert into monthly_infra_costs(month,vendor,amount_paise) values('2026-12-01','render',310000)`); await q(`insert into revenue_ledger(tenant_id,kind,amount_paise,ref,on_date) values($1,'subscription',999900,'p',date '2026-12-15')`, [T4]);
  await q(`update calls set duration_sec=null`); await q(`update calls set duration_sec=300, ended_at='2026-12-15T07:00Z' where id in (select id from calls where tenant_id=$1 limit 1)`, [T4]); await q(`update calls set duration_sec=100, ended_at='2026-12-15T07:00Z' where id in (select id from calls where tenant_id=$1 limit 1)`, [T3]);
  const pnl = await q(`select * from app.pnl('2026-12-15','2026-12-16')`); const me = pnl.find((x) => x.tenant_id === T4), ours = pnl.find((x) => x.tenant_id === null);
  assert.equal(Number(me.subscription_paise), 999900); assert.equal(Number(me.unpaid_paise), 999900); assert.equal(Number(me.provider_paise), 38 + 11.106 + 5, 'plivo + two model calls'); assert.equal(Number(me.infra_paise), 7500, 'one day of hosting (Rs 100), 3 of 4 connected minutes'); assert.equal(Number(ours.provider_paise), 10000, 'our own test is not put on a client');
  assert.equal(pnl.reduce((s, x) => s + Number(x.infra_paise), 0), 10000, 'hosting adds up');
});
