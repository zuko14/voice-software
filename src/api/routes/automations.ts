import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AutomationConfig, AutomationList, AutomationPreview, AutomationSave } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import { previewAutomation } from '../../dialer/automations.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const Params = z.object({ id: Id });

export function automationRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/automations',
    auth: 'supervisor',
    reply: AutomationList,
    handler: async (c) => {
      const since = new Date(c.deps.now().getTime() - 7 * 86_400_000);
      const rows = await c.db.query<{
        id: string;
        name: string;
        config: z.infer<typeof AutomationConfig>;
        campaign_id: string;
        enabled: boolean;
        added_7d: number;
        last_run_at: Date | null;
      }>(
        `select a.id, a.name, a.config, a.campaign_id, a.enabled,
                coalesce((
                  select count(*)::int
                  from public.automation_runs ar
                  where ar.automation_id = a.id
                    and ar.created_at >= $2::timestamptz
                    and ar.subject not like 'unreadable:%'
                    and not exists (
                      select 1 from public.audit_log al
                      where al.tenant_id = a.tenant_id
                        and al.action = 'automation.skipped_late'
                        and al.target = 'automation:' || a.id::text
                        and al.detail ->> 'subject' = ar.subject
                    )
                ), 0)::int as added_7d,
                (
                  select max(ar.created_at)
                  from public.automation_runs ar
                  where ar.automation_id = a.id
                    and ar.subject not like 'unreadable:%'
                ) as last_run_at
         from public.automations a
         where a.tenant_id = $1
         order by a.created_at desc, a.id desc`,
        [c.tenantId, since],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          config: AutomationConfig.parse(r.config),
          campaign_id: r.campaign_id,
          enabled: r.enabled,
          added_7d: r.added_7d,
          last_run_at: r.last_run_at ? r.last_run_at.toISOString() : null,
        })),
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/automations/preview',
    auth: 'admin',
    feature: 'automations',
    body: AutomationSave,
    reply: AutomationPreview,
    handler: (c) => previewAutomation(c.db, c.tenantId, c.body, c.deps.now()),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/automations',
    auth: 'admin',
    feature: 'automations',
    body: AutomationSave,
    reply: Created,
    handler: async (c) => {
      const [camp] = await c.db.query<{ id: string; status: string }>(
        `select id, status from public.campaigns where id = $1 and tenant_id = $2`,
        [c.body.campaign_id, c.tenantId],
      );
      if (!camp) throw new AppError('not_found', 'Not found');
      if (camp.status === 'completed' || camp.status === 'canceled') {
        throw new AppError('conflict', 'This campaign has already finished');
      }

      const [row] = await c.db.query<{ id: string }>(
        `insert into public.automations (tenant_id, name, trigger, config, campaign_id, enabled)
         values ($1, $2, $3, $4::jsonb, $5, $6)
         returning id`,
        [c.tenantId, c.body.name, c.body.config.trigger, JSON.stringify(c.body.config), c.body.campaign_id, c.body.enabled],
      );
      await c.audit('automation.create', `automation:${row!.id}`, {
        name: c.body.name,
        trigger: c.body.config.trigger,
        campaign_id: c.body.campaign_id,
        enabled: c.body.enabled,
      });
      return { id: row!.id };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/automations/:id',
    auth: 'admin',
    feature: 'automations',
    params: Params,
    body: AutomationSave,
    reply: Ok,
    handler: async (c) => {
      const [camp] = await c.db.query<{ id: string; status: string }>(
        `select id, status from public.campaigns where id = $1 and tenant_id = $2`,
        [c.body.campaign_id, c.tenantId],
      );
      if (!camp) throw new AppError('not_found', 'Not found');
      if (camp.status === 'completed' || camp.status === 'canceled') {
        throw new AppError('conflict', 'This campaign has already finished');
      }

      const [row] = await c.db.query<{ id: string }>(
        `update public.automations
         set name = $3,
             trigger = $4,
             config = $5::jsonb,
             campaign_id = $6,
             enabled = $7
         where id = $1 and tenant_id = $2
         returning id`,
        [c.params.id, c.tenantId, c.body.name, c.body.config.trigger, JSON.stringify(c.body.config), c.body.campaign_id, c.body.enabled],
      );
      if (!row) throw new AppError('not_found', 'Not found');

      await c.audit('automation.update', `automation:${c.params.id}`, {
        name: c.body.name,
        trigger: c.body.config.trigger,
        campaign_id: c.body.campaign_id,
        enabled: c.body.enabled,
      });
      return { ok: true };
    },
  });

  route(app, {
    method: 'DELETE',
    url: '/api/v1/automations/:id',
    auth: 'admin',
    feature: 'automations',
    params: Params,
    reply: Ok,
    handler: async (c) => {
      const [row] = await c.db.query<{ id: string; name: string }>(
        `delete from public.automations
         where id = $1 and tenant_id = $2
         returning id, name`,
        [c.params.id, c.tenantId],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      await c.audit('automation.delete', `automation:${c.params.id}`, { name: row.name });
      return { ok: true };
    },
  });
}
