import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import { AgentCreate, AgentDetail, AgentList, AgentPatch, DraftSave, PublishResult, RollbackBody, VersionList } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { draftFromBrief } from '../../agents/compile.ts';
import { getTemplate } from '../../agents/templates/index.ts';
import { createAgent, patchAgent, publish, rollback, saveDraft, specHash } from '../../agents/versions.ts';
import { validateSpec } from '../../agents/validate.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { route, type ReqCtx } from '../route.ts';
import { assertDraftRoom, draftHelpRoutes } from './draft-help.ts';

type Row = { id: string; name: string; direction: string; status: string; live_version: number | null; spec: unknown; calls_7d: number; updated_at: Date };
const SELECT = `select a.id, a.name, a.direction, a.status, lv.version as live_version, coalesce(lv.spec, dv.spec) as spec, a.updated_at,
    (select count(*)::int from calls c where c.tenant_id = a.tenant_id and c.agent_id = a.id and c.created_at >= now() - interval '7 days') as calls_7d
  from agents a left join agent_versions lv on lv.tenant_id = a.tenant_id and lv.id = a.live_version_id
  left join agent_versions dv on dv.tenant_id = a.tenant_id and dv.agent_id = a.id and dv.status = 'draft'
 where a.tenant_id = $1`;

// shortcut: win rate and quality stay null until the call reports exist (P5-08, P6-02); only the number of calls is real.
function toRow(r: Row) {
  const spec = AgentSpec.safeParse(r.spec).data;
  return { id: r.id, name: r.name, direction: r.direction, status: r.status, live_version: r.live_version, languages: spec?.languages ?? [],
    missions: (spec?.missions ?? []).map(({ id, label, direction, purpose }) => ({ id, label, direction, purpose })),
    calls_7d: r.calls_7d, win_rate_7d: null, quality_7d: null, updated_at: r.updated_at.toISOString() };
}

async function detail(db: Db, tenantId: string, id: string): Promise<z.infer<typeof AgentDetail>> {
  const [row] = await db.query<Row>(`${SELECT} and a.id = $2`, [tenantId, id]);
  if (!row) throw new AppError('not_found', 'Not found');
  const versions = await db.query<{ id: string; version: number; spec: unknown; spec_hash: string; status: string }>(
    `select v.id, v.version, v.spec, v.spec_hash, v.status from agent_versions v join agents a on a.tenant_id = v.tenant_id and a.id = v.agent_id
      where v.tenant_id = $1 and v.agent_id = $2 and (v.status = 'draft' or v.id = a.live_version_id)`, [tenantId, id]);
  const draft = versions.find((v) => v.status === 'draft');
  const live = versions.find((v) => v.status !== 'draft');
  const [limits] = await db.query<{ max_call_seconds: number; languages: Array<z.infer<typeof AgentSpec>['languages'][number]> }>('select max_call_seconds, languages from tenant_limits where tenant_id = $1', [tenantId]);
  const shown = draft ?? live;
  return {
    agent: toRow(row),
    draft: draft ? { version_id: draft.id, spec: AgentSpec.parse(draft.spec), spec_hash: draft.spec_hash } : null,
    live: live ? { version_id: live.id, version: live.version, spec: AgentSpec.parse(live.spec), spec_hash: live.spec_hash } : null,
    problems: shown && limits ? validateSpec(AgentSpec.parse(shown.spec), { languages: limits.languages, max_call_seconds: limits.max_call_seconds }) : [],
  };
}

const Params = z.object({ id: Id });

// The agent already exists from its template. Keeps the brief (it is the source of the facts and the note if the draft fails), asks the model, then fills the draft.
// A model failure leaves the template as it is; the facts wait unapproved with their quotes.
async function draftFromPrompt(c: ReqCtx<unknown, unknown, z.infer<typeof AgentCreate>>, agentId: string, brief: string): Promise<void> {
  const base = (await detail(c.db, c.tenantId, agentId)).draft!.spec;
  const docId = randomUUID();
  const path = `${c.tenantId}/${docId}.txt`;
  await c.deps.storage.put('knowledge', path, Buffer.from(brief), 'text/plain');
  await c.db.query(`insert into knowledge_documents(id, tenant_id, agent_id, kind, title, storage_path, content_hash, status, created_by) values($1,$2,$3,'prompt','Your description of the agent',$4,$5,'ready',$6)`,
    [docId, c.tenantId, agentId, path, sha256Hex(brief), c.userId]);

  const out = await draftFromBrief(c.deps.llm, [c.deps.env.LLM_BUILDER_MODEL], { purpose: 'agent_draft', tenantId: c.tenantId, agentId },
    { brief, template: { ...getTemplate(c.body.template_key!)!, spec: base }, languages: base.languages })
    .catch((e: unknown) => { log.warn({ agentId, err: e instanceof Error ? e.message : 'unknown' }, 'draft from brief failed'); return null; });
  // shortcut: the questions are kept only in this audit line; POST /agents answers { id } (doc 06), so the screen cannot show them yet. Upgrade with P1-11.
  await c.audit('agent.draft_ai', agentId, { kind: 'brief', ok: out !== null, facts: out?.facts.length ?? 0, questions: out?.questions ?? [] });
  if (!out) return;

  if (specHash(out.spec) !== specHash(base)) await saveDraft(c.db, agentId, out.spec, specHash(base));
  for (const f of out.facts)
    await c.db.query(`insert into knowledge_chunks(tenant_id, agent_id, document_id, class, topic, question, content, spoken, triggers, source_quote) values($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,$8::text[],$9)`,
      [c.tenantId, agentId, docId, f.class, f.topic, f.question, f.content, f.triggers, f.source_quote]);
  if (out.facts.length) await c.db.query(`update knowledge_documents set status = 'review' where tenant_id = $1 and id = $2`, [c.tenantId, docId]);
}

export function agentRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/agents', auth: 'viewer', reply: AgentList, handler: async (c) => ({
    items: (await c.db.query<Row>(`${SELECT} order by a.created_at, a.name`, [c.tenantId])).map(toRow) }) });

  // slow: with a prompt the model is asked, and no transaction may stay open meanwhile
  route(app, { method: 'POST', url: '/api/v1/agents', auth: 'admin', body: AgentCreate, reply: Created, idempotent: true, slow: true, handler: async (c) => {
    if (c.body.prompt) await assertDraftRoom(c.db, c.tenantId);
    const id = await createAgent(c.db, c.tenantId, c.body, c.userId);
    await c.audit('agent.create', id, { template: c.body.template_key });
    if (c.body.prompt) await draftFromPrompt(c, id, c.body.prompt);
    return { id };
  } });

  route(app, { method: 'GET', url: '/api/v1/agents/:id', auth: 'viewer', params: Params, reply: AgentDetail, handler: (c) => detail(c.db, c.tenantId, c.params.id) });

  // The newest rollback that made a version live again gives its reason. A person who was removed shows as no name.
  route(app, { method: 'GET', url: '/api/v1/agents/:id/versions', auth: 'viewer', params: Params, reply: VersionList, handler: async (c) => {
    const [agent] = await c.db.query('select 1 from agents where tenant_id = $1 and id = $2', [c.tenantId, c.params.id]);
    if (!agent) throw new AppError('not_found', 'Not found');
    const rows = await c.db.query<{ id: string; version: number; status: string; source: string; spec: unknown; published_at: Date | null; published_by_name: string | null; reason: string | null }>(
      `select v.id, v.version, v.status, v.source, v.spec, v.published_at, nullif(p.full_name, '') as published_by_name,
         (select r.detail->>'reason' from audit_log r where r.tenant_id = v.tenant_id and r.action = 'agent.rollback' and r.target = v.agent_id::text and r.detail->>'version_id' = v.id::text order by r.id desc limit 1) as reason
         from agent_versions v left join user_profiles p on p.user_id = v.published_by
        where v.tenant_id = $1 and v.agent_id = $2 order by v.version desc`, [c.tenantId, c.params.id]);
    return { items: rows.map((r) => ({ ...r, spec: AgentSpec.parse(r.spec), published_at: r.published_at?.toISOString() ?? null })) };
  } });

  route(app, { method: 'PATCH', url: '/api/v1/agents/:id', auth: 'admin', params: Params, body: AgentPatch, reply: Ok, handler: async (c) => {
    await patchAgent(c.db, c.params.id, c.body);
    await c.audit('agent.update', c.params.id, c.body);
    return { ok: true as const };
  } });

  route(app, { method: 'PATCH', url: '/api/v1/agents/:id/draft', auth: 'admin', params: Params, body: DraftSave, reply: AgentDetail, handler: async (c) => {
    await saveDraft(c.db, c.params.id, c.body.spec, c.body.base_hash);
    await c.audit('agent.draft', c.params.id);
    return detail(c.db, c.tenantId, c.params.id);
  } });

  route(app, { method: 'POST', url: '/api/v1/agents/:id/publish', auth: 'admin', params: Params, reply: PublishResult, idempotent: true, handler: async (c) => {
    const out = await publish(c.db, c.params.id, c.userId);
    await c.audit('agent.publish', c.params.id, { version_id: out.version_id, version: out.version });
    return out;
  } });

  route(app, { method: 'POST', url: '/api/v1/agents/:id/rollback', auth: 'admin', params: Params, body: RollbackBody, reply: PublishResult, idempotent: true, handler: async (c) => {
    const out = await rollback(c.db, c.params.id, c.body.version_id, c.body.reason, c.userId);
    await c.audit('agent.rollback', c.params.id, { version_id: out.version_id, version: out.version, reason: c.body.reason });
    return out;
  } });

  draftHelpRoutes(app);
}
