import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import { GoldenFromCall, GoldenSave, ItemList } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import { fromCall, validateGoldenPattern } from '../../improve/replay.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

type GoldenRow = {
  id: string;
  agent_id: string;
  name: string;
  source_call_id: string | null;
  mode: 'scripted' | 'persona';
  language: string;
  script: unknown;
  expectations: unknown;
  critical: boolean;
  enabled: boolean;
  created_at: Date;
};

function validateGoldenBody(body: z.infer<typeof GoldenSave>, rawSpec: unknown): void {
  if (Number.isNaN(Date.parse(body.script.now))) {
    throw new AppError('validation_failed', 'Frozen clock timestamp is invalid');
  }
  for (const exp of body.expectations) {
    if (exp.type === 'never_says' || exp.type === 'mentions') {
      const check = validateGoldenPattern(exp.pattern);
      if (!check.ok) throw new AppError('validation_failed', check.reason);
    }
  }
  const parsed = AgentSpec.safeParse(rawSpec);
  if (parsed.success && !parsed.data.missions.some((m) => m.id === body.script.mission)) {
    throw new AppError('validation_failed', `Unknown mission "${body.script.mission}"`);
  }
}

async function getAgentSpec(db: { query<T>(sql: string, p?: unknown[]): Promise<T[]> }, tenantId: string, agentId: string): Promise<unknown> {
  const [row] = await db.query<{ id: string; spec: unknown }>(
    `select a.id, coalesce(lv.spec, dv.spec) as spec
       from agents a
       left join agent_versions lv on lv.tenant_id = a.tenant_id and lv.id = a.live_version_id
       left join agent_versions dv on dv.tenant_id = a.tenant_id and dv.agent_id = a.id and dv.status = 'draft'
      where a.tenant_id = $1 and a.id = $2
      limit 1`,
    [tenantId, agentId],
  );
  if (!row) throw new AppError('not_found', 'Not found');
  return row.spec;
}

export function goldenRoutes(app: FastifyInstance): void {
  const byId = z.object({ id: Id });

  route(app, {
    method: 'GET',
    url: '/api/v1/agents/:id/golden',
    auth: 'admin',
    params: byId,
    reply: ItemList,
    handler: async (c) => {
      await getAgentSpec(c.db, c.tenantId, c.params.id);
      const rows = await c.db.query<GoldenRow>(
        `select id, agent_id, name, source_call_id, mode, language, script, expectations, critical, enabled, created_at
           from golden_calls
          where tenant_id = $1 and agent_id = $2
          order by created_at, id`,
        [c.tenantId, c.params.id],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          agent_id: r.agent_id,
          name: r.name,
          source_call_id: r.source_call_id,
          mode: r.mode,
          language: r.language,
          script: r.script,
          expectations: r.expectations,
          critical: r.critical,
          enabled: r.enabled,
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/agents/:id/golden',
    auth: 'admin',
    feature: 'self_improvement',
    params: byId,
    body: GoldenSave,
    reply: Created,
    handler: async (c) => {
      const spec = await getAgentSpec(c.db, c.tenantId, c.params.id);
      const b = c.body;
      validateGoldenBody(b, spec);
      const [row] = await c.db.query<{ id: string }>(
        `insert into golden_calls(tenant_id, agent_id, name, mode, language, script, expectations, critical, enabled)
         values($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)
         returning id`,
        [c.tenantId, c.params.id, b.name, b.mode, b.language, JSON.stringify(b.script), JSON.stringify(b.expectations), b.critical, b.enabled],
      );
      await c.audit('golden.create', row!.id, { agent_id: c.params.id, name: b.name });
      return { id: row!.id };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/golden/:id',
    auth: 'admin',
    feature: 'self_improvement',
    params: byId,
    body: GoldenSave,
    reply: Ok,
    handler: async (c) => {
      const [existing] = await c.db.query<{ agent_id: string }>(
        'select agent_id from golden_calls where tenant_id = $1 and id = $2',
        [c.tenantId, c.params.id],
      );
      if (!existing) throw new AppError('not_found', 'Not found');
      const spec = await getAgentSpec(c.db, c.tenantId, existing.agent_id);
      const b = c.body;
      validateGoldenBody(b, spec);
      await c.db.query(
        `update golden_calls
            set name = $3, mode = $4, language = $5, script = $6::jsonb, expectations = $7::jsonb, critical = $8, enabled = $9
          where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id, b.name, b.mode, b.language, JSON.stringify(b.script), JSON.stringify(b.expectations), b.critical, b.enabled],
      );
      await c.audit('golden.update', c.params.id, { name: b.name });
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'DELETE',
    url: '/api/v1/golden/:id',
    auth: 'admin',
    feature: 'self_improvement',
    params: byId,
    reply: Ok,
    handler: async (c) => {
      const gone = await c.db.query('delete from golden_calls where tenant_id = $1 and id = $2 returning 1', [c.tenantId, c.params.id]);
      if (!gone.length) throw new AppError('not_found', 'Not found');
      await c.audit('golden.delete', c.params.id);
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/agents/:id/golden/from-call',
    auth: 'admin',
    feature: 'self_improvement',
    params: byId,
    body: GoldenFromCall,
    reply: Created,
    handler: async (c) => {
      await getAgentSpec(c.db, c.tenantId, c.params.id);
      const [call] = await c.db.query<{ id: string }>(
        'select id from calls where tenant_id = $1 and agent_id = $2 and id = $3',
        [c.tenantId, c.params.id, c.body.call_id],
      );
      if (!call) throw new AppError('not_found', 'Not found');

      const draft = await fromCall(c.db, c.body.call_id);
      const [row] = await c.db.query<{ id: string }>(
        `insert into golden_calls(tenant_id, agent_id, name, source_call_id, mode, language, script, expectations, critical, enabled)
         values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)
         returning id`,
        [
          c.tenantId,
          c.params.id,
          c.body.name,
          c.body.call_id,
          draft.mode,
          draft.language,
          JSON.stringify(draft.script),
          JSON.stringify(draft.expectations),
          draft.critical,
          draft.enabled,
        ],
      );
      await c.audit('golden.from_call', row!.id, { agent_id: c.params.id, call_id: c.body.call_id });
      return { id: row!.id };
    },
  });
}
