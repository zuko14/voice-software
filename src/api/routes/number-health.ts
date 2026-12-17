import type { FastifyInstance } from 'fastify';
import { NumberHealth } from '../../contracts/api.ts';
import { getTenantNumberHealth } from '../../dialer/number-health.ts';
import { route } from '../route.ts';

/** Mounts GET /api/v1/numbers/health (06 §4.1). */
export function numberHealthRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/numbers/health',
    auth: 'supervisor',
    reply: NumberHealth,
    handler: (c) => getTenantNumberHealth(c.db, c.tenantId, c.deps.now()),
  });
}
