import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chargeMonthly, reconcile } from '../../src/billing/reconcile.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

test('reconcile replaces up to 200 oldest estimated OpenRouter & Plivo rows, skips >7 days old, and evaluates overlapping bills', async () => {
  const db = await makeDb();
  const t = await seedTenant(db);
  await db.query(`update telephony_accounts set amount_currency = 'INR' where id = $1`, [t.accountId]);
  const now = new Date('2026-12-15T12:00:00Z');

  // Create 205 calls and 205 estimated events (< 7d old): 105 openrouter + 100 plivo
  const plivoUuids = new Map<string, number>();
  const orCosts = new Map<string, number | null>();

  for (let i = 0; i < 205; i++) {
    const at = new Date(now.getTime() - (205 - i) * 60_000).toISOString(); // oldest first
    if (i < 105) {
      const genId = `gen-${i}`;
      if (i < 104) orCosts.set(genId, 2_500);
      else orCosts.set(genId, null); // 1 still open
      await db.query(
        `select app.record_costs($1::jsonb)`,
        [JSON.stringify([{
          idempotency_key: `openrouter:${genId}`,
          tenant_id: t.tenantId,
          provider: 'openrouter',
          service: 'llm',
          purpose: 'voice_turn',
          model: 'google/gemini-2.5-flash',
          tokens_in: 100,
          tokens_out: 20,
          cost_paise: null,
          usd_micros: 0,
          source: 'estimated',
          raw_amount: 'aborted',
          occurred_at: at,
        }])],
      );
    } else {
      const callId = randomUUID();
      const uuid = `plivo-u-${i}`;
      plivoUuids.set(uuid, 38);
      await db.query(
        `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, answered_at, ended_at)
         values($1, $2, 'outbound', $3, $4, $5, $6, 'm1', $7, $8, 'completed', $9, $9)`,
        [callId, t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+91980000${String(i).padStart(4, '0')}`, uuid, at],
      );
      await db.query(
        `select app.record_costs($1::jsonb)`,
        [JSON.stringify([{
          idempotency_key: `plivo:${uuid}`,
          tenant_id: t.tenantId,
          call_id: callId,
          provider: 'plivo',
          service: 'telephony',
          purpose: 'call',
          model: 'voice_in_out',
          quantity: 60,
          cost_paise: 38,
          usd_micros: null,
          source: 'estimated',
          raw_amount: 'clock_estimate',
          occurred_at: at,
        }])],
      );
    }
  }

  // Plus 2 estimated rows older than 7 days: must NOT be asked and stay 'estimated'
  const oldAt = new Date(now.getTime() - 8 * 86_400_000).toISOString();
  await db.query(
    `select app.record_costs($1::jsonb)`,
    [JSON.stringify([
      { idempotency_key: 'openrouter:old-gen', tenant_id: t.tenantId, provider: 'openrouter', service: 'llm', purpose: 'voice_turn', model: 'x', cost_paise: null, usd_micros: 0, source: 'estimated', raw_amount: 'old', occurred_at: oldAt },
      { idempotency_key: 'plivo:old-uuid', tenant_id: t.tenantId, provider: 'plivo', service: 'telephony', purpose: 'call', model: 'voice_in_out', cost_paise: 38, usd_micros: null, source: 'estimated', raw_amount: 'old', occurred_at: oldAt },
    ])],
  );

  const asked: string[] = [];
  const deps = fakeDeps({
    db,
    llm: {
      ...fakeDeps().llm,
      async generationCost(id) {
        asked.push(`or:${id}`);
        return orCosts.get(id) ?? null;
      },
    },
    telephony: {
      async placeCall() { return { requestUuid: 'x' }; },
      async hangUp() {},
      async transfer() {},
      async record(_acc, uuid) {
        asked.push(`plivo:${uuid}`);
        return { call_uuid: uuid, bill_duration: 60, total_amount: '0.4500', end_time: now.toISOString() };
      },
    },
  });

  const r1 = await reconcile(deps, now);
  // First 200 rows: 104 OR resolved + 1 OR null + 95 Plivo resolved = 199 replaced, 6 stillOpen (1 null + 5 not yet processed)
  assert.equal(asked.length, 200);
  assert.equal(asked.includes('or:old-gen'), false);
  assert.equal(asked.includes('plivo:old-uuid'), false);
  assert.equal(r1.replaced, 199);
  assert.equal(r1.stillOpen, 6);

  // Second run processes remaining 6 rows (1 null OR + 5 Plivo)
  const r2 = await reconcile(deps, now);
  assert.equal(r2.replaced, 5);
  assert.equal(r2.stillOpen, 1);

  // Old rows stay marked 'estimated'
  const oldRows = await db.query<{ source: string }>(
    `select source from provider_cost_events where idempotency_key in ('openrouter:old-gen', 'plivo:old-uuid')`,
  );
  assert.deepEqual(oldRows.map((x) => x.source), ['estimated', 'estimated']);

  // Provider bills: larger of 1% and ₹50 (5000 paise)
  // Plivo events in Dec 1..15: 100 * 45 = 4500 paise (plus 38 paise on Dec 7? Dec 7 is 8 days ago -> Dec 7 is in Dec 1..15 = 4538)
  await db.query(
    `insert into provider_bills(provider, period_start, period_end, invoice_no, amount_paise) values
     ('plivo', '2026-12-01', '2026-12-15', 'INV-MATCH-50', 9538),
     ('plivo', '2026-12-05', '2026-12-15', 'INV-MISMATCH-50', 9539),
     ('openrouter', '2026-12-01', '2026-12-15', 'OR-BIG-MATCH', 1000000),
     ('openrouter', '2026-12-01', '2026-12-15', 'OR-OVERLAP-MISMATCH', 2000000)`,
  );
  // OR events in Dec 1..15: 104 * (2500 * 92 / 10000) = 104 * 23 = 2392 paise.
  // Insert one big OR event of 997_608 paise so OR sum = 1_000_000? Let's test 1% threshold cleanly with a separate range or direct event:
  await db.query(
    `select app.record_costs($1::jsonb)`,
    [JSON.stringify([{
      idempotency_key: 'or:big-test', tenant_id: t.tenantId, provider: 'openrouter', service: 'llm', purpose: 'voice_turn', model: 'x',
      cost_paise: 987608, usd_micros: null, source: 'provider_reported', occurred_at: '2026-12-14T10:00:00Z',
    }])],
  );
  // Total OR Dec 1..15 = 2392 + 987608 = 990_000 paise.
  // OR-BIG-MATCH = 1_000_000 -> 1% = 10_000 paise -> diff = 10_000 -> matched!
  // OR-OVERLAP-MISMATCH = 2_000_000 -> diff = 1_010_000 -> mismatch!
  const r3 = await reconcile(deps, now);
  assert.equal(r3.bills, 4);
  const bills = await db.query<{ invoice_no: string; our_paise: number; status: string }>(
    `select invoice_no, our_paise, status from provider_bills order by invoice_no`,
  );
  const byInv = Object.fromEntries(bills.map((b) => [b.invoice_no, b]));
  assert.equal(byInv['INV-MATCH-50']!.status, 'matched');
  assert.equal(byInv['INV-MISMATCH-50']!.status, 'mismatch');
  assert.equal(byInv['OR-BIG-MATCH']!.status, 'matched');
  assert.equal(byInv['OR-OVERLAP-MISMATCH']!.status, 'mismatch');
});

test('chargeMonthly bills one number_rental row per number active in that month, and twice run = once', async () => {
  const db = await makeDb();
  const t = await seedTenant(db);
  const deps = fakeDeps({ db });

  // Active landline created in Dec -> charged ₹200 (20_000 paise)
  const landActive = randomUUID();
  // Released BEFORE Dec -> NOT charged
  const landReleasedOld = randomUUID();
  // Released DURING Dec (via audit_log) -> charged
  const landReleasedMid = randomUUID();
  // Created in Jan 2027 -> NOT charged for Dec 2026
  const landFuture = randomUUID();

  await db.query(
    `insert into phone_numbers(id, telephony_account_id, tenant_id, e164, series, purpose, status, created_at) values
     ($1, $5, $6, '+914011110001', 'landline', 'inbound', 'active',   '2026-11-15T00:00:00Z'),
     ($2, $5, $6, '+914011110002', 'landline', 'inbound', 'released', '2026-10-01T00:00:00Z'),
     ($3, $5, $6, '+914011110003', 'landline', 'inbound', 'released', '2026-11-20T00:00:00Z'),
     ($4, $5, $6, '+914011110004', 'landline', 'inbound', 'active',   '2027-01-05T00:00:00Z')`,
    [landActive, landReleasedOld, landReleasedMid, landFuture, t.accountId, t.tenantId],
  );
  await db.query(
    `insert into audit_log(tenant_id, actor_kind, action, target, detail, created_at) values
     ($1, 'platform_admin', 'number.update', $2, '{"old":{"status":"active"},"new":{"status":"released"}}'::jsonb, '2026-12-10T10:00:00Z')`,
    [t.tenantId, `phone_numbers:${landReleasedMid}`],
  );

  await db.query(`update phone_numbers set created_at = '2026-11-01T00:00:00Z' where id = $1`, [t.numberId]); // seeded at the real now(); pin it before the billed month
  const count1 = await chargeMonthly(deps, '2026-12-01');
  // seedTenant's 140 number + landActive + landReleasedMid = 3 numbers
  assert.equal(count1, 3);

  const count2 = await chargeMonthly(deps, '2026-12-01');
  assert.equal(count2, 0);

  const rows = await db.query<{ idempotency_key: string; purpose: string; cost_paise: number; source: string }>(
    `select idempotency_key, purpose, cost_paise, source from provider_cost_events where purpose = 'number_rental' order by idempotency_key`,
  );
  assert.equal(rows.length, 3);
  const byKey = Object.fromEntries(rows.map((r) => [r.idempotency_key, r]));
  assert.equal(byKey[`plivo:rental:${landActive}:2026-12`]!.cost_paise, 20_000);
  assert.equal(byKey[`plivo:rental:${landActive}:2026-12`]!.source, 'computed');
  assert.equal(byKey[`plivo:rental:${landReleasedMid}:2026-12`]!.cost_paise, 20_000);
  assert.equal(byKey[`plivo:rental:${landReleasedOld}:2026-12`], undefined);
  assert.equal(byKey[`plivo:rental:${landFuture}:2026-12`], undefined);
  assert.equal(byKey[`plivo:rental:${t.numberId}:2026-12`]!.source, 'estimated'); // no 140 rental rate in provider_rates

  await assert.rejects(() => chargeMonthly(deps, '2026-13-01'), (e: { code?: string }) => e.code === 'validation_failed');
});

test('reconcile ignores non-reconcilable estimated rows (plivo:rental, openrouter:noid, null-currency Plivo) so they do not starve real rows', async () => {
  const db = await makeDb();
  const t = await seedTenant(db); // amount_currency is null by default (V-25 open)
  const now = new Date('2026-12-15T12:00:00Z');
  const oldWithin7d = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const recent = new Date(now.getTime() - 60_000).toISOString();

  // 200 estimated plivo:rental rows + 50 null-currency plivo call rows + 2 openrouter:noid rows
  const noise: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 200; i++) {
    noise.push({
      idempotency_key: `plivo:rental:${randomUUID()}:2026-12`,
      tenant_id: t.tenantId,
      provider: 'plivo',
      service: 'number',
      purpose: 'number_rental',
      model: '140',
      quantity: 1,
      cost_paise: 0,
      usd_micros: null,
      source: 'estimated',
      raw_amount: 'no price for plivo / 140',
      occurred_at: oldWithin7d,
    });
  }
  for (let i = 0; i < 50; i++) {
    const callId = randomUUID();
    await db.query(
      `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, answered_at, ended_at)
       values($1, $2, 'outbound', $3, $4, $5, $6, 'm1', $7, $8, 'completed', $9, $9)`,
      [callId, t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+91981111${String(i).padStart(4, '0')}`, `null-cur-${i}`, oldWithin7d],
    );
    noise.push({
      idempotency_key: `plivo:null-cur-${i}`,
      tenant_id: t.tenantId,
      call_id: callId,
      provider: 'plivo',
      service: 'telephony',
      purpose: 'call',
      model: 'voice_in_out',
      quantity: 30,
      cost_paise: 19,
      usd_micros: null,
      source: 'estimated',
      raw_amount: '0.38',
      occurred_at: oldWithin7d,
    });
  }
  noise.push({
    idempotency_key: 'openrouter:noid-abc',
    tenant_id: t.tenantId,
    provider: 'openrouter',
    service: 'llm',
    purpose: 'voice_turn',
    model: 'x',
    cost_paise: null,
    usd_micros: 0,
    source: 'estimated',
    raw_amount: 'aborted',
    occurred_at: oldWithin7d,
  });
  // Plus 2 newer reconcilable OpenRouter rows
  noise.push(
    {
      idempotency_key: 'openrouter:real-1',
      tenant_id: t.tenantId,
      provider: 'openrouter',
      service: 'llm',
      purpose: 'voice_turn',
      model: 'x',
      cost_paise: null,
      usd_micros: 0,
      source: 'estimated',
      raw_amount: 'aborted',
      occurred_at: recent,
    },
    {
      idempotency_key: 'openrouter:real-2',
      tenant_id: t.tenantId,
      provider: 'openrouter',
      service: 'llm',
      purpose: 'voice_turn',
      model: 'x',
      cost_paise: null,
      usd_micros: 0,
      source: 'estimated',
      raw_amount: 'aborted',
      occurred_at: recent,
    },
  );
  await db.query(`select app.record_costs($1::jsonb)`, [JSON.stringify(noise)]);

  let plivoCalls = 0;
  const deps = fakeDeps({
    db,
    llm: {
      ...fakeDeps().llm,
      async generationCost(id) {
        return id.startsWith('real-') ? 2_500 : null;
      },
    },
    telephony: {
      async placeCall() { return { requestUuid: 'x' }; },
      async hangUp() {},
      async transfer() {},
      async record() {
        plivoCalls++;
        return null;
      },
    },
  });

  const res = await reconcile(deps, now);
  assert.equal(plivoCalls, 0);
  assert.equal(res.replaced, 2);
  assert.equal(res.stillOpen, 0);
});
