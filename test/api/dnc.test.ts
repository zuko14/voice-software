import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { withTenant } from '../../src/db/tenant.ts';
import { blockPhone } from '../../src/leads/dnc.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function makeCampaign(s: Awaited<ReturnType<typeof seedTenant>>, name = 'Test Camp') {
  const [camp] = await db.query<{ id: string }>(
    `insert into public.campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, $2, 'invite_visit', 'promotional', $3, $4, 'running') returning id`,
    [s.tenantId, name, s.agentId, s.numberId],
  );
  return camp!.id;
}

test('blockPhone inserts into dnc_registry, blocks all open campaign_leads rows, and is safely repeatable', async () => {
  const s = await seedTenant(db);
  const other = await seedTenant(db);
  const camp1 = await makeCampaign(s, 'Camp 1');
  const camp2 = await makeCampaign(s, 'Camp 2');
  const otherCamp = await makeCampaign(other, 'Other Camp');
  const phone = '+919876543210';

  const [lead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name) values ($1, $2, 'Asha') returning id`,
    [s.tenantId, phone],
  );
  const [otherLead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name) values ($1, $2, 'Asha Other') returning id`,
    [other.tenantId, phone],
  );

  // Open rows across campaigns + one terminal 'done' row that must stay 'done'
  await db.query(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, state)
     values ($1, $2, $3, 'pending'), ($1, $4, $3, 'retry_wait')`,
    [s.tenantId, camp1, lead!.id, camp2],
  );
  const camp3 = await makeCampaign(s, 'Camp 3');
  await db.query(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, state)
     values ($1, $2, $3, 'done')`,
    [s.tenantId, camp3, lead!.id],
  );
  await db.query(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, state)
     values ($1, $2, $3, 'callback_wait')`,
    [other.tenantId, otherCamp, otherLead!.id],
  );

  await blockPhone(db, { tenantId: s.tenantId, phone: '9876543210', reason: 'caller_request' });
  // Repeat safely with a different reason
  await blockPhone(db, { tenantId: s.tenantId, phone, reason: 'admin' });

  const dncRows = await db.query<{ reason: string }>(`select reason from public.dnc_registry where tenant_id = $1 and phone_e164 = $2`, [s.tenantId, phone]);
  assert.equal(dncRows.length, 1);
  assert.equal(dncRows[0]!.reason, 'caller_request');

  const states = await db.query<{ campaign_id: string; state: string; block_reason: string | null }>(
    `select campaign_id, state, block_reason from public.campaign_leads where tenant_id = $1 and lead_id = $2`,
    [s.tenantId, lead!.id],
  );
  const byCamp = new Map(states.map((r) => [r.campaign_id, r]));
  assert.equal(byCamp.get(camp1)?.state, 'blocked');
  assert.equal(byCamp.get(camp1)?.block_reason, 'dnc');
  assert.equal(byCamp.get(camp2)?.state, 'blocked');
  assert.equal(byCamp.get(camp2)?.block_reason, 'dnc');
  assert.equal(byCamp.get(camp3)?.state, 'done');

  // Other tenant's campaign_lead is unaffected by tenant-scoped block
  const [otherRow] = await db.query<{ state: string }>(`select state from public.campaign_leads where tenant_id = $1 and lead_id = $2`, [other.tenantId, otherLead!.id]);
  assert.equal(otherRow!.state, 'callback_wait');

  // Platform-wide block (tenantId: null) blocks across all tenants
  await blockPhone(db, { tenantId: null, phone, reason: 'regulator' });
  const [otherAfter] = await db.query<{ state: string; block_reason: string | null }>(
    `select state, block_reason from public.campaign_leads where tenant_id = $1 and lead_id = $2`,
    [other.tenantId, otherLead!.id],
  );
  assert.equal(otherAfter!.state, 'blocked');
  assert.equal(otherAfter!.block_reason, 'dnc');
});

test('POST /api/v1/dnc handles 5,000 numbers in under 2 s and blocks open campaign_leads', async () => {
  const s = await seedTenant(db);
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const campId = await makeCampaign(s, 'Bulk DNC');

  // Seed a lead whose number is in the 5,000 batch
  const targetPhone = '+919800000123';
  const [lead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name) values ($1, $2, 'Target') returning id`,
    [s.tenantId, targetPhone],
  );
  await db.query(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, state) values ($1, $2, $3, 'pending')`,
    [s.tenantId, campId, lead!.id],
  );

  const phones = Array.from({ length: 5000 }, (_, i) => `+9198000${String(i).padStart(5, '0')}`);
  const t0 = performance.now();
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/dnc',
    headers: { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId },
    payload: { phones, reason: 'import' },
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  assert.ok(elapsedMs < 2000, `expected 5,000 DNC inserts in < 2000 ms, took ${elapsedMs.toFixed(1)} ms`);

  const [cntRow] = await db.query<{ cnt: number }>(`select count(*)::int as cnt from public.dnc_registry where tenant_id = $1`, [s.tenantId]);
  assert.equal(cntRow!.cnt, 5000);
  const [cl] = await db.query<{ state: string; block_reason: string | null }>(
    `select state, block_reason from public.campaign_leads where tenant_id = $1 and lead_id = $2`,
    [s.tenantId, lead!.id],
  );
  assert.equal(cl!.state, 'blocked');
  assert.equal(cl!.block_reason, 'dnc');
});

test('nobody in a client account can remove a caller_request entry (RLS + no DELETE route)', async () => {
  const s = await seedTenant(db);
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const adminToken = deps.fake.signIn(s.adminId);
  const phone = '+919811112222';

  await blockPhone(db, { tenantId: s.tenantId, phone, reason: 'caller_request' });

  // Client admin cannot DELETE via RLS
  await assert.rejects(() =>
    withTenant(db, { userId: s.adminId, tenantId: s.tenantId }, (tx) =>
      tx.query(`delete from public.dnc_registry where tenant_id = $1 and phone_e164 = $2`, [s.tenantId, phone])),
  );

  // No DELETE route on API
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/v1/dnc/${encodeURIComponent(phone)}`,
    headers: { authorization: `Bearer ${adminToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(delRes.statusCode, 404);

  const [stillThere] = await db.query<{ reason: string }>(`select reason from public.dnc_registry where tenant_id = $1 and phone_e164 = $2`, [s.tenantId, phone]);
  assert.equal(stillThere!.reason, 'caller_request');
});

test('GET /api/v1/dnc pages keyset-by-keyset with reason and enforces supervisor role + tenant isolation', async () => {
  const s = await seedTenant(db);
  const other = await seedTenant(db);
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const viewerId = randomUUID();
  await db.query(`insert into auth.users (id, email) values ($1, $2)`, [viewerId, `viewer-${viewerId}@example.test`]);
  await db.query(`insert into public.user_profiles (user_id, full_name) values ($1, 'Viewer')`, [viewerId]);
  await db.query(`insert into public.memberships (tenant_id, user_id, role) values ($1, $2, 'viewer')`, [s.tenantId, viewerId]);
  const viewerToken = deps.fake.signIn(viewerId);
  const otherSupToken = deps.fake.signIn(other.supervisorId);

  await blockPhone(db, { tenantId: s.tenantId, phone: '+919822220001', reason: 'caller_request' });
  await blockPhone(db, { tenantId: s.tenantId, phone: '+919822220002', reason: 'complaint' });
  await blockPhone(db, { tenantId: s.tenantId, phone: '+919822220003', reason: 'admin' });
  await blockPhone(db, { tenantId: other.tenantId, phone: '+919822229999', reason: 'admin' });

  // Viewer cannot read or write DNC
  const vRes = await app.inject({
    method: 'GET',
    url: '/api/v1/dnc',
    headers: { authorization: `Bearer ${viewerToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(vRes.statusCode, 403);

  // Page 1 (limit=2)
  const p1 = await app.inject({
    method: 'GET',
    url: '/api/v1/dnc?limit=2',
    headers: { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(p1.statusCode, 200);
  const b1 = p1.json() as { items: Array<{ phone_e164: string; reason: string; created_at: string }>; next_cursor: string | null };
  assert.equal(b1.items.length, 2);
  assert.ok(b1.next_cursor !== null);

  // Page 2
  const p2 = await app.inject({
    method: 'GET',
    url: `/api/v1/dnc?limit=2&cursor=${encodeURIComponent(b1.next_cursor!)}`,
    headers: { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(p2.statusCode, 200);
  const b2 = p2.json() as { items: Array<{ phone_e164: string; reason: string; created_at: string }>; next_cursor: string | null };
  assert.equal(b2.items.length, 1);
  assert.equal(b2.next_cursor, null);

  const all = [...b1.items, ...b2.items];
  assert.deepEqual(
    new Map(all.map((i) => [i.phone_e164, i.reason])),
    new Map([
      ['+919822220001', 'caller_request'],
      ['+919822220002', 'complaint'],
      ['+919822220003', 'admin'],
    ]),
  );

  // Other tenant sees only its own DNC
  const oRes = await app.inject({
    method: 'GET',
    url: '/api/v1/dnc',
    headers: { authorization: `Bearer ${otherSupToken}`, 'x-tenant-id': other.tenantId },
  });
  assert.equal(oRes.statusCode, 200);
  const ob = oRes.json() as { items: Array<{ phone_e164: string }> };
  assert.deepEqual(ob.items.map((i) => i.phone_e164), ['+919822229999']);
});

test('POST /api/v1/dnd-import updates dnd_status and dnd_checked_at and counts ignored unknown numbers', async () => {
  const s = await seedTenant(db);
  const other = await seedTenant(db);
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);

  const pBlocked = '+919833330001';
  const pClear = '+919833330002';
  const pDeleted = '+919833330003';
  const pOtherTenant = '+919833330004';
  await db.query(
    `insert into public.leads (tenant_id, phone_e164, name, deleted_at) values
       ($1, $2, 'Lead 1', null),
       ($1, $3, 'Lead 2', null),
       ($1, $4, 'Deleted', now()),
       ($5, $6, 'Other', null)`,
    [s.tenantId, pBlocked, pClear, pDeleted, other.tenantId, pOtherTenant],
  );

  const checkedAt = '2026-12-13T10:15:00.000Z';
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/dnd-import',
    headers: { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId },
    payload: {
      checked_at: checkedAt,
      rows: [
        { phone: '9833330001', blocked: true },
        { phone: pClear, blocked: false },
        { phone: '+919833339999', blocked: true }, // unknown
        { phone: pDeleted, blocked: true }, // soft-deleted -> ignored
        { phone: pOtherTenant, blocked: true }, // other tenant -> ignored
        { phone: '123', blocked: true }, // invalid phone -> ignored
      ],
    },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, updated: 2, ignored: 4 });

  const leads = await db.query<{ phone_e164: string; dnd_status: string; dnd_checked_at: Date | null }>(
    `select phone_e164, dnd_status, dnd_checked_at from public.leads where tenant_id = $1`,
    [s.tenantId],
  );
  const byPhone = new Map(leads.map((l) => [l.phone_e164, l]));
  assert.equal(byPhone.get(pBlocked)?.dnd_status, 'blocked');
  assert.equal(byPhone.get(pBlocked)?.dnd_checked_at?.toISOString(), checkedAt);
  assert.equal(byPhone.get(pClear)?.dnd_status, 'clear');
  assert.equal(byPhone.get(pClear)?.dnd_checked_at?.toISOString(), checkedAt);
  assert.equal(byPhone.get(pDeleted)?.dnd_status, 'unknown');
  assert.equal(byPhone.get(pDeleted)?.dnd_checked_at, null);
});
