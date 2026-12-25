import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { ISO } from './owner-tenants.ts';
import { BatchCreate, BatchPage, BatchRow, CsvPreview } from '../../contracts/api.ts';
import { Id, IsoTime, PageQuery } from '../../contracts/common.ts';
import { enqueue } from '../../db/queue.ts';
import { assertSafeXlsxZip, findHeaderRow, guessColumns, readTable } from '../../leads/csv.ts';
import { isAllowedPhotoMagic } from '../../leads/image.ts';
import { importBoundedRows } from '../../leads/import.ts';
import { AppError } from '../../lib/errors.ts';
import { route, type ReqCtx } from '../route.ts';

const MAX_BYTES = 25_000_000;
const CursorTuple = z.tuple([IsoTime, Id]);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

function isZipXlsx(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function isBinaryNonSpreadsheet(bytes: Buffer): boolean {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return true;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true; // PNG
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // PE / .exe (MZ)
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true; // ELF
  if (bytes.length >= 4 && ((bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf))
    || ((bytes[0] === 0xce || bytes[0] === 0xcf) && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe)
    || (bytes[0] === 0xca && bytes[1] === 0xfe && bytes[2] === 0xba && bytes[3] === 0xbe))) return true; // Mach-O
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true; // gzip
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'RIFF') return true; // WebP/WAV/AVI
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') return true; // GIF
  const slice = bytes.subarray(0, 1024);
  let headText: string;
  if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
    headText = new TextDecoder('utf-16le').decode(slice.subarray(2));
  } else if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
    headText = new TextDecoder('utf-16be').decode(slice.subarray(2));
  } else {
    headText = slice.toString('utf8');
  }
  const head = headText.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (
    head.startsWith('<svg')
    || (head.startsWith('<?xml') && head.includes('<svg'))
    || (head.startsWith('<!doctype svg') && head.includes('<svg'))
    || (head.startsWith('<!--') && head.includes('<svg'))
  ) {
    return true; // SVG
  }
  return false;
}

const MAX_PHOTO_INPUT_PIXELS = 40_000_000;
const ALLOWED_PHOTO_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);

async function readCheckedUpload(
  c: ReqCtx<unknown, unknown, unknown>,
  path: string,
  expected?: 'csv' | 'xlsx' | 'photo',
): Promise<{ bytes: Buffer; kind: 'csv' | 'xlsx' | 'photo' }> {
  if (!new RegExp(`^${c.tenantId}/[A-Za-z0-9._-]+$`).test(path) || path.includes('..')) {
    throw new AppError('validation_failed', 'That file is not in your account. Upload it again.');
  }
  const bytes = await c.deps.storage.get('lead-uploads', path);
  if (!bytes) throw new AppError('validation_failed', 'We could not find that upload. Upload the file again.');
  if (bytes.length > MAX_BYTES) {
    await c.deps.storage.remove('lead-uploads', [path]);
    throw new AppError('payload_too_large', 'That file is larger than 25 MB.');
  }

  if (expected === 'photo') {
    if (!isAllowedPhotoMagic(bytes)) {
      await c.deps.storage.remove('lead-uploads', [path]);
      throw new AppError('unsupported_file', 'That photo is not a supported JPG, PNG, WebP, or HEIC image.');
    }
    try {
      const meta = await sharp(bytes, { limitInputPixels: MAX_PHOTO_INPUT_PIXELS }).metadata();
      if (!meta.format || !ALLOWED_PHOTO_FORMATS.has(meta.format) || (meta.width ?? 0) * (meta.height ?? 0) > MAX_PHOTO_INPUT_PIXELS) {
        await c.deps.storage.remove('lead-uploads', [path]);
        throw new AppError('unsupported_file', 'That photo has too many pixels or is not a valid image.');
      }
    } catch (e) {
      if (e instanceof AppError) throw e;
      await c.deps.storage.remove('lead-uploads', [path]);
      throw new AppError('unsupported_file', 'That photo is not a supported JPG, PNG, WebP, or HEIC image.');
    }
    return { bytes, kind: 'photo' };
  }
  if (isZipXlsx(bytes)) {
    if (expected === 'csv') throw new AppError('unsupported_file', 'That file is an Excel workbook, not a CSV.');
    try {
      assertSafeXlsxZip(bytes);
    } catch (e) {
      await c.deps.storage.remove('lead-uploads', [path]);
      throw e;
    }
    return { bytes, kind: 'xlsx' };
  }
  if (expected === 'xlsx') {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }
  if (isBinaryNonSpreadsheet(bytes)) {
    await c.deps.storage.remove('lead-uploads', [path]);
    throw new AppError('unsupported_file', 'That file is not a CSV or Excel spreadsheet.');
  }
  return { bytes, kind: 'csv' };
}

type BatchDb = {
  id: string;
  source: string;
  label: string;
  status: string;
  counts: Record<string, number>;
  error: string | null;
  created_at: Date;
};

function toBatchRow(r: BatchDb): z.infer<typeof BatchRow> {
  return {
    id: r.id,
    source: r.source,
    label: r.label,
    status: r.status,
    counts: r.counts ?? {},
    error: r.error,
    created_at: r.created_at.toISOString(),
  };
}

export function batchRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/lead-batches/preview',
    auth: 'supervisor',
    slow: true,
    body: z.object({ storage_path: z.string().min(1) }),
    reply: CsvPreview,
    handler: async (c) => {
      const { bytes, kind } = await readCheckedUpload(c, c.body.storage_path);
      if (kind === 'photo') throw new AppError('unsupported_file', 'Photos do not have columns to preview.');
      const rows: string[][] = [];
      for await (const r of readTable(bytes, kind, { limit: 15 })) rows.push(r);
      if (rows.length === 0) throw new AppError('validation_failed', 'That file is empty.');
      const { header, rows: dataRows } = findHeaderRow(rows);
      const sample = dataRows.slice(0, 10);
      return { columns: header, sample, guess: guessColumns(header, sample) };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/lead-batches',
    auth: 'supervisor',
    idempotent: true,
    slow: true,
    body: BatchCreate,
    reply: BatchRow,
    handler: async (c) => {
      const b = c.body;
      const id = randomUUID();

      if (b.source === 'photo') {
        const hasOcr = await c.db.query(
          `select 1 from public.tenant_limits where tenant_id = $1 and 'ocr' = any(features)`,
          [c.tenantId],
        );
        if (!hasOcr.length) throw new AppError('forbidden', 'Your plan does not include this');
        if (b.storage_paths.length === 0) throw new AppError('validation_failed', 'Upload at least one photo.');
        for (const p of b.storage_paths) await readCheckedUpload(c, p, 'photo');

        const row = await c.db.tx(async (tx) => {
          const [ins] = await tx.query<BatchDb>(
            `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, consent_basis, consent_note, status, created_by)
             values ($1, $2, 'photo', $3, $4::text[], $5, $6, 'uploaded', $7)
             returning id, source, label, status, counts, error, created_at`,
            [id, c.tenantId, b.label, b.storage_paths, b.consent_basis, b.consent_note, c.userId],
          );
          for (const p of b.storage_paths) {
            await enqueue(tx, 'leads.ocr', { batch_id: id, image_path: p }, { tenantId: c.tenantId });
          }
          await tx.query('select app.audit($1, $2, $3, $4::jsonb)', [
            c.tenantId,
            'lead_batch.create',
            id,
            JSON.stringify({ source: b.source, files: b.storage_paths.length }),
          ]);
          return ins!;
        });
        return toBatchRow(row);
      }

      if (b.source === 'manual') {
        if (!b.rows || b.rows.length === 0) throw new AppError('validation_failed', 'Add at least one lead.');
        await c.db.tx(async (tx) => {
          await tx.query(
            `insert into public.lead_batches (id, tenant_id, source, label, consent_basis, consent_note, status, created_by)
             values ($1, $2, 'manual', $3, $4, $5, 'processing', $6)`,
            [id, c.tenantId, b.label, b.consent_basis, b.consent_note, c.userId],
          );
        });
        const res = await importBoundedRows(c.deps, {
          tenantId: c.tenantId,
          batchId: id,
          consent: { basis: b.consent_basis, at: c.deps.now(), proof: b.consent_note },
          header: ['Phone', 'Name'],
          rows: b.rows.map((r) => ({
            cells: [r.phone, r.name],
            input: { phone: r.phone, name: r.name, attributes: r.attributes ?? {} },
          })),
        });
        const [updated] = await c.db.query<BatchDb>(
          `update public.lead_batches set status = 'ready', counts = $3::jsonb, error = $4
           where tenant_id = $1 and id = $2
           returning id, source, label, status, counts, error, created_at`,
          [c.tenantId, id, JSON.stringify(res.counts), res.limitError],
        );
        await c.audit('lead_batch.create', id, { source: b.source, counts: res.counts });
        return toBatchRow(updated!);
      }

      if (b.storage_paths.length === 0) throw new AppError('validation_failed', 'Upload a CSV or Excel file.');
      for (const p of b.storage_paths) await readCheckedUpload(c, p, b.source);

      const row = await c.db.tx(async (tx) => {
        const [ins] = await tx.query<BatchDb>(
          `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, column_map, consent_basis, consent_note, status, created_by)
           values ($1, $2, $3, $4, $5::text[], $6::jsonb, $7, $8, 'uploaded', $9)
           returning id, source, label, status, counts, error, created_at`,
          [
            id,
            c.tenantId,
            b.source,
            b.label,
            b.storage_paths,
            b.column_map ? JSON.stringify(b.column_map) : null,
            b.consent_basis,
            b.consent_note,
            c.userId,
          ],
        );
        await enqueue(tx, 'leads.import', { batch_id: id }, { tenantId: c.tenantId });
        await tx.query('select app.audit($1, $2, $3, $4::jsonb)', [
          c.tenantId,
          'lead_batch.create',
          id,
          JSON.stringify({ source: b.source, files: b.storage_paths.length }),
        ]);
        return ins!;
      });
      return toBatchRow(row);
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/lead-batches',
    auth: 'viewer',
    query: PageQuery,
    reply: BatchPage,
    handler: async (c) => {
      const cursor = c.query.cursor ? decodeCursor(c.query.cursor) : null;
      const rows = await c.db.query<BatchDb & { cursor_at: string }>(
        `select id, source, label, status, counts, error, created_at, ${ISO('created_at')} as cursor_at
         from public.lead_batches
         where tenant_id = $1
           and ($2::timestamptz is null or (created_at, id) < ($2::timestamptz, $3::uuid))
         order by created_at desc, id desc
         limit $4`,
        [c.tenantId, cursor?.[0] ?? null, cursor?.[1] ?? null, c.query.limit + 1],
      );
      const more = rows.length > c.query.limit;
      const slice = rows.slice(0, c.query.limit);
      const last = slice.at(-1);
      return {
        items: slice.map(toBatchRow),
        next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/lead-batches/:id/rejected',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    csv: 'rejected-leads',
    handler: async (c) => {
      const [batch] = await c.db.query<{ id: string }>(
        `select id from public.lead_batches where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!batch) throw new AppError('not_found', 'Not found');
      const data = await c.deps.storage.get('lead-uploads', `${c.tenantId}/rejected-${c.params.id}.csv`);
      return data ? data.toString('utf8') : '';
    },
  });
}
