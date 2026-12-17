import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  BatchCreate,
  BatchPage,
  BatchRow,
  CsvPreview,
  DncAdd,
  ItemList,
  LeadDetail,
  LeadPage,
  LeadPatch,
  LeadSourceCreate,
  LeadSourceCreated,
  LeadSourcePatch,
  OcrDecision,
  OcrRow,
  OcrRowPage,
  UploadRequest,
  UploadTicket,
} from '../../src/contracts/api.ts';
import { Ok } from '../../src/contracts/common.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

type Batch = z.infer<typeof BatchRow>;
type ReviewRow = z.infer<typeof OcrRow>;
type Lead = z.infer<typeof LeadDetail>['lead'];
type Timeline = z.infer<typeof LeadDetail>['timeline'];

type SourceItem = {
  id: string;
  kind: 'generic' | 'meta_lead_ads' | 'google_ads' | 'website_form';
  label: string;
  campaign_id: string | null;
  field_map: Record<string, string>;
  enabled: boolean;
  has_secret: boolean;
  counts: Record<string, number>;
  last_received_at: string | null;
  created_at: string;
};

type Fake = {
  batches: Batch[];
  ocrRows: Record<string, ReviewRow[]>;
  leads: Array<{ lead: Lead; timeline: Timeline }>;
  sources: SourceItem[];
  rejectedCsv: Record<string, string>;
  log: Array<{ method: string; path: string; body: unknown }>;
  bad: string[];
  uploaded: Array<{ form: string }>;
  previews: Record<string, z.infer<typeof CsvPreview>>;
  imageHits: string[];
};

const NOW = '2026-12-14T10:00:00.000Z';
const T = `tenant:${T1}:live`;

// 1x1 tiny valid PNG + helper to build solid 32x32 PNGs for blur/glare detection tests
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function solidPng(r: number, g: number, b: number, size = 32): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeFake(o: Partial<Fake> = {}): Fake {
  return {
    batches: [],
    ocrRows: {},
    leads: [],
    sources: [],
    rejectedCsv: {},
    log: [],
    bad: [],
    uploaded: [],
    previews: {},
    imageHits: [],
    ...o,
  };
}

function makeLead(id: string, phone: string, name: string, over: Partial<Lead> = {}): { lead: Lead; timeline: Timeline } {
  return {
    lead: {
      id,
      phone_e164: phone,
      name,
      language: 'te-IN',
      attributes: { course: 'Bharatanatyam' },
      stage: 'new',
      consent_basis: 'explicit',
      dnd_status: 'clear',
      last_call: null,
      created_at: NOW,
      assigned_to: null,
      consent_proof: 'Reception register',
      do_not_call: false,
      in_campaigns: [{ id: randomUUID(), name: 'January Admissions', state: 'pending', next_attempt_at: null }],
      ...over,
    },
    timeline: [
      { kind: 'call', at: '2026-12-14T09:30:00.000Z', title: 'outbound call (booked)', detail: 'Parent wants Saturday 4 pm trial class.', ref_id: randomUUID() },
      { kind: 'created', at: NOW, title: 'Lead added', detail: 'Consent: explicit', ref_id: null },
    ],
  };
}

async function install(page: Page, f: Fake, o: { role?: 'admin' | 'supervisor' | 'viewer' } = {}) {
  await page.route('**/api/v1/credits', (r) => json(r, ENOUGH));
  await page.route('https://storage.example.test/**', (r) => {
    const req = r.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': '*' };
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    if (req.method() === 'GET') {
      f.imageHits.push(new URL(req.url()).pathname);
      return r.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png' }, body: TINY_PNG });
    }
    f.uploaded.push({ form: req.postDataBuffer()?.toString('latin1') ?? '' });
    return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.route(/\/api\/v1\/(uploads|lead-batches|ocr-rows|leads|dnc|lead-sources)/, async (r) => {
    const req = r.request();
    const method = req.method();
    const u = new URL(req.url());
    const path = u.pathname.replace('/api/v1', '');
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, body });
    const err = (status: number, code: string, message: string) => json(r, { error: { code, message, request_id: 'req-1' } }, status);
    const need = <S extends z.ZodType>(s: S): z.infer<S> | null => {
      const x = s.safeParse(body);
      if (!x.success) {
        f.bad.push(`${method} ${path}: ${x.error.message}`);
        return null;
      }
      return x.data;
    };

    if (method === 'POST' && path === '/uploads') {
      const b = need(UploadRequest);
      if (!b) return err(422, 'validation_failed', 'bad');
      return json(
        r,
        UploadTicket.parse({
          uploads: b.files.map((x) => {
            const ext = x.name.endsWith('.xlsx') ? 'xlsx' : x.name.endsWith('.csv') ? 'csv' : 'jpg';
            const p = `${T1}/${randomUUID()}.${ext}`;
            return { path: p, signed_url: `https://storage.example.test/upload/${p}`, expires_at: NOW };
          }),
        }),
      );
    }

    if (method === 'POST' && path === '/lead-batches/preview') {
      const sp = (body as { storage_path?: string } | undefined)?.storage_path ?? '';
      const p = f.previews[sp] ?? Object.values(f.previews)[0];
      if (!p) return err(422, 'validation_failed', 'No preview');
      return json(r, CsvPreview.parse(p));
    }

    if (method === 'GET' && path === '/lead-batches') {
      return json(r, BatchPage.parse({ items: f.batches, next_cursor: null }));
    }

    if (method === 'POST' && path === '/lead-batches') {
      const b = need(BatchCreate);
      if (!b) return err(422, 'validation_failed', 'bad');
      const id = randomUUID();
      if (b.source === 'manual') {
        const rows = b.rows ?? [];
        const invalid = rows.filter((x) => !/^(?:\+?91|0)?[6-9]\d{9}$/.test(x.phone.replace(/[\s-]/g, ''))).length;
        const accepted = rows.length - invalid;
        for (const x of rows) {
          const d = x.phone.replace(/\D/g, '').slice(-10);
          if (/^[6-9]\d{9}$/.test(d)) {
            f.leads.unshift(makeLead(randomUUID(), `+91${d}`, x.name || '', { consent_basis: b.consent_basis, consent_proof: b.consent_note }));
          }
        }
        const batch: Batch = {
          id,
          source: 'manual',
          label: b.label || 'Manual batch',
          status: 'ready',
          counts: { found: rows.length, accepted, duplicate: 0, invalid },
          error: null,
          created_at: NOW,
        };
        f.batches.unshift(batch);
        if (invalid > 0) f.rejectedCsv[id] = 'Phone,Name,Reason\n12345,Bad,Not a 10-digit mobile number\n';
        return json(r, BatchRow.parse(batch));
      }

      const batch: Batch = {
        id,
        source: b.source,
        label: b.label || (b.source === 'photo' ? 'Register photos' : 'Spreadsheet'),
        status: 'uploaded',
        counts: {},
        error: null,
        created_at: NOW,
      };
      f.batches.unshift(batch);
      return json(r, BatchRow.parse(batch));
    }

    const rejMatch = /^\/lead-batches\/([^/]+)\/rejected$/.exec(path);
    if (method === 'GET' && rejMatch) {
      const csv = f.rejectedCsv[rejMatch[1]!] ?? 'Phone,Name,Reason\n';
      return r.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', body: csv });
    }

    const rowsMatch = /^\/lead-batches\/([^/]+)\/rows$/.exec(path);
    if (method === 'GET' && rowsMatch) {
      const batchId = rowsMatch[1]!;
      const limit = Number(u.searchParams.get('limit') ?? 50);
      const cursor = u.searchParams.get('cursor');
      const all = (f.ocrRows[batchId] ?? []).filter((x) => x.status === 'needs_review');
      const start = cursor ? Number(cursor) : 0;
      const items = all.slice(start, start + limit);
      const next = start + limit < all.length ? String(start + limit) : null;
      return json(r, OcrRowPage.parse({ items, next_cursor: next }));
    }

    const decMatch = /^\/ocr-rows\/([^/]+)\/decision$/.exec(path);
    if (method === 'POST' && decMatch) {
      const b = need(OcrDecision);
      if (!b) return err(422, 'validation_failed', 'bad');
      const rowId = decMatch[1]!;
      for (const [batchId, list] of Object.entries(f.ocrRows)) {
        const idx = list.findIndex((x) => x.id === rowId);
        if (idx >= 0) {
          const item = list[idx]!;
          if (item.status !== 'needs_review') return err(409, 'conflict', 'Already reviewed');
          if (b.action === 'accept') {
            const digits = b.phone.replace(/\D/g, '').slice(-10);
            if (!/^[6-9]\d{9}$/.test(digits)) return err(422, 'validation_failed', 'Enter a valid 10-digit Indian mobile number');
            item.status = 'accepted';
            item.phone_e164 = `+91${digits}`;
            item.name = b.name || item.name;
            f.leads.unshift(makeLead(randomUUID(), `+91${digits}`, item.name));
          } else {
            item.status = 'rejected';
          }
          const batch = f.batches.find((x) => x.id === batchId);
          if (batch) {
            const review = list.filter((x) => x.status === 'needs_review').length;
            const accepted = list.filter((x) => x.status === 'accepted' || x.status === 'auto_accepted').length;
            const invalid = list.filter((x) => x.status === 'rejected' || x.status === 'invalid').length;
            batch.counts = { ...batch.counts, review, accepted, invalid };
            if (review === 0) batch.status = 'ready';
          }
          return json(r, Ok.parse({ ok: true }));
        }
      }
      return err(404, 'not_found', 'Not found');
    }

    if (method === 'GET' && path === '/leads') {
      const qText = (u.searchParams.get('q') ?? '').trim().toLowerCase();
      const stage = u.searchParams.get('stage') ?? '';
      const filtered = f.leads
        .map((x) => x.lead)
        .filter((l) => (!stage || l.stage === stage) && (!qText || l.name.toLowerCase().includes(qText) || l.phone_e164.includes(qText)))
        .map((l) => ({
          id: l.id,
          phone_e164: o.role === 'viewer' ? `+91******${l.phone_e164.slice(-4)}` : l.phone_e164,
          name: l.name,
          language: l.language,
          attributes: l.attributes,
          stage: l.stage,
          consent_basis: l.consent_basis,
          dnd_status: l.dnd_status,
          last_call: l.last_call,
          created_at: l.created_at,
        }));
      return json(r, LeadPage.parse({ items: filtered, next_cursor: null }));
    }

    const leadMatch = /^\/leads\/([^/]+)$/.exec(path);
    if (method === 'GET' && leadMatch) {
      const entry = f.leads.find((x) => x.lead.id === leadMatch[1]);
      if (!entry) return err(404, 'not_found', 'Not found');
      const masked = o.role === 'viewer' ? { ...entry.lead, phone_e164: `+91******${entry.lead.phone_e164.slice(-4)}` } : entry.lead;
      return json(r, LeadDetail.parse({ lead: masked, timeline: entry.timeline }));
    }
    if (method === 'PATCH' && leadMatch) {
      const b = need(LeadPatch);
      if (!b) return err(422, 'validation_failed', 'bad');
      const entry = f.leads.find((x) => x.lead.id === leadMatch[1]);
      if (!entry) return err(404, 'not_found', 'Not found');
      Object.assign(entry.lead, b);
      return json(r, Ok.parse({ ok: true }));
    }

    if (method === 'POST' && path === '/dnc') {
      const b = need(DncAdd);
      if (!b) return err(422, 'validation_failed', 'bad');
      for (const p of b.phones) {
        const entry = f.leads.find((x) => x.lead.phone_e164 === p);
        if (entry) {
          entry.lead.do_not_call = true;
          entry.timeline.unshift({ kind: 'do_not_call', at: NOW, title: 'Do not call', detail: b.reason, ref_id: null });
        }
      }
      return json(r, Ok.parse({ ok: true }));
    }

    if (method === 'GET' && path === '/lead-sources') {
      return json(r, ItemList.parse({ items: f.sources }));
    }
    if (method === 'POST' && path === '/lead-sources') {
      const b = need(LeadSourceCreate);
      if (!b) return err(422, 'validation_failed', 'bad');
      const id = randomUUID();
      f.sources.unshift({
        id,
        kind: b.kind,
        label: b.label,
        campaign_id: b.campaign_id,
        field_map: b.field_map,
        enabled: true,
        has_secret: Boolean(b.app_secret),
        counts: { found: 0, accepted: 0, duplicate: 0, invalid: 0 },
        last_received_at: null,
        created_at: NOW,
      });
      return json(r, LeadSourceCreated.parse({ id, ingest_url: `https://app.example.test/hooks/leads/tok_${id.slice(0, 8)}` }));
    }
    const srcMatch = /^\/lead-sources\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && srcMatch) {
      const b = need(LeadSourcePatch);
      if (!b) return err(422, 'validation_failed', 'bad');
      const src = f.sources.find((x) => x.id === srcMatch[1]);
      if (!src) return err(404, 'not_found', 'Not found');
      if (b.enabled !== undefined) src.enabled = b.enabled;
      if (b.label !== undefined) src.label = b.label;
      return json(r, LeadSourceCreated.parse({ id: src.id, ingest_url: b.new_token ? `https://app.example.test/hooks/leads/tok_new_${src.id.slice(0, 8)}` : '' }));
    }

    return err(404, 'not_found', `unfaked ${method} ${path}`);
  });
}

async function openLeads(page: Page, f: Fake, role: 'admin' | 'supervisor' | 'viewer' = 'admin') {
  await boot(page, world({ memberships: [club(T1, 'Sea View Clinic', role)] }));
  await install(page, f, { role });
  const rt = await realtime(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/leads');
  await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();
  return rt;
}

const sent = (f: Fake, method: string, re: RegExp) => f.log.filter((l) => l.method === method && re.test(l.path));

test('consent cannot be skipped and explains what each option allows; photo upload shows live progress and result breakdown', async ({ page }) => {
  const f = makeFake();
  const rt = await openLeads(page, f);
  await page.getByRole('button', { name: 'Add leads' }).click();

  // Photo flow is default (or selected)
  await page.getByLabel('Photos').setInputFiles({ name: 'register-1.jpg', mimeType: 'image/jpeg', buffer: TINY_PNG });

  // Trying to upload without picking consent is blocked
  await page.getByRole('button', { name: 'Upload 1 photo' }).click();
  await expect(page.getByRole('alert')).toContainText('How do you know these people');
  expect(f.uploaded).toHaveLength(0);

  // Picking "None of these" explains what will be blocked and why
  await page.getByRole('radio', { name: /None of these/ }).check();
  await expect(page.getByText(/Do-Not-Disturb/i)).toBeVisible();

  // Pick "They asked us"
  await page.getByRole('radio', { name: /They asked us/ }).check();
  await expect(page.getByText(/7 days/i)).toBeVisible();
  await page.getByRole('button', { name: 'Upload 1 photo' }).click();

  await expect(page.getByText('Waiting')).toBeVisible();
  expect(f.uploaded).toHaveLength(1);
  expect(sent(f, 'POST', /^\/lead-batches$/)[0]!.body).toMatchObject({ source: 'photo', consent_basis: 'digital_inquiry' });

  // Live Realtime progress updates batch counts without reload
  const b = f.batches[0]!;
  await expect.poll(() => rt.connected()).toBe(true);
  b.status = 'processing';
  rt.push(T, 'batch.progress', { type: 'batch.progress', batch_id: b.id, status: 'processing', counts: {} });
  await expect(page.getByText('Reading')).toBeVisible();

  b.status = 'needs_review';
  b.counts = { found: 102, accepted: 87, review: 9, duplicate: 4, invalid: 2 };
  rt.push(T, 'batch.progress', { type: 'batch.progress', batch_id: b.id, status: 'needs_review', counts: b.counts });

  await expect(page.getByText(/87 ready, 9 to check, 4 already in your list, 2 unreadable/)).toBeVisible();
  await expect(page.getByRole('link', { name: /Check 9 rows/ })).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('wrong CSV column mapping is corrected and rejected rows are downloaded', async ({ page }) => {
  const f = makeFake();
  f.previews['default'] = {
    columns: ['AltPhone', 'Mobile', 'Student', 'City'],
    sample: [
      ['040-1122', '9876543210', 'Asha', 'Hyderabad'],
      ['040-3344', '98765E+09', 'Ravi', 'Vijayawada'],
    ],
    guess: { phone: 'AltPhone', name: 'Student' }, // wrong guess on purpose
  };
  await openLeads(page, f);
  await page.getByRole('button', { name: 'Add leads' }).click();
  await page.getByRole('tab', { name: 'CSV or Excel' }).click();
  await page.getByLabel('CSV or Excel file').setInputFiles({ name: 'enquiries.csv', mimeType: 'text/csv', buffer: Buffer.from('AltPhone,Mobile,Student,City\n040-1122,9876543210,Asha,Hyderabad\n') });

  // Column map appears with wrong guess ("AltPhone" mapped to Phone); correct it to "Mobile"
  await expect(page.getByRole('table', { name: 'Preview' })).toBeVisible();
  await page.getByLabel('Column Mobile').selectOption('phone');
  await page.getByRole('radio', { name: /They agreed in writing/ }).check();
  await page.getByRole('button', { name: 'Import file' }).click();

  const post = sent(f, 'POST', /^\/lead-batches$/)[0]!.body as { column_map: Record<string, string>; source: string };
  expect(post.source).toBe('csv');
  expect(post.column_map.phone).toBe('Mobile');
  expect(post.column_map.name).toBe('Student');

  // Batch finishes with 1 rejected row; download rejected rows CSV
  const b = f.batches[0]!;
  b.status = 'ready';
  b.counts = { found: 2, accepted: 1, duplicate: 0, invalid: 1 };
  f.rejectedCsv[b.id] = 'AltPhone,Mobile,Student,City,Reason\n040-3344,98765E+09,Ravi,Vijayawada,Scientific notation\n';

  await page.reload();
  const dlPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /Download rejected/ }).click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toContain('rejected');
  expect(f.bad).toEqual([]);
});

test('paste numbers, one person, and ad form connection all work', async ({ page }) => {
  const f = makeFake();
  await openLeads(page, f);
  await page.getByRole('button', { name: 'Add leads' }).click();

  // 1. Paste numbers (with and without names, including space-separated)
  await page.getByRole('tab', { name: 'Paste numbers' }).click();
  await page.getByLabel('Numbers, one per line').fill('9876543210, Lakshmi\n9876543211\n9876543212 Meera\n12345');
  await page.getByRole('radio', { name: /Existing customers/ }).check();
  await page.getByRole('button', { name: 'Add 4 people' }).click();
  await expect(page.getByRole('status').filter({ hasText: '3 ready, 1 unreadable.' })).toBeVisible();

  // 2. Add one person
  await page.getByRole('tab', { name: 'One person' }).click();
  await page.getByLabel('Phone number').fill('9876501234');
  await page.getByLabel('Name', { exact: true }).fill('Karthik');
  await page.getByRole('radio', { name: /They asked us/ }).check();
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByRole('link', { name: 'Karthik' })).toBeVisible();

  // 3. Connect an ad form, pause/enable, and rotate token
  await page.getByRole('tab', { name: 'Ad form' }).click();
  await page.getByLabel('Connection name').fill('Website contact form');
  await page.getByLabel('Type').selectOption('website_form');
  await page.getByRole('button', { name: 'Create address' }).click();
  await expect(page.getByText(/https:\/\/app\.example\.test\/hooks\/leads\/tok_/)).toBeVisible();
  await expect(page.getByText('Website contact form')).toBeVisible();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('button', { name: 'Enable' })).toBeVisible();
  await page.getByRole('button', { name: 'Replace address' }).click();
  await expect(page.getByText(/https:\/\/app\.example\.test\/hooks\/leads\/tok_new_/)).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('review queue: 20 rows checked with keyboard in under 60 s, next image preloaded ahead, and paste into digit boxes works', async ({ page }) => {
  const f = makeFake();
  const batchId = randomUUID();
  const rows: ReviewRow[] = Array.from({ length: 20 }, (_, i) => ({
    id: randomUUID(),
    image_url: `https://storage.example.test/img/${i}.png`,
    bbox: { x: 0.05, y: 0.1, w: 0.9, h: 0.1 },
    raw_text: `98765432${String(i).padStart(2, '0')} Person ${i}`,
    phone_candidate: i === 0 ? '9876543?10' : `98765432${String(i).padStart(2, '0')}`,
    phone_e164: i === 0 ? null : `+9198765432${String(i).padStart(2, '0')}`,
    name: `Person ${i}`,
    attributes: {},
    digit_confidence: i === 0 ? [0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.35, 0.99, 0.99] : Array(10).fill(0.99),
    confidence: i === 0 ? 0.35 : 0.96,
    status: 'needs_review',
  }));
  f.batches.push({ id: batchId, source: 'photo', label: 'Register A', status: 'needs_review', counts: { found: 20, accepted: 0, review: 20, duplicate: 0, invalid: 0 }, error: null, created_at: NOW });
  f.ocrRows[batchId] = rows;

  await boot(page, world({ memberships: [club(T1, 'Sea View Clinic')] }));
  await install(page, f);
  await realtime(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto(`/app/leads/review/${batchId}`);

  await expect(page.getByText('1 of 20')).toBeVisible();
  // Next row's image (1.png) must be preloaded ahead while reviewing row 0
  await expect.poll(() => f.imageHits.includes('/img/1.png')).toBe(true);

  // Unsure digit box 8 (index 7) is flagged as unsure
  const box8 = page.getByLabel('Digit 8 of 10');
  await expect(box8).toHaveAttribute('data-unsure', 'true');

  // Backspace clears a digit without turning it into '?', and second Backspace moves left
  const box10 = page.getByLabel('Digit 10 of 10');
  await box10.focus();
  await page.keyboard.press('Backspace');
  await expect(box10).toHaveValue('');
  await page.keyboard.press('Backspace');
  await expect(page.getByLabel('Digit 9 of 10')).toBeFocused();
  await expect(page.getByLabel('Digit 9 of 10')).toHaveValue('');

  // Paste "091 98765 43200" into Digit 1 of 10 -> strips 091 and fills all 10 digit boxes
  const box1 = page.getByLabel('Digit 1 of 10');
  await box1.focus();
  await page.evaluate(() => {
    const el = document.activeElement as HTMLInputElement;
    const dt = new DataTransfer();
    dt.setData('text/plain', '091 98765 43200');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.getByLabel('Digit 8 of 10')).toHaveValue('2');
  await expect(page.getByLabel('Digit 10 of 10')).toHaveValue('0');

  // Pressing Escape while Account dialog is open closes the dialog and does NOT reject the row
  await page.getByRole('button', { name: 'Account' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('1 of 20')).toBeVisible();
  await box1.focus();

  const started = Date.now();
  // Accept first 19 rows with Enter, reject the 20th with Escape
  for (let i = 0; i < 19; i++) {
    await page.keyboard.press('Enter');
    await expect(page.getByText(`${i + 2} of 20`)).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(page.getByText('All rows checked')).toBeVisible();
  expect(Date.now() - started).toBeLessThan(60_000);

  await expect.poll(() => sent(f, 'POST', /\/ocr-rows\/.*\/decision$/).length).toBe(20);
  expect(f.bad).toEqual([]);
});

test('lead detail page shows timeline and "Do not call again", and works cleanly at 360 px and 1280 px', async ({ page }) => {
  const f = makeFake();
  const leadId = randomUUID();
  f.leads.push(makeLead(leadId, '+919876543210', 'Ananya Sharma'));

  await page.setViewportSize({ width: 360, height: 740 });
  await openLeads(page, f);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await page.getByRole('link', { name: 'Ananya Sharma' }).click();
  await expect(page).toHaveURL(new RegExp(`/app/leads/${leadId}$`));
  await expect(page.getByRole('heading', { name: 'Ananya Sharma' })).toBeVisible();
  await expect(page.getByText('+91 98765 43210')).toBeVisible();
  await expect(page.getByText('Parent wants Saturday 4 pm trial class.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await page.getByRole('button', { name: 'Do not call again' }).click();
  await expect(page.getByText('Blocked from calling')).toBeVisible();
  expect(sent(f, 'POST', /^\/dnc$/)[0]!.body).toEqual({ phones: ['+919876543210'], reason: 'admin' });

  // Edit lead details and save
  await page.getByLabel('Name').fill('Ananya R.');
  await page.getByLabel('Stage').selectOption('interested');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  expect(sent(f, 'PATCH', new RegExp(`^/leads/${leadId}$`))[0]!.body).toMatchObject({ name: 'Ananya R.', stage: 'interested' });

  await page.setViewportSize({ width: 1280, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  expect(f.bad).toEqual([]);
});

test('pre-upload blur and glare warning, 360 px review layout, no-credits & partial-ready batch errors, and viewer masking', async ({ page }) => {
  const f = makeFake();
  const batchId = randomUUID();
  f.batches.push({ id: randomUUID(), source: 'photo', label: 'No credits batch', status: 'failed', counts: {}, error: 'no credits', created_at: NOW });
  f.batches.push({ id: randomUUID(), source: 'csv', label: 'Limit batch', status: 'ready', counts: { found: 200, accepted: 100, duplicate: 0, invalid: 0 }, error: 'Stopped at 100 leads: your plan limit was reached.', created_at: NOW });
  f.batches.push({ id: batchId, source: 'photo', label: 'Mobile review', status: 'needs_review', counts: { found: 1, accepted: 0, review: 1, duplicate: 0, invalid: 0 }, error: null, created_at: NOW });
  f.ocrRows[batchId] = [{
    id: randomUUID(),
    image_url: 'https://storage.example.test/img/mobile.png',
    bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.15 },
    raw_text: '9876543210 Mobile Row',
    phone_candidate: '9876543210',
    phone_e164: '+919876543210',
    name: 'Mobile Row',
    attributes: {},
    digit_confidence: Array(10).fill(0.99),
    confidence: 0.99,
    status: 'needs_review',
  }];

  await openLeads(page, f);
  await expect(page.getByText('Out of photo credits.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Request credits' })).toBeVisible();
  await expect(page.getByText('Stopped at 100 leads: your plan limit was reached.')).toBeVisible();

  await page.getByRole('button', { name: 'Add leads' }).click();
  await page.getByLabel('Photos').setInputFiles({ name: 'glary.png', mimeType: 'image/png', buffer: solidPng(255, 255, 255) });
  await expect(page.getByText(/Looks blurry: glary\.png/)).toBeVisible();
  await expect(page.getByText(/Bright glare detected: glary\.png/)).toBeVisible();

  await page.setViewportSize({ width: 360, height: 740 });
  await page.getByRole('link', { name: /Check 1 row/ }).click();
  await expect(page).toHaveURL(new RegExp(`/app/leads/review/${batchId}$`));
  await expect(page.getByText('1 of 1')).toBeVisible();
  await page.getByRole('button', { name: 'Full photo' }).click();
  await expect(page.getByRole('button', { name: 'Zoom to row' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Viewer role sees masked phone and cannot add leads
  const viewerPage = await page.context().newPage();
  const leadId = randomUUID();
  f.leads.push(makeLead(leadId, '+919876543210', 'Viewer Test'));
  await openLeads(viewerPage, f, 'viewer');
  await expect(viewerPage.getByRole('button', { name: 'Add leads' })).toHaveCount(0);
  await expect(viewerPage.getByText('+91******3210')).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('multi-photo upload progress, >50 row review cursor paging, and 409 conflict handling', async ({ page }) => {
  const f = makeFake();
  const batchId = randomUUID();
  const rows: ReviewRow[] = Array.from({ length: 55 }, (_, i) => ({
    id: randomUUID(),
    image_url: `https://storage.example.test/img/p-${i}.png`,
    bbox: { x: 0.05, y: 0.1, w: 0.9, h: 0.1 },
    raw_text: `98765430${String(i).padStart(2, '0')} Row ${i}`,
    phone_candidate: `98765430${String(i).padStart(2, '0')}`,
    phone_e164: `+9198765430${String(i).padStart(2, '0')}`,
    name: `Row ${i}`,
    attributes: {},
    digit_confidence: Array(10).fill(0.99),
    confidence: 0.99,
    status: 'needs_review',
  }));
  f.batches.push({ id: batchId, source: 'photo', label: 'Big Register', status: 'needs_review', counts: { found: 55, accepted: 0, review: 55, duplicate: 0, invalid: 0 }, error: null, created_at: NOW });
  f.ocrRows[batchId] = rows;

  await openLeads(page, f);
  // Delay PUT upload slightly so live progress indicator is observable
  await page.route('https://storage.example.test/upload/**', async (r) => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': '*' } });
    await new Promise((res) => setTimeout(res, 150));
    f.uploaded.push({ form: r.request().postDataBuffer()?.toString('latin1') ?? '' });
    return r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{}' });
  });

  await page.getByRole('button', { name: 'Add leads' }).click();
  await page.getByLabel('Photos').setInputFiles([
    { name: 'p1.png', mimeType: 'image/png', buffer: TINY_PNG },
    { name: 'p2.png', mimeType: 'image/png', buffer: TINY_PNG },
  ]);
  await page.getByRole('radio', { name: /They asked us/ }).check();
  await page.getByRole('button', { name: 'Upload 2 photos' }).click();
  await expect(page.getByText('Uploading photo 1 of 2…')).toBeVisible();
  await expect(page.getByText('Uploading photo 2 of 2…')).toBeVisible();
  await expect(page.getByText('Waiting')).toBeVisible();

  // Review >50 rows: row 0 already decided by someone else (409 conflict), then finish all 55 rows
  rows[0]!.status = 'accepted';
  // Put row 0 back as needs_review in initial page response by reverting only on server side right after load
  rows[0]!.status = 'needs_review';
  await page.getByRole('link', { name: /Check 55 rows/ }).click();
  await expect(page.getByText('1 of 50+')).toBeVisible();
  rows[0]!.status = 'accepted'; // simulate another reviewer deciding row 0 concurrently
  await page.keyboard.press('Enter');
  await expect(page.getByText('already checked by someone else')).toBeVisible();

  for (let i = 1; i < 55; i++) {
    await page.keyboard.press('Enter');
  }
  await expect(page.getByText('All rows checked')).toBeVisible();
  expect(sent(f, 'GET', new RegExp(`^/lead-batches/${batchId}/rows$`)).length).toBeGreaterThanOrEqual(2);
  expect(f.bad).toEqual([]);
});
