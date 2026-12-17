import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PreviewTurn, PreviewTurnReply } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { loadBrain, type Brain } from '../../knowledge/brain.ts';
import { redactCards } from '../../knowledge/guard.ts';
import { unlock } from '../../knowledge/unlock.ts';
import { AppError } from '../../lib/errors.ts';
import { textTurn, type TextState } from '../../voice/text-engine.ts';
import { route } from '../route.ts';

const PER_HOUR = 300;

/**
 * 300 typed turns an hour per client, counted from the audit lines this route writes (a failed try is counted too).
 * shortcut: no lock, so requests at the very same moment may both take the last place; upgrade when the model bill shows it.
 */
async function assertRoom(db: Db, tenantId: string): Promise<void> {
  const [row] = await db.query<{ n: number }>(`select count(*)::int as n from audit_log where tenant_id = $1 and action = 'agent.preview_turn' and created_at > now() - interval '1 hour'`, [tenantId]);
  if (row!.n >= PER_HOUR) throw new AppError('rate_limited', `You have used the ${PER_HOUR} test messages an hour your account allows. Try again in a while`);
}

// The studio keeps the conversation and sends it all each time, so the server has no memory. What it must know beyond the words is read from them:
// a fact the customer asked about is unlocked, and a step whose line the agent already said is done or has been asked once more.
// shortcut: a line is found by its first words (before a {placeholder}), so a client who edited the wording mid-chat may see a step asked again; the call engine keeps real state.
function replay(brain: Brain, mission: string, history: z.infer<typeof PreviewTurn>['history']): Pick<TextState, 'asks' | 'visited' | 'unlocked'> {
  const unlocked = new Set<string>();
  for (const h of history) if (h.role === 'customer') for (const f of unlock(brain, h.text, unlocked)) unlocked.add(f.id);
  const agent = history.filter((h) => h.role === 'agent').map((h) => h.text);
  const asks: Record<string, number> = {};
  const visited: string[] = [];
  for (const node of brain.spec.missions.find((m) => m.id === mission)!.flow) {
    const stems = node.say.flatMap((l) => Object.values(brain.spec.lines[l]?.text ?? {}).map((t) => t.split('{')[0]!.trim())).filter((t) => t.length >= 8);
    const n = agent.filter((t) => stems.some((s) => t.includes(s))).length;
    if (!n) continue;
    visited.push(node.id);
    for (const f of node.collects) asks[f] = n;
  }
  return { asks, visited, unlocked: [...unlocked] };
}

export function previewRoutes(app: FastifyInstance): void {
  // slow: the model is asked, and no transaction may stay open meanwhile
  route(app, { method: 'POST', url: '/api/v1/agents/:id/preview-turn', auth: 'admin', params: z.object({ id: Id }), body: PreviewTurn, reply: PreviewTurnReply, slow: true, handler: async (c) => {
    const brain = await loadBrain(c.db, c.tenantId, c.body.version_id); // another client's version is "not found"
    if (brain.agentId !== c.params.id || !brain.spec.missions.some((m) => m.id === c.body.mission)) throw new AppError('not_found', 'Not found');
    if (!brain.spec.languages.includes(c.body.language)) throw new AppError('validation_failed', 'This agent does not speak that language');
    await assertRoom(c.db, c.tenantId);
    const state: TextState = {
      brain, mission: c.body.mission, fields: c.body.fields, language: c.body.language, ...replay(brain, c.body.mission, c.body.history),
      history: c.body.history.map((h) => (h.role === 'agent' ? { role: 'assistant', content: h.text } : { role: 'user', content: redactCards(h.text) })),
    };
    try {
      // no credits: a test message is not a call, and its cost is ours (05 §8)
      const r = await textTurn(c.deps, state, c.body.utterance, { purpose: 'preview_chat', tenantId: c.tenantId, agentId: c.params.id });
      return { say: r.say, node_id: r.node_id, fields: r.state.fields, outcome: r.outcome, end_call: r.end_call,
        facts: r.facts.map((f) => ({ chunk_id: f.id, topic: f.topic, class: f.class })), guardrail_hits: r.hits };
    } finally {
      await c.audit('agent.preview_turn', c.params.id);
    }
  } });
}
