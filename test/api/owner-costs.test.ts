import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { BillList, BillRow, CallCost, InfraList, LeakList, Pnl, RateList } from '../../src/contracts/billing.ts';
import { ApiError, Created, Ok } from '../../src/contracts/common.ts';
import { JobKind } from '../../src/contracts/jobs.ts';
import { log } from '../../src/lib/log.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const db = await makeDb();
const newUser = async (tag: string) =>
  (await db.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID().slice(0, 8)}@example.test`]))[0]!.id;
const platformAdmin = async (role: 'owner' | 'support') => {
  const id = await newUser(role);
  await db.query('insert into platform_admins(user_id, role) values($1, $2)', [id, role]);
  return id;
};
const owner = await platformAdmin('owner');
const support = await platformAdmin('support');

function setup() {
  const d = fakeDeps({ db });
  return { d, app: buildServer(d, { checkReplies: true }) };
}
type S = ReturnType<typeof setup>;
const call = (
  s: S,
  method: 'GET' | 'POST',
  url: string,
  user: string | null,
  body?: unknown,
  o: { aal?: 'aal1' | 'aal2'; tenant?: string } = {},
) =>
  s.app.inject({
    method,
    url,
    headers: {
      ...(user ? { authorization: `Bearer ${s.d.fake.signIn(user, { aal: o.aal })}` } : {}),
      ...(o.tenant ? { 'x-tenant-id': o.tenant } : {}),
    },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
type Res = Awaited<ReturnType<typeof call>>;
const code = (r: Res) => (r.statusCode < 300 ? r.statusCode : ApiError.parse(r.json()).error.code);
const ok = (r: Res) => { assert.equal(r.statusCode, 200, r.body); return r.json(); };

test('owner-only RBAC: support and client admins get 404, unauthenticated gets 401, aal1 owner gets 403', async () => {
  const s = setup();
  const t = await seedTenant(db);
  const cId = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
     values($1, $2, 'outbound', $3, $4, $5, $6, 'm1', '+919400000001', 'completed')`,
    [cId, t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  const routes: Array<['GET' | 'POST', string, unknown]> = [
    ['GET', '/api/v1/owner/costs?from=2026-12-01&to=2026-12-31', undefined],
    ['GET', '/api/v1/owner/costs.csv?from=2026-12-01&to=2026-12-31', undefined],
    ['GET', '/api/v1/owner/costs/leaks?from=2026-12-01&to=2026-12-31', undefined],
    ['GET', `/api/v1/owner/calls/${cId}/cost`, undefined],
    ['GET', '/api/v1/owner/rates', undefined],
    ['POST', '/api/v1/owner/rates', { provider: 'plivo', service: 'number', item: '140', unit: 'month', price_paise: 50000, price_usd_micros: null, effective_from: '2026-12-01', source_note: 'test rate card' }],
    ['POST', '/api/v1/owner/fx', { day: '2026-12-15', usd_inr: 91.5, source: 'bank' }],
    ['GET', '/api/v1/owner/infra', undefined],
    ['POST', '/api/v1/owner/infra', { month: '2026-12-01', vendor: 'render', label: 'web', amount_paise: 200000, invoice_ref: 'R-1' }],
    ['GET', '/api/v1/owner/bills', undefined],
    ['POST', '/api/v1/owner/bills', { provider: 'plivo', period_start: '2026-12-01', period_end: '2026-12-15', invoice_no: 'RBAC-1', amount_paise: 1000 }],
  ];
  for (const [m, url, body] of routes) {
    assert.equal(code(await call(s, m, url, null, body)), 'unauthorized', `anon ${m} ${url}`);
    assert.equal(code(await call(s, m, url, support, body)), 'not_found', `support ${m} ${url}`);
    assert.equal(code(await call(s, m, url, t.adminId, body, { tenant: t.tenantId })), 'not_found', `admin ${m} ${url}`);
    assert.equal(code(await call(s, m, url, owner, body, { aal: 'aal1' })), 'forbidden', `aal1 ${m} ${url}`);
  }
});

test('costs, leaks, CSV export (dollars, rate, rupees, key, = sanitization), call cost, rates, fx, infra, and bills', async () => {
  const s = setup();
  const t = await seedTenant(db);
  const callId = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, credits_used, answered_at, ended_at)
     values($1, $2, 'outbound', $3, $4, $5, $6, 'm1', '+919400000002', 'completed', 60, 2, '2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z')`,
    [callId, t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // FX rate & OpenRouter cost + formula-injection key/model
  Ok.parse(ok(await call(s, 'POST', '/api/v1/owner/fx', owner, { day: '2026-12-10', usd_inr: 90, source: 'HDFC' })));
  await db.query(
    `select app.record_costs($1::jsonb)`,
    [JSON.stringify([
      {
        idempotency_key: 'or:csv-row-1',
        tenant_id: t.tenantId,
        call_id: callId,
        provider: 'openrouter',
        service: 'llm',
        purpose: 'voice_turn',
        model: '=HYPERLINK("http://evil")',
        tokens_in: 100,
        tokens_out: 20,
        cost_paise: null,
        usd_micros: 12_500,
        source: 'provider_reported',
        occurred_at: '2026-12-10T10:00:30Z',
      },
      {
        idempotency_key: '=CMD|calc!A0',
        tenant_id: t.tenantId,
        call_id: callId,
        provider: 'plivo',
        service: 'telephony',
        purpose: 'call',
        model: 'voice_in_out',
        quantity: 60,
        cost_paise: 38,
        usd_micros: null,
        source: 'computed',
        occurred_at: '2026-12-10T10:01:00Z',
      },
    ])],
  );

  // Changing FX rate later does NOT alter old row
  Ok.parse(ok(await call(s, 'POST', '/api/v1/owner/fx', owner, { day: '2026-12-10', usd_inr: 100, source: 'updated' })));

  // Before hosting is entered: hosting_paise is 0 and leaks contains estimates_old with 'December'
  const pnlBefore = Pnl.parse(ok(await call(s, 'GET', '/api/v1/owner/costs?from=2026-12-01&to=2026-12-31', owner)));
  assert.equal(pnlBefore.cost.hosting_paise, 0);
  const leaksBefore = LeakList.parse(ok(await call(s, 'GET', '/api/v1/owner/costs/leaks?from=2026-12-01&to=2026-12-31', owner)));
  assert.ok(leaksBefore.items.some((l) => l.key === 'estimates_old' && /December/i.test(l.text)));

  // Enter hosting -> hosting_paise updates & leak clears
  Ok.parse(ok(await call(s, 'POST', '/api/v1/owner/infra', owner, { month: '2026-12-01', vendor: 'render', label: 'voice', amount_paise: 100_000, invoice_ref: 'R-DEC' })));
  const infra = InfraList.parse(ok(await call(s, 'GET', '/api/v1/owner/infra', owner)));
  assert.ok(infra.items.some((i) => i.vendor === 'render' && i.amount_paise === 100_000));
  const pnlAfter = Pnl.parse(ok(await call(s, 'GET', '/api/v1/owner/costs?from=2026-12-01&to=2026-12-31', owner)));
  assert.equal(pnlAfter.cost.hosting_paise, 100_000);
  const leaksAfter = LeakList.parse(ok(await call(s, 'GET', '/api/v1/owner/costs/leaks?from=2026-12-01&to=2026-12-31', owner)));
  assert.equal(leaksAfter.items.some((l) => l.key === 'estimates_old'), false);

  // CSV export: raw dollars, rate, rupees, key, and '=' cells prefixed with "'"
  const csvRes = await call(s, 'GET', '/api/v1/owner/costs.csv?from=2026-12-01&to=2026-12-31', owner);
  assert.equal(csvRes.statusCode, 200);
  assert.match(String(csvRes.headers['content-type']), /^text\/csv/);
  const csvText = csvRes.rawPayload.toString('utf8');
  assert.ok(csvText.includes('or:csv-row-1'));
  assert.ok(csvText.includes('0.012500')); // raw dollars
  assert.ok(csvText.includes('90'));       // FX rate preserved at 90
  assert.ok(csvText.includes('1.125'));    // 112.5 paise = 1.125 rupees
  assert.ok(csvText.includes("'=CMD|calc!A0"));
  assert.ok(csvText.includes("'=HYPERLINK("));

  // Call cost detail
  const cc = CallCost.parse(ok(await call(s, 'GET', `/api/v1/owner/calls/${callId}/cost`, owner)));
  assert.equal(cc.complete, true);
  assert.equal(cc.total_paise, 150.5);

  // Rates
  const rateCreated = Created.parse(ok(await call(s, 'POST', '/api/v1/owner/rates', owner, {
    provider: 'plivo', service: 'number', item: '140', unit: 'month', price_paise: 50_000, price_usd_micros: null, effective_from: '2026-12-01', source_note: 'Plivo 140 monthly rent',
  })));
  assert.ok(rateCreated.id);
  const rates = RateList.parse(ok(await call(s, 'GET', '/api/v1/owner/rates', owner)));
  assert.ok(rates.items.some((r) => r.id === rateCreated.id));
  assert.ok(rates.fx.some((f) => f.day === '2026-12-10' && f.usd_inr === 100));

  // Bills: evaluated immediately, overlapping period with new invoice_no accepted
  const b1 = BillRow.parse(ok(await call(s, 'POST', '/api/v1/owner/bills', owner, {
    provider: 'plivo', period_start: '2026-12-01', period_end: '2026-12-15', invoice_no: 'PLV-1', amount_paise: 38,
  })));
  assert.equal(b1.status, 'matched');
  assert.equal(b1.difference_paise, 0);
  const b2 = BillRow.parse(ok(await call(s, 'POST', '/api/v1/owner/bills', owner, {
    provider: 'plivo', period_start: '2026-12-05', period_end: '2026-12-20', invoice_no: 'PLV-2', amount_paise: 9000,
  })));
  assert.equal(b2.status, 'mismatch');
  assert.equal(BillList.parse(ok(await call(s, 'GET', '/api/v1/owner/bills', owner))).items.length >= 2, true);

  // Invalid calendar month in /infra returns validation_failed (400), not internal_error (500)
  assert.equal(
    code(await call(s, 'POST', '/api/v1/owner/infra', owner, { month: '2026-13-01', vendor: 'render', label: 'bad', amount_paise: 100 })),
    'validation_failed',
  );
});

test('worker handlers include costs.reconcile and costs.monthly', () => {
  assert.ok(JobKind.options.includes('costs.reconcile'));
  assert.ok(JobKind.options.includes('costs.monthly'));
  assert.equal(typeof handlers['costs.reconcile'], 'function');
  assert.equal(typeof handlers['costs.monthly'], 'function');
});
