import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DocumentCreate, DocumentList } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import { enqueue } from '../../db/queue.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { route, type ReqCtx } from '../route.ts';

const MAX_BYTES = 25_000_000; // 03 §9

// A PDF is uploaded straight to storage with a signed link, so what is there is only trusted after it has been read: right folder, right size, right first bytes.
async function checkedPdf(c: ReqCtx<unknown, unknown, unknown>, path: string): Promise<Buffer> {
  if (!new RegExp(`^${c.tenantId}/[A-Za-z0-9._-]+$`).test(path) || path.includes('..')) throw new AppError('validation_failed', 'That file is not in your account. Upload it again.');
  const bytes = await c.deps.storage.get('knowledge', path);
  if (!bytes) throw new AppError('validation_failed', 'We could not find that upload. Upload the file again.');
  const refuse = async (e: AppError) => { await c.deps.storage.remove('knowledge', [path]); return e; };
  if (bytes.length > MAX_BYTES) throw await refuse(new AppError('payload_too_large', 'That file is larger than 25 MB.'));
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw await refuse(new AppError('unsupported_file', 'That file is not a PDF. Upload a PDF, or paste the text instead.'));
  return bytes;
}

export function documentRoutes(app: FastifyInstance): void {
  const params = z.object({ id: Id });

  route(app, { method: 'GET', url: '/api/v1/agents/:id/documents', auth: 'viewer', params, reply: DocumentList, handler: async (c) => {
    const [agent] = await c.db.query('select 1 from agents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!agent) throw new AppError('not_found', 'Not found');
    const rows = await c.db.query<{ id: string; kind: string; title: string; status: string; error: string | null; chunks: number; pending_review: number; created_at: Date }>(
      `select d.id, d.kind, d.title, d.status, d.error, d.created_at,
              (select count(*)::int from knowledge_chunks k where k.tenant_id = d.tenant_id and k.document_id = d.id) as chunks,
              (select count(*)::int from knowledge_chunks k where k.tenant_id = d.tenant_id and k.document_id = d.id and k.approved_at is null) as pending_review
         from knowledge_documents d where d.tenant_id = $1 and d.agent_id = $2 order by d.created_at, d.id`, [c.tenantId, c.params.id]);
    return { items: rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })) };
  } });

  // slow: the file is read and written in storage, and no transaction may stay open meanwhile. Reading the document is the job `knowledge.ingest` (P1-07).
  route(app, { method: 'POST', url: '/api/v1/agents/:id/documents', auth: 'admin', params, body: DocumentCreate, reply: Created, slow: true, handler: async (c) => {
    const [agent] = await c.db.query('select 1 from agents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!agent) throw new AppError('not_found', 'Not found');
    const b = c.body;
    const id = randomUUID();
    let path: string | null = null;
    let hash: string | null = null;
    if (b.kind === 'pdf') {
      path = b.storage_path;
      hash = createHash('sha256').update(await checkedPdf(c, path)).digest('hex');
    } else if (b.kind === 'text' || b.kind === 'faq') {
      const [data, ext, mime] = b.kind === 'text' ? [b.text, 'txt', 'text/plain'] as const : [JSON.stringify({ items: b.items }), 'json', 'application/json'] as const;
      path = `${c.tenantId}/${id}.${ext}`;
      hash = sha256Hex(data);
      await c.deps.storage.put('knowledge', path, Buffer.from(data), mime);
    }
    await c.db.tx(async (tx) => {
      await tx.query(`insert into knowledge_documents(id, tenant_id, agent_id, kind, title, source_url, storage_path, content_hash, max_pages, created_by) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, c.tenantId, c.params.id, b.kind, b.title, b.kind === 'url' ? b.url : null, path, hash, b.kind === 'url' ? b.max_pages : null, c.userId]);
      await enqueue(tx, 'knowledge.ingest', { document_id: id }, { tenantId: c.tenantId });
    });
    await c.audit('document.create', id, { kind: b.kind });
    return { id };
  } });

  // The facts go with the document (on delete cascade), and each deleted fact bumps agents.knowledge_revision, so a live call reloads its brain.
  route(app, { method: 'DELETE', url: '/api/v1/documents/:id', auth: 'admin', params, reply: Ok, slow: true, handler: async (c) => {
    const [doc] = await c.db.query<{ storage_path: string | null }>('select storage_path from knowledge_documents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!doc) throw new AppError('not_found', 'Not found');
    await c.db.query('delete from knowledge_documents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    await c.audit('document.delete', c.params.id);
    if (doc.storage_path) await c.deps.storage.remove('knowledge', [doc.storage_path]).catch((e: unknown) => log.warn({ documentId: c.params.id, err: e instanceof Error ? e.message : 'unknown' }, 'could not delete the file of a document'));
    return { ok: true as const };
  } });
}
