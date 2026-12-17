import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { callCostDetail, pnl } from '../../src/billing/pnl.ts';
import { Pnl, CallCost } from '../../src/contracts/billing.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

const db = await makeDb();

async function seedClient(name: string, planKey: 'growth' | 'starter', planDate: string) {
  const tag = randomUUID().slice(0, 8);
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params))[0]!;
  const tenantId = (await one<{ id: string }>(
    `insert into tenants(name, slug, status, kyc_status) values($1, $2, 'active', 'verified') returning id`,
    [name, `pnl-${tag}`],
  )).id;
  const secretId = (await one<{ id: string }>(`insert into secrets(kind, ciphertext) values('plivo', 'x') returning id`)).id;
  const accountId = (await one<{ id: string }>(
    `insert into telephony_accounts(label, auth_id, secret_id) values($1, $2, $3) returning id`,
    [`acc-${tag}`, `MA${tag.toUpperCase()}`, secretId],
  )).id;
  const numberId = (await one<{ id: string }>(
    `insert into phone_numbers(telephony_account_id, tenant_id, e164, series, purpose) values($1, $2, $3, '140', 'promotional') returning id`,
    [accountId, tenantId, `+91140${String(Math.floor(1000000 + Math.random() * 8999999))}`],
  )).id;
  const agentId = (await one<{ id: string }>(`insert into agents(tenant_id, name) values($1, 'Ira') returning id`, [tenantId])).id;
  const agentVersionId = (await one<{ id: string }>(
    `insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash) values($1, $2, 1, 'published', '{}', 'h') returning id`,
    [tenantId, agentId],
  )).id;
  const planId = (await one<{ id: string }>(`select id from plans where key = $1`, [planKey])).id;
  await db.query(`select app.assign_plan($1, $2, '{}'::jsonb, 'now', $3::date)`, [tenantId, planId, planDate]);
  return { tenantId, accountId, numberId, agentId, agentVersionId };
}

test('hand-calculated fixture: two clients, our own tests, hosting, two FX rates, refund, unpaid & cancelled invoice, India 23:59 days', async () => {
  const t1 = await seedClient('Alpha Academy', 'growth', '2026-10-01');
  const t2 = await seedClient('Beta Clinic', 'starter', '2026-10-01');

  // Revenue in Dec 2026:
  // t1: 999_900 subscription (paid) + 150_000 topup (paid) - 50_000 refund (paid) + 999_900 cancelled (ignored) = 1_099_900
  await db.query(
    `insert into revenue_ledger(tenant_id, kind, amount_paise, ref, on_date, paid_at, canceled_at) values
     ($1, 'subscription', 999900, 'sub-1', '2026-12-01', '2026-12-01T10:00:00Z', null),
     ($1, 'topup',        150000, 'top-1', '2026-12-10', '2026-12-10T10:00:00Z', null),
     ($1, 'refund',       -50000, 'ref-1', '2026-12-12', '2026-12-12T10:00:00Z', null),
     ($1, 'subscription', 999900, 'sub-c', '2026-12-15', null, '2026-12-15T12:00:00Z')`,
    [t1.tenantId],
  );
  // t2: 299_900 subscription (unpaid)
  await db.query(
    `insert into revenue_ledger(tenant_id, kind, amount_paise, ref, on_date, paid_at, canceled_at) values
     ($1, 'subscription', 299900, 'sub-2', '2026-12-05', null, null)`,
    [t2.tenantId],
  );
  // Outside Dec 2026 (Nov 30 and Jan 1): must not count
  await db.query(
    `insert into revenue_ledger(tenant_id, kind, amount_paise, ref, on_date, paid_at) values
     ($1, 'topup', 100000, 'nov-top', '2026-11-30', '2026-11-30T10:00:00Z'),
     ($1, 'topup', 100000, 'jan-top', '2027-01-01', '2027-01-01T10:00:00Z')`,
    [t1.tenantId],
  );

  // FX rates: 90 INR/USD from Dec 1, 95 INR/USD from Dec 20
  await db.query(`insert into fx_rates(day, usd_inr, source) values('2026-12-01', 90, 'test') on conflict (day) do update set usd_inr = 90`);
  await db.query(`insert into fx_rates(day, usd_inr, source) values('2026-12-20', 95, 'test') on conflict (day) do update set usd_inr = 95`);

  // Hosting for December 2026: 620_000 + 310_000 = 930_000 paise
  await db.query(
    `insert into monthly_infra_costs(month, vendor, label, amount_paise) values
     ('2026-12-01', 'render', 'voice+web', 620000),
     ('2026-12-01', 'supabase', 'db', 310000)`,
  );

  // Connected calls: t1 = 180s (2 calls), t2 = 60s (1 call) -> total 240s (4.0 min)
  // Hosting shares: t1 = 930_000 * 180/240 = 697_500, t2 = 930_000 * 60/240 = 232_500
  const call1 = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, credits_used, answered_at, ended_at) values
     ($1, $2, 'outbound', $3, $4, $5, $6, 'm1', '+919000000001', 'completed', 120, 4, '2026-12-19T18:20:00Z', '2026-12-19T18:22:00Z'),
     ($7, $2, 'outbound', $3, $4, $5, $6, 'm1', '+919000000002', 'completed', 60,  2, '2026-12-19T18:30:00Z', '2026-12-19T18:31:00Z'),
     ($8, $9, 'outbound', $10, $11, $12, $13, 'm1', '+919000000003', 'completed', 60, 2, '2026-12-31T18:25:00Z', '2026-12-31T18:29:00Z')`,
    [call1, t1.tenantId, t1.agentId, t1.agentVersionId, t1.numberId, t1.accountId, randomUUID(), randomUUID(), t2.tenantId, t2.agentId, t2.agentVersionId, t2.numberId, t2.accountId],
  );
  // Outside range in IST (2026-12-31T18:30:00Z = 2027-01-01 00:00:00 IST, and 2026-11-30T18:29:00Z = 2026-11-30 23:59:00 IST)
  await db.query(
    `insert into calls(tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at) values
     ($1, 'outbound', $2, $3, $4, $5, 'm1', '+919000000004', 'completed', 600, '2026-12-31T18:20:00Z', '2026-12-31T18:30:00Z'),
     ($1, 'outbound', $2, $3, $4, $5, 'm1', '+919000000005', 'completed', 600, '2026-11-30T18:20:00Z', '2026-11-30T18:29:00Z')`,
    [t1.tenantId, t1.agentId, t1.agentVersionId, t1.numberId, t1.accountId],
  );

  // Provider cost events via app.record_costs:
  // t1:
  //   plivo: 114 paise (computed)
  //   sarvam stt: 147 paise (computed)
  //   openrouter @ 2026-12-19T18:29:00Z (23:59 IST Dec 19 -> rate 90): 10_000 usd_micros = 90 paise (provider_reported)
  //   openrouter @ 2026-12-19T18:30:00Z (00:00 IST Dec 20 -> rate 95): 10_000 usd_micros = 95 paise (estimated)
  //   Total t1 provider cost = 114 + 147 + 90 + 95 = 446 paise (95 estimated)
  // t2:
  //   plivo: 38 paise (computed)
  // Our own tests (tenant_id = null):
  //   openrouter @ 2026-12-10T10:00:00Z (rate 90): 5_000 usd_micros = 45 paise (provider_reported)
  // Outside Dec 2026 IST:
  //   2026-11-30T18:29:00Z (23:59 IST Nov 30) and 2026-12-31T18:30:00Z (00:00 IST Jan 1)
  const events = [
    { idempotency_key: `plivo:${call1}`, tenant_id: t1.tenantId, call_id: call1, provider: 'plivo', service: 'telephony', purpose: 'call', model: 'voice_in_out', quantity: 120, cost_paise: 114, usd_micros: null, source: 'computed', occurred_at: '2026-12-19T18:22:00Z' },
    { idempotency_key: `stt:${call1}:1`, tenant_id: t1.tenantId, call_id: call1, provider: 'sarvam', service: 'stt', purpose: 'stt_live', model: 'saaras:v4', quantity: 180, cost_paise: 147, usd_micros: null, source: 'computed', occurred_at: '2026-12-19T18:22:00Z' },
    { idempotency_key: 'or:dec19-2359', tenant_id: t1.tenantId, call_id: call1, provider: 'openrouter', service: 'llm', purpose: 'voice_turn', model: 'google/gemini-2.5-flash', tokens_in: 1000, tokens_cached: 500, tokens_out: 100, cost_paise: null, usd_micros: 10_000, source: 'provider_reported', occurred_at: '2026-12-19T18:29:00Z' },
    { idempotency_key: 'or:dec20-0000', tenant_id: t1.tenantId, call_id: call1, provider: 'openrouter', service: 'llm', purpose: 'voice_turn', model: 'google/gemini-2.5-flash', tokens_in: 800, tokens_cached: 200, tokens_out: 80, cost_paise: null, usd_micros: 10_000, source: 'estimated', occurred_at: '2026-12-19T18:30:00Z' },
    { idempotency_key: 'plivo:t2-call', tenant_id: t2.tenantId, call_id: null, provider: 'plivo', service: 'telephony', purpose: 'call', model: 'voice_in_out', quantity: 60, cost_paise: 38, usd_micros: null, source: 'computed', occurred_at: '2026-12-31T18:29:00Z' },
    { idempotency_key: 'or:own-test', tenant_id: null, call_id: null, provider: 'openrouter', service: 'llm', purpose: 'replay', model: 'google/gemini-2.5-flash', tokens_in: 500, tokens_cached: 0, tokens_out: 50, cost_paise: null, usd_micros: 5_000, source: 'provider_reported', occurred_at: '2026-12-10T10:00:00Z' },
    { idempotency_key: 'plivo:nov30', tenant_id: t1.tenantId, call_id: null, provider: 'plivo', service: 'telephony', purpose: 'call', model: 'voice_in_out', quantity: 60, cost_paise: 9999, usd_micros: null, source: 'computed', occurred_at: '2026-11-30T18:29:00Z' },
    { idempotency_key: 'plivo:jan01', tenant_id: t1.tenantId, call_id: null, provider: 'plivo', service: 'telephony', purpose: 'call', model: 'voice_in_out', quantity: 60, cost_paise: 9999, usd_micros: null, source: 'computed', occurred_at: '2026-12-31T18:30:00Z' },
  ];
  await db.query(`select app.record_costs($1::jsonb)`, [JSON.stringify(events)]);

  const res = Pnl.parse(await pnl(db, { from: '2026-12-01', to: '2026-12-31' }));

  // Revenue: subscriptions = 999_900 + 299_900 = 1_299_800; topups = 150_000 - 50_000 = 100_000; unpaid = 299_900; total = 1_399_800
  assert.deepEqual(res.revenue, {
    subscriptions_paise: 1_299_800,
    topups_paise: 100_000,
    unpaid_paise: 299_900,
    total_paise: 1_399_800,
  });

  // Cost: providers = 446 + 38 + 45 = 529; hosting = 930_000; estimated = 95; total = 930_529
  assert.deepEqual(res.cost, {
    providers_paise: 529,
    hosting_paise: 930_000,
    estimated_paise: 95,
    total_paise: 930_529,
  });

  assert.equal(res.profit_paise, 1_399_800 - 930_529);
  assert.equal(res.minutes, 4);
  assert.equal(res.cost_per_minute_paise, Math.round((930_529 / 4) * 1e4) / 1e4);

  // Clients + Our own tests add up to the totals
  assert.equal(res.clients.length, 3);
  const sumRev = res.clients.reduce((s, c) => s + c.revenue_paise, 0);
  const sumCost = res.clients.reduce((s, c) => s + c.cost_paise, 0);
  const sumHost = res.clients.reduce((s, c) => s + c.hosting_paise, 0);
  const sumProfit = res.clients.reduce((s, c) => s + c.profit_paise, 0);
  const sumMin = res.clients.reduce((s, c) => s + c.minutes, 0);
  assert.equal(sumRev, res.revenue.total_paise);
  assert.equal(sumCost, res.cost.total_paise);
  assert.equal(sumHost, res.cost.hosting_paise);
  assert.equal(sumProfit, res.profit_paise);
  assert.equal(sumMin, res.minutes);

  const c1 = res.clients.find((c) => c.tenant_id === t1.tenantId)!;
  assert.equal(c1.name, 'Alpha Academy');
  assert.equal(c1.revenue_paise, 1_099_900);
  assert.equal(c1.hosting_paise, 697_500);
  assert.equal(c1.cost_paise, 697_500 + 446);
  assert.equal(c1.target_margin_pct, 50);

  const c2 = res.clients.find((c) => c.tenant_id === t2.tenantId)!;
  assert.equal(c2.revenue_paise, 299_900);
  assert.equal(c2.hosting_paise, 232_500);
  assert.equal(c2.cost_paise, 232_500 + 38);

  const own = res.clients.find((c) => c.tenant_id === null)!;
  assert.equal(own.name, 'Our own tests');
  assert.equal(own.revenue_paise, 0);
  assert.equal(own.cost_paise, 45);
  assert.equal(own.hosting_paise, 0);
  assert.equal(own.profit_paise, -45);
  assert.equal(own.margin_pct, null);

  // India day boundaries in by_day
  assert.equal(res.by_day.find((d) => d.day === '2026-12-19')?.cost_paise, 114 + 147 + 90);
  assert.equal(res.by_day.find((d) => d.day === '2026-12-20')?.cost_paise, 95);
  assert.equal(res.by_day.find((d) => d.day === '2026-12-31')?.cost_paise, 38);
  assert.equal(res.by_day.find((d) => d.day === '2026-11-30'), undefined);
  assert.equal(res.by_day.find((d) => d.day === '2027-01-01'), undefined);

  // Filtered by tenant_id preserves that tenant's shared hosting allocation
  const t1Only = Pnl.parse(await pnl(db, { from: '2026-12-01', to: '2026-12-31', tenant_id: t1.tenantId }));
  assert.equal(t1Only.revenue.total_paise, 1_099_900);
  assert.equal(t1Only.cost.providers_paise, 446);
  assert.equal(t1Only.cost.hosting_paise, 697_500);
  assert.equal(t1Only.clients.length, 1);

  // callCostDetail for call1: still has one estimated OpenRouter row -> complete: false
  const cc = CallCost.parse(await callCostDetail(db, call1));
  assert.equal(cc.call_id, call1);
  assert.equal(cc.credits_used, 4);
  assert.equal(cc.complete, false);
  assert.equal(cc.total_paise, 114 + 147 + 90 + 95);
  assert.ok(cc.items.some((i) => i.usd_micros === 10_000 && i.usd_inr_rate === 90 && i.source === 'provider_reported'));
  assert.ok(cc.items.some((i) => i.usd_micros === 10_000 && i.usd_inr_rate === 95 && i.source === 'estimated'));

  // Zero-rupee plan with positive credits_used has revenue_share_paise = 0 (not null)
  const customPlanId = (await db.query<{ id: string }>(`select id from plans where key = 'custom'`)).at(0)!.id;
  const t3 = await seedClient('Free Plan Client', 'starter', '2026-10-01');
  await db.query(`select app.assign_plan($1, $2, '{"monthly_credits": 1000}'::jsonb, 'now', '2026-12-01'::date)`, [t3.tenantId, customPlanId]);
  const callFree = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, credits_used, answered_at, ended_at)
     values($1, $2, 'outbound', $3, $4, $5, $6, 'm1', '+919000000099', 'completed', 30, 1, '2026-12-10T10:00:00Z', '2026-12-10T10:00:30Z')`,
    [callFree, t3.tenantId, t3.agentId, t3.agentVersionId, t3.numberId, t3.accountId],
  );
  const ccFree = CallCost.parse(await callCostDetail(db, callFree));
  assert.equal(ccFree.revenue_share_paise, 0);
});

test('100,000 provider_cost_events aggregate stably in under 1 second', async () => {
  const perfDb = await makeDb();
  const t = await seedTenant(perfDb);
  await perfDb.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, provider, service, purpose, model, quantity, cost_paise, source, occurred_at)
     select 'perf:' || g, $1, 'plivo', 'telephony', 'call', 'voice_in_out', 30, 19, 'computed',
            '2026-12-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
       from generate_series(1, 100000) as g`,
    [t.tenantId],
  );
  const t0 = performance.now();
  const res = Pnl.parse(await pnl(perfDb, { from: '2026-12-01', to: '2026-12-31' }));
  const ms = performance.now() - t0;
  assert.equal(res.cost.providers_paise, 100_000 * 19);
  assert.ok(ms < 1000, `expected < 1000 ms for 100k events, got ${ms.toFixed(1)} ms`);
});
