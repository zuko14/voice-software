import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { OcrDecision, OcrRowPage } from '../../contracts/api.ts';
import { Id, Ok, PageQuery } from '../../contracts/common.ts';
import { upsertLeads } from '../../leads/dedupe.ts';
import { refreshOcrAutoAccept } from '../../leads/ocr-job.ts';
import { AppError } from '../../lib/errors.ts';
import { normalizePhone } from '../../lib/phone.ts';
import { route } from '../route.ts';

const CursorTuple = z.tuple([z.string(), z.number().int(), Id]);
const SIGNED_IMAGE_SECONDS = 600; // 10 minutes (P3-06)

function decodeCursor(raw: string): [string, number, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

type OcrExtractionDb = {
  id: string;
  image_path: string;
  row_index: number;
  bbox: { x: number; y: number; w: number; h: number } | null;
  raw_text: string;
  phone_candidate: string | null;
  phone_e164: string | null;
  name: string;
  attributes: Record<string, string>;
  digit_confidence: number[];
  confidence: number;
  status: string;
};

type LockedExtractionDb = {
  id: string;
  batch_id: string;
  name: string;
  attributes: Record<string, string>;
  status: string;
  is_audit: boolean;
};

type BatchMetaDb = {
  storage_paths: string[];
  consent_basis: string;
  consent_note: string;
  status: string;
  created_at: Date;
};

export function ocrRowRoutes(app: FastifyInstance): void {
  // slow: signing download URLs talks to storage, so no DB transaction stays open while signing
  route(app, {
    method: 'GET',
    url: '/api/v1/lead-batches/:id/rows',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    query: PageQuery,
    reply: OcrRowPage,
    handler: async (c) => {
      const [batch] = await c.db.query<{ id: string }>(
        `select id from public.lead_batches where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!batch) throw new AppError('not_found', 'Not found');

      const cursor = c.query.cursor ? decodeCursor(c.query.cursor) : null;
      const rows = await c.db.query<OcrExtractionDb>(
        `select id, image_path, row_index, bbox, raw_text, phone_candidate, phone_e164, name, attributes,
                digit_confidence, confidence, status
         from public.ocr_extractions
         where tenant_id = $1
           and batch_id = $2
           and status = 'needs_review'
           and ($3::text is null or (image_path, row_index, id) > ($3::text, $4::int, $5::uuid))
         order by image_path asc, row_index asc, id asc
         limit $6`,
        [c.tenantId, c.params.id, cursor?.[0] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, c.query.limit + 1],
      );

      const more = rows.length > c.query.limit;
      const slice = rows.slice(0, c.query.limit);
      const last = slice.at(-1);

      const urlCache = new Map<string, string>();
      const sign = async (imagePath: string): Promise<string> => {
        const hit = urlCache.get(imagePath);
        if (hit !== undefined) return hit;
        const signed = await c.deps.storage.signDownload('lead-uploads', imagePath, SIGNED_IMAGE_SECONDS);
        urlCache.set(imagePath, signed);
        return signed;
      };

      const items = await Promise.all(
        slice.map(async (r) => ({
          id: r.id,
          image_url: await sign(r.image_path),
          bbox: r.bbox ?? null,
          raw_text: r.raw_text,
          phone_candidate: r.phone_candidate,
          phone_e164: r.phone_e164,
          name: r.name,
          attributes: r.attributes ?? {},
          digit_confidence: (r.digit_confidence ?? []).map(Number),
          confidence: Number(r.confidence),
          status: r.status,
        })),
      );

      return {
        items,
        next_cursor: more && last ? encodeCursor([last.image_path, last.row_index, last.id]) : null,
      };
    },
  });

  // slow: transaction commits first so post-commit refreshOcrAutoAccept (via deps.db) observes the newly reviewed audit row
  route(app, {
    method: 'POST',
    url: '/api/v1/ocr-rows/:id/decision',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    body: OcrDecision,
    reply: Ok,
    handler: async (c) => {
      const outcome = await c.db.tx(async (tx) => {
        const [row] = await tx.query<LockedExtractionDb>(
          `select id, batch_id, name, attributes, status, is_audit
           from public.ocr_extractions
           where tenant_id = $1 and id = $2
           for update`,
          [c.tenantId, c.params.id],
        );
        if (!row) throw new AppError('not_found', 'Not found');
        if (row.status !== 'needs_review') {
          throw new AppError('conflict', 'This row has already been reviewed');
        }

        const [batch] = await tx.query<BatchMetaDb>(
          `select storage_paths, consent_basis, consent_note, status, created_at
           from public.lead_batches
           where tenant_id = $1 and id = $2`,
          [c.tenantId, row.batch_id],
        );
        if (!batch) throw new AppError('not_found', 'Not found');

        if (c.body.action === 'accept') {
          const phoneE164 = normalizePhone(c.body.phone);
          if (!phoneE164) {
            throw new AppError('validation_failed', 'Enter a valid 10-digit Indian mobile number');
          }
          const finalName = c.body.name.trim() || row.name;

          await upsertLeads(tx, {
            tenantId: c.tenantId,
            batchId: row.batch_id,
            consent: { basis: batch.consent_basis, at: batch.created_at, proof: batch.consent_note },
            rows: [{ phone: phoneE164, name: finalName, attributes: row.attributes ?? {} }],
          });

          const [lead] = await tx.query<{ id: string }>(
            `select id from public.leads where tenant_id = $1 and phone_e164 = $2 and deleted_at is null`,
            [c.tenantId, phoneE164],
          );

          await tx.query(
            `update public.ocr_extractions
             set status = 'accepted',
                 phone_e164 = $3,
                 name = $4,
                 lead_id = $5,
                 reviewed_by = $6,
                 reviewed_at = now()
             where tenant_id = $1 and id = $2`,
            [c.tenantId, row.id, phoneE164, finalName, lead?.id ?? null, c.userId],
          );
        } else {
          await tx.query(
            `update public.ocr_extractions
             set status = 'rejected',
                 reviewed_by = $3,
                 reviewed_at = now()
             where tenant_id = $1 and id = $2`,
            [c.tenantId, row.id, c.userId],
          );
        }

        const [agg] = await tx.query<{
          found: number;
          accepted: number;
          review: number;
          duplicate: number;
          invalid: number;
          done_images: number;
        }>(
          `select
             count(*)::int as found,
             count(*) filter (where status in ('auto_accepted', 'accepted'))::int as accepted,
             count(*) filter (where status = 'needs_review')::int as review,
             count(*) filter (where status = 'duplicate')::int as duplicate,
             count(*) filter (where status in ('invalid', 'rejected'))::int as invalid,
             count(distinct image_path)::int as done_images
           from public.ocr_extractions
           where tenant_id = $1 and batch_id = $2`,
          [c.tenantId, row.batch_id],
        );

        const counts = {
          found: agg?.found ?? 0,
          accepted: agg?.accepted ?? 0,
          review: agg?.review ?? 0,
          duplicate: agg?.duplicate ?? 0,
          invalid: agg?.invalid ?? 0,
        };
        const allDone =
          batch.status === 'needs_review' ||
          (agg?.done_images ?? 0) >= Math.max(1, batch.storage_paths.length);
        const nextStatus = !allDone ? 'processing' : counts.review > 0 ? 'needs_review' : 'ready';

        await tx.query(
          `update public.lead_batches
           set status = $3, counts = $4::jsonb
           where tenant_id = $1 and id = $2`,
          [c.tenantId, row.batch_id, nextStatus, JSON.stringify(counts)],
        );

        await tx.query('select app.audit($1, $2, $3, $4::jsonb)', [
          c.tenantId,
          'ocr_row.decide',
          row.id,
          JSON.stringify({ action: c.body.action, batch_id: row.batch_id }),
        ]);

        return {
          batchId: row.batch_id,
          status: nextStatus,
          counts,
          isAudit: row.is_audit,
        };
      });

      if (outcome.isAudit) {
        await refreshOcrAutoAccept(c.deps, c.tenantId);
      }

      c.deps.realtime.broadcast(`tenant:${c.tenantId}:live`, 'batch.progress', {
        type: 'batch.progress',
        batch_id: outcome.batchId,
        status: outcome.status,
        counts: outcome.counts,
      });

      return { ok: true as const };
    },
  });
}
