import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { evaluateOcrFolder } from '../../scripts/ocr-eval.ts';
import { runOcrJob, refreshOcrAutoAccept } from '../../src/leads/ocr-job.ts';
import type { CostTag, Llm } from '../../src/lib/deps.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

async function makeTestPhoto(width = 1000, height = 1400): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function createPhotoBatch(
  db: Awaited<ReturnType<typeof makeDb>>,
  tenantId: string,
  paths: string[],
  consentBasis = 'explicit',
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, consent_basis, consent_note, status)
     values ($1, $2, 'photo', 'Register batch', $3::text[], $4, 'Signed register page', 'uploaded')`,
    [id, tenantId, paths, consentBasis],
  );
  return id;
}

test('leads.ocr charges credits before reading, waits with "no credits" when empty, and is idempotent on rerun', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const photo = await makeTestPhoto();
  const imagePath = `${s.tenantId}/reg-1.jpg`;

  // Drain all credits so balance = 0
  await db.query(
    `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note)
     select tenant_id, 'adjustment', 'monthly', -monthly_left, 'drain-test', 'test'
     from public.subscriptions where tenant_id = $1 and monthly_left > 0`,
    [s.tenantId],
  );

  const deps = fakeDeps({ db });
  await deps.storage.put('lead-uploads', imagePath, photo, 'image/jpeg');
  const batchId = await createPhotoBatch(db, s.tenantId, [imagePath]);

  // No credits -> fails with 'no credits' and NEVER calls LLM
  await handlers['leads.ocr']!({ batch_id: batchId, image_path: imagePath }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  assert.equal(deps.fake.llm.calls.length, 0, 'no model may be called when out of credits');
  const [failedBatch] = await db.query<{ status: string; error: string | null }>(
    `select status, error from public.lead_batches where id = $1`,
    [batchId],
  );
  assert.equal(failedBatch?.status, 'failed');
  assert.match(failedBatch?.error ?? '', /no credits/i);

  // Grant credits and run again
  await db.query(`select app.grant_credits($1, 'topup', 10, 1000, 'topup-ocr-1', null, 'INV-1', null, true, 'Topup')`, [s.tenantId]);
  const [beforeRow] = await db.query<{ bal: number }>(
    `select monthly_left + extra_left as bal from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  const balBefore = beforeRow!.bal;

  const rRows = [
    { raw_text: 'Asha 9876543211', phone_digits: '9876543211', name: 'Asha', notes: '', bbox: { x: 0.05, y: 0.1, w: 0.8, h: 0.04 } },
    { raw_text: 'Ravi 9876543222', phone_digits: '9876543222', name: 'Ravi', notes: '', bbox: { x: 0.05, y: 0.2, w: 0.8, h: 0.04 } },
    { raw_text: 'Meera 9876543233', phone_digits: '9876543233', name: 'Meera', notes: '', bbox: { x: 0.05, y: 0.3, w: 0.8, h: 0.04 } },
  ];
  deps.fake.llm.replies.push({ rows: rRows }, { rows: rRows });

  await runOcrJob(deps, s.tenantId, batchId, imagePath);
  const [afterRow] = await db.query<{ bal: number }>(
    `select monthly_left + extra_left as bal from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  const balAfter = afterRow!.bal;
  assert.equal(balBefore - balAfter, 1);

  const countFirst = await db.query<{ n: number }>(`select count(*)::int as n from public.ocr_extractions where batch_id = $1`, [batchId]);
  assert.equal(countFirst[0]?.n, 3);

  // Run the job a second time: no duplicate rows, no second charge, no extra LLM call
  const callsAfterFirst = deps.fake.llm.calls.length;
  await runOcrJob(deps, s.tenantId, batchId, imagePath);
  const [afterSecondRow] = await db.query<{ bal: number }>(
    `select monthly_left + extra_left as bal from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  const balAfterSecond = afterSecondRow!.bal;
  const countSecond = await db.query<{ n: number }>(`select count(*)::int as n from public.ocr_extractions where batch_id = $1`, [batchId]);
  assert.equal(balAfterSecond, balAfter);
  assert.equal(countSecond[0]?.n, 3);
  assert.equal(deps.fake.llm.calls.length, callsAfterFirst);
});

test('leads.ocr calls giveBack when no reader could read the photo', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const photo = await makeTestPhoto();
  const imagePath = `${s.tenantId}/unreadable.jpg`;

  const llm: Llm = {
    async *stream() { throw new Error('unused'); },
    async json() { throw new Error('vision provider down'); },
    async embed() { return []; },
    async generationCost() { return null; },
  };
  const deps = fakeDeps({ db, llm });
  await deps.storage.put('lead-uploads', imagePath, photo, 'image/jpeg');
  const batchId = await createPhotoBatch(db, s.tenantId, [imagePath]);

  const [beforeRow] = await db.query<{ bal: number }>(
    `select monthly_left + extra_left as bal from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );

  await runOcrJob(deps, s.tenantId, batchId, imagePath);

  const [afterRow] = await db.query<{ bal: number }>(
    `select monthly_left + extra_left as bal from public.subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(afterRow!.bal, beforeRow!.bal, 'giveBack must restore the OCR credit');

  const refunds = await db.query<{ ref: string }>(
    `select ref from public.credit_ledger where tenant_id = $1 and kind = 'refund'`,
    [s.tenantId],
  );
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0]?.ref, `refund:ocr:${imagePath}`);

  const [batch] = await db.query<{ status: string }>(
    `select status from public.lead_batches where id = $1`,
    [batchId],
  );
  assert.equal(batch?.status, 'failed');
});

test('leads.ocr calls arbiter only on disputed rows with 2x crop, never auto-accepts arbiter rows, selects hidden audits, merges duplicates, and emits batch.progress', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const photo = await makeTestPhoto(1000, 1400);
  const imagePath = `${s.tenantId}/mixed.jpg`;

  // Insert one known existing lead to verify duplicate detection and attribute merge without overwriting name
  const [existingLead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, consent_proof)
     values ($1, '+919876543299', 'Existing Kiran', '{"course":"math"}'::jsonb, 'explicit', 'prior')
     returning id`,
    [s.tenantId],
  );

  const r1Rows = [
    { raw_text: 'Asha 9876543201', phone_digits: '9876543201', name: 'Asha', notes: '', bbox: { x: 0.05, y: 0.05, w: 0.8, h: 0.05 } },
    { raw_text: 'Ravi 9876543212', phone_digits: '9876543212', name: 'Ravi', notes: '', bbox: { x: 0.05, y: 0.15, w: 0.8, h: 0.05 } },
    { raw_text: 'Meera 9876543223', phone_digits: '9876543223', name: 'Meera', notes: '', bbox: { x: 0.05, y: 0.25, w: 0.8, h: 0.05 } },
    { raw_text: 'Sita 9876543234', phone_digits: '9876543234', name: 'Sita', notes: '', bbox: { x: 0.05, y: 0.35, w: 0.8, h: 0.05 } },
    { raw_text: 'Vikram 9876543245', phone_digits: '9876543245', name: 'Vikram', notes: '', bbox: { x: 0.05, y: 0.45, w: 0.8, h: 0.05 } },
    { raw_text: 'Neha 9876543256', phone_digits: '9876543256', name: 'Neha', notes: '', bbox: { x: 0.05, y: 0.55, w: 0.8, h: 0.05 } },
    // Disputed row: 7 vs 1
    { raw_text: 'Disputed 9876543217', phone_digits: '9876543217', name: 'Disputed', notes: '', bbox: { x: 0.05, y: 0.65, w: 0.8, h: 0.05 } },
    // Known duplicate with new note
    { raw_text: 'Kiran 9876543299 after 5pm', phone_digits: '9876543299', name: 'New Kiran', notes: 'after 5pm', bbox: { x: 0.05, y: 0.75, w: 0.8, h: 0.05 } },
  ];
  const r2Rows = r1Rows.map((r, i) => (i === 6 ? { ...r, phone_digits: '9876543211' } : r));

  const seenPurposes: string[] = [];
  const arbiterImages: Buffer[] = [];
  const llm: Llm = {
    async *stream() { throw new Error('unused'); },
    async json(o) {
      seenPurposes.push(o.cost.purpose);
      if (o.cost.purpose === 'ocr_reader_1') {
        return { value: o.schema.parse({ rows: r1Rows }), usage: { in: 100, cached_in: 0, out: 50, model: o.models[0]!, ms: 10, usd_micros: 100 } };
      }
      if (o.cost.purpose === 'ocr_reader_2') {
        return { value: o.schema.parse({ rows: r2Rows }), usage: { in: 100, cached_in: 0, out: 50, model: o.models[0]!, ms: 10, usd_micros: 100 } };
      }
      if (o.cost.purpose === 'ocr_arbiter') {
        const userMsg = o.messages.find((m) => m.role === 'user');
        if (Array.isArray(userMsg?.content)) {
          const imgPart = userMsg.content.find((p) => p.type === 'image');
          if (imgPart && imgPart.type === 'image') arbiterImages.push(Buffer.from(imgPart.base64, 'base64'));
        }
        return {
          value: o.schema.parse({ phone_digits: '9876543217', name: 'Disputed', notes: 'clear 7' }),
          usage: { in: 50, cached_in: 0, out: 20, model: o.models[0]!, ms: 10, usd_micros: 50 },
        };
      }
      throw new Error(`unexpected purpose ${o.cost.purpose}`);
    },
    async embed() { return []; },
    async generationCost() { return null; },
  };

  const deps = fakeDeps({ db, llm });
  await deps.storage.put('lead-uploads', imagePath, photo, 'image/jpeg');
  const batchId = await createPhotoBatch(db, s.tenantId, [imagePath]);

  await runOcrJob(deps, s.tenantId, batchId, imagePath);

  assert.deepEqual(
    seenPurposes.sort(),
    ['ocr_arbiter', 'ocr_reader_1', 'ocr_reader_2'],
    'arbiter runs exactly once for the 1 disputed row',
  );
  assert.equal(arbiterImages.length, 1);
  const cropMeta = await sharp(arbiterImages[0]!).metadata();
  // Row bbox h = 0.05 of 1400 = 70 px (+ padding) * 2x > 140 px
  assert.ok((cropMeta.height ?? 0) >= 140, `expected 2x upscaled crop height >= 140, got ${cropMeta.height}`);

  const rows = await db.query<{
    row_index: number;
    status: string;
    phone_candidate: string | null;
    phone_e164: string | null;
    is_audit: boolean;
    audit_digits: string | null;
    lead_id: string | null;
    duplicate_of: string | null;
  }>(
    `select row_index, status, phone_candidate, phone_e164, is_audit, audit_digits, lead_id, duplicate_of
     from public.ocr_extractions where batch_id = $1 order by row_index`,
    [batchId],
  );
  assert.equal(rows.length, 8);

  // Disputed row stays needs_review (never auto_accepted) with arbiter's reading pre-filled
  const disputed = rows[6]!;
  assert.equal(disputed.status, 'needs_review');
  assert.equal(disputed.phone_candidate, '9876543217');
  assert.equal(disputed.phone_e164, null);
  assert.equal(disputed.is_audit, false);

  // Duplicate row merges notes into existing lead without overwriting name
  const dup = rows[7]!;
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.duplicate_of, existingLead!.id);
  const [updatedLead] = await db.query<{ name: string; attributes: Record<string, string> }>(
    `select name, attributes from public.leads where id = $1`,
    [existingLead!.id],
  );
  assert.equal(updatedLead?.name, 'Existing Kiran');
  assert.equal(updatedLead?.attributes.notes, 'after 5pm');
  assert.equal(updatedLead?.attributes.course, 'math');

  // 6 auto-accepted candidates -> minimum 2 hidden audits (status = needs_review, is_audit = true, no lead_id yet)
  const audits = rows.filter((r) => r.is_audit);
  const autoAccepted = rows.filter((r) => r.status === 'auto_accepted');
  assert.equal(audits.length, 2);
  assert.equal(autoAccepted.length, 4);
  for (const a of audits) {
    assert.equal(a.status, 'needs_review');
    assert.ok(/^[6-9]\d{9}$/.test(a.audit_digits ?? ''));
    assert.equal(a.lead_id, null);
  }
  for (const ok of autoAccepted) {
    assert.ok(ok.lead_id, 'auto_accepted row must link to created lead');
  }

  // Batch counts and live batch.progress events
  const [batch] = await db.query<{ status: string; counts: Record<string, number> }>(
    `select status, counts from public.lead_batches where id = $1`,
    [batchId],
  );
  assert.equal(batch?.status, 'needs_review');
  assert.deepEqual(batch?.counts, { found: 8, accepted: 4, review: 3, duplicate: 1, invalid: 0 });

  const progressEvents = deps.fake.realtime.filter((e) => e.event === 'batch.progress');
  assert.ok(progressEvents.length >= 2);
  const lastEvent = progressEvents.at(-1)!.payload as { type: string; batch_id: string; status: string; counts: Record<string, number> };
  assert.equal(lastEvent.type, 'batch.progress');
  assert.equal(lastEvent.batch_id, batchId);
  assert.equal(lastEvent.status, 'needs_review');
});

test('audited accuracy below 99.5% over last 200 turns auto-accept off for tenant and notifies owner', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const dummyBatch = await createPhotoBatch(db, s.tenantId, [`${s.tenantId}/prev.jpg`]);

  // Seed 200 reviewed audit rows: 199 exact and row 199 with 4 wrong digits -> 1996/2000 = 99.8% (>= 99.5%)
  for (let i = 0; i < 200; i++) {
    const expected = `987654${String(i).padStart(4, '0')}`;
    const actual = i === 199 ? `9876549988` : expected;
    await db.query(
      `insert into public.ocr_extractions
        (tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, phone_e164, name, digit_confidence, confidence, status, is_audit, audit_digits, reviewed_at)
       values ($1, $2, 'prev.jpg', $3, '', $4, $5, 'Test', array[0.99], 0.99, 'accepted', true, $4, now() - ($6 || ' seconds')::interval)`,
      [s.tenantId, dummyBatch, i, expected, `+91${actual}`, String(200 - i)],
    );
  }

  const stillOn = await refreshOcrAutoAccept(deps, s.tenantId);
  assert.equal(stillOn, true);

  // Add one newer audit row with 8 wrong digits -> last 200 has 12 wrong digits out of 2000 = 99.40% (< 99.5%)
  await db.query(
    `insert into public.ocr_extractions
      (tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, phone_e164, name, digit_confidence, confidence, status, is_audit, audit_digits, reviewed_at)
     values ($1, $2, 'prev.jpg', 201, '', '9876543210', '+919111111111', 'Bad', array[0.99], 0.99, 'accepted', true, '9876543210', now())`,
    [s.tenantId, dummyBatch],
  );

  const turnedOn = await refreshOcrAutoAccept(deps, s.tenantId);
  assert.equal(turnedOn, false);
  const [tenant] = await db.query<{ ocr_auto_accept: boolean }>(`select ocr_auto_accept from public.tenants where id = $1`, [s.tenantId]);
  assert.equal(tenant?.ocr_auto_accept, false);

  const ownerAlerts = deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert');
  assert.equal(ownerAlerts.length, 1);

  // Next photo for this tenant sends even agreed rows to needs_review (0 auto_accepted)
  const photo = await makeTestPhoto();
  const imagePath = `${s.tenantId}/after-off.jpg`;
  await deps.storage.put('lead-uploads', imagePath, photo, 'image/jpeg');
  const nextBatch = await createPhotoBatch(db, s.tenantId, [imagePath]);
  const cleanRows = [
    { raw_text: 'Asha 9876543211', phone_digits: '9876543211', name: 'Asha', notes: '', bbox: { x: 0.05, y: 0.1, w: 0.8, h: 0.04 } },
    { raw_text: 'Ravi 9876543222', phone_digits: '9876543222', name: 'Ravi', notes: '', bbox: { x: 0.05, y: 0.2, w: 0.8, h: 0.04 } },
  ];
  deps.fake.llm.replies.push({ rows: cleanRows }, { rows: cleanRows });

  await runOcrJob(deps, s.tenantId, nextBatch, imagePath);
  const nextExtractions = await db.query<{ status: string }>(`select status from public.ocr_extractions where batch_id = $1`, [nextBatch]);
  assert.deepEqual(nextExtractions.map((r) => r.status), ['needs_review', 'needs_review']);
});

test('photo with no phone numbers records a clear message and evaluateOcrFolder computes accuracy, review rate, and cost', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const photo = await makeTestPhoto();
  const imagePath = `${s.tenantId}/empty.jpg`;
  await deps.storage.put('lead-uploads', imagePath, photo, 'image/jpeg');
  const batchId = await createPhotoBatch(db, s.tenantId, [imagePath]);

  deps.fake.llm.replies.push({ rows: [] }, { rows: [] });
  await runOcrJob(deps, s.tenantId, batchId, imagePath);

  const [batch] = await db.query<{ status: string; error: string | null }>(
    `select status, error from public.lead_batches where id = $1`,
    [batchId],
  );
  assert.match(batch?.error ?? '', /no phone numbers/i);

  // Evaluate scripts/ocr-eval.ts against a temporary truth.csv folder
  const dir = mkdtempSync(join(tmpdir(), 'ocr-eval-'));
  try {
    writeFileSync(join(dir, 'page1.jpg'), photo);
    writeFileSync(
      join(dir, 'truth.csv'),
      'file,phone,name\npage1.jpg,9876543211,Asha\npage1.jpg,9876543212,Ravi\npage1.jpg,9876543213,Meera\n',
    );
    const r1 = [
      { raw_text: 'Asha 9876543211', phone_digits: '9876543211', name: 'Asha', notes: '', bbox: { x: 0.05, y: 0.1, w: 0.8, h: 0.04 } },
      { raw_text: 'Ravi 9876543212', phone_digits: '9876543212', name: 'Ravi', notes: '', bbox: { x: 0.05, y: 0.2, w: 0.8, h: 0.04 } },
      { raw_text: 'Meera 9876543213', phone_digits: '9876543213', name: 'Meera', notes: '', bbox: { x: 0.05, y: 0.3, w: 0.8, h: 0.04 } },
    ];
    const evalLlm: Llm = {
      async *stream() { throw new Error('unused'); },
      async json(o) {
        return {
          value: o.schema.parse({ rows: r1 }),
          usage: { in: 100, cached_in: 0, out: 50, model: o.models[0]!, ms: 10, usd_micros: 1500 },
        };
      },
      async embed() { return []; },
      async generationCost() { return null; },
    };
    const report = await evaluateOcrFolder(dir, {
      llm: evalLlm,
      models: ['anthropic/claude-haiku-5.5', 'google/gemini-3.5-flash-lite', 'anthropic/claude-sonnet-5.5'],
    });
    assert.equal(report.photos, 1);
    assert.equal(report.autoAcceptedDigitAccuracy, 1);
    assert.equal(report.reviewRate, 0);
    assert.equal(report.usdMicrosPerPhoto, 3000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a batch of several photos ends when one of them is empty or unreadable, and two finishing together agree on it', async () => {
  const db = await makeDb();
  const s = await seedTenant(db, { leads: 0 });
  const photo = await makeTestPhoto();
  const row = (n: string) => ({ raw_text: `A ${n}`, phone_digits: n, name: 'A', notes: '', bbox: { x: 0.05, y: 0.1, w: 0.8, h: 0.04 } });
  const run = async (plan: Array<'rows' | 'empty' | 'missing'>) => {
    const deps = fakeDeps({ db });
    const paths = plan.map((_, i) => `${s.tenantId}/${randomUUID()}-${i}.jpg`);
    const id = await createPhotoBatch(db, s.tenantId, paths);
    for (const [i, p] of paths.entries()) {
      if (plan[i] !== 'missing') await deps.storage.put('lead-uploads', p, photo, 'image/jpeg');
      const rows = plan[i] === 'rows' ? [row('9876543211')] : [];
      if (plan[i] !== 'missing') deps.fake.llm.replies.push({ rows }, { rows });
      await runOcrJob(deps, s.tenantId, id, p);
    }
    return (await db.query<{ status: string; error: string | null }>(`select status, error from lead_batches where id = $1`, [id]))[0]!;
  };
  assert.notEqual((await run(['rows', 'empty'])).status, 'processing');
  const mixed = await run(['missing', 'rows']);
  assert.ok(['ready', 'needs_review'].includes(mixed.status), mixed.status);
  assert.match(mixed.error ?? '', /could not find/i, 'the photo that failed is still named');
  assert.equal((await run(['missing', 'missing'])).status, 'failed');
});
