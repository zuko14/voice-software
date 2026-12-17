import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import { WebCallCreate, WebCallTicket } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { signStream } from '../../telephony/stream-token.ts';
import { route } from '../route.ts';

const Params = z.object({ id: Id });
const TICKET_TTL_MS = 120_000;

export function webCallRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/agents/:id/web-call',
    auth: 'admin',
    params: Params,
    body: WebCallCreate,
    reply: WebCallTicket,
    handler: async (c) => {
      const [ver] = await c.db.query<{ id: string; spec: unknown }>(
        `select id, spec from public.agent_versions
         where tenant_id = $1 and agent_id = $2 and id = $3`,
        [c.tenantId, c.params.id, c.body.version_id],
      );
      if (!ver) throw new AppError('not_found', 'Not found');

      const spec = AgentSpec.parse(ver.spec);
      if (!spec.missions.some((m) => m.id === c.body.mission)) {
        throw new AppError('not_found', 'Not found');
      }
      if (!spec.languages.includes(c.body.language)) {
        throw new AppError('validation_failed', 'This agent does not speak that language');
      }

      const now = c.deps.now();
      const subject = `w.${c.body.version_id}.${c.body.mission}.${c.body.language}.${randomBytes(8).toString('base64url')}`;
      const token = signStream(c.deps.env.STREAM_SIGNING_KEY, subject, now);
      const wssBase = c.deps.env.PUBLIC_VOICE_URL.replace(/^https?:\/\//, 'wss://').replace(/\/$/, '');

      await c.audit('agent.web_call', c.params.id, {
        version_id: c.body.version_id,
        mission: c.body.mission,
        language: c.body.language,
      });

      return {
        url: `${wssBase}/media/${token}`,
        expires_at: new Date(now.getTime() + TICKET_TTL_MS).toISOString(),
      };
    },
  });
}
