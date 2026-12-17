import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { parseLead } from '../../src/leads/sources.ts';
import { hmacHex } from '../../src/lib/crypto.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function createInstantCampaign(tenantId: string, agentId: string, phoneNumberId: string, kind: 'instant' | 'bulk' = 'instant'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into public.campaigns
      (id, tenant_id, name, kind, mission, purpose, agent_id, phone_number_id, status, priority, max_concurrent, window_start, window_end, days_of_week)
     values ($1, $2, $3, $4, 'admissions', 'promotional', $5, $6, 'running', $7, 5, '09:00', '20:00', '{1,2,3,4,5,6,7}')`,
    [id, tenantId, kind === 'instant' ? 'Instant Web' : 'Bulk List', kind, agentId, phoneNumberId, kind === 'instant' ? 9 : 5],
  );
  return id;
}

function tokenFromUrl(ingestUrl: string): string {
  const u = new URL(ingestUrl);
  const parts = u.pathname.split('/');
  return parts[parts.length - 1]!;
}

test('parseLead supports generic, website_form, meta_lead_ads, and google_ads payloads', async () => {
  const g = await parseLead(
    'generic',
    { external_id: 'ext-1', phone: '9876543210', name: 'Asha', attributes: { course: 'B.Tech' } },
    {},
    { fetchMeta: async () => ({}) },
  );
  assert.equal(g.external_id, 'ext-1');
  assert.equal(g.phone, '9876543210');
  assert.equal(g.name, 'Asha');
  assert.equal(g.attributes.course, 'B.Tech');

  const w = await parseLead(
    'website_form',
    { submission_id: 'sub-9', your_mobile: '+91 98765-43211', full_name: 'Ravi', city: 'Hyderabad' },
    { external_id: 'submission_id', phone: 'your_mobile', name: 'full_name' },
    { fetchMeta: async () => ({}) },
  );
  assert.equal(w.external_id, 'sub-9');
  assert.equal(w.phone, '+91 98765-43211');
  assert.equal(w.name, 'Ravi');
  assert.equal(w.attributes.city, 'Hyderabad');

  let fetchedId = '';
  const m = await parseLead(
    'meta_lead_ads',
    { entry: [{ changes: [{ field: 'leadgen', value: { leadgen_id: 'lg-777' } }] }] },
    { phone: 'mobile_no', name: 'student_name' },
    {
      fetchMeta: async (id) => {
        fetchedId = id;
        return { mobile_no: '9876543212', student_name: 'Meera', branch: 'CSE' };
      },
    },
  );
  assert.equal(fetchedId, 'lg-777');
  assert.equal(m.external_id, 'lg-777');
  assert.equal(m.phone, '9876543212');
  assert.equal(m.name, 'Meera');
  assert.equal(m.attributes.branch, 'CSE');

  const ga = await parseLead(
    'google_ads',
    {
      lead_id: 'gads-55',
      google_key: 'sec',
      user_column_data: [
        { column_id: 'FULL_NAME', string_value: 'Kiran', column_name: 'Full Name' },
        { column_id: 'PHONE_NUMBER', string_value: '9876543213', column_name: 'Phone Number' },
        { column_id: 'EMAIL', string_value: 'kiran@example.test', column_name: 'Email' },
      ],
    },
    {},
    { fetchMeta: async () => ({}) },
  );
  assert.equal(ga.external_id, 'gads-55');
  assert.equal(ga.phone, '9876543213');
  assert.equal(ga.name, 'Kiran');
  assert.equal(ga.attributes.Email, 'kiran@example.test');
});

test('lead-sources CRUD enforces admin + api_ingest, hides secrets/tokens on list, and replaces token cleanly', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const adminH = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };
  const supH = { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId };
  const campId = await createInstantCampaign(s.tenantId, s.agentId, s.numberId);

  // Supervisor -> 403
  const supRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: supH,
    payload: { kind: 'generic', label: 'Web', campaign_id: campId, field_map: {} },
  });
  assert.equal(supRes.statusCode, 403);

  // Create source
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: adminH,
    payload: { kind: 'generic', label: 'Landing Page', campaign_id: campId, field_map: { phone: 'phone', name: 'name' } },
  });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json();
  assert.ok(created.id);
  assert.match(created.ingest_url, /\/hooks\/leads\/[A-Za-z0-9_-]{32,}/);
  const firstToken = tokenFromUrl(created.ingest_url);

  // List hides token_hash and secrets
  const listRes = await app.inject({ method: 'GET', url: '/api/v1/lead-sources', headers: adminH });
  assert.equal(listRes.statusCode, 200);
  const item = listRes.json().items.find((x: { id: string }) => x.id === created.id);
  assert.ok(item);
  assert.equal(item.label, 'Landing Page');
  assert.equal('token_hash' in item, false);
  assert.equal('ingest_url' in item, false);
  assert.equal('secret_id' in item, false);

  // Rotate token with new_token: true
  const rotRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/lead-sources/${created.id}`,
    headers: adminH,
    payload: { new_token: true, label: 'Landing v2' },
  });
  assert.equal(rotRes.statusCode, 200);
  const rotated = rotRes.json();
  const secondToken = tokenFromUrl(rotated.ingest_url);
  assert.notEqual(secondToken, firstToken);

  // Old token fails (404), new token succeeds (200)
  const oldPost = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${firstToken}`,
    payload: { external_id: 'e1', phone: '9876543210', name: 'Asha' },
  });
  assert.equal(oldPost.statusCode, 404);

  const newPost = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${secondToken}`,
    payload: { external_id: 'e1', phone: '9876543210', name: 'Asha' },
  });
  assert.equal(newPost.statusCode, 200);
  assert.deepEqual(newPost.json(), { ok: true });
});

test('same external_id three times concurrently -> one lead, one campaign row, 200 each, under 300 ms, and bad phone counts invalid', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  // Monday 12:30 IST (within 09:00-20:00)
  deps.fake.clock.set(new Date('2026-12-14T07:00:00Z'));
  const app = buildServer(deps, { checkReplies: true });
  const adminH = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };
  const campId = await createInstantCampaign(s.tenantId, s.agentId, s.numberId);

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: adminH,
    payload: { kind: 'website_form', label: 'Site Form', campaign_id: campId, field_map: { phone: 'mobile', name: 'name' } },
  });
  const token = tokenFromUrl(createRes.json().ingest_url);

  const t0 = performance.now();
  const responses = await Promise.all([
    app.inject({ method: 'POST', url: `/hooks/leads/${token}`, payload: { external_id: 'dup-100', mobile: '9876543288', name: 'Sita' } }),
    app.inject({ method: 'POST', url: `/hooks/leads/${token}`, payload: { external_id: 'dup-100', mobile: '9876543288', name: 'Sita' } }),
    app.inject({ method: 'POST', url: `/hooks/leads/${token}`, payload: { external_id: 'dup-100', mobile: '9876543288', name: 'Sita' } }),
  ]);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 300, `expected < 300 ms, got ${elapsedMs} ms`);
  for (const r of responses) {
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { ok: true });
  }

  const leads = await db.query<{ id: string }>(
    `select id from public.leads where tenant_id = $1 and phone_e164 = '+919876543288'`,
    [s.tenantId],
  );
  assert.equal(leads.length, 1);

  const clRows = await db.query<{ id: string }>(
    `select id from public.campaign_leads where campaign_id = $1 and lead_id = $2`,
    [campId, leads[0]!.id],
  );
  assert.equal(clRows.length, 1);

  // Bad phone stores nothing and returns 200 with invalid counted
  const badRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    payload: { external_id: 'bad-1', mobile: '12345', name: 'Bad' },
  });
  assert.equal(badRes.statusCode, 200);
  assert.deepEqual(badRes.json(), { ok: true });

  const badLeads = await db.query(`select 1 from public.leads where tenant_id = $1 and name = 'Bad'`, [s.tenantId]);
  assert.equal(badLeads.length, 0);

  const listRes = await app.inject({ method: 'GET', url: '/api/v1/lead-sources', headers: adminH });
  const src = listRes.json().items[0];
  assert.equal(src.counts.accepted, 1);
  assert.equal(src.counts.invalid, 1);
});

test('Meta Lead Ads verifies GET challenge, checks X-Hub-Signature-256, and fetches Graph API via retry-safe path', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const graphCalls: string[] = [];
  let failNextGraph = true;

  const metaFetch = async (url: string) => {
    graphCalls.push(url);
    if (failNextGraph) {
      failNextGraph = false;
      return { status: 500, body: Buffer.from('{"error":"temp"}') };
    }
    return {
      status: 200,
      body: Buffer.from(
        JSON.stringify({
          id: 'lg-900',
          field_data: [
            { name: 'phone_number', values: ['+919876543277'] },
            { name: 'full_name', values: ['Meta Lead'] },
          ],
        }),
      ),
    };
  };

  const app = buildServer(deps, { checkReplies: true, metaFetch });
  const adminH = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };
  const campId = await createInstantCampaign(s.tenantId, s.agentId, s.numberId);

  const appSecret = 'meta-app-secret-xyz';
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: adminH,
    payload: {
      kind: 'meta_lead_ads',
      label: 'FB Ads',
      campaign_id: campId,
      field_map: { phone: 'phone_number', name: 'full_name' },
      app_secret: appSecret,
      page_access_token: 'page-tok-123',
    },
  });
  assert.equal(createRes.statusCode, 200);
  const token = tokenFromUrl(createRes.json().ingest_url);

  // GET challenge
  const badChal = await app.inject({
    method: 'GET',
    url: `/hooks/leads/${token}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=hello123`,
  });
  assert.equal(badChal.statusCode, 403);

  const okChal = await app.inject({
    method: 'GET',
    url: `/hooks/leads/${token}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=hello123`,
  });
  assert.equal(okChal.statusCode, 200);
  assert.equal(okChal.body, 'hello123');

  const rawBody = JSON.stringify({
    object: 'page',
    entry: [{ id: 'p1', changes: [{ field: 'leadgen', value: { leadgen_id: 'lg-900' } }] }],
  });
  const goodSig = `sha256=${hmacHex(appSecret, rawBody)}`;

  // Bad signature -> 401
  const badSigRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
    payload: rawBody,
  });
  assert.equal(badSigRes.statusCode, 401);

  // First try: Graph API 500 -> returns 502 so Meta retries, nothing saved yet
  const failRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': goodSig },
    payload: rawBody,
  });
  assert.equal(failRes.statusCode, 502);

  // Retry succeeds
  const okRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': goodSig },
    payload: rawBody,
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(graphCalls.length, 2);

  // Duplicate delivery after success -> 200 without hitting Graph API again
  const dupRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': goodSig },
    payload: rawBody,
  });
  assert.equal(dupRes.statusCode, 200);
  assert.equal(graphCalls.length, 2);

  const [lead] = await db.query<{ name: string }>(
    `select name from public.leads where tenant_id = $1 and phone_e164 = '+919876543277'`,
    [s.tenantId],
  );
  assert.equal(lead?.name, 'Meta Lead');
});

test('Google Ads checks google_key, instant campaign restarts finished lead on new enquiry, night schedules at opening, and missing api_ingest stores without calling', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const adminH = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };

  // Bulk campaign (priority 5) and Instant campaign (priority 9)
  const bulkCamp = await createInstantCampaign(s.tenantId, s.agentId, s.numberId, 'bulk');
  const instCamp = await createInstantCampaign(s.tenantId, s.agentId, s.numberId, 'instant');

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: adminH,
    payload: {
      kind: 'google_ads',
      label: 'Google Form',
      campaign_id: instCamp,
      field_map: {},
      app_secret: 'g-secret-key',
    },
  });
  const token = tokenFromUrl(createRes.json().ingest_url);

  // Wrong google_key -> 401
  const badKey = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    payload: {
      lead_id: 'g-1',
      google_key: 'wrong-key',
      user_column_data: [{ column_id: 'PHONE_NUMBER', string_value: '9876543266' }],
    },
  });
  assert.equal(badKey.statusCode, 401);

  // Night enquiry (23:30 IST = 18:00Z on 2026-12-14 Mon) -> queued for next legal promotional opening (10:00 IST = 04:30Z on 2026-12-15 Tue)
  deps.fake.clock.set(new Date('2026-12-14T18:00:00Z'));
  const nightRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    payload: {
      lead_id: 'g-1',
      google_key: 'g-secret-key',
      user_column_data: [
        { column_id: 'PHONE_NUMBER', string_value: '9876543266' },
        { column_id: 'FULL_NAME', string_value: 'Night Enquirer' },
      ],
    },
  });
  assert.equal(nightRes.statusCode, 200);

  const [leadRow] = await db.query<{ id: string }>(
    `select id from public.leads where tenant_id = $1 and phone_e164 = '+919876543266'`,
    [s.tenantId],
  );
  const [clNight] = await db.query<{ state: string; next_attempt_at: Date }>(
    `select state, next_attempt_at from public.campaign_leads where campaign_id = $1 and lead_id = $2`,
    [instCamp, leadRow!.id],
  );
  assert.equal(clNight!.state, 'pending');
  // 2026-12-15 10:00 IST = 2026-12-15T04:30:00Z (clamped to promotional earliest 10:00)
  assert.equal(clNight!.next_attempt_at.toISOString(), '2026-12-15T04:30:00.000Z');

  // Put a bulk lead at the same opening time and verify instant campaign is claimed first by app.claim_dials
  const [bulkLead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, consent_basis, consent_proof)
     values ($1, '+919876543267', 'Bulk Person', 'explicit', 'csv') returning id`,
    [s.tenantId],
  );
  await db.query(`select app.add_campaign_lead($1, $2, $3, $4::timestamptz, 1, '{}'::jsonb, false)`, [
    s.tenantId,
    bulkCamp,
    bulkLead!.id,
    '2026-12-15T04:30:00.000Z',
  ]);
  const claimedAll = await db.query<{ tenant_id: string; campaign_id: string; lead_id: string }>(
    `select tenant_id, campaign_id, lead_id from app.claim_dials(20, '2026-12-15T04:30:01Z')`,
  );
  const claimedForTenant = claimedAll.filter((r) => r.tenant_id === s.tenantId);
  assert.ok(claimedForTenant.length >= 1);
  assert.equal(claimedForTenant[0]!.campaign_id, instCamp);
  assert.equal(claimedForTenant[0]!.lead_id, leadRow!.id);

  // Mark lead 'done' (simulating completed call), then a NEW enquiry (different lead_id) restarts it via p_restart => true
  await db.query(`update public.campaign_leads set state = 'done', attempts = 1, outcome = 'visited' where campaign_id = $1 and lead_id = $2`, [
    instCamp,
    leadRow!.id,
  ]);
  deps.fake.clock.set(new Date('2026-12-16T07:00:00Z')); // Daytime IST
  const restartRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    payload: {
      lead_id: 'g-2',
      google_key: 'g-secret-key',
      user_column_data: [{ column_id: 'PHONE_NUMBER', string_value: '9876543266' }],
    },
  });
  assert.equal(restartRes.statusCode, 200);
  const [clRestarted] = await db.query<{ state: string; attempts: number }>(
    `select state, attempts from public.campaign_leads where campaign_id = $1 and lead_id = $2`,
    [instCamp, leadRow!.id],
  );
  assert.equal(clRestarted!.state, 'pending');
  assert.equal(clRestarted!.attempts, 0);

  // Without api_ingest feature: POST /hooks/leads/:token stores the lead, but does NOT add to campaign
  await db.query(`update public.tenant_limits set features = array['campaigns'] where tenant_id = $1`, [s.tenantId]);
  const noFeatRes = await app.inject({
    method: 'POST',
    url: `/hooks/leads/${token}`,
    payload: {
      lead_id: 'g-3',
      google_key: 'g-secret-key',
      user_column_data: [{ column_id: 'PHONE_NUMBER', string_value: '9876543268' }],
    },
  });
  assert.equal(noFeatRes.statusCode, 200);
  const [storedOnly] = await db.query<{ id: string }>(
    `select id from public.leads where tenant_id = $1 and phone_e164 = '+919876543268'`,
    [s.tenantId],
  );
  assert.ok(storedOnly);
  const inCamp = await db.query(`select 1 from public.campaign_leads where campaign_id = $1 and lead_id = $2`, [instCamp, storedOnly!.id]);
  assert.equal(inCamp.length, 0);
});
