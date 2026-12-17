import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NumberRouting } from '../../contracts/api.ts';
import { Id, Ok } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const Params = z.object({ id: Id });

export function numberRoutes(app: FastifyInstance): void {
  // phone_numbers is read-only to `authenticated` under RLS (04 §1), so this writes through deps.db after the admin + tenant check.
  route(app, {
    method: 'PATCH',
    url: '/api/v1/numbers/:id/routing',
    auth: 'admin',
    feature: 'inbound',
    params: Params,
    body: NumberRouting,
    reply: Ok,
    slow: true,
    handler: async (c) => {
      const [num] = await c.deps.db.query<{
        id: string;
        status: string;
        inbound_agent_id: string | null;
        transfer_to_e164: string | null;
      }>(
        `select id, status, inbound_agent_id, transfer_to_e164
         from public.phone_numbers where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!num) throw new AppError('not_found', 'Not found');
      if (num.status === 'released') throw new AppError('conflict', 'This number has been released');

      if (c.body.inbound_agent_id !== null) {
        const [ag] = await c.db.query<{ id: string; direction: string; status: string }>(
          `select id, direction, status from public.agents where tenant_id = $1 and id = $2`,
          [c.tenantId, c.body.inbound_agent_id],
        );
        if (!ag) throw new AppError('not_found', 'Not found');
        if (ag.status === 'archived') throw new AppError('validation_failed', 'An archived agent cannot answer calls');
        if (ag.direction === 'outbound') throw new AppError('validation_failed', 'This agent only makes outbound calls');
      }

      await c.deps.db.query(
        `update public.phone_numbers set inbound_agent_id = $1, transfer_to_e164 = $2 where id = $3 and tenant_id = $4`,
        [c.body.inbound_agent_id, c.body.transfer_to_e164, c.params.id, c.tenantId],
      );
      await c.audit('number.routing', `phone_numbers:${c.params.id}`, {
        old: { inbound_agent_id: num.inbound_agent_id, transfer_to_e164: num.transfer_to_e164 },
        new: { inbound_agent_id: c.body.inbound_agent_id, transfer_to_e164: c.body.transfer_to_e164 },
      });
      return { ok: true };
    },
  });
}
