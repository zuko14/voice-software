import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { IntegrationList, IntegrationSave, ItemList, MessageTemplateSave } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import { encrypt } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const PLACEHOLDER_RE = /\{\{(\d+)\}\}/g;

async function requireChannelFeature(
  db: { query<T = Record<string, unknown>>(sql: string, p?: unknown[]): Promise<T[]> },
  tenantId: string,
  channel: 'whatsapp' | 'sms',
): Promise<void> {
  const ok = await db.query(
    `select 1 from public.tenant_limits where tenant_id = $1 and $2 = any(features)`,
    [tenantId, channel],
  );
  if (!ok.length) throw new AppError('forbidden', 'Your plan does not include this');
}

function validateTemplate(body: z.infer<typeof MessageTemplateSave>): void {
  if (body.channel === 'sms' && (!body.dlt_template_id || !body.dlt_template_id.trim())) {
    throw new AppError('validation_failed', 'DLT template ID is required for SMS templates');
  }
  let maxIdx = 0;
  for (const m of body.body.matchAll(PLACEHOLDER_RE)) {
    const idx = Number(m[1]);
    if (idx < 1) throw new AppError('validation_failed', 'Template placeholders start at {{1}}');
    if (idx > maxIdx) maxIdx = idx;
  }
  if (maxIdx > body.variables.length) {
    throw new AppError('validation_failed', `Define variable ${maxIdx} for placeholder {{${maxIdx}}}`);
  }
}

export function messageRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/message-templates',
    auth: 'viewer',
    reply: ItemList,
    handler: async (c) => {
      const rows = await c.db.query<{
        id: string;
        channel: string;
        name: string;
        language: string;
        body: string;
        variables: string[];
        dlt_template_id: string | null;
        enabled: boolean;
        created_at: Date;
      }>(
        `select id, channel, name, language, body, variables, dlt_template_id, enabled, created_at
         from public.message_templates
         where tenant_id = $1
         order by created_at asc, id asc`,
        [c.tenantId],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          channel: r.channel,
          name: r.name,
          language: r.language,
          body: r.body,
          variables: r.variables ?? [],
          dlt_template_id: r.dlt_template_id,
          enabled: r.enabled,
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/message-templates',
    auth: 'admin',
    body: MessageTemplateSave,
    reply: Created,
    handler: async (c) => {
      await requireChannelFeature(c.db, c.tenantId, c.body.channel);
      validateTemplate(c.body);
      try {
        const [row] = await c.db.query<{ id: string }>(
          `insert into public.message_templates (tenant_id, channel, name, language, body, variables, dlt_template_id)
           values ($1, $2, $3, $4, $5, $6, $7)
           returning id`,
          [
            c.tenantId,
            c.body.channel,
            c.body.name.trim(),
            c.body.language.trim(),
            c.body.body,
            c.body.variables,
            c.body.dlt_template_id?.trim() || null,
          ],
        );
        await c.audit('message_template.create', `message_template:${row!.id}`, {
          channel: c.body.channel,
          name: c.body.name.trim(),
        });
        return { id: row!.id };
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError('conflict', 'A template with that channel, name, and language already exists');
        }
        throw err;
      }
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/message-templates/:id',
    auth: 'admin',
    params: z.object({ id: Id }),
    body: MessageTemplateSave,
    reply: Ok,
    handler: async (c) => {
      await requireChannelFeature(c.db, c.tenantId, c.body.channel);
      validateTemplate(c.body);
      const [cur] = await c.db.query<{ channel: 'whatsapp' | 'sms' }>(
        `select channel from public.message_templates where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!cur) throw new AppError('not_found', 'Not found');
      if (cur.channel !== c.body.channel) await requireChannelFeature(c.db, c.tenantId, cur.channel);
      const rows = await c.db.query<{ id: string }>(
        `update public.message_templates
         set channel = $3,
             name = $4,
             language = $5,
             body = $6,
             variables = $7,
             dlt_template_id = $8
         where id = $1 and tenant_id = $2
         returning id`,
        [
          c.params.id,
          c.tenantId,
          c.body.channel,
          c.body.name.trim(),
          c.body.language.trim(),
          c.body.body,
          c.body.variables,
          c.body.dlt_template_id?.trim() || null,
        ],
      );
      if (rows.length === 0) throw new AppError('not_found', 'Not found');
      await c.audit('message_template.update', `message_template:${c.params.id}`, {
        channel: c.body.channel,
        name: c.body.name.trim(),
      });
      return { ok: true };
    },
  });

  route(app, {
    method: 'DELETE',
    url: '/api/v1/message-templates/:id',
    auth: 'admin',
    params: z.object({ id: Id }),
    reply: Ok,
    handler: async (c) => {
      const [tpl] = await c.db.query<{ channel: 'whatsapp' | 'sms' }>(
        `select channel from public.message_templates where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!tpl) throw new AppError('not_found', 'Not found');
      await requireChannelFeature(c.db, c.tenantId, tpl.channel);
      const [inCampaign] = await c.db.query(
        `select 1 from public.campaigns
         where tenant_id = $1 and missed_call_template_id = $2 and status <> 'canceled'
         limit 1`,
        [c.tenantId, c.params.id],
      );
      if (inCampaign) {
        throw new AppError('conflict', 'This template is used by a campaign and cannot be deleted');
      }
      const [inQueue] = await c.db.query(
        `select 1 from public.messages
         where tenant_id = $1 and template_id = $2 and status = 'queued'
         limit 1`,
        [c.tenantId, c.params.id],
      );
      if (inQueue) {
        throw new AppError('conflict', 'This template has queued messages and cannot be deleted');
      }

      const deleted = await c.db.query<{ id: string }>(
        `delete from public.message_templates where id = $1 and tenant_id = $2 returning id`,
        [c.params.id, c.tenantId],
      );
      if (deleted.length === 0) throw new AppError('not_found', 'Not found');
      await c.audit('message_template.delete', `message_template:${c.params.id}`);
      return { ok: true };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/integrations',
    auth: 'admin',
    slow: true,
    reply: IntegrationList,
    handler: async (c) => {
      const rows = await c.deps.db.query<{ kind: string; hint: string; created_at: Date }>(
        `select kind, hint, created_at
         from public.secrets
         where tenant_id = $1 and kind in ('whatsapp_cloud', 'sms_plivo')
         order by created_at desc`,
        [c.tenantId],
      );
      return {
        items: rows.map((r) => ({
          kind: r.kind,
          hint: r.hint,
          connected_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/integrations',
    auth: 'admin',
    slow: true,
    body: IntegrationSave,
    reply: Created,
    handler: async (c) => {
      const payload = c.body;
      await requireChannelFeature(c.deps.db, c.tenantId, payload.kind === 'whatsapp_cloud' ? 'whatsapp' : 'sms');
      const plain =
        payload.kind === 'whatsapp_cloud'
          ? {
              phone_number_id: payload.phone_number_id.trim(),
              access_token: payload.access_token.trim(),
              app_secret: payload.app_secret.trim(),
            }
          : {
              sender_id: payload.sender_id.trim(),
              dlt_entity_id: payload.dlt_entity_id.trim(),
            };
      const hintSource = payload.kind === 'whatsapp_cloud' ? plain.phone_number_id : plain.sender_id;
      const hint = (hintSource ?? '').slice(-4);
      const ciphertext = encrypt(JSON.stringify(plain), c.deps.env.ENCRYPTION_KEY);

      const secretId = await c.deps.db.tx(async (tx) => {
        const [existing] = await tx.query<{ id: string }>(
          `select id from public.secrets where tenant_id = $1 and kind = $2 order by created_at desc limit 1`,
          [c.tenantId, payload.kind],
        );
        if (existing) {
          await tx.query(
            `update public.secrets set ciphertext = $2, hint = $3, created_at = now() where id = $1`,
            [existing.id, ciphertext, hint],
          );
          return existing.id;
        }
        const [created] = await tx.query<{ id: string }>(
          `insert into public.secrets (tenant_id, kind, ciphertext, hint) values ($1, $2, $3, $4) returning id`,
          [c.tenantId, payload.kind, ciphertext, hint],
        );
        return created!.id;
      });

      await c.audit('integration.save', `integration:${payload.kind}`, { kind: payload.kind, hint });
      return { id: secretId };
    },
  });
}
