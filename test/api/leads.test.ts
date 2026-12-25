import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addUser(tenantId: string, role: 'telecaller' | 'viewer' | 'supervisor' | 'admin') {
  const tag = randomUUID().slice(0, 8);
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`${role}-${tag}@example.test`],
  );
  await db.query(`insert into public.memberships(tenant_id, user_id, role) values($1, $2, $3)`, [tenantId, u!.id, role]);
  return u!.id;
}

test('CSV preview, batch create, leads.import job, two phone columns, formula text, and rejected CSV download', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const h = { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId };

  // Upload a UTF-16LE CSV with title row, ; separator, two phone columns, damaged & .0 numbers, and '=' text cell
  const csv = [
    'Register Export December;;;;',
    'Student Name;Primary Mobile;Alt Mobile;Formula;Course',
    'Asha;9876543210.0;9876543211;=1+1;Dance',
    'Ravi;9.87654E+09;9876543212;=CMD;Music',
    'Meera;9123456789;;Plain;Yoga',
  ].join('\n');
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]);
  const storagePath = `${s.tenantId}/${randomUUID()}.csv`;
  await deps.storage.put('lead-uploads', storagePath, buf, 'text/csv');

  // Preview skips title row and guesses phone/name
  const prevRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches/preview',
    headers: h,
    payload: { storage_path: storagePath },
  });
  assert.equal(prevRes.statusCode, 200);
  const prev = prevRes.json();
  assert.deepEqual(prev.columns, ['Student Name', 'Primary Mobile', 'Alt Mobile', 'Formula', 'Course']);
  assert.equal(prev.guess.phone, 'Primary Mobile');
  assert.equal(prev.guess.name, 'Student Name');
  assert.equal(prev.sample.length, 3);

  // Consent basis is required (missing -> 422)
  const noConsent = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: h,
    payload: { source: 'csv', label: 'Dec CSV', storage_paths: [storagePath], consent_note: 'missing basis' },
  });
  assert.equal(noConsent.statusCode, 422);

  // Create batch (idempotent)
  const idem = randomUUID();
  const createBody = {
    source: 'csv',
    label: 'Dec CSV',
    storage_paths: [storagePath],
    column_map: prev.guess,
    consent_basis: 'explicit',
    consent_note: 'Walk-in register signed',
  };
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: { ...h, 'idempotency-key': idem },
    payload: createBody,
  });
  assert.equal(createRes.statusCode, 200);
  const batch = createRes.json();
  assert.equal(batch.status, 'uploaded');

  const replayRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: { ...h, 'idempotency-key': idem },
    payload: createBody,
  });
  assert.equal(replayRes.json().id, batch.id);

  // Run leads.import worker handler
  assert.ok(handlers['leads.import']);
  await handlers['leads.import']({ batch_id: batch.id }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });

  // Verify batch counts, status, and batch.progress event
  const batchesRes = await app.inject({ method: 'GET', url: '/api/v1/lead-batches', headers: h });
  assert.equal(batchesRes.statusCode, 200);
  const updatedBatch = batchesRes.json().items.find((b: { id: string }) => b.id === batch.id);
  assert.equal(updatedBatch.status, 'ready');
  assert.equal(updatedBatch.counts.accepted, 2);
  assert.equal(updatedBatch.counts.invalid, 1);
  assert.ok(deps.fake.realtime.some((e) => e.event === 'batch.progress' && (e.payload as { batch_id: string }).batch_id === batch.id));

  // Verify two phone columns kept & '=' cell stored as text
  const [asha] = await db.query<{ phone_e164: string; attributes: Record<string, string> }>(
    `select phone_e164, attributes from public.leads where tenant_id = $1 and phone_e164 = '+919876543210'`,
    [s.tenantId],
  );
  assert.equal(asha!.attributes['Alt Mobile'], '9876543211');
  assert.equal(asha!.attributes.Formula, '=1+1');
  assert.equal(asha!.attributes.Course, 'Dance');

  // Rejected rows CSV contains original cells + reason
  const rejRes = await app.inject({
    method: 'GET',
    url: `/api/v1/lead-batches/${batch.id}/rejected`,
    headers: h,
  });
  assert.equal(rejRes.statusCode, 200);
  assert.match(rejRes.headers['content-type'] ?? '', /text\/csv/);
  assert.match(rejRes.body, /Ravi/);
  assert.match(rejRes.body, /9\.87654E\+09/);
  assert.match(rejRes.body, /=CMD/);
  assert.match(rejRes.body, /scientific/i);
});

test('max_leads stops import with a partial result that says so, and photo batch checks ocr feature', async () => {
  const s = await seedTenant(db, { leads: 2 });
  await db.query(`update public.tenant_limits set max_leads = 3, features = array['campaigns'] where tenant_id = $1`, [s.tenantId]);
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const h = { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId };

  // Photo without 'ocr' feature -> 403
  const photoPath = `${s.tenantId}/${randomUUID()}.jpg`;
  await deps.storage.put('lead-uploads', photoPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg');
  const photoRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: h,
    payload: { source: 'photo', storage_paths: [photoPath], consent_basis: 'explicit', consent_note: 'Register' },
  });
  assert.equal(photoRes.statusCode, 403);

  // CSV with 3 new leads when only 1 lead room remains (max_leads = 3, already have 2)
  const csvPath = `${s.tenantId}/${randomUUID()}.csv`;
  const csv = 'Name,Phone\nOne,9876543201\nTwo,9876543202\nThree,9876543203\n';
  await deps.storage.put('lead-uploads', csvPath, Buffer.from(csv), 'text/csv');
  const batchRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: h,
    payload: { source: 'csv', label: 'Limit test', storage_paths: [csvPath], consent_basis: 'explicit', consent_note: 'Form' },
  });
  assert.equal(batchRes.statusCode, 200);
  const batchId = batchRes.json().id;

  await handlers['leads.import']!({ batch_id: batchId }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });

  const [countRow] = await db.query<{ n: number }>(`select count(*)::int as n from public.leads where tenant_id = $1 and deleted_at is null`, [s.tenantId]);
  assert.equal(countRow!.n, 3);

  const list = await app.inject({ method: 'GET', url: '/api/v1/lead-batches', headers: h });
  const b = list.json().items.find((x: { id: string }) => x.id === batchId);
  assert.equal(b.status, 'ready');
  assert.equal(b.counts.accepted, 1);
  assert.match(b.error ?? '', /3|limit/i);
});

test('viewer gets server-masked phones, telecaller sees only own leads, and GET /leads/:id returns full timeline in < 100 ms', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const other = await seedTenant(db, { leads: 1 });
  const telecallerA = await addUser(s.tenantId, 'telecaller');
  const telecallerB = await addUser(s.tenantId, 'telecaller');
  const viewerId = await addUser(s.tenantId, 'viewer');

  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const tcToken = deps.fake.signIn(telecallerA);
  const viewToken = deps.fake.signIn(viewerId);

  const [leadA] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, assigned_to, consent_basis, consent_proof)
     values ($1, '+919876543210', 'Asha Rao', $2, 'explicit', 'Signed') returning id`,
    [s.tenantId, telecallerA],
  );
  const [leadB] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, assigned_to, consent_basis)
     values ($1, '+919123456789', 'Bala', $2, 'none') returning id`,
    [s.tenantId, telecallerB],
  );

  // Viewer gets masked phone on list and detail
  const viewList = await app.inject({
    method: 'GET',
    url: '/api/v1/leads',
    headers: { authorization: `Bearer ${viewToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(viewList.statusCode, 200);
  assert.equal(viewList.json().items.length, 2);
  for (const item of viewList.json().items) {
    assert.match(item.phone_e164, /^\+91\*+\d{4}$/);
  }

  // Telecaller sees only own lead
  const tcList = await app.inject({
    method: 'GET',
    url: '/api/v1/leads',
    headers: { authorization: `Bearer ${tcToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(tcList.statusCode, 200);
  assert.equal(tcList.json().items.length, 1);
  assert.equal(tcList.json().items[0].id, leadA!.id);
  assert.equal(tcList.json().items[0].phone_e164, '+919876543210');

  // Telecaller cannot read or patch leadB
  const tcOtherGet = await app.inject({
    method: 'GET',
    url: `/api/v1/leads/${leadB!.id}`,
    headers: { authorization: `Bearer ${tcToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(tcOtherGet.statusCode, 403);

  const tcOtherPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/leads/${leadB!.id}`,
    headers: { authorization: `Bearer ${tcToken}`, 'x-tenant-id': s.tenantId },
    payload: { stage: 'interested' },
  });
  assert.equal(tcOtherPatch.statusCode, 403);

  // Telecaller can patch own lead; viewer cannot patch
  const tcOwnPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/leads/${leadA!.id}`,
    headers: { authorization: `Bearer ${tcToken}`, 'x-tenant-id': s.tenantId },
    payload: { stage: 'interested', attributes: { note: 'wants callback' } },
  });
  assert.equal(tcOwnPatch.statusCode, 200);

  const viewPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/leads/${leadA!.id}`,
    headers: { authorization: `Bearer ${viewToken}`, 'x-tenant-id': s.tenantId },
    payload: { stage: 'lost' },
  });
  assert.equal(viewPatch.statusCode, 403);

  // Populate calls, messages, bookings (appointments), tasks, chats, dnc_registry for leadA timeline
  const [cal] = await db.query<{ id: string }>(`insert into public.calendars(tenant_id, name) values($1, 'Main') returning id`, [s.tenantId]);
  const [call] = await db.query<{ id: string }>(
    `insert into public.calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, summary, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543210', 'completed', 'booked', 'Asked for demo', '2026-12-10T10:00:00Z') returning id`,
    [s.tenantId, leadA!.id, s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  await db.query(
    `insert into public.messages (tenant_id, call_id, lead_id, channel, to_e164, status, idempotency_key, created_at)
     values ($1, $2, $3, 'whatsapp', '+919876543210', 'delivered', $4, '2026-12-10T10:05:00Z')`,
    [s.tenantId, call!.id, leadA!.id, `msg-${randomUUID()}`],
  );
  await db.query(
    `insert into public.appointments (tenant_id, calendar_id, lead_id, call_id, starts_at, status, created_at)
     values ($1, $2, $3, $4, '2026-12-12T11:00:00Z', 'confirmed', '2026-12-10T10:10:00Z')`,
    [s.tenantId, cal!.id, leadA!.id, call!.id],
  );
  await db.query(
    `insert into public.tasks (tenant_id, kind, title, detail, lead_id, call_id, created_at)
     values ($1, 'callback', 'Call back evening', 'Parent requested 5pm', $2, $3, '2026-12-10T10:15:00Z')`,
    [s.tenantId, leadA!.id, call!.id],
  );
  await db.query(
    `insert into public.chats (tenant_id, lead_id, agent_id, mission, status, last_customer_at, created_at)
     values ($1, $2, $3, 'invite_visit', 'agent', '2026-12-10T10:20:00Z', '2026-12-10T10:20:00Z')`,
    [s.tenantId, leadA!.id, s.agentId],
  );
  await db.query(
    `insert into public.dnc_registry (tenant_id, phone_e164, reason, created_at)
     values ($1, '+919876543210', 'caller_request', '2026-12-10T10:25:00Z')`,
    [s.tenantId],
  );

  // Measure GET /leads/:id timeline speed (< 100 ms) and order (newest first)
  const t0 = performance.now();
  const detailRes = await app.inject({
    method: 'GET',
    url: `/api/v1/leads/${leadA!.id}`,
    headers: { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId },
  });
  const ms = performance.now() - t0;
  assert.equal(detailRes.statusCode, 200);
  assert.ok(ms < 100, `GET /leads/:id took ${ms.toFixed(1)} ms (limit 100 ms)`);

  const detail = detailRes.json();
  assert.equal(detail.lead.do_not_call, true);
  assert.equal(detail.lead.last_call.id, call!.id);
  const kinds = detail.timeline.map((t: { kind: string }) => t.kind);
  for (const k of ['created', 'call', 'message', 'booking', 'task', 'chat', 'do_not_call']) {
    assert.ok(kinds.includes(k), `missing timeline kind ${k}`);
  }
  for (let i = 1; i < detail.timeline.length; i++) {
    assert.ok(detail.timeline[i - 1].at >= detail.timeline[i].at, 'timeline must be newest first');
  }

  // Viewer detail masks phone
  const viewDetail = await app.inject({
    method: 'GET',
    url: `/api/v1/leads/${leadA!.id}`,
    headers: { authorization: `Bearer ${viewToken}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(viewDetail.statusCode, 200);
  assert.equal(viewDetail.json().lead.phone_e164, '+91******3210');

  // Cross-tenant access -> 404
  const crossRes = await app.inject({
    method: 'GET',
    url: `/api/v1/leads/${leadA!.id}`,
    headers: { authorization: `Bearer ${deps.fake.signIn(other.supervisorId)}`, 'x-tenant-id': other.tenantId },
  });
  assert.equal(crossRes.statusCode, 404);
});

test('XLSX preview & leads.import plus manual batch creation work end-to-end', async () => {
  const { buildTestXlsx } = await import('../helpers/xlsx.ts');
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const supToken = deps.fake.signIn(s.supervisorId);
  const h = { authorization: `Bearer ${supToken}`, 'x-tenant-id': s.tenantId };

  const xlsxBuf = buildTestXlsx([
    ['Parent', 'Mobile', 'City'],
    ['Kavya', 9876501234, 'Vizag'],
    ['Invalid', '1234', 'Pune'],
  ]);
  const xlsxPath = `${s.tenantId}/${randomUUID()}.xlsx`;
  await deps.storage.put('lead-uploads', xlsxPath, xlsxBuf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

  const prev = await app.inject({ method: 'POST', url: '/api/v1/lead-batches/preview', headers: h, payload: { storage_path: xlsxPath } });
  assert.equal(prev.statusCode, 200);
  assert.equal(prev.json().guess.phone, 'Mobile');

  const create = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: h,
    payload: { source: 'xlsx', label: 'Excel list', storage_paths: [xlsxPath], consent_basis: 'digital_inquiry', consent_note: 'Web form' },
  });
  assert.equal(create.statusCode, 200);
  const batchId = create.json().id;

  await handlers['leads.import']!({ batch_id: batchId }, { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });

  const leadsRes = await app.inject({ method: 'GET', url: `/api/v1/leads?batch_id=${batchId}`, headers: h });
  assert.equal(leadsRes.statusCode, 200);
  assert.equal(leadsRes.json().items.length, 1);
  assert.equal(leadsRes.json().items[0].phone_e164, '+919876501234');
  assert.equal(leadsRes.json().items[0].attributes.City, 'Vizag');

  // Manual inline batch
  const manualRes = await app.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: h,
    payload: {
      source: 'manual',
      label: 'Pasted',
      rows: [{ phone: '9876501235', name: 'Suresh', attributes: { course: 'Piano' } }],
      consent_basis: 'explicit',
      consent_note: 'Called office',
    },
  });
  assert.equal(manualRes.statusCode, 200);
  assert.equal(manualRes.json().status, 'ready');
  assert.equal(manualRes.json().counts.accepted, 1);
});

test('paging through leads, tasks, do-not-call numbers and campaigns shows every row once, also when one import gave them all the same time', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const headers = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };
  const at = '2026-12-10T10:00:00.123456Z';
  await db.query(`insert into leads (tenant_id, phone_e164, name, created_at) select $1, '+9198111' || lpad(i::text, 5, '0'), 'L' || i, $2 from generate_series(1, 7) i`, [s.tenantId, at]);
  await db.query(`insert into dnc_registry (tenant_id, phone_e164, reason, created_at) select $1, '+9198222' || lpad(i::text, 5, '0'), 'admin', $2 from generate_series(1, 7) i`, [s.tenantId, at]);
  await db.query(`insert into tasks (tenant_id, kind, title, due_at, created_at) select $1, 'question', 'T' || i, $2, $2 from generate_series(1, 7) i`, [s.tenantId, at]);
  await db.query(`insert into lead_batches (tenant_id, source, label, consent_basis, consent_note, status, created_at) select $1, 'csv', 'B' || i, 'explicit', 'x', 'ready', $2 from generate_series(1, 7) i`, [s.tenantId, at]);
  await db.query(`insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, created_at) select $1, 'C' || i, 'invite', 'promotional', $3, $4, $2 from generate_series(1, 7) i`, [s.tenantId, at, s.agentId, s.numberId]);
  for (const url of ['/api/v1/leads?', '/api/v1/dnc?', '/api/v1/tasks?status=open&', '/api/v1/lead-batches?', '/api/v1/campaigns?']) {
    const seen: string[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const r = await app.inject({ method: 'GET', url: `${url}limit=3${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, headers });
      assert.equal(r.statusCode, 200, `${url} ${r.body}`);
      seen.push(...r.json().items.map((x: { id?: string; phone_e164: string }) => x.id ?? x.phone_e164));
      cursor = r.json().next_cursor ?? '';
      if (!cursor) break;
    }
    assert.equal(seen.length, 7, `${url} shows ${seen.length} of 7`);
    assert.equal(new Set(seen).size, 7, url);
  }
});
