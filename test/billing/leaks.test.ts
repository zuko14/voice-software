import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { findLeaks } from '../../src/billing/leaks.ts';
import { Leak } from '../../src/contracts/billing.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

const NOW = new Date('2026-12-15T12:00:00Z');
const RANGE = { from: '2026-12-01', to: '2026-12-31' };

async function withHosting(db: Awaited<ReturnType<typeof makeDb>>) {
  await db.query(`insert into monthly_infra_costs(month, vendor, label, amount_paise) values('2026-12-01', 'render', 'app', 10000)`);
}

test('speculation_wasted: below 200 turns or <= 15% does not fire; > 15% over >= 200 turns fires', async () => {
  const db = await makeDb();
  await withHosting(db);
  const t = await seedTenant(db);

  // 199 turns, 50% wasted -> below 200 turns
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, agent_id, provider, service, purpose, cost_paise, source, occurred_at)
     select 'sp1:' || g, $1, $2, 'openrouter', 'llm', case when g <= 100 then 'voice_speculative_wasted' else 'voice_turn' end, 100, 'provider_reported', '2026-12-10T10:00:00Z'
     from generate_series(1, 199) as g`,
    [t.tenantId, t.agentId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'speculation_wasted'), false);

  // 200 turns, exactly 15% wasted (30/200) -> NOT > 15%
  await db.query(`delete from provider_cost_events`);
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, agent_id, provider, service, purpose, cost_paise, source, occurred_at)
     select 'sp2:' || g, $1, $2, 'openrouter', 'llm', case when g <= 30 then 'voice_speculative_wasted' else 'voice_turn' end, 100, 'provider_reported', '2026-12-10T10:00:00Z'
     from generate_series(1, 200) as g`,
    [t.tenantId, t.agentId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'speculation_wasted'), false);

  // Flip 1 more to wasted -> 31/200 = 15.5% -> fires!
  await db.query(`update provider_cost_events set purpose = 'voice_speculative_wasted' where idempotency_key = 'sp2:31'`);
  const leaks = (await findLeaks(db, RANGE, NOW)).map((l) => Leak.parse(l));
  const hit = leaks.find((l) => l.key === 'speculation_wasted');
  assert.ok(hit);
  assert.equal(hit.severity, 'watch');
  assert.equal(hit.lost_paise, 3100);
});

test('silent_calls: 4 calls or 45s do not fire; 5 answered calls > 45s without customer speech fire', async () => {
  const db = await makeDb();
  await withHosting(db);
  const t = await seedTenant(db);

  // 4 calls of 46s + 1 call of 45s (at limit) -> does not fire
  for (let i = 0; i < 5; i++) {
    await db.query(
      `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at)
       values($1, 'outbound', $2, $3, $4, $5, 'm1', $6, 'completed', $7, '2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z')`,
      [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+91910000000${i}`, i < 4 ? 46 : 45],
    );
  }
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'silent_calls'), false);

  // 5th call > 45s -> fires!
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at)
     values($1, 'outbound', $2, $3, $4, $5, 'm1', '+919100000009', 'completed', 46, '2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z')`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  const hit = (await findLeaks(db, RANGE, NOW)).find((l) => l.key === 'silent_calls');
  assert.ok(hit);
  assert.equal(hit.severity, 'act');
  assert.equal(hit.calls.length, 5);
});

test('long_calls: <= 5% at time limit does not fire; > 5% fires', async () => {
  const db = await makeDb();
  await withHosting(db);
  const t = await seedTenant(db);

  // 20 calls, 1 at max_seconds (5.0%) -> NOT > 5%
  for (let i = 0; i < 20; i++) {
    await db.query(
      `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, max_seconds, duration_sec, answered_at, ended_at)
       values($1, 'outbound', $2, $3, $4, $5, 'm1', $6, 'completed', 300, $7, '2026-12-10T10:00:00Z', '2026-12-10T10:05:00Z')`,
      [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+9192000000${String(i).padStart(2, '0')}`, i === 0 ? 300 : 60],
    );
  }
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'long_calls'), false);

  // Add one more at max_seconds -> 2/21 = 9.5% -> fires!
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, max_seconds, duration_sec, answered_at, ended_at)
     values($1, 'outbound', $2, $3, $4, $5, 'm1', '+919200000099', 'completed', 300, 300, '2026-12-10T10:00:00Z', '2026-12-10T10:05:00Z')`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  const hit = (await findLeaks(db, RANGE, NOW)).find((l) => l.key === 'long_calls');
  assert.ok(hit);
  assert.equal(hit.severity, 'watch');
  assert.equal(hit.calls.length, 2);
});

test('ocr_failures: >10% refunded pages OR >30% arbiter rows triggers; at boundary does not', async () => {
  const db = await makeDb();
  await withHosting(db);
  const t1 = await seedTenant(db);
  const today = new Date().toISOString().slice(0, 10);
  const ocrRange = { from: '2026-01-01', to: today > '2026-12-31' ? today : '2026-12-31' };
  await db.query(`insert into monthly_infra_costs(month, vendor, label, amount_paise) values($1, 'render', 'app', 10000) on conflict do nothing`, [`${today.slice(0, 7)}-01`]);

  // 10 pages charged, 1 refunded (10%) -> does not fire
  for (let i = 0; i < 10; i++) {
    await db.query(`select app.consume_credits($1, 'ocr', 1, $2, true)`, [t1.tenantId, `img-${i}.jpg`]);
  }
  await db.query(`select app.grant_credits($1, 'refund', 1, 0, 'refund:ocr:img-0.jpg')`, [t1.tenantId]);
  assert.equal((await findLeaks(db, ocrRange, NOW)).some((l) => l.key === 'ocr_failures'), false);

  // 2nd refund -> 2/10 = 20% > 10% -> fires!
  await db.query(`select app.grant_credits($1, 'refund', 1, 0, 'refund:ocr:img-1.jpg')`, [t1.tenantId]);
  assert.equal((await findLeaks(db, ocrRange, NOW)).some((l) => l.key === 'ocr_failures'), true);

  // Fresh tenant for arbiter > 30%
  const t2 = await seedTenant(db);
  const batchId = randomUUID();
  await db.query(`insert into lead_batches(id, tenant_id, source) values($1, $2, 'photo')`, [batchId, t2.tenantId]);
  for (let i = 0; i < 10; i++) {
    await db.query(
      `insert into ocr_extractions(tenant_id, batch_id, image_path, row_index, confidence, status, created_at)
       values($1, $2, 'img.jpg', $3, 0.9, 'needs_review', '2026-12-10T10:00:00Z')`,
      [t2.tenantId, batchId, i],
    );
  }
  for (let i = 0; i < 3; i++) {
    await db.query(
      `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
       values($1, $2, 'openrouter', 'llm', 'ocr_arbiter', 10, 'provider_reported', '2026-12-10T10:00:00Z')`,
      [`arb:${i}`, t2.tenantId],
    );
  }
  assert.equal((await findLeaks(db, { ...RANGE, tenant_id: t2.tenantId }, NOW)).some((l) => l.key === 'ocr_failures'), false); // 3/10 = 30%
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('arb:3', $1, 'openrouter', 'llm', 'ocr_arbiter', 10, 'provider_reported', '2026-12-10T10:00:00Z')`,
    [t2.tenantId],
  );
  assert.equal((await findLeaks(db, { ...RANGE, tenant_id: t2.tenantId }, NOW)).some((l) => l.key === 'ocr_failures'), true); // 4/10 = 40%
});

test('negative_margin and below_target_margin: boundaries at ₹500 cost, profit < 0, and target margin %', async () => {
  const db = await makeDb();
  await withHosting(db);
  const tag = randomUUID().slice(0, 8);
  const tenantId = (await db.query<{ id: string }>(`insert into tenants(name, slug, status) values('Margin Test', $1, 'active') returning id`, [`mt-${tag}`]))[0]!.id;
  const growthId = (await db.query<{ id: string }>(`select id from plans where key = 'growth'`)).at(0)!.id;
  // Assign plan on 2026-10-01 so initial subscription revenue is outside the 30-day window ending 2026-12-15.
  await db.query(`select app.assign_plan($1, $2, '{}'::jsonb, 'now', '2026-10-01'::date)`, [tenantId, growthId]);

  // negative_margin: cost 49_999 (< ₹500) and 0 revenue -> does NOT trigger negative_margin
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('nm:1', $1, 'plivo', 'telephony', 'call', 49999, 'computed', '2026-12-10T10:00:00Z')`,
    [tenantId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'negative_margin'), false);

  // +1 paise -> 50_000 cost (>= ₹500), profit -50_000 -> triggers negative_margin
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('nm:2', $1, 'plivo', 'telephony', 'call', 1, 'computed', '2026-12-10T10:00:00Z')`,
    [tenantId],
  );
  const nm = (await findLeaks(db, RANGE, NOW)).find((l) => l.key === 'negative_margin');
  assert.ok(nm && nm.severity === 'act');

  // below_target_margin (Growth target = 50%): revenue 100_000, cost 50_000 (50% margin) -> does NOT trigger
  await db.query(
    `insert into revenue_ledger(tenant_id, kind, amount_paise, ref, on_date, paid_at)
     values($1, 'topup', 100000, 'btm-rev', '2026-12-10', '2026-12-10T10:00:00Z')`,
    [tenantId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'below_target_margin'), false);

  // +100 paise cost -> margin 49.9% < 50% -> triggers below_target_margin
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('nm:3', $1, 'plivo', 'telephony', 'call', 100, 'computed', '2026-12-10T10:00:00Z')`,
    [tenantId],
  );
  const btm = (await findLeaks(db, RANGE, NOW)).find((l) => l.key === 'below_target_margin');
  assert.ok(btm && btm.severity === 'watch');
});

test('estimates_old (48h boundary, missing price, and month without hosting) and cost_without_client (>5% and >₹500)', async () => {
  const db = await makeDb();
  const t = await seedTenant(db);
  await db.query(`insert into revenue_ledger(tenant_id, kind, amount_paise, ref, on_date) values($1, 'topup', 100, 'dec-fixture', '2026-12-01')`, [t.tenantId]); // seedTenant's revenue sits on the real today; this one is always inside RANGE

  // Month without hosting entered (Dec has revenue from seedTenant, no monthly_infra_costs row) -> leak with month name 'December'
  const noHostLeaks = await findLeaks(db, RANGE, NOW);
  assert.ok(noHostLeaks.some((l) => l.key === 'estimates_old' && /December/i.test(l.text)));
  const noHostFiltered = await findLeaks(db, { ...RANGE, tenant_id: t.tenantId }, NOW);
  assert.ok(noHostFiltered.some((l) => l.key === 'estimates_old' && /December/i.test(l.text)));

  // Enter hosting -> missing-hosting leak disappears
  await withHosting(db);
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'estimates_old'), false);

  // 47h old estimate -> does NOT fire
  const h47 = new Date(NOW.getTime() - 47 * 3_600_000).toISOString();
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('est:47', $1, 'plivo', 'telephony', 'call', 100, 'estimated', $2)`,
    [t.tenantId, h47],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'estimates_old'), false);

  // 49h old estimate -> fires
  const h49 = new Date(NOW.getTime() - 49 * 3_600_000).toISOString();
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at)
     values('est:49', $1, 'plivo', 'telephony', 'call', 100, 'estimated', $2)`,
    [t.tenantId, h49],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'estimates_old'), true);

  // Missing price even if recent -> fires
  await db.query(`delete from provider_cost_events`);
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, raw_amount, occurred_at)
     values('est:noprice', $1, 'meta', 'message', 'message', 0, 'estimated', 'no price for meta / marketing', $2)`,
    [t.tenantId, NOW.toISOString()],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'estimates_old'), true);

  // cost_without_client: unowned <= 50_000 -> no; unowned 51_000 / total 1_020_000 (exact 5%) -> no; total 1_000_000 (5.1%) -> yes
  await db.query(`delete from provider_cost_events`);
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at) values
     ('own:1', null, 'openrouter', 'llm', 'replay', 51000, 'provider_reported', '2026-12-10T10:00:00Z'),
     ('cli:1', $1, 'plivo', 'telephony', 'call', 969000, 'computed', '2026-12-10T10:00:00Z')`,
    [t.tenantId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'cost_without_client'), false);
  await db.query(`update provider_cost_events set cost_paise = 949000 where idempotency_key = 'cli:1'`);
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'cost_without_client'), true);
});

test('provider_jump: <= 30% increase per connected minute does not fire; > 30% fires', async () => {
  const db = await makeDb();
  await withHosting(db);
  const t = await seedTenant(db);

  // Prev 7d (Dec 2..8): 10 min connected, 1000 paise sarvam = 100 paise/min
  // Cur 7d (Dec 9..15): 10 min connected, 1300 paise sarvam = 130 paise/min (+30%)
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at) values
     ($1, 'outbound', $2, $3, $4, $5, 'm1', '+919300000001', 'completed', 600, '2026-12-05T10:00:00Z', '2026-12-05T10:10:00Z'),
     ($1, 'outbound', $2, $3, $4, $5, 'm1', '+919300000002', 'completed', 600, '2026-12-12T10:00:00Z', '2026-12-12T10:10:00Z')`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, cost_paise, source, occurred_at) values
     ('pj:prev', $1, 'sarvam', 'stt', 'stt_live', 1000, 'computed', '2026-12-05T10:10:00Z'),
     ('pj:cur',  $1, 'sarvam', 'stt', 'stt_live', 1300, 'computed', '2026-12-12T10:10:00Z')`,
    [t.tenantId],
  );
  assert.equal((await findLeaks(db, RANGE, NOW)).some((l) => l.key === 'provider_jump'), false);

  await db.query(`update provider_cost_events set cost_paise = 1310 where idempotency_key = 'pj:cur'`);
  const hit = (await findLeaks(db, RANGE, NOW)).find((l) => l.key === 'provider_jump');
  assert.ok(hit && hit.severity === 'act');
  assert.match(hit.text, /sarvam/i);

  // Filtered by tenant_id works across all queries without parameter-count mismatches
  const filtered = await findLeaks(db, { ...RANGE, tenant_id: t.tenantId }, NOW);
  assert.ok(filtered.some((l) => l.key === 'provider_jump'));
});
