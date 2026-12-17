import type { FastifyInstance } from 'fastify';
import { Analytics, AnalyticsQuery } from '../../contracts/api.ts';
import { getAnalytics } from '../analytics.sql.ts';
import { route } from '../route.ts';

/** Mounts GET /api/v1/analytics (06 §4.5). */
export function analyticsRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/analytics',
    auth: 'viewer',
    query: AnalyticsQuery,
    reply: Analytics,
    handler: (c) => getAnalytics(c.db, c.tenantId, c.query),
  });
}
