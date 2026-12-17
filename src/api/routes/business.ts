import type { FastifyInstance } from 'fastify';
import { Business, BusinessPatch } from '../../contracts/api.ts';
import { Ok } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

type TenantHoursRow = {
  name: string;
  timezone: string;
  work_start: string;
  work_end: string;
  work_days: number[];
  closed_dates: unknown[];
};

export function businessRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/business',
    auth: 'viewer',
    reply: Business,
    handler: async (c) => {
      const [row] = await c.db.query<TenantHoursRow>(
        `select name, timezone, work_start::text, work_end::text, work_days, closed_dates
         from public.tenants where id = $1`,
        [c.tenantId],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      return {
        name: row.name,
        timezone: row.timezone,
        work_start: row.work_start.slice(0, 5),
        work_end: row.work_end.slice(0, 5),
        work_days: row.work_days,
        closed_dates: (row.closed_dates ?? []).map(formatDate),
      };
    },
  });

  // `tenants` RLS allows writes only by platform_admins (04 §1 / 0010_rls.sql), so after checking admin role, update via deps.db.
  route(app, {
    method: 'PATCH',
    url: '/api/v1/business',
    auth: 'admin',
    body: BusinessPatch,
    reply: Ok,
    slow: true,
    handler: async (c) => {
      await c.deps.db.tx(async (tx) => {
        const [cur] = await tx.query<TenantHoursRow>(
          `select name, timezone, work_start::text, work_end::text, work_days, closed_dates
           from public.tenants where id = $1 for update`,
          [c.tenantId],
        );
        if (!cur) throw new AppError('not_found', 'Not found');

        const oldVal = {
          work_start: cur.work_start.slice(0, 5),
          work_end: cur.work_end.slice(0, 5),
          work_days: cur.work_days,
          closed_dates: (cur.closed_dates ?? []).map(formatDate),
        };
        const nextVal = {
          work_start: c.body.work_start ?? oldVal.work_start,
          work_end: c.body.work_end ?? oldVal.work_end,
          work_days: c.body.work_days ? [...new Set(c.body.work_days)].sort((a, b) => a - b) : oldVal.work_days,
          closed_dates: c.body.closed_dates ? [...new Set(c.body.closed_dates)].sort() : oldVal.closed_dates,
        };

        if (nextVal.work_start >= nextVal.work_end) {
          throw new AppError('validation_failed', 'Opening time must be before closing time');
        }

        await tx.query(
          `update public.tenants
           set work_start = $2::time,
               work_end = $3::time,
               work_days = $4::int[],
               closed_dates = $5::date[]
           where id = $1`,
          [c.tenantId, nextVal.work_start, nextVal.work_end, nextVal.work_days, nextVal.closed_dates],
        );

        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'business.update', $3, $4::jsonb)`,
          [c.tenantId, c.userId, `tenants:${c.tenantId}`, JSON.stringify({ old: oldVal, new: nextVal })],
        );
      });

      return { ok: true as const };
    },
  });
}
