import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { NumberHealth } from '../../src/contracts/api.ts';
import type { Db } from '../../src/db/client.ts';
import { adviceFor, healthOf, runNumberHealthJob } from '../../src/dialer/number-health.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

test('healthOf covers every row of 05 §6.7 including too_few_calls, boundaries, and precedence', () => {
  // Too few calls (< 100 dials in 7 days), even if rates look bad
  assert.equal(
    healthOf({ dials: 99, answered: 5, dnc: 4, short: 5, conversations: 5 }, { dials: 100, answered: 50 }),
    'too_few_calls',
  );
  assert.equal(
    healthOf({ dials: 0, answered: 0, dnc: 0, short: 0, conversations: 0 }, { dials: 0, answered: 0 }),
    'too_few_calls',
  );

  // Good when >= 100 dials, stable answer rate, <= 5% DNC, <= 40% short
  assert.equal(
    healthOf({ dials: 100, answered: 40, dnc: 2, short: 10, conversations: 40 }, { dials: 100, answered: 40 }),
    'good',
  );
  // Boundary: exact 5% DNC (5 of 100) and exact 40% short (20 of 50) and <15% drop (35% vs 40% = 12.5% drop) -> good
  assert.equal(
    healthOf({ dials: 100, answered: 35, dnc: 5, short: 14, conversations: 100 }, { dials: 100, answered: 40 }),
    'good',
  );

  // Watch: answer rate fell by 15–35% against previous 7 days (40% -> 34% = 15% drop; 40% -> 26% = 35% drop)
  assert.equal(
    healthOf({ dials: 100, answered: 34, dnc: 0, short: 0, conversations: 34 }, { dials: 100, answered: 40 }),
    'watch',
  );
  assert.equal(
    healthOf({ dials: 100, answered: 26, dnc: 0, short: 0, conversations: 26 }, { dials: 100, answered: 40 }),
    'watch',
  );

  // Watch: > 40% of answered calls last under 5 s (21 of 50 = 42%)
  assert.equal(
    healthOf({ dials: 100, answered: 50, dnc: 0, short: 21, conversations: 50 }, { dials: 100, answered: 50 }),
    'watch',
  );
  // Boundary: 20 of 50 = 40% is NOT > 40% -> good
  assert.equal(
    healthOf({ dials: 100, answered: 50, dnc: 0, short: 20, conversations: 50 }, { dials: 100, answered: 50 }),
    'good',
  );

  // Tired: answer rate fell by > 35% against previous 7 days (40% -> 25% = 37.5% drop)
  assert.equal(
    healthOf({ dials: 100, answered: 25, dnc: 0, short: 0, conversations: 25 }, { dials: 100, answered: 40 }),
    'tired',
  );

  // Tired: > 5% of conversations end in DNC (6 of 100 = 6%), even when answer rate did not drop
  assert.equal(
    healthOf({ dials: 100, answered: 40, dnc: 6, short: 0, conversations: 100 }, { dials: 100, answered: 40 }),
    'tired',
  );

  // Precedence: tired beats watch (both >40% short and >5% DNC -> tired)
  assert.equal(
    healthOf({ dials: 100, answered: 50, dnc: 3, short: 30, conversations: 50 }, { dials: 100, answered: 50 }),
    'tired',
  );

  // Previous window with 0 answered or 0 dials never divides by zero or falsely flags a drop
  assert.equal(
    healthOf({ dials: 100, answered: 40, dnc: 0, short: 0, conversations: 40 }, { dials: 0, answered: 0 }),
    'good',
  );
  assert.equal(
    healthOf({ dials: 100, answered: 40, dnc: 0, short: 0, conversations: 40 }, { dials: 100, answered: 0 }),
    'good',
  );

  // Plain-English advice strings exist for non-good states and are empty for good
  assert.ok(adviceFor('tired').length > 0);
  assert.ok(adviceFor('watch').length > 0);
  assert.ok(adviceFor('too_few_calls').length > 0);
  assert.equal(adviceFor('good'), '');
});

async function seedCallsForNumber(opts: {
  tenantId: string;
  accountId: string;
  numberId: string;
  agentId: string;
  agentVersionId: string;
  startAt: Date;
  count: number;
  answeredCount: number;
  conversationCount: number;
  dncCount: number;
  shortCount: number;
}) {
  const rows = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5,
            'invite_visit',
            '+9196' || lpad((floor(random() * 90000000) + 10000000)::int::text, 8, '0'),
            case when g <= $6 then 'completed' else 'no_answer' end,
            case when g <= $6 then 'human' else 'unknown' end,
            case when g <= $6 then $7::timestamptz + (g * interval '1 minute') else null::timestamptz end,
            case when g <= $8 then 'dnc' when g <= $6 then 'info_given' else 'no_response' end,
            case when g <= $9 then 3 when g <= $6 then 45 else 0 end,
            $7::timestamptz + (g * interval '1 minute')
     from generate_series(1, $10) as g
     returning id`,
    [
      opts.tenantId,
      opts.agentId,
      opts.agentVersionId,
      opts.numberId,
      opts.accountId,
      opts.answeredCount,
      opts.startAt.toISOString(),
      opts.dncCount,
      opts.shortCount,
      opts.count,
    ],
  );

  const convIds = rows.slice(0, opts.conversationCount).map((r) => r.id);
  if (convIds.length > 0) {
    await db.query(
      `insert into call_turns (tenant_id, call_id, seq, role, text, started_ms)
       select $1, cid, 1, 'customer', 'Hello', 1000
       from unnest($2::uuid[]) as cid`,
      [opts.tenantId, convIds],
    );
  }
}

test('job numbers.health updates phone_numbers.health, alerts admin & owner once when turning tired, never changes caller ID, and serves GET /api/v1/numbers/health', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const [viewer] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`vw-nh-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(`insert into memberships (tenant_id, user_id, role) values ($1, $2, 'viewer')`, [s.tenantId, viewer!.id]);

  // Second number for same tenant (watch) and third number (too_few_calls)
  const [numWatch] = await db.query<{ id: string }>(
    `insert into phone_numbers (telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, carrier_dnd_scrub)
     values ($1, $2, '+911409990002', '140', 'promotional', '2026-11-01', true) returning id`,
    [s.accountId, s.tenantId],
  );
  const [numFew] = await db.query<{ id: string }>(
    `insert into phone_numbers (telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, carrier_dnd_scrub)
     values ($1, $2, '+911409990003', '140', 'promotional', '2026-11-01', true) returning id`,
    [s.accountId, s.tenantId],
  );

  // Campaign referencing s.numberId (must NEVER be changed by numbers.health)
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, agent_version_id, phone_number_id, status)
     values ($1, 'Keep CLI', 'invite_visit', 'promotional', $2, $3, $4, 'running') returning id`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId],
  );

  const now = new Date('2026-12-15T20:35:00Z');
  const prevStart = new Date('2026-12-04T05:00:00Z'); // inside [-14d, -7d) on both Dec 15 and Dec 16
  const currStart = new Date('2026-12-10T05:00:00Z'); // inside [-7d, now]

  // Number 1 (s.numberId): prev 100 dials, 50 answered (50%); curr 100 dials, 25 answered (25% -> 50% drop -> tired)
  await seedCallsForNumber({
    tenantId: s.tenantId,
    accountId: s.accountId,
    numberId: s.numberId,
    agentId: s.agentId,
    agentVersionId: s.agentVersionId,
    startAt: prevStart,
    count: 100,
    answeredCount: 50,
    conversationCount: 50,
    dncCount: 0,
    shortCount: 0,
  });
  await seedCallsForNumber({
    tenantId: s.tenantId,
    accountId: s.accountId,
    numberId: s.numberId,
    agentId: s.agentId,
    agentVersionId: s.agentVersionId,
    startAt: currStart,
    count: 100,
    answeredCount: 25,
    conversationCount: 25,
    dncCount: 0,
    shortCount: 0,
  });

  // Number 2 (numWatch): curr 100 dials, 40 answered, 20 short -> wait make 22 short (>40%) -> watch
  await seedCallsForNumber({
    tenantId: s.tenantId,
    accountId: s.accountId,
    numberId: numWatch!.id,
    agentId: s.agentId,
    agentVersionId: s.agentVersionId,
    startAt: currStart,
    count: 100,
    answeredCount: 40,
    conversationCount: 40,
    dncCount: 0,
    shortCount: 22,
  });

  // Number 3 (numFew): curr 20 dials -> too_few_calls
  await seedCallsForNumber({
    tenantId: s.tenantId,
    accountId: s.accountId,
    numberId: numFew!.id,
    agentId: s.agentId,
    agentVersionId: s.agentVersionId,
    startAt: currStart,
    count: 20,
    answeredCount: 10,
    conversationCount: 10,
    dncCount: 0,
    shortCount: 0,
  });

  const deps = fakeDeps({ db });
  deps.fake.clock.set(now);

  // Schedule tick enqueues numbers.health and worker handler runs it
  await scheduleTick(db, now);
  const queued = await db.query<{ kind: string; status: string }>(
    `select kind, status from job_queue where kind = 'numbers.health'`,
  );
  assert.equal(queued.length, 1);
  assert.ok(handlers['numbers.health'], 'numbers.health handler is registered');
  await handlers['numbers.health']!({}, { deps, tenantId: null, attempt: 1, signal: new AbortController().signal });

  const [pn1] = await db.query<{ status: string; health: { state: string; dials_7d: number } | null }>(
    `select status, health from phone_numbers where id = $1`,
    [s.numberId],
  );
  assert.equal(pn1?.status, 'active', 'number status must remain active');
  assert.equal(pn1?.health?.state, 'tired');
  assert.equal(pn1?.health?.dials_7d, 100);

  // Campaign phone_number_id was NEVER changed
  const [campRow] = await db.query<{ phone_number_id: string }>(`select phone_number_id from campaigns where id = $1`, [camp!.id]);
  assert.equal(campRow?.phone_number_id, s.numberId);

  // Client admin audit_log & owner alert sent once for turning tired
  const adminAlerts1 = await db.query<{ id: number }>(
    `select id from audit_log where tenant_id = $1 and action = 'number.tired' and target = $2`,
    [s.tenantId, `phone_numbers:${s.numberId}`],
  );
  assert.equal(adminAlerts1.length, 1);
  const ownerAlerts1 = deps.fake.realtime.filter(
    (m) => m.topic === 'platform:live' && m.event === 'alert' && JSON.stringify(m.payload).includes('tired'),
  );
  assert.equal(ownerAlerts1.length, 1);

  // Running job a second night while still tired must NOT re-alert
  deps.fake.clock.set(new Date(now.getTime() + 86_400_000));
  await runNumberHealthJob(deps);

  const adminAlerts2 = await db.query<{ id: number }>(
    `select id from audit_log where tenant_id = $1 and action = 'number.tired' and target = $2`,
    [s.tenantId, `phone_numbers:${s.numberId}`],
  );
  assert.equal(adminAlerts2.length, 1, 'must alert client admin once, not every night');
  const ownerAlerts2 = deps.fake.realtime.filter(
    (m) => m.topic === 'platform:live' && m.event === 'alert' && JSON.stringify(m.payload).includes('tired'),
  );
  assert.equal(ownerAlerts2.length, 1, 'must alert platform owner once, not every night');

  // HTTP route GET /api/v1/numbers/health: supervisor+ allowed, viewer forbidden
  const app = buildServer(deps, { checkReplies: true });
  const supRes = await app.inject({
    method: 'GET',
    url: '/api/v1/numbers/health',
    headers: { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(supRes.statusCode, 200, supRes.body);
  const parsed = NumberHealth.parse(supRes.json());
  assert.equal(parsed.items.length, 3);
  const byId = Object.fromEntries(parsed.items.map((x) => [x.number_id, x]));
  assert.equal(byId[s.numberId]?.state, 'tired');
  assert.equal(byId[s.numberId]?.answer_rate_7d, 0.25);
  assert.equal(byId[s.numberId]?.answer_rate_prev_7d, 0.5);
  assert.ok(byId[s.numberId]?.advice.length);
  assert.equal(byId[numWatch!.id]?.state, 'watch');
  assert.equal(byId[numWatch!.id]?.short_call_rate_7d, 0.55);
  assert.equal(byId[numFew!.id]?.state, 'too_few_calls');

  const vwRes = await app.inject({
    method: 'GET',
    url: '/api/v1/numbers/health',
    headers: { authorization: `Bearer ${deps.fake.signIn(viewer!.id)}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(vwRes.statusCode, 403);
});

test('GET /api/v1/numbers/health falls back to live stats under RLS before nightly job and excludes active calls from short_7d', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-15T12:00:00Z');
  const currStart = new Date('2026-12-14T10:00:00Z');

  // 55 completed human-answered calls (45 s) + 45 active in_progress human-answered calls (duration_sec null)
  await seedCallsForNumber({
    tenantId: s.tenantId,
    accountId: s.accountId,
    numberId: s.numberId,
    agentId: s.agentId,
    agentVersionId: s.agentVersionId,
    startAt: currStart,
    count: 55,
    answeredCount: 55,
    conversationCount: 55,
    dncCount: 0,
    shortCount: 0,
  });
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, duration_sec, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5,
            'invite_visit',
            '+9197' || lpad(g::text, 8, '0'),
            'in_progress', 'human', $6::timestamptz, null, $6::timestamptz
     from generate_series(1, 45) as g`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId, now.toISOString()],
  );

  const deps = fakeDeps({ db });
  deps.fake.clock.set(now);
  const app = buildServer(deps, { checkReplies: true });
  const res = await app.inject({
    method: 'GET',
    url: '/api/v1/numbers/health',
    headers: { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(res.statusCode, 200, res.body);
  const parsed = NumberHealth.parse(res.json());
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.dials_7d, 100);
  assert.equal(parsed.items[0]?.short_call_rate_7d, 0);
  assert.equal(parsed.items[0]?.state, 'good');
});
