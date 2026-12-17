import type { z } from 'zod';
import { AgentSpec } from '../contracts/agent-spec.ts';
import type { AgentCreate, AgentPatch, PublishResult } from '../contracts/api.ts';
import type { Lang } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { fillTemplate, getTemplate } from './templates/index.ts';
import { validateSpec } from './validate.ts';

type Agent = { tenant_id: string; status: string; live_version_id: string | null };
type Version = { id: string; version: number; spec: unknown; spec_hash: string; status: string };
type Result = z.infer<typeof PublishResult>;

const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sorted(x)])) : v;
/** The same spec has the same hash whatever the order of its keys. Arrays keep their order: it is the order of the flow. */
export const specHash = (spec: AgentSpec): string => sha256Hex(JSON.stringify(sorted(spec)));

// Every function below takes the lock on the agent first, so two tabs, or a publish and a save, run one after the other. Everything after it names tenant_id.
async function lockAgent(tx: Db, agentId: string): Promise<Agent> {
  const [a] = await tx.query<Agent>('select tenant_id, status, live_version_id from agents where id = $1 for update', [agentId]);
  if (!a) throw new AppError('not_found', 'Not found');
  return a;
}
const COLS = 'id, version, spec, spec_hash, status';
const versionOf = async (tx: Db, a: Agent, id: string | null): Promise<Version | undefined> =>
  id ? (await tx.query<Version>(`select ${COLS} from agent_versions where tenant_id = $1 and id = $2`, [a.tenant_id, id]))[0] : undefined;
const draftOf = async (tx: Db, a: Agent, agentId: string): Promise<Version | undefined> =>
  (await tx.query<Version>(`select ${COLS} from agent_versions where tenant_id = $1 and agent_id = $2 and status = 'draft'`, [a.tenant_id, agentId]))[0];
const touch = (tx: Db, a: Agent, agentId: string) => tx.query('update agents set updated_at = now() where tenant_id = $1 and id = $2', [a.tenant_id, agentId]);

// Every line in every language is prepared in advance, because a model may choose any of them (05 §2).
const prewarmLines = (spec: AgentSpec): number => Object.values(spec.lines).reduce((n, l) => n + spec.languages.filter((x) => l.text[x]).length, 0);
const resultOf = (v: Version): Result => ({ version_id: v.id, version: v.version, prewarm_lines: prewarmLines(AgentSpec.parse(v.spec)) });

async function limitsOf(tx: Db, tenantId: string) {
  const [l] = await tx.query<{ max_agents: number; max_call_seconds: number; languages: Lang[] }>('select max_agents, max_call_seconds, languages from tenant_limits where tenant_id = $1', [tenantId]);
  if (!l) throw new AppError('not_found', 'Not found');
  return l;
}
async function assertRoom(tx: Db, tenantId: string) {
  await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`agents:${tenantId}`]); // two creates at once must not both take the last place
  const [row] = await tx.query<{ n: number }>(`select count(*)::int as n from agents where tenant_id = $1 and status <> 'archived'`, [tenantId]);
  const limits = await limitsOf(tx, tenantId);
  if (row!.n >= limits.max_agents) throw new AppError('limit_reached', `Your plan allows ${limits.max_agents} agents. Archive one or ask for a bigger plan`);
  return limits;
}

/** A new agent from a template: a draft (version 1) with the template's spec in the client's name, and its example facts, none approved. */
export function createAgent(db: Db, tenantId: string, body: z.infer<typeof AgentCreate>, _by: string): Promise<string> { // shortcut: no brief yet, P1-05 fills it; `_by` is kept for the contract, the route writes the audit line
  return db.tx(async (tx) => {
    const template = body.template_key ? getTemplate(body.template_key) : null;
    if (!template) throw new AppError('validation_failed', body.template_key ? `There is no template "${body.template_key}"` : 'Choose a template to start from');
    const { languages: allowed } = await assertRoom(tx, tenantId);
    const [t] = await tx.query<{ name: string }>('select name from tenants where id = $1', [tenantId]);
    if (!t) throw new AppError('not_found', 'Not found');
    const languages = template.spec.languages.filter((l) => allowed.includes(l));
    if (languages.length === 0) throw new AppError('validation_failed', 'This template has none of the languages your plan allows');
    const { spec, facts } = fillTemplate(template, { name: t.name, languages });

    const [a] = await tx.query<{ id: string }>('insert into agents(tenant_id, name, direction) values($1,$2,$3) returning id', [tenantId, body.name, body.direction]);
    await tx.query(`insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash, source) values($1,$2,1,'draft',$3::jsonb,$4,'template')`,
      [tenantId, a!.id, JSON.stringify(spec), specHash(spec)]);
    for (const f of facts)
      await tx.query('insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, spoken, triggers) values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::text[])',
        [tenantId, a!.id, f.class, f.topic, f.question, f.content, JSON.stringify(f.spoken), f.triggers]);
    for (const g of template.goldens) {
      if (!languages.includes(g.language)) continue;
      await tx.query(
        `insert into golden_calls(tenant_id, agent_id, name, mode, language, script, expectations, critical, enabled)
         values($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)`,
        [tenantId, a!.id, g.name, g.mode, g.language, JSON.stringify(g.script), JSON.stringify(g.expectations), g.critical, g.enabled],
      );
    }
    return a!.id;
  });
}

/** Saves into the one draft (making it from the live version if there is none). `baseHash` must be the hash of what the editor started from. */
export function saveDraft(db: Db, agentId: string, spec: AgentSpec, baseHash: string): Promise<{ version_id: string; spec_hash: string }> {
  return db.tx(async (tx) => {
    const a = await lockAgent(tx, agentId);
    if (a.status === 'archived') throw new AppError('conflict', 'This agent is archived');
    const draft = await draftOf(tx, a, agentId);
    const current = draft ?? await versionOf(tx, a, a.live_version_id);
    if (!current || current.spec_hash !== baseHash)
      throw new AppError('conflict', 'This agent was changed somewhere else. Reload to see the latest', { current_hash: current?.spec_hash ?? null });
    const hash = specHash(spec);
    let id = draft?.id;
    if (id) await tx.query('update agent_versions set spec = $3::jsonb, spec_hash = $4 where tenant_id = $1 and id = $2', [a.tenant_id, id, JSON.stringify(spec), hash]);
    else id = (await tx.query<{ id: string }>(
      `insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash, source, parent_version_id)
       select $1, $2, coalesce(max(version), 0) + 1, 'draft', $3::jsonb, $4, 'human', $5 from agent_versions where tenant_id = $1 and agent_id = $2 returning id`,
      [a.tenant_id, agentId, JSON.stringify(spec), hash, a.live_version_id]))[0]!.id;
    await touch(tx, a, agentId);
    return { version_id: id, spec_hash: hash };
  });
}

// A running or scheduled campaign that follows the live version must still find its mission in the version that is about to go live.
async function assertMissionsKept(tx: Db, a: Agent, agentId: string, spec: AgentSpec): Promise<void> {
  const missing = await tx.query<{ name: string; mission: string; status: string }>(
    `select name, mission, status from campaigns where tenant_id = $1 and agent_id = $2 and agent_version_id is null and status in ('scheduled','running') and not (mission = any($3::text[])) order by name`,
    [a.tenant_id, agentId, spec.missions.map((m) => m.id)]);
  if (missing.length) throw new AppError('conflict', `${missing.map((c) => `The ${c.status} campaign "${c.name}" runs the mission "${c.mission}"`).join('; ')}, which this version does not have. Finish or pause it first`, { campaigns: missing });
}

/** Makes the draft the live version. The same spec as the live one changes nothing and returns the live version. */
export function publish(db: Db, agentId: string, by: string): Promise<Result> {
  return db.tx(async (tx) => {
    const a = await lockAgent(tx, agentId);
    if (a.status === 'archived') throw new AppError('conflict', 'This agent is archived. Restore it first');
    const draft = await draftOf(tx, a, agentId);
    const live = await versionOf(tx, a, a.live_version_id);
    if (!draft) {
      if (live) return resultOf(live);
      throw new AppError('validation_failed', 'There is nothing to publish');
    }
    if (live && live.spec_hash === draft.spec_hash) { // nothing changed: the draft is a copy of the live version
      await tx.query('delete from agent_versions where tenant_id = $1 and id = $2', [a.tenant_id, draft.id]);
      return resultOf(live);
    }

    const spec = AgentSpec.safeParse(draft.spec);
    if (!spec.success) throw new AppError('validation_failed', 'This agent is not ready to publish', { problems: spec.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const limits = await limitsOf(tx, a.tenant_id);
    const problems = validateSpec(spec.data, { languages: limits.languages, max_call_seconds: limits.max_call_seconds });
    if (problems.length) throw new AppError('validation_failed', 'This agent is not ready to publish', { problems });
    const [fact] = await tx.query('select 1 from knowledge_chunks where tenant_id = $1 and agent_id = $2 and approved_at is not null limit 1', [a.tenant_id, agentId]);
    if (!fact) throw new AppError('validation_failed', 'Approve at least one fact before publishing', { problems: [{ path: 'knowledge', message: 'no approved fact' }] });
    const [test] = await tx.query('select 1 from experiments where tenant_id = $1 and agent_id = $2 and status = \'running\'', [a.tenant_id, agentId]);
    if (test) throw new AppError('conflict', 'A test of a change (canary) is running on this agent. Stop it or let it finish before publishing');
    await assertMissionsKept(tx, a, agentId, spec.data);

    await tx.query(`update agent_versions set status = 'published', published_at = now(), published_by = $3 where tenant_id = $1 and id = $2`, [a.tenant_id, draft.id, by]);
    await tx.query(`update agents set live_version_id = $3, status = 'live' where tenant_id = $1 and id = $2`, [a.tenant_id, agentId, draft.id]);
    await tx.query(`select app.stop_agent_experiments($1, $2, $3, false)`, [a.tenant_id, agentId, 'Watch stopped because a new version was published manually.']);
    await enqueue(tx, 'agent.prewarm', { agent_version_id: draft.id }, { tenantId: a.tenant_id, dedupe: `prewarm:${draft.id}` });
    return { version_id: draft.id, version: draft.version, prewarm_lines: prewarmLines(spec.data) };
  });
}

/** Moves `live_version_id` to an older published version. No spec is written. The reason goes to the audit line the route writes. */
export function rollback(db: Db, agentId: string, versionId: string, _reason: string, _by: string): Promise<Result> {
  return db.tx(async (tx) => {
    const a = await lockAgent(tx, agentId);
    if (a.status === 'archived') throw new AppError('conflict', 'This agent is archived. Restore it first');
    const target = (await tx.query<Version>(`select ${COLS} from agent_versions where tenant_id = $1 and agent_id = $2 and id = $3 and status in ('published','rolled_back')`, [a.tenant_id, agentId, versionId]))[0];
    if (!target) throw new AppError('not_found', 'Not found');
    if (target.id === a.live_version_id) throw new AppError('conflict', 'That version is already live');
    await assertMissionsKept(tx, a, agentId, AgentSpec.parse(target.spec));
    if (a.live_version_id) await tx.query(`update agent_versions set status = 'rolled_back' where tenant_id = $1 and id = $2`, [a.tenant_id, a.live_version_id]);
    await tx.query(`update agent_versions set status = 'published' where tenant_id = $1 and id = $2`, [a.tenant_id, target.id]);
    await tx.query(`update agents set live_version_id = $3, status = 'live' where tenant_id = $1 and id = $2`, [a.tenant_id, agentId, target.id]);
    await tx.query(`select app.stop_agent_experiments($1, $2, $3, true)`, [a.tenant_id, agentId, 'Stopped because the agent was rolled back manually.']);
    return resultOf(target);
  });
}

/** Rename, archive or restore. An agent that a campaign or a number still uses is not archived. */
export function patchAgent(db: Db, agentId: string, p: z.infer<typeof AgentPatch>): Promise<void> {
  return db.tx(async (tx) => {
    const a = await lockAgent(tx, agentId);
    if (p.name !== undefined) await tx.query('update agents set name = $3 where tenant_id = $1 and id = $2', [a.tenant_id, agentId, p.name]);
    if (p.archived === true && a.status !== 'archived') {
      const users = [
        ...(await tx.query<{ name: string }>(`select name from campaigns where tenant_id = $1 and agent_id = $2 and status in ('draft','scheduled','running','paused') order by name`, [a.tenant_id, agentId])).map((c) => `the campaign "${c.name}"`),
        ...(await tx.query<{ e164: string }>(`select e164 from phone_numbers where tenant_id = $1 and inbound_agent_id = $2 and status <> 'released' order by e164`, [a.tenant_id, agentId])).map((n) => `the number ${n.e164}`),
      ];
      if (users.length) throw new AppError('conflict', `This agent is still used by ${users.join(', ')}. Move or end those first`);
      await tx.query(`update agents set status = 'archived' where tenant_id = $1 and id = $2`, [a.tenant_id, agentId]);
    } else if (p.archived === false && a.status === 'archived') {
      await assertRoom(tx, a.tenant_id);
      await tx.query('update agents set status = $3 where tenant_id = $1 and id = $2', [a.tenant_id, agentId, a.live_version_id ? 'live' : 'draft']);
    }
  });
}
