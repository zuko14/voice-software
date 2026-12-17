import type { FastifyInstance } from 'fastify';
import { DncAdd, DncPage, DndImport, DndImportResult } from '../../contracts/api.ts';
import { Ok, PageQuery } from '../../contracts/common.ts';
import { blockPhones, importDnd, listDnc } from '../../leads/dnc.ts';
import { route } from '../route.ts';

export function dncRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/dnc',
    auth: 'supervisor',
    body: DncAdd,
    reply: Ok,
    handler: async (c) => {
      const res = await blockPhones(c.db, { tenantId: c.tenantId, phones: c.body.phones, reason: c.body.reason });
      await c.audit('dnc.add', c.tenantId, { reason: c.body.reason, added: res.added, total: res.total });
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/dnc',
    auth: 'supervisor',
    query: PageQuery,
    reply: DncPage,
    handler: (c) => listDnc(c.db, c.tenantId, c.query),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/dnd-import',
    auth: 'supervisor',
    body: DndImport,
    reply: DndImportResult,
    handler: async (c) => {
      const res = await importDnd(c.db, c.tenantId, c.body);
      await c.audit('dnd.import', c.tenantId, { updated: res.updated, ignored: res.ignored, checked_at: c.body.checked_at });
      return { ok: true as const, updated: res.updated, ignored: res.ignored };
    },
  });
}
