import type { FastifyInstance } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { encodeCursor, readCursor } from '../../billing/credits.ts';
import { ChunkPage, ChunkSave } from '../../contracts/api.ts';
import { Created, Id, Ok, PageQuery } from '../../contracts/common.ts';
import { enqueue } from '../../db/queue.ts';
import { AppError } from '../../lib/errors.ts';
import { assertNoConflict } from '../../knowledge/ingest.ts';
import { route } from '../route.ts';

type Save = z.infer<typeof ChunkSave>;
type Row = { id: string; document_id: string | null; class: string; topic: string; question: string; content: string; spoken: Record<string, string>; triggers: string[]; variants: string[]; source_quote: string; approved_at: Date | null };

// The database refuses a conditional fact without a trigger; this says it in words.
const check = (b: Save) => { if (b.class === 'conditional' && b.triggers.length === 0) throw new AppError('validation_failed', 'A fact that is said only when asked needs at least one trigger word.'); };

export function chunkRoutes(app: FastifyInstance): void {
  const agent = z.object({ id: Id });
  const one = z.object({ id: Id });

  route(app, { method: 'GET', url: '/api/v1/agents/:id/chunks', auth: 'viewer', params: agent, query: PageQuery, reply: ChunkPage, handler: async (c) => {
    const [a] = await c.db.query('select 1 from agents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!a) throw new AppError('not_found', 'Not found');
    const offset = c.query.cursor ? readCursor(c.query.cursor) : 0;
    // shortcut: offset paging; a Business Brain has hundreds of facts, not millions. Upgrade to a keyset if it ever has.
    const rows = await c.db.query<Row>(
      `select id, document_id, class, topic, question, content, spoken, triggers, variants, source_quote, approved_at from knowledge_chunks where tenant_id = $1 and agent_id = $2
        order by created_at, id limit ${c.query.limit + 1} offset ${offset}`, [c.tenantId, c.params.id]);
    return { items: rows.slice(0, c.query.limit).map((r) => ({ ...r, approved_at: r.approved_at?.toISOString() ?? null })) as never, next_cursor: rows.length > c.query.limit ? encodeCursor([offset + c.query.limit]) : null };
  } });

  route(app, { method: 'POST', url: '/api/v1/agents/:id/chunks', auth: 'admin', params: agent, body: ChunkSave, reply: Created, handler: async (c) => {
    const [a] = await c.db.query('select 1 from agents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!a) throw new AppError('not_found', 'Not found');
    const b = c.body;
    check(b);
    if (b.approve) await assertNoConflict(c.db, c.tenantId, c.params.id, b);
    const [r] = await c.db.query<{ id: string }>(
      `insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, spoken, triggers, approved_by, approved_at)
       values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::text[],$9,${b.approve ? 'now()' : 'null'}) returning id`,
      [c.tenantId, c.params.id, b.class, b.topic, b.question, b.content, JSON.stringify(b.spoken), b.triggers, b.approve ? c.userId : null]);
    if (b.approve) await enqueue(c.db, 'knowledge.enrich', { chunk_ids: [r!.id] }, { tenantId: c.tenantId });
    await c.audit('chunk.create', r!.id, { approved: b.approve });
    return { id: r!.id };
  } });

  // The whole fact is sent each time. Saving it un-approves it unless the request says approve: true, so an edit is never live before a person has seen it.
  route(app, { method: 'PATCH', url: '/api/v1/chunks/:id', auth: 'admin', params: one, body: ChunkSave, reply: Ok, handler: async (c) => {
    const [old] = await c.db.query<{ agent_id: string; content: string; spoken: Record<string, string> }>('select agent_id, content, spoken from knowledge_chunks where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!old) throw new AppError('not_found', 'Not found');
    const b = c.body;
    check(b);
    if (b.approve) await assertNoConflict(c.db, c.tenantId, old.agent_id, { id: c.params.id, ...b });
    const changed = b.content !== old.content;
    // Wording written for the old text must not be spoken for the new one; the next enrich makes it again.
    const spoken = changed && isDeepStrictEqual(b.spoken, old.spoken) ? {} : b.spoken;
    await c.db.query(
      `update knowledge_chunks set class = $3, topic = $4, question = $5, content = $6, spoken = $7::jsonb, triggers = $8::text[],
              approved_by = case when $9::boolean then $10::uuid else null end, approved_at = case when $9::boolean then now() else null end,
              embedding = case when $11::boolean then null else embedding end, variants = case when $11::boolean then '{}' else variants end
        where tenant_id = $1 and id = $2`,
      [c.tenantId, c.params.id, b.class, b.topic, b.question, b.content, JSON.stringify(spoken), b.triggers, b.approve, c.userId, changed]);
    if (b.approve) await enqueue(c.db, 'knowledge.enrich', { chunk_ids: [c.params.id] }, { tenantId: c.tenantId });
    await c.audit('chunk.update', c.params.id, { approved: b.approve });
    return { ok: true as const };
  } });

  route(app, { method: 'DELETE', url: '/api/v1/chunks/:id', auth: 'admin', params: one, reply: Ok, handler: async (c) => {
    const gone = await c.db.query('delete from knowledge_chunks where tenant_id = $1 and id = $2 returning 1', [c.tenantId, c.params.id]);
    if (!gone.length) throw new AppError('not_found', 'Not found');
    await c.audit('chunk.delete', c.params.id);
    return { ok: true as const };
  } });
}
