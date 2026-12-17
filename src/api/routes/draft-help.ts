import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import { DraftHelp, DraftHelpReply } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { draftHelp } from '../../agents/compile.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const PER_HOUR = 60;

/**
 * 60 model drafts an hour per client, POST /agents with a prompt and draft-help together; each writes one `agent.draft_ai` audit line, a failed try included.
 * shortcut: no lock, so requests at the very same moment may both take the last place; upgrade when the model bill shows it.
 */
export async function assertDraftRoom(db: Db, tenantId: string): Promise<void> {
  const [row] = await db.query<{ n: number }>(`select count(*)::int as n from audit_log where tenant_id = $1 and action = 'agent.draft_ai' and created_at > now() - interval '1 hour'`, [tenantId]);
  if (row!.n >= PER_HOUR) throw new AppError('rate_limited', `You have used the ${PER_HOUR} drafts an hour your account allows. Try again in a while`);
}

export function draftHelpRoutes(app: FastifyInstance): void {
  route(app, { method: 'POST', url: '/api/v1/agents/:id/draft-help', auth: 'admin', params: z.object({ id: Id }), body: DraftHelp, reply: DraftHelpReply, slow: true, handler: async (c) => {
    const [row] = await c.db.query<{ spec: unknown }>(
      `select v.spec from agents a join agent_versions v on v.tenant_id = a.tenant_id and v.agent_id = a.id and (v.status = 'draft' or v.id = a.live_version_id)
        where a.tenant_id = $1 and a.id = $2 order by (v.status = 'draft') desc limit 1`, [c.tenantId, c.params.id]);
    if (!row) throw new AppError('not_found', 'Not found');
    await assertDraftRoom(c.db, c.tenantId);
    try {
      return await draftHelp(c.deps.llm, [c.deps.env.LLM_BUILDER_MODEL], { purpose: 'agent_draft', tenantId: c.tenantId, agentId: c.params.id }, AgentSpec.parse(row.spec), c.body);
    } finally {
      await c.audit('agent.draft_ai', c.params.id, { kind: c.body.kind });
    }
  } });
}
