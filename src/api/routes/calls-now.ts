import type { FastifyInstance } from 'fastify';
import { CallNow } from '../../contracts/api.ts';
import { Created } from '../../contracts/common.ts';
import { callNow } from '../../dialer/call-now.ts';
import { route } from '../route.ts';

export function callNowRoutes(app: FastifyInstance): void {
  // Uses deps.db via callNow after supervisor role check because `calls` and `app.reserve_call` require service_role (04 §1).
  route(app, {
    method: 'POST',
    url: '/api/v1/calls',
    auth: 'supervisor',
    body: CallNow,
    reply: Created,
    idempotent: true,
    slow: true,
    handler: (c) => callNow(c.deps, c.tenantId, c.body, c.userId),
  });
}
