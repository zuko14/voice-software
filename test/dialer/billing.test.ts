import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { RateCard } from '../../src/billing/cost.ts';
import type { PlivoCallRecord } from '../../src/contracts/plivo.ts';
import type { Db } from '../../src/db/client.ts';
import { billCall, plivoCost } from '../../src/dialer/billing.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function insertCall(
  s: Awaited<ReturnType<typeof seedTenant>>,
  over: {
    uuid?: string | null;
    answeredAt?: Date | null;
    endedAt?: Date | null;
    durationSec?: number | null;
    status?: string;
    metrics?: Record<string, unknown>;
    settledZero?: boolean;
  } = {},
) {
  const id = randomUUID();
  const uuid = over.uuid === undefined ? `plivo-u-${id.slice(0, 8)}` : over.uuid;
  const answeredAt = over.answeredAt === undefined ? new Date('2026-12-14T07:00:00Z') : over.answeredAt;
  const endedAt = over.endedAt === undefined ? new Date('2026-12-14T07:01:01Z') : over.endedAt;
  await db.query(
    `insert into public.calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, answered_at, ended_at, duration_sec, metrics
     ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919876543210', $8, $9, $10, $11, $12, $13::jsonb)`,
    [
      id,
      s.tenantId,
      s.leadIds[0],
      s.agentId,
      s.agentVersionId,
      s.numberId,
      s.accountId,
      uuid,
      over.status ?? 'completed',
      answeredAt,
      endedAt,
      over.durationSec ?? 61,
      JSON.stringify(over.metrics ?? {}),
    ],
  );
  if (over.settledZero) {
    await db.query(`select app.settle_call($1, 0)`, [id]);
  }
  return { id, uuid };
}

test('plivoCost converts INR, USD, and null currency (rate-card estimate keeping raw_amount)', async () => {
  const card = new RateCard(db, () => new Date('2026-12-14T07:00:00Z'));
  await card.load();
  const rec: PlivoCallRecord = {
    call_uuid: 'u-cost-1',
    bill_duration: 61,
    total_amount: '0.5700',
    end_time: '2026-12-14T07:01:01Z',
  };

  const inr = plivoCost(rec, 'INR', card);
  assert.equal(inr.idempotency_key, 'plivo:u-cost-1');
  assert.equal(inr.source, 'provider_reported');
  assert.equal(inr.cost_paise, 57);
  assert.equal(inr.usd_micros, null);
  assert.equal(inr.raw_amount, '0.5700');

  const usd = plivoCost({ ...rec, call_uuid: 'u-cost-2', total_amount: '0.0125' }, 'USD', card);
  assert.equal(usd.source, 'provider_reported');
  assert.equal(usd.cost_paise, null);
  assert.equal(usd.usd_micros, 12500);
  assert.equal(usd.raw_amount, '0.0125');

  const est = plivoCost({ ...rec, call_uuid: 'u-cost-3', bill_duration: 31, total_amount: '0.4200' }, null, card);
  assert.equal(est.source, 'estimated');
  assert.equal(est.cost_paise, 38); // ceil(31/30)/2 = 1 min * 38 paise/min
  assert.equal(est.usd_micros, null);
  assert.equal(est.raw_amount, '0.4200');

  // Empty total_amount even when currency is INR falls back to estimated instead of provider_reported 0
  const emptyAmt = plivoCost({ ...rec, call_uuid: 'u-cost-4', bill_duration: 31, total_amount: '  ' }, 'INR', card);
  assert.equal(emptyAmt.source, 'estimated');
  assert.equal(emptyAmt.cost_paise, 38);
});

test('billCall enforces pulse boundaries (0/1/30/31/61 s), unanswered 0, and idempotency over 5 runs', async () => {
  const s = await seedTenant(db, { leads: 1 });
  await db.query(`update telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);

  const cases: Array<[number, number]> = [
    [0, 0],
    [1, 1],
    [30, 1],
    [31, 2],
    [61, 3],
  ];

  for (const [sec, wantCredits] of cases) {
    const c = await insertCall(s, { durationSec: sec });
    const deps = fakeDeps({
      db,
      telephony: {
        placeCall: async () => ({ requestUuid: 'r' }),
        hangUp: async () => {},
        transfer: async () => {},
        record: async () => ({ call_uuid: c.uuid!, bill_duration: sec, total_amount: '0.3800' }),
      },
    });
    const res = await billCall(deps, c.id, 1);
    assert.equal(res.credits, wantCredits, `${sec}s should charge ${wantCredits} credits`);
    assert.equal(res.final, true);
  }

  // Not connected (answered_at = null) -> 0 credits
  const missed = await insertCall(s, { answeredAt: null, endedAt: null, durationSec: 0, status: 'no_answer' });
  const depsMissed = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => null,
    },
  });
  const missedRes = await billCall(depsMissed, missed.id, 1);
  assert.equal(missedRes.credits, 0);

  // Running 5 times charges once and stores 1 plivo:<uuid> row
  const rep = await insertCall(s, { durationSec: 45 });
  const beforeSub = (await db.query<{ monthly_left: number }>(`select monthly_left from subscriptions where tenant_id = $1`, [s.tenantId]))[0]!.monthly_left;
  const depsRep = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => ({ call_uuid: rep.uuid!, bill_duration: 45, total_amount: '0.7600' }),
    },
  });
  for (let i = 1; i <= 5; i++) {
    await billCall(depsRep, rep.id, 1);
  }
  const afterSub = (await db.query<{ monthly_left: number }>(`select monthly_left from subscriptions where tenant_id = $1`, [s.tenantId]))[0]!.monthly_left;
  assert.equal(beforeSub - afterSub, 2);
  const ledgerRows = await db.query(`select 1 from credit_ledger where call_id = $1`, [rep.id]);
  assert.equal(ledgerRows.length, 1);
  const costRows = await db.query<{ idempotency_key: string; purpose: string; cost_paise: number }>(
    `select idempotency_key, purpose, cost_paise from provider_cost_events where idempotency_key = $1`,
    [`plivo:${rep.uuid}`],
  );
  assert.equal(costRows.length, 1);
  assert.equal(costRows[0]!.purpose, 'call');
  assert.equal(costRows[0]!.cost_paise, 76);
});

test('billCall retries when record is missing, settles with own clock at attempt 6, and replaces estimate later without changing credits', async () => {
  const s = await seedTenant(db, { leads: 1 });
  await db.query(`update telephony_accounts set amount_currency = 'USD' where id = $1`, [s.accountId]);
  // Call lasted 65s by our clock -> 3 credits
  const c = await insertCall(s, {
    answeredAt: new Date('2026-12-14T07:00:00Z'),
    endedAt: new Date('2026-12-14T07:01:05Z'),
    durationSec: 65,
  });

  let plivoRec: PlivoCallRecord | null = null;
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => plivoRec,
    },
  });

  // Attempts 1..5 throw for retry
  for (let a = 1; a <= 5; a++) {
    await assert.rejects(billCall(deps, c.id, a), /not ready/i);
  }

  // Attempt 6 settles with our own clock and writes an estimated row
  const estRes = await billCall(deps, c.id, 6);
  assert.equal(estRes.credits, 3);
  assert.equal(estRes.final, false);

  const [estCost] = await db.query<{ source: string; cost_paise: number }>(
    `select source, cost_paise from provider_cost_events where idempotency_key = $1`,
    [`plivo:${c.uuid}`],
  );
  assert.equal(estCost!.source, 'estimated');
  assert.ok(estCost!.cost_paise > 0);

  // Later, Plivo returns real record (bill_duration: 95s -> would be 4 credits, USD 0.0200) -> cost replaced, credits unchanged (3)!
  plivoRec = { call_uuid: c.uuid!, bill_duration: 95, total_amount: '0.0200' };
  const finRes = await billCall(deps, c.id, 7);
  assert.equal(finRes.credits, 3);
  assert.equal(finRes.final, true);

  const [finCost] = await db.query<{ source: string; usd_micros: number; cost_paise: number }>(
    `select source, usd_micros, cost_paise from provider_cost_events where idempotency_key = $1`,
    [`plivo:${c.uuid}`],
  );
  assert.equal(finCost!.source, 'provider_reported');
  assert.equal(finCost!.usd_micros, 20000);
  assert.equal(finCost!.cost_paise, 184); // 20000 micros * 92 INR/USD / 10000 = 184 paise

  const [callAfter] = await db.query<{ credits_used: number }>(`select credits_used from calls where id = $1`, [c.id]);
  assert.equal(callAfter!.credits_used, 3);
});

test('billCall handles B-leg transfer cost, lines_busy 0-credit Plivo row, and worker handler', async () => {
  const s = await seedTenant(db, { leads: 1 });
  await db.query(`update telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);

  // 1. Transfer call with B-leg UUID
  const bUuid = `b-leg-${randomUUID().slice(0, 8)}`;
  const tr = await insertCall(s, { durationSec: 90, metrics: { dial_b_leg_uuid: bUuid } });
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async (_acc, uuid) =>
        uuid === tr.uuid
          ? { call_uuid: uuid, bill_duration: 90, total_amount: '0.5700' }
          : { call_uuid: uuid, bill_duration: 45, total_amount: '0.3800' },
    },
  });
  await handlers['calls.bill']!({ call_id: tr.id }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });
  const trCosts = await db.query<{ idempotency_key: string; purpose: string; cost_paise: number }>(
    `select idempotency_key, purpose, cost_paise from provider_cost_events where call_id = $1 and service = 'telephony' order by purpose`,
    [tr.id],
  );
  assert.deepEqual(
    trCosts.map((r) => [r.idempotency_key, r.purpose, r.cost_paise]),
    [
      [`plivo:${tr.uuid}`, 'call', 57],
      [`plivo:${bUuid}`, 'transfer_leg', 38],
    ],
  );

  // 2. lines_busy call (settled at 0 credits) still gets its Plivo cost row
  const busyCall = await insertCall(s, { durationSec: 8, metrics: { busy_reason: 'capacity' }, settledZero: true });
  const depsBusy = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => ({ call_uuid: busyCall.uuid!, bill_duration: 8, total_amount: '0.1900' }),
    },
  });
  const busyRes = await billCall(depsBusy, busyCall.id, 1);
  assert.equal(busyRes.credits, 0);
  const busyCost = await db.query<{ cost_paise: number }>(`select cost_paise from provider_cost_events where idempotency_key = $1`, [`plivo:${busyCall.uuid}`]);
  assert.equal(busyCost[0]?.cost_paise, 19);
  // busy calls never open STT, so no stt:<id>:1 estimate should be created
  const busyStt = await db.query(`select 1 from provider_cost_events where call_id = $1 and service = 'stt'`, [busyCall.id]);
  assert.equal(busyStt.length, 0);

  // 3. Browser test / non-UUID callId is never charged
  assert.deepEqual(await billCall(depsBusy, 'web-test-123', 1), { credits: 0, final: true });
});

test('billCall adds missing stt:<call>:1 estimate after crash, and handles missing B-leg on attempt 6', async () => {
  const s = await seedTenant(db, { leads: 1 });
  await db.query(`update telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);

  const bUuid = `b-miss-${randomUUID().slice(0, 8)}`;
  const c = await insertCall(s, { durationSec: 60, metrics: { dial_b_leg_uuid: bUuid } });
  let bRec: PlivoCallRecord | null = null;
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async (_acc, uuid) =>
        uuid === c.uuid ? { call_uuid: uuid, bill_duration: 60, total_amount: '0.3800' } : bRec,
    },
  });

  // Attempt 1 throws because B-leg is not ready yet; attempt 6 writes estimated B-leg row and returns final: false
  await assert.rejects(billCall(deps, c.id, 1), /B-leg/i);
  const r6 = await billCall(deps, c.id, 6);
  assert.equal(r6.credits, 2);
  assert.equal(r6.final, false);

  // Missing STT row was backfilled as estimated
  const sttRows = await db.query<{ idempotency_key: string; source: string; cost_paise: number }>(
    `select idempotency_key, source, cost_paise from provider_cost_events where call_id = $1 and service = 'stt'`,
    [c.id],
  );
  assert.equal(sttRows.length, 1);
  assert.equal(sttRows[0]!.idempotency_key, `stt:${c.id}:1`);
  assert.equal(sttRows[0]!.source, 'estimated');
  assert.ok(sttRows[0]!.cost_paise > 0);

  // B-leg placeholder is estimated and then replaced when real B-leg record arrives
  const [bEst] = await db.query<{ source: string; raw_amount: string }>(
    `select source, raw_amount from provider_cost_events where idempotency_key = $1`,
    [`plivo:${bUuid}`],
  );
  assert.equal(bEst!.source, 'estimated');
  assert.equal(bEst!.raw_amount, 'b_leg_pending');

  bRec = { call_uuid: bUuid, bill_duration: 30, total_amount: '0.1900' };
  const r7 = await billCall(deps, c.id, 7);
  assert.equal(r7.final, true);
  assert.equal(r7.credits, 2);
  const [bReal] = await db.query<{ source: string; cost_paise: number }>(
    `select source, cost_paise from provider_cost_events where idempotency_key = $1`,
    [`plivo:${bUuid}`],
  );
  assert.equal(bReal!.source, 'provider_reported');
  assert.equal(bReal!.cost_paise, 19);
});
