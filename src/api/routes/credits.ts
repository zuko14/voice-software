import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { askCredits, cancelRequest, creditHistory, creditHistoryCsv, creditsSummary, creditUsage } from '../../billing/credits.ts';
import { CreditAsk, CreditHistory, CreditHistoryQuery, CreditsSummary, CreditUsage, CreditUsageQuery, RequestRow } from '../../contracts/billing.ts';
import { Ok } from '../../contracts/common.ts';
import { route } from '../route.ts';

// What a client sees of its credits. Admins and supervisors read usage and history and ask for more; everybody sees the summary (06 §2).
// Every function names the client's tenant_id, and `slow` keeps these reads from holding a transaction.
export function creditRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/credits', auth: 'viewer', reply: CreditsSummary, slow: true, handler: (c) => creditsSummary(c.deps.db, c.tenantId, c.deps.now()) });

  route(app, { method: 'GET', url: '/api/v1/credits/usage', auth: 'supervisor', query: CreditUsageQuery, reply: CreditUsage, slow: true, handler: (c) => creditUsage(c.deps.db, c.tenantId, c.query) });

  route(app, { method: 'GET', url: '/api/v1/credits/history', auth: 'supervisor', query: CreditHistoryQuery, reply: CreditHistory, slow: true,
    handler: (c) => creditHistory(c.deps.db, c.tenantId, c.query, { names: c.role !== 'viewer' }) });

  route(app, { method: 'GET', url: '/api/v1/credits/history.csv', auth: 'supervisor', query: CreditHistoryQuery, csv: 'credits', slow: true,
    handler: (c) => creditHistoryCsv(c.deps.db, c.tenantId, c.query, { names: c.role !== 'viewer' }) });

  route(app, { method: 'POST', url: '/api/v1/credits/requests', auth: 'supervisor', body: CreditAsk, reply: RequestRow, slow: true, handler: async (c) => {
    const row = await askCredits(c.deps, { tenantId: c.tenantId, userId: c.userId, body: c.body });
    await c.audit('credit.request', `credit_requests:${row.id}`, { credits: row.credits });
    return row;
  } });

  route(app, { method: 'DELETE', url: '/api/v1/credits/requests/:id', auth: 'supervisor', params: z.object({ id: z.uuid() }), reply: Ok, slow: true, handler: async (c) => {
    await cancelRequest(c.deps.db, c.tenantId, c.params.id);
    await c.audit('credit.request.cancel', `credit_requests:${c.params.id}`);
    return { ok: true as const };
  } });
}
