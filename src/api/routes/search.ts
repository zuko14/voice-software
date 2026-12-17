import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { KnowledgeHits, KnowledgeSearch } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import { loadBrain } from '../../knowledge/brain.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { route } from '../route.ts';

const HITS = 10;

export function searchRoutes(app: FastifyInstance): void {
  // slow: the question is embedded by the provider, and no transaction may stay open meanwhile
  route(app, { method: 'POST', url: '/api/v1/agents/:id/search', auth: 'viewer', params: z.object({ id: Id }), body: KnowledgeSearch, reply: KnowledgeHits, slow: true, handler: async (c) => {
    const started = performance.now();
    // The live version, or the newest one while the agent has never been published. Only approved facts are in it.
    const [v] = await c.db.query<{ id: string }>(
      `select coalesce(a.live_version_id, (select id from agent_versions where tenant_id = a.tenant_id and agent_id = a.id order by version desc limit 1)) as id from agents a where a.tenant_id = $1 and a.id = $2`, [c.tenantId, c.params.id]);
    if (!v?.id) throw new AppError('not_found', 'Not found');
    const brain = await loadBrain(c.db, c.tenantId, v.id);
    // A provider outage costs the meaning-based part of the search, not the search.
    const vector = await c.deps.llm.embed([c.body.q], { purpose: 'query_embed', tenantId: c.tenantId, agentId: c.params.id }).then((r) => r[0], (e: unknown) => {
      log.warn({ agentId: c.params.id, err: e instanceof Error ? e.message : 'unknown' }, 'search without the question embedding');
      return undefined;
    });
    const hits = brain.search(c.body.q, { vector, k: HITS });
    const rows = hits.length ? await c.db.query<{ id: string; document_id: string | null; source_quote: string; approved_at: Date | null }>(
      'select id, document_id, source_quote, approved_at from knowledge_chunks where tenant_id = $1 and id = any($2::uuid[])', [c.tenantId, hits.map((h) => h.fact.id)]) : [];
    const more = new Map(rows.map((r) => [r.id, r]));
    return { items: hits.flatMap(({ fact: f, score }) => {
      const r = more.get(f.id);
      return r ? [{ chunk: { id: f.id, document_id: r.document_id, class: f.class, topic: f.topic, question: f.question, content: f.content, spoken: f.spoken, triggers: f.triggers, variants: f.variants,
        source_quote: r.source_quote, approved_at: r.approved_at?.toISOString() ?? null }, score, locked: f.class === 'conditional' }] : [];
    }), took_ms: Math.round(performance.now() - started) };
  } });
}
