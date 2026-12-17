import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addUser(tenantId: string, role: 'viewer' | 'telecaller' | 'supervisor' | 'admin'): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`${role}-${tag}@example.test`],
  );
  await db.query(
    `insert into public.memberships(tenant_id, user_id, role) values($1, $2, $3)`,
    [tenantId, u!.id, role],
  );
  return u!.id;
}

async function createBatch(
  tenantId: string,
  paths: string[],
  status = 'needs_review',
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, consent_basis, consent_note, status, counts)
     values ($1, $2, 'photo', 'Register batch', $3::text[], 'explicit', 'Signed register', $4, '{}'::jsonb)`,
    [id, tenantId, paths, status],
  );
  return id;
}

async function insertOcrRow(o: {
  tenantId: string;
  batchId: string;
  imagePath: string;
  rowIndex: number;
  rawText?: string;
  phoneCandidate?: string | null;
  phoneE164?: string | null;
  name?: string;
  attributes?: Record<string, string>;
  digitConfidence?: number[];
  confidence?: number;
  status?: 'auto_accepted' | 'needs_review' | 'accepted' | 'rejected' | 'duplicate' | 'invalid';
  isAudit?: boolean;
  auditDigits?: string | null;
}): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into public.ocr_extractions
      (id, tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, phone_e164, name, attributes,
       digit_confidence, confidence, bbox, status, is_audit, audit_digits)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::real[], $12, $13::jsonb, $14, $15, $16)`,
    [
      id,
      o.tenantId,
      o.batchId,
      o.imagePath,
      o.rowIndex,
      o.rawText ?? `Row ${o.rowIndex}`,
      o.phoneCandidate ?? '987654321?',
      o.phoneE164 ?? null,
      o.name ?? 'Lead Name',
      JSON.stringify(o.attributes ?? { course: 'Dance' }),
      o.digitConfidence ?? [0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.6],
      o.confidence ?? 0.6,
      JSON.stringify({ x: 0.05, y: 0.1 * (o.rowIndex + 1), w: 0.8, h: 0.05 }),
      o.status ?? 'needs_review',
      o.isAudit ?? false,
      o.auditDigits ?? null,
    ],
  );
  return id;
}

test('GET /lead-batches/:id/rows enforces supervisor role, signs 10-min image URLs, paginates needs_review rows, and hides audit flags', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const other = await seedTenant(db, { leads: 0 });
  const viewerId = await addUser(s.tenantId, 'viewer');
  const teleId = await addUser(s.tenantId, 'telecaller');

  const signCalls: Array<{ bucket: string; path: string; seconds: number }> = [];
  const deps = fakeDeps({ db });
  const origSignDownload = deps.storage.signDownload;
  deps.storage.signDownload = async (b, p, seconds) => {
    signCalls.push({ bucket: b, path: p, seconds });
    return `${await origSignDownload(b, p, seconds)}?exp=${seconds}`;
  };

  const app = buildServer(deps, { checkReplies: true });
  const img1 = `${s.tenantId}/page-1.jpg`;
  const img2 = `${s.tenantId}/page-2.jpg`;
  const batchId = await createBatch(s.tenantId, [img1, img2]);

  // One auto_accepted row (must NOT appear in review queue)
  await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img1,
    rowIndex: 0,
    phoneCandidate: '9876543200',
    phoneE164: '+919876543200',
    status: 'auto_accepted',
  });
  // Three needs_review rows across 2 images, including one hidden audit row
  const r1 = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img1,
    rowIndex: 1,
    phoneCandidate: '987654321?',
    name: 'Asha',
  });
  const rAudit = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img1,
    rowIndex: 2,
    phoneCandidate: '9876543211',
    name: 'Audit Row',
    digitConfidence: Array(10).fill(0.99),
    confidence: 0.99,
    isAudit: true,
    auditDigits: '9876543211',
  });
  const r3 = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img2,
    rowIndex: 0,
    phoneCandidate: '987654322?',
    name: 'Ravi',
  });

  // Viewer & telecaller -> 403; wrong tenant -> 404
  const vRes = await app.inject({
    method: 'GET',
    url: `/api/v1/lead-batches/${batchId}/rows`,
    headers: { authorization: `Bearer ${deps.fake.signIn(viewerId)}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(vRes.statusCode, 403);

  const tRes = await app.inject({
    method: 'GET',
    url: `/api/v1/lead-batches/${batchId}/rows`,
    headers: { authorization: `Bearer ${deps.fake.signIn(teleId)}`, 'x-tenant-id': s.tenantId },
  });
  assert.equal(tRes.statusCode, 403);

  const crossRes = await app.inject({
    method: 'GET',
    url: `/api/v1/lead-batches/${batchId}/rows`,
    headers: { authorization: `Bearer ${deps.fake.signIn(other.supervisorId)}`, 'x-tenant-id': other.tenantId },
  });
  assert.equal(crossRes.statusCode, 404);

  // Paginate as supervisor with limit=2
  const supH = { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId };
  const p1 = await app.inject({ method: 'GET', url: `/api/v1/lead-batches/${batchId}/rows?limit=2`, headers: supH });
  assert.equal(p1.statusCode, 200);
  const body1 = p1.json();
  assert.equal(body1.items.length, 2);
  assert.ok(body1.next_cursor);
  assert.deepEqual(body1.items.map((x: { id: string }) => x.id), [r1, rAudit]);

  // Hidden audit row has no audit fields and looks like any normal row
  const auditItem = body1.items[1];
  assert.equal('is_audit' in auditItem, false);
  assert.equal('audit_digits' in auditItem, false);
  assert.equal(auditItem.status, 'needs_review');
  assert.equal(auditItem.image_url, `memory://lead-uploads/${img1}?exp=600`);

  // Signed URL expiry is exactly 600 seconds (10 minutes)
  assert.ok(signCalls.length >= 1);
  assert.ok(signCalls.every((c) => c.bucket === 'lead-uploads' && c.seconds === 600));

  const p2 = await app.inject({
    method: 'GET',
    url: `/api/v1/lead-batches/${batchId}/rows?limit=2&cursor=${encodeURIComponent(body1.next_cursor)}`,
    headers: supH,
  });
  assert.equal(p2.statusCode, 200);
  const body2 = p2.json();
  assert.equal(body2.items.length, 1);
  assert.equal(body2.items[0].id, r3);
  assert.equal(body2.next_cursor, null);
});

test('POST /ocr-rows/:id/decision creates/merges lead atomically, returns 409 on conflict, and marks batch ready when none left', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const sup2 = await addUser(s.tenantId, 'supervisor');
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const h1 = { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId };
  const h2 = { authorization: `Bearer ${deps.fake.signIn(sup2)}`, 'x-tenant-id': s.tenantId };

  // Pre-existing lead to test merge behavior (must not overwrite existing name)
  const [existing] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, consent_proof)
     values ($1, '+919876543255', 'Existing Kiran', '{"source":"walkin"}'::jsonb, 'existing_customer', 'old')
     returning id`,
    [s.tenantId],
  );

  const img = `${s.tenantId}/batch-accept.jpg`;
  const batchId = await createBatch(s.tenantId, [img]);
  const rNew = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img,
    rowIndex: 0,
    phoneCandidate: '987654324?',
    name: 'Asha',
    attributes: { notes: 'call at 5pm' },
  });
  const rMerge = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img,
    rowIndex: 1,
    phoneCandidate: '987654325?',
    name: 'Kiran New',
    attributes: { interest: 'B.Tech' },
  });
  const rReject = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img,
    rowIndex: 2,
    phoneCandidate: '98765432??',
    name: 'Bad Row',
  });

  // Invalid phone on accept -> 422, row stays needs_review
  const badRes = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${rNew}/decision`,
    headers: h1,
    payload: { action: 'accept', phone: '12345', name: 'Asha' },
  });
  assert.equal(badRes.statusCode, 422);

  // Two supervisors deciding the same row simultaneously -> one succeeds, one gets conflict (409)
  const [resA, resB] = await Promise.all([
    app.inject({
      method: 'POST',
      url: `/api/v1/ocr-rows/${rNew}/decision`,
      headers: h1,
      payload: { action: 'accept', phone: '9876543244', name: 'Asha Devi' },
    }),
    app.inject({
      method: 'POST',
      url: `/api/v1/ocr-rows/${rNew}/decision`,
      headers: h2,
      payload: { action: 'accept', phone: '9876543245', name: 'Other Name' },
    }),
  ]);
  const statuses = [resA.statusCode, resB.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  // Only one lead created with the winning supervisor's values, linked to ocr_extractions
  const winningPhone = resA.statusCode === 200 ? '+919876543244' : '+919876543245';
  const winningName = resA.statusCode === 200 ? 'Asha Devi' : 'Other Name';
  const leadsCreated = await db.query<{ id: string; phone_e164: string; name: string; attributes: Record<string, string>; consent_basis: string }>(
    `select id, phone_e164, name, attributes, consent_basis from public.leads
     where tenant_id = $1 and phone_e164 in ('+919876543244', '+919876543245')`,
    [s.tenantId],
  );
  assert.equal(leadsCreated.length, 1);
  assert.equal(leadsCreated[0]!.phone_e164, winningPhone);
  assert.equal(leadsCreated[0]!.name, winningName);
  assert.equal(leadsCreated[0]!.attributes.notes, 'call at 5pm');
  assert.equal(leadsCreated[0]!.consent_basis, 'explicit');

  const [extNew] = await db.query<{ status: string; lead_id: string | null; reviewed_by: string | null; reviewed_at: Date | null }>(
    `select status, lead_id, reviewed_by, reviewed_at from public.ocr_extractions where id = $1`,
    [rNew],
  );
  assert.equal(extNew!.status, 'accepted');
  assert.equal(extNew!.lead_id, leadsCreated[0]!.id);
  assert.ok(extNew!.reviewed_by);
  assert.ok(extNew!.reviewed_at);

  // Batch is still needs_review because rMerge and rReject remain
  const [midBatch] = await db.query<{ status: string }>(`select status from public.lead_batches where id = $1`, [batchId]);
  assert.equal(midBatch!.status, 'needs_review');

  // Accept rMerge -> merges into existing lead without overwriting name
  const mergeRes = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${rMerge}/decision`,
    headers: h1,
    payload: { action: 'accept', phone: '9876543255', name: 'Kiran New' },
  });
  assert.equal(mergeRes.statusCode, 200);

  const [mergedLead] = await db.query<{ id: string; name: string; attributes: Record<string, string>; consent_basis: string }>(
    `select id, name, attributes, consent_basis from public.leads where id = $1`,
    [existing!.id],
  );
  assert.equal(mergedLead!.name, 'Existing Kiran');
  assert.equal(mergedLead!.attributes.source, 'walkin');
  assert.equal(mergedLead!.attributes.interest, 'B.Tech');
  assert.equal(mergedLead!.consent_basis, 'explicit');

  // Reject rReject -> batch becomes ready with updated counts and batch.progress event
  const rejRes = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${rReject}/decision`,
    headers: h1,
    payload: { action: 'reject' },
  });
  assert.equal(rejRes.statusCode, 200);

  // Second reject on already decided row -> conflict (409)
  const rejAgain = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${rReject}/decision`,
    headers: h2,
    payload: { action: 'reject' },
  });
  assert.equal(rejAgain.statusCode, 409);

  const [doneBatch] = await db.query<{ status: string; counts: Record<string, number> }>(
    `select status, counts from public.lead_batches where id = $1`,
    [batchId],
  );
  assert.equal(doneBatch!.status, 'ready');
  assert.equal(doneBatch!.counts.accepted, 2);
  assert.equal(doneBatch!.counts.review, 0);
  assert.equal(doneBatch!.counts.invalid, 1);

  assert.ok(
    deps.fake.realtime.some(
      (e) =>
        e.event === 'batch.progress' &&
        (e.payload as { batch_id: string; status: string }).batch_id === batchId &&
        (e.payload as { status: string }).status === 'ready',
    ),
  );
});

test('POST /ocr-rows/:id/decision on hidden audit row updates rolling accuracy and disables ocr_auto_accept below 99.5%', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const h = { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId };

  const img = `${s.tenantId}/audit-check.jpg`;
  const batchId = await createBatch(s.tenantId, [img]);

  const auditOk = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img,
    rowIndex: 0,
    phoneCandidate: '9876543210',
    isAudit: true,
    auditDigits: '9876543210',
  });
  const auditMismatch = await insertOcrRow({
    tenantId: s.tenantId,
    batchId,
    imagePath: img,
    rowIndex: 1,
    phoneCandidate: '9876543299',
    isAudit: true,
    auditDigits: '9876543299',
  });

  // Exact match keeps ocr_auto_accept true (10/10 = 100%)
  const r1 = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${auditOk}/decision`,
    headers: h,
    payload: { action: 'accept', phone: '9876543210', name: 'Ok' },
  });
  assert.equal(r1.statusCode, 200);
  const [t1] = await db.query<{ ocr_auto_accept: boolean }>(`select ocr_auto_accept from public.tenants where id = $1`, [s.tenantId]);
  assert.equal(t1!.ocr_auto_accept, true);

  // Human corrects 1 digit -> 19/20 = 95% < 99.5% -> ocr_auto_accept becomes false and owner alerted
  const r2 = await app.inject({
    method: 'POST',
    url: `/api/v1/ocr-rows/${auditMismatch}/decision`,
    headers: h,
    payload: { action: 'accept', phone: '9876543298', name: 'Corrected' },
  });
  assert.equal(r2.statusCode, 200);
  const [t2] = await db.query<{ ocr_auto_accept: boolean }>(`select ocr_auto_accept from public.tenants where id = $1`, [s.tenantId]);
  assert.equal(t2!.ocr_auto_accept, false);
  assert.ok(deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));
});
