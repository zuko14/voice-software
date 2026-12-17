import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { auditMoney } from '../../src/billing/audit.ts';
import { askCredits, decideRequest, giveBack, useCredits } from '../../src/billing/credits.ts';
import { rollCycles } from '../../src/billing/cycle.ts';
import type { Db } from '../../src/db/client.ts';
import { billCall } from '../../src/dialer/billing.ts';
import { log } from '../../src/lib/log.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';

let db: Db;

before(async () => {
  db = await makeDb();
});

const NOW = new Date('2026-12-15T12:00:00Z');

async function resetDb() {
  await db.query(`
    truncate public.job_queue, public.provider_cost_events, public.credit_requests,
             public.credit_ledger, public.revenue_ledger, public.audit_log, public.calls,
             public.campaign_leads, public.campaigns, public.subscriptions,
             public.phone_numbers, public.telephony_accounts, public.leads,
             public.agent_versions, public.agents, public.memberships, public.tenants cascade
  `);
}

function makeFakeTelephony(opts: {
  billDuration?: (uuid: string) => number;
  returnNull?: (uuid: string) => boolean;
} = {}) {
  return {
    placeCall: async () => ({ requestUuid: `req-${randomUUID()}` }),
    hangUp: async () => {},
    transfer: async () => {},
    record: async (_acct: string, uuid: string) => {
      if (opts.returnNull?.(uuid)) return null;
      const dur = opts.billDuration ? opts.billDuration(uuid) : 45;
      return { call_uuid: uuid, bill_duration: dur, total_amount: '0.3800', end_time: NOW.toISOString() };
    },
  };
}

async function insertCall(
  s: Awaited<ReturnType<typeof seedTenant>>,
  over: {
    id?: string;
    uuid?: string | null;
    direction?: 'outbound' | 'inbound';
    status?: string;
    answeredAt?: Date | null;
    endedAt?: Date | null;
    createdAt?: Date;
    durationSec?: number | null;
    reservedCredits?: number;
    creditsSettledAt?: Date | null;
    phone?: string;
  } = {},
) {
  const id = over.id ?? randomUUID();
  const uuid = over.uuid === undefined ? `plivo-${id.slice(0, 8)}` : over.uuid;
  const phone = over.phone ?? `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  await db.query(
    `insert into public.calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, answered_at, ended_at, created_at,
       duration_sec, reserved_credits, credits_settled_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, 'invite_visit', $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      id,
      s.tenantId,
      over.direction ?? 'outbound',
      s.leadIds[0] ?? null,
      s.agentId,
      s.agentVersionId,
      s.numberId,
      s.accountId,
      phone,
      uuid,
      over.status ?? 'completed',
      over.answeredAt === undefined ? null : over.answeredAt,
      over.endedAt === undefined ? null : over.endedAt,
      over.createdAt ?? NOW,
      over.durationSec ?? null,
      over.reservedCredits ?? 0,
      over.creditsSettledAt === undefined ? null : over.creditsSettledAt,
    ],
  );
  return { id, uuid };
}

test('monthly_left and extra_left mismatches alert owner and are NOT corrected', async () => {
  await resetDb();
  const s = await seedTenant(db);
  await db.query(`select app.grant_credits($1, 'topup', 250, 50000, 'topup-1')`, [s.tenantId]);

  const cleanDeps = fakeDeps({ db, now: () => NOW });
  assert.deepEqual(await auditMoney(cleanDeps, NOW), []);
  assert.equal(cleanDeps.fake.realtime.length, 0);

  // Corrupt monthly_left and extra_left directly
  await db.query(`update public.subscriptions set monthly_left = monthly_left + 77, extra_left = extra_left - 13 where tenant_id = $1`, [s.tenantId]);

  const deps = fakeDeps({ db, now: () => NOW });
  const issues = await auditMoney(deps, NOW);
  assert.deepEqual(issues, [
    { tenant_id: s.tenantId, kind: 'monthly', expected: 4000, found: 4077 },
    { tenant_id: s.tenantId, kind: 'extra', expected: 250, found: 237 },
  ]);

  // Must alert the owner
  const alerts = deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
  assert.equal(alerts.length, 2);

  // Must NOT auto-correct monthly_left or extra_left
  const [sub] = await db.query<{ monthly_left: number; extra_left: number }>(
    `select monthly_left, extra_left from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(sub!.monthly_left, 4077);
  assert.equal(sub!.extra_left, 237);
});

test('reserved is compared with unsettled calls under app.reserve_call lock and corrected', async () => {
  await resetDb();
  const s = await seedTenant(db);

  // Create two active unsettled calls and reserve credits via app.reserve_call
  const c1 = await insertCall(s, { status: 'in_progress', answeredAt: NOW, phone: '+919800000001' });
  const c2 = await insertCall(s, { status: 'in_progress', answeredAt: NOW, phone: '+919800000002' });
  await db.query(`select app.reserve_call($1, 180)`, [c1.id]); // 6 credits
  await db.query(`select app.reserve_call($1, 120)`, [c2.id]); // 4 credits

  const [before] = await db.query<{ reserved: number }>(`select reserved from public.subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(before!.reserved, 10);

  // Corrupt subscriptions.reserved (too high)
  await db.query(`update public.subscriptions set reserved = 99 where tenant_id = $1`, [s.tenantId]);

  const deps1 = fakeDeps({ db, now: () => NOW });
  const issues1 = await auditMoney(deps1, NOW);
  assert.deepEqual(issues1, [{ tenant_id: s.tenantId, kind: 'reserved', expected: 10, found: 99 }]);
  assert.equal(deps1.fake.realtime.filter((e) => e.topic === 'platform:live').length, 1);

  const [after1] = await db.query<{ reserved: number }>(`select reserved from public.subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(after1!.reserved, 10);
  assert.deepEqual(await auditMoney(fakeDeps({ db, now: () => NOW }), NOW), []);

  // Also test reserved too low AND concurrency with app.reserve_call / app.settle_call
  await db.query(`update public.subscriptions set reserved = 1 where tenant_id = $1`, [s.tenantId]);
  const c3 = await insertCall(s, { status: 'in_progress', answeredAt: NOW, phone: '+919800000003' });
  const [concurrentIssues] = await Promise.all([
    auditMoney(fakeDeps({ db, now: () => NOW }), NOW),
    db.query(`select app.reserve_call($1, 60)`, [c3.id]),
    db.query(`select app.settle_call($1, 30)`, [c2.id]),
  ]);
  assert.ok(concurrentIssues.some((i) => i.kind === 'reserved'));
  // After both reserve/settle and audit finish, reserved must match unsettled calls (c1=6, c3=2 => 8)
  const [after2] = await db.query<{ reserved: number }>(`select reserved from public.subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(after2!.reserved, 8);
  assert.deepEqual(await auditMoney(fakeDeps({ db, now: () => NOW }), NOW), []);

  // Simulate Read-Committed phantom race: a new call is inserted and reserved AFTER auditMoney's calls lock
  // and BEFORE auditMoney's subscriptions lock. auditMoney must NOT overwrite reserved or emit a false mismatch.
  const c4Id = randomUUID();
  let raced = false;
  const racyDb: Db = {
    query: (text, params) => db.query(text, params),
    tx: (fn) => db.tx((tx) => fn({
      query: async <T>(text: string, params?: unknown[]): Promise<T[]> => {
        if (!raced && /from public\.subscriptions s/.test(text) && /for update of s/.test(text)) {
          raced = true;
          await tx.query(
            `insert into public.calls (
               id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
               mission, customer_phone, provider_call_uuid, status, answered_at, created_at
             ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919800000004', $8, 'in_progress', $9, $9)`,
            [c4Id, s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId, `plivo-${c4Id.slice(0, 8)}`, NOW],
          );
          await tx.query(`select app.reserve_call($1, 60)`, [c4Id]); // adds +2 credits to c4 & subscriptions.reserved
        }
        return tx.query<T>(text, params);
      },
      tx: tx.tx,
    })),
  };
  const raceIssues = await auditMoney(fakeDeps({ db: racyDb, now: () => NOW }), NOW);
  assert.equal(raced, true);
  assert.deepEqual(raceIssues, []);
  const [afterRace] = await db.query<{ reserved: number }>(`select reserved from public.subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(afterRace!.reserved, 10); // c1=6 + c3=2 + c4=2 = 10
});

test('unsettled calls ended > 2h ago are reported and queued again; <= 2h or active are ignored', async () => {
  await resetDb();
  const s = await seedTenant(db);
  await db.query(`update public.telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);

  const h1m59 = new Date(NOW.getTime() - (2 * 3600 - 60) * 1000);
  const h2Exact = new Date(NOW.getTime() - 2 * 3600 * 1000);
  const h2m01 = new Date(NOW.getTime() - (2 * 3600 + 60) * 1000);
  const h3 = new Date(NOW.getTime() - 3 * 3600 * 1000);

  // Active call started 3h ago (not ended) -> ignored by unsettled_call
  await insertCall(s, { status: 'in_progress', answeredAt: h3, endedAt: null, createdAt: h3, phone: '+919800000010' });
  // Ended 1h 59m ago or exactly 2h ago -> ignored (must be strictly > 2h)
  await insertCall(s, { status: 'no_answer', answeredAt: null, endedAt: h1m59, createdAt: h1m59, phone: '+919800000011' });
  await insertCall(s, { status: 'no_answer', answeredAt: null, endedAt: h2Exact, createdAt: h3, phone: '+919800000013' });
  // Unanswered call ended 2h 01m ago without settlement -> unsettled_call
  const stale = await insertCall(s, { status: 'no_answer', answeredAt: null, endedAt: h2m01, createdAt: h3, phone: '+919800000012' });
  // Terminal call with null ended_at created > 2h ago without settlement -> also unsettled_call
  const nullEndStale = await insertCall(s, { status: 'failed', answeredAt: null, endedAt: null, createdAt: h2m01, phone: '+919800000014' });

  const deps = fakeDeps({ db, now: () => NOW, telephony: makeFakeTelephony() });
  const issues = await auditMoney(deps, NOW);
  assert.deepEqual(issues, [{ tenant_id: s.tenantId, kind: 'unsettled_call', expected: 0, found: 2 }]);
  assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live').length, 1);

  const jobs = await db.query<{ kind: string; payload: { call_id: string }; status: string }>(
    `select kind, payload, status from public.job_queue where kind = 'calls.bill' order by (payload->>'call_id')`,
  );
  assert.equal(jobs.length, 2);
  assert.deepEqual(
    jobs.map((j) => j.payload.call_id).sort(),
    [stale.id, nullEndStale.id].sort(),
  );

  // Running auditMoney again while job is queued does not duplicate the job
  await auditMoney(deps, NOW);
  const jobsAfter = await db.query(`select 1 from public.job_queue where kind = 'calls.bill'`);
  assert.equal(jobsAfter.length, 2);

  // Running the queued jobs settles them; next audit is clean
  await handlers['calls.bill']!({ call_id: stale.id }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });
  await handlers['calls.bill']!({ call_id: nullEndStale.id }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });
  assert.deepEqual(await auditMoney(deps, NOW), []);
});

test('answered calls ended > 2h ago without a Plivo cost row are reported and queued again', async () => {
  await resetDb();
  const s = await seedTenant(db);
  await db.query(`update public.telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);

  const h1m59 = new Date(NOW.getTime() - (2 * 3600 - 60) * 1000);
  const h2m01 = new Date(NOW.getTime() - (2 * 3600 + 60) * 1000);
  const h3 = new Date(NOW.getTime() - 3 * 3600 * 1000);

  // Recent answered settled call (< 2h, e.g. lines_busy) -> ignored
  await insertCall(s, { status: 'completed', answeredAt: h1m59, endedAt: h1m59, createdAt: h1m59, creditsSettledAt: h1m59, phone: '+919800000020' });
  // Unanswered settled call > 2h ago -> ignored (unanswered calls have no Plivo cost row)
  await insertCall(s, { status: 'no_answer', answeredAt: null, endedAt: h2m01, createdAt: h3, creditsSettledAt: h2m01, phone: '+919800000021' });
  // Answered settled call > 2h ago WITHOUT a Plivo cost row -> call_without_cost
  const missingCost = await insertCall(s, {
    status: 'completed',
    answeredAt: h3,
    endedAt: h2m01,
    createdAt: h3,
    durationSec: 45,
    creditsSettledAt: h2m01,
    phone: '+919800000022',
  });

  const deps = fakeDeps({ db, now: () => NOW, telephony: makeFakeTelephony() });
  const issues = await auditMoney(deps, NOW);
  assert.deepEqual(issues, [{ tenant_id: s.tenantId, kind: 'call_without_cost', expected: 0, found: 1 }]);
  assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live').length, 1);

  const jobs = await db.query<{ payload: { call_id: string } }>(`select payload from public.job_queue where kind = 'calls.bill'`);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.call_id, missingCost.id);

  // Running calls.bill writes the Plivo cost row without double-settling credits; next audit is clean
  await handlers['calls.bill']!({ call_id: missingCost.id }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });
  const costs = await db.query<{ idempotency_key: string }>(
    `select idempotency_key from public.provider_cost_events where call_id = $1 and provider = 'plivo' and service = 'telephony'`,
    [missingCost.id],
  );
  assert.equal(costs.length, 1);
  assert.deepEqual(await auditMoney(deps, NOW), []);

  // A transfer_leg row alone without a main-leg 'call' row must still flag call_without_cost
  const onlyBLeg = await insertCall(s, {
    status: 'completed',
    answeredAt: h3,
    endedAt: h2m01,
    createdAt: h3,
    durationSec: 45,
    creditsSettledAt: h2m01,
    phone: '+919800000023',
  });
  await db.query(
    `insert into public.provider_cost_events(idempotency_key, tenant_id, call_id, provider, service, purpose, cost_paise, source, occurred_at)
     values($1, $2, $3, 'plivo', 'telephony', 'transfer_leg', 38, 'provider_reported', $4)`,
    [`plivo:bleg-${onlyBLeg.id}`, s.tenantId, onlyBLeg.id, h2m01],
  );
  const bLegIssues = await auditMoney(deps, NOW);
  assert.deepEqual(bLegIssues, [{ tenant_id: s.tenantId, kind: 'call_without_cost', expected: 0, found: 1 }]);

  // An answered AND unsettled call > 2h ago without a Plivo cost row reports both issues and queues calls.bill once
  await db.query(`delete from public.calls where id = $1`, [onlyBLeg.id]);
  const bothBroken = await insertCall(s, {
    status: 'completed',
    answeredAt: h3,
    endedAt: h2m01,
    createdAt: h3,
    durationSec: 45,
    creditsSettledAt: null,
    phone: '+919800000024',
  });
  const bothIssues = await auditMoney(deps, NOW);
  assert.deepEqual(bothIssues, [
    { tenant_id: s.tenantId, kind: 'unsettled_call', expected: 0, found: 1 },
    { tenant_id: s.tenantId, kind: 'call_without_cost', expected: 0, found: 1 },
  ]);
  const bothJobs = await db.query<{ payload: { call_id: string } }>(
    `select payload from public.job_queue where kind = 'calls.bill' and payload->>'call_id' = $1`,
    [bothBroken.id],
  );
  assert.equal(bothJobs.length, 1);
});

test('approved credit requests have credits and invoice line; scheduleTick & handler run money.audit nightly', async () => {
  await resetDb();
  const s = await seedTenant(db);
  const ownerId = (await db.query<{ id: string }>(`insert into auth.users(email) values('owner-audit@example.test') returning id`))[0]!.id;
  const deps = fakeDeps({ db, now: () => NOW });

  const req = await askCredits(deps, {
    tenantId: s.tenantId,
    userId: s.supervisorId,
    body: { credits: 500, note: 'Need extra', resume_campaigns: true },
  });
  await decideRequest(deps, req.id, {
    action: 'approve',
    credits: 500,
    amount_paise: 150_000,
    gst_paise: 27_000,
    invoice_no: 'INV-AUDIT-1',
    payment_ref: 'UTR-AUDIT-1',
    paid: true,
    reply: 'Approved',
  }, ownerId);

  const cl = await db.query<{ credits: number }>(`select credits from public.credit_ledger where tenant_id = $1 and kind = 'topup' and ref = $2`, [s.tenantId, `request:${req.id}`]);
  const rl = await db.query<{ amount_paise: number; gst_paise: number; invoice_no: string }>(
    `select amount_paise, gst_paise, invoice_no from public.revenue_ledger where tenant_id = $1 and kind = 'topup' and ref = $2`,
    [s.tenantId, `request:${req.id}`],
  );
  assert.equal(cl.length, 1);
  assert.equal(cl[0]!.credits, 500);
  assert.equal(rl.length, 1);
  assert.equal(rl[0]!.amount_paise, 150_000);
  assert.equal(rl[0]!.gst_paise, 27_000);
  assert.equal(rl[0]!.invoice_no, 'INV-AUDIT-1');

  assert.deepEqual(await auditMoney(deps, NOW), []);

  // Broken approved request without credit_ledger entry alerts owner
  const brokenId = randomUUID();
  await db.query(
    `insert into public.credit_requests(id, tenant_id, requested_by, credits, status, granted_credits, decided_by, decided_at)
     values($1, $2, $3, 300, 'approved', 300, $4, $5)`,
    [brokenId, s.tenantId, s.supervisorId, ownerId, NOW],
  );
  const brokenDeps = fakeDeps({ db, now: () => NOW });
  await auditMoney(brokenDeps, NOW);
  assert.ok(brokenDeps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));

  // Approved request that HAS credit_ledger topup but is MISSING revenue_ledger invoice line also alerts owner
  await db.query(`delete from public.credit_requests where id = $1`, [brokenId]);
  const noInvId = randomUUID();
  await db.query(
    `insert into public.credit_requests(id, tenant_id, requested_by, credits, status, granted_credits, decided_by, decided_at)
     values($1, $2, $3, 100, 'approved', 100, $4, $5)`,
    [noInvId, s.tenantId, s.supervisorId, ownerId, NOW],
  );
  await db.query(
    `select app.grant_credits($1, 'topup', 100, 0, $2, $3)`,
    [s.tenantId, `request:${noInvId}`, ownerId],
  );
  const noInvDeps = fakeDeps({ db, now: () => NOW });
  await auditMoney(noInvDeps, NOW);
  const noInvAlerts = noInvDeps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
  assert.equal(noInvAlerts.length, 1);
  assert.match(String((noInvAlerts[0]!.payload as { text?: string }).text), /revenue_ledger/);

  // Approved request legitimately granted for 0 paise via decideRequest does NOT false-alarm
  await db.query(`delete from public.credit_requests where id = $1`, [noInvId]);
  const freeReq = await askCredits(deps, {
    tenantId: s.tenantId,
    userId: s.supervisorId,
    body: { credits: 50, note: 'Complimentary', resume_campaigns: false },
  });
  await decideRequest(deps, freeReq.id, {
    action: 'approve',
    credits: 50,
    amount_paise: 0,
    gst_paise: 0,
    invoice_no: null,
    payment_ref: null,
    paid: false,
    reply: 'Free grant',
  }, ownerId);
  const freeDeps = fakeDeps({ db, now: () => NOW });
  assert.deepEqual(await auditMoney(freeDeps, NOW), []);
  assert.equal(freeDeps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert').length, 0);

  // Approved request with mismatched credit_ledger.credits vs granted_credits alerts owner
  const badCreditsId = randomUUID();
  await db.query(
    `insert into public.credit_requests(id, tenant_id, requested_by, credits, status, granted_credits, decided_by, decided_at)
     values($1, $2, $3, 200, 'approved', 200, $4, $5)`,
    [badCreditsId, s.tenantId, s.supervisorId, ownerId, NOW],
  );
  await db.query(
    `select app.grant_credits($1, 'topup', 100, 30000, $2, $3)`,
    [s.tenantId, `request:${badCreditsId}`, ownerId],
  );
  const badCreditsDeps = fakeDeps({ db, now: () => NOW });
  await auditMoney(badCreditsDeps, NOW);
  const badCreditsAlerts = badCreditsDeps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
  assert.equal(badCreditsAlerts.length, 1);
  assert.match(String((badCreditsAlerts[0]!.payload as { text?: string }).text), /credit_ledger/);
  await db.query(`delete from public.credit_requests where id = $1`, [badCreditsId]);

  // Approved request with mismatched revenue_ledger.amount_paise vs audit_log alerts owner
  const badAmtId = randomUUID();
  await db.query(
    `insert into public.credit_requests(id, tenant_id, requested_by, credits, status, granted_credits, decided_by, decided_at)
     values($1, $2, $3, 100, 'approved', 100, $4, $5)`,
    [badAmtId, s.tenantId, s.supervisorId, ownerId, NOW],
  );
  await db.query(
    `select app.grant_credits($1, 'topup', 100, 30000, $2, $3)`,
    [s.tenantId, `request:${badAmtId}`, ownerId],
  );
  await db.query(
    `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
     values($1, $2, 'platform_admin', 'credit.request.approve', $3, '{"new":{"amount_paise":60000}}'::jsonb)`,
    [s.tenantId, ownerId, `credit_requests:${badAmtId}`],
  );
  const badAmtDeps = fakeDeps({ db, now: () => NOW });
  await auditMoney(badAmtDeps, NOW);
  const badAmtAlerts = badAmtDeps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
  assert.equal(badAmtAlerts.length, 1);
  assert.match(String((badAmtAlerts[0]!.payload as { text?: string }).text), /revenue_ledger/);
  await db.query(`delete from public.credit_requests where id = $1`, [badAmtId]);

  // Nightly scheduleTick enqueues money.audit once per night, and handler executes auditMoney
  await scheduleTick(db, new Date('2026-12-15T20:35:00Z'));
  await scheduleTick(db, new Date('2026-12-15T21:00:00Z'));
  const scheduled = await db.query<{ kind: string; dedupe_key: string }>(`select kind, dedupe_key from public.job_queue where kind = 'money.audit'`);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.dedupe_key, 'money.audit@2026-12-16');

  await handlers['money.audit']!({}, { deps, tenantId: null, attempt: 1, signal: new AbortController().signal });
});

test('1,000 random sequences of reserve, end, settle, grant, renew and refund leave nothing to report', async () => {
  await resetDb();
  const t1 = await seedTenant(db);
  const t2 = await seedTenant(db);
  const t3 = await seedTenant(db);
  const tenants = [t1, t2, t3];
  for (const [i, t] of tenants.entries()) {
    await db.query(`update public.telephony_accounts set amount_currency = 'INR' where id = $1`, [t.accountId]);
    await db.query(
      `update public.subscriptions set rollover_credits_cap = $2, inbound_zero_mode = $3 where tenant_id = $1`,
      [t.tenantId, i === 0 ? 0 : 200, i === 2 ? 'message' : 'grace'],
    );
  }
  // Drain t3 down to 5 credits initially so 0-credit, debt, and lines_busy paths are exercised early.
  await db.query(`select app.consume_credits($1, 'adjustment', 3995, 'sim-drain-init', false)`, [t3.tenantId]);
  const ownerId = (await db.query<{ id: string }>(`insert into auth.users(email) values('sim-owner@example.test') returning id`))[0]!.id;

  // Deterministic PRNG (Mulberry32)
  let seed = 0x5eed1234;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!;

  let simNow = new Date('2026-12-01T09:00:00Z');
  const activeCalls: Array<{ id: string; tenantIdx: number; uuid: string; answered: boolean; startAt: Date }> = [];
  const endedUnsettled: Array<{ id: string; tenantIdx: number; uuid: string; answered: boolean; dur: number }> = [];
  const refundableUsage: Array<{ tenantId: string; kind: 'ocr' | 'whatsapp' | 'sms'; ref: string }> = [];
  const callDurations = new Map<string, number>();

  const deps = fakeDeps({
    db,
    now: () => simNow,
    telephony: makeFakeTelephony({
      billDuration: (uuid) => callDurations.get(uuid) ?? 30,
    }),
  });

  const settleOne = async (item: { id: string; uuid: string; answered: boolean; dur: number }) => {
    callDurations.set(item.uuid, item.dur);
    await billCall(deps, item.id, 1);
  };

  let phoneSeq = 1;
  let refSeq = 1;

  for (let step = 0; step < 1000; step++) {
    const r = rand();
    const tenantIdx = Math.floor(rand() * tenants.length);
    const t = tenants[tenantIdx]!;

    if (r < 0.28) {
      // RESERVE (start outbound or inbound call, or extend existing active call)
      const existing = activeCalls.find((c) => c.tenantIdx === tenantIdx);
      if (existing && rand() < 0.3) {
        await db.query(`select app.reserve_call($1, $2)`, [existing.id, 300 + Math.floor(rand() * 300)]);
      } else {
        const inbound = rand() < 0.35;
        const phone = `+9199${String(++phoneSeq).padStart(8, '0')}`;
        const uuid = `sim-u-${step}-${phoneSeq}`;
        const answered = rand() < 0.7;
        const callId = randomUUID();
        await db.query(
          `insert into public.calls(id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, answered_at, created_at)
           values($1, $2, $3, $4, $5, $6, $7, $8, 'invite_visit', $9, $10, $11, $12, $13)`,
          [callId, t.tenantId, inbound ? 'inbound' : 'outbound', t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId, phone, uuid, answered ? 'in_progress' : 'ringing', answered ? simNow : null, simNow],
        );
        const [res] = await db.query<{ secs: number | null }>(`select app.reserve_call($1, $2) as secs`, [callId, 180]);
        if (res?.secs != null) {
          activeCalls.push({ id: callId, tenantIdx, uuid, answered, startAt: simNow });
        } else {
          // No credits: settle 0 right away; if answered (lines_busy), billCall still records Plivo cost
          await db.query(`update public.calls set status = $2, ended_at = $3 where id = $1`, [callId, answered ? 'completed' : 'failed', simNow]);
          await db.query(`select app.settle_call($1, 0)`, [callId]);
          if (answered) {
            endedUnsettled.push({ id: callId, tenantIdx, uuid, answered: true, dur: 5 });
          }
        }
      }
    } else if (r < 0.52 && activeCalls.length > 0) {
      // END an active call (trigger app.on_call_end shrinks/releases reservation)
      const idx = Math.floor(rand() * activeCalls.length);
      const c = activeCalls.splice(idx, 1)[0]!;
      const dur = c.answered ? 1 + Math.floor(rand() * 140) : 0;
      simNow = new Date(simNow.getTime() + 10_000);
      await db.query(
        `update public.calls set status = $2, ended_at = $3, duration_sec = $4 where id = $1`,
        [c.id, c.answered ? 'completed' : 'no_answer', simNow, dur],
      );
      if (c.answered) {
        endedUnsettled.push({ id: c.id, tenantIdx: c.tenantIdx, uuid: c.uuid, answered: true, dur });
      }
    } else if (r < 0.72 && endedUnsettled.length > 0) {
      // SETTLE an ended call via billCall
      const idx = Math.floor(rand() * endedUnsettled.length);
      const c = endedUnsettled.splice(idx, 1)[0]!;
      await settleOne(c);
    } else if (r < 0.84) {
      // GRANT (direct topup/adjustment or askCredits + approve)
      if (rand() < 0.5) {
        const amt = 50 + Math.floor(rand() * 300);
        await db.query(
          `select app.grant_credits($1, 'topup', $2, $3, $4, $5)`,
          [t.tenantId, amt, amt * 300, `sim-grant-${++refSeq}`, ownerId],
        );
      } else {
        const req = await askCredits(deps, {
          tenantId: t.tenantId,
          userId: t.supervisorId,
          body: { credits: 200, note: 'Sim topup', resume_campaigns: false },
        });
        await decideRequest(deps, req.id, {
          action: 'approve',
          credits: 200,
          amount_paise: 60_000,
          gst_paise: 10_800,
          invoice_no: `INV-SIM-${++refSeq}`,
          payment_ref: `UTR-SIM-${refSeq}`,
          paid: true,
          reply: 'OK',
        }, ownerId);
      }
    } else if (r < 0.92) {
      // RENEW (advance time and run rollCycles; first settle any ended calls so none age > 2h unsettled)
      while (endedUnsettled.length > 0) {
        await settleOne(endedUnsettled.shift()!);
      }
      if (rand() < 0.8) {
        await db.query(`update public.revenue_ledger set paid_at = $2 where tenant_id = $1 and kind = 'subscription' and paid_at is null`, [t.tenantId, simNow]);
      }
      simNow = new Date(simNow.getTime() + 4 * 86_400_000);
      await rollCycles(deps, simNow);
    } else {
      // USE + REFUND (ocr / whatsapp / sms)
      const kind = pick(['ocr', 'whatsapp', 'sms'] as const);
      const ref = `sim-${kind}-${++refSeq}`;
      try {
        await useCredits(db, { tenantId: t.tenantId, kind, ref });
        refundableUsage.push({ tenantId: t.tenantId, kind, ref });
      } catch {
        // insufficient credits is valid in random runs
      }
      if (refundableUsage.length > 0 && rand() < 0.7) {
        const item = refundableUsage.splice(Math.floor(rand() * refundableUsage.length), 1)[0]!;
        await giveBack(db, item);
      }
    }

    if (step % 200 === 199) {
      while (endedUnsettled.length > 0) {
        await settleOne(endedUnsettled.shift()!);
      }
      const midIssues = await auditMoney(deps, simNow);
      assert.deepEqual(midIssues, [], `step ${step} produced unexpected audit issues`);
    }
  }

  // Final cleanup of any remaining ended calls, then auditMoney must report nothing
  while (endedUnsettled.length > 0) {
    await settleOne(endedUnsettled.shift()!);
  }
  const alertsBeforeFinal = deps.fake.realtime.length;
  const finalIssues = await auditMoney(deps, simNow);
  assert.deepEqual(finalIssues, []);
  assert.equal(deps.fake.realtime.length, alertsBeforeFinal);
  assert.equal(deps.fake.realtime.some((e) => String((e.payload as { key?: string }).key ?? '').startsWith('money.audit:')), false);
});
