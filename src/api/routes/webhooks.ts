import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { ISO } from './owner-tenants.ts';
import { ActionTestResult, DeliveryPage, ItemList, WebhookCreated, WebhookSave } from '../../contracts/api.ts';
import { Id, IsoTime, Ok, PageQuery } from '../../contracts/common.ts';
import { enqueue } from '../../db/queue.ts';
import { encrypt } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import type { safeFetch } from '../../lib/http.ts';
import { testWebhookEndpoint } from '../../omni/webhooks.ts';
import { route } from '../route.ts';

const CursorTuple = z.tuple([IsoTime, Id]);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

export function webhookRoutes(app: FastifyInstance, o: { fetchFn?: typeof safeFetch } = {}): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/webhooks',
    auth: 'admin',
    reply: ItemList,
    handler: async (c) => {
      const rows = await c.db.query<{
        id: string;
        url: string;
        events: string[];
        enabled: boolean;
        consecutive_failures: number;
        created_at: Date;
      }>(
        `select id, url, events, enabled, consecutive_failures, created_at
         from public.webhook_endpoints
         where tenant_id = $1
         order by created_at desc, id desc`,
        [c.tenantId],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          url: r.url,
          events: r.events ?? [],
          enabled: r.enabled,
          consecutive_failures: r.consecutive_failures,
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  // slow: inserts encrypted signing secret into public.secrets (no authenticated RLS policy)
  route(app, {
    method: 'POST',
    url: '/api/v1/webhooks',
    auth: 'admin',
    feature: 'webhooks',
    slow: true,
    body: WebhookSave,
    reply: WebhookCreated,
    handler: async (c) => {
      const signingSecret = `whsec_${randomBytes(24).toString('base64url')}`;
      const ciphertext = encrypt(signingSecret, c.deps.env.ENCRYPTION_KEY);
      const hint = signingSecret.slice(-4);

      const id = await c.deps.db.tx(async (tx) => {
        const [sec] = await tx.query<{ id: string }>(
          `insert into public.secrets (tenant_id, kind, ciphertext, hint)
           values ($1, 'webhook_signing', $2, $3)
           returning id`,
          [c.tenantId, ciphertext, hint],
        );
        const [ep] = await tx.query<{ id: string }>(
          `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled)
           values ($1, $2, $3, $4, $5)
           returning id`,
          [c.tenantId, c.body.url, c.body.events, sec!.id, c.body.enabled],
        );
        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'webhook.create', $3, $4::jsonb)`,
          [
            c.tenantId,
            c.userId,
            `webhook_endpoint:${ep!.id}`,
            JSON.stringify({ url: c.body.url, events: c.body.events, enabled: c.body.enabled }),
          ],
        );
        return ep!.id;
      });

      return { id, signing_secret: signingSecret };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/webhooks/:id',
    auth: 'admin',
    feature: 'webhooks',
    params: z.object({ id: Id }),
    body: WebhookSave,
    reply: Ok,
    handler: async (c) => {
      const updated = await c.db.query<{ id: string }>(
        `update public.webhook_endpoints
         set url = $3,
             events = $4,
             enabled = $5,
             consecutive_failures = case when $5 = true and enabled = false then 0 else consecutive_failures end
         where id = $1 and tenant_id = $2
         returning id`,
        [c.params.id, c.tenantId, c.body.url, c.body.events, c.body.enabled],
      );
      if (updated.length === 0) throw new AppError('not_found', 'Not found');
      await c.audit('webhook.update', `webhook_endpoint:${c.params.id}`, {
        url: c.body.url,
        events: c.body.events,
        enabled: c.body.enabled,
      });
      return { ok: true };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/webhooks/:id/deliveries',
    auth: 'admin',
    params: z.object({ id: Id }),
    query: PageQuery,
    reply: DeliveryPage,
    handler: async (c) => {
      const [ep] = await c.db.query<{ id: string }>(
        `select id from public.webhook_endpoints where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!ep) throw new AppError('not_found', 'Not found');

      const cursor = c.query.cursor ? decodeCursor(c.query.cursor) : null;
      const rows = await c.db.query<{
        id: string;
        event: string;
        status: string;
        attempts: number;
        response_code: number | null;
        response_body: string | null;
        created_at: Date;
        cursor_at: string;
      }>(
        `select id, event, status, attempts, response_code, response_body, created_at, ${ISO('created_at')} as cursor_at
         from public.webhook_deliveries
         where tenant_id = $1
           and endpoint_id = $2
           and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
         order by created_at desc, id desc
         limit $5`,
        [c.tenantId, c.params.id, cursor?.[0] ?? null, cursor?.[1] ?? null, c.query.limit + 1],
      );

      const more = rows.length > c.query.limit;
      const slice = rows.slice(0, c.query.limit);
      const last = slice.at(-1);

      return {
        items: slice.map((r) => ({
          id: r.id,
          event: r.event,
          status: r.status,
          attempts: r.attempts,
          response_status: r.response_code,
          response_body: r.response_body,
          created_at: r.created_at.toISOString(),
        })),
        next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
      };
    },
  });

  // slow: performs an outbound HTTP request and decrypts the signing secret
  route(app, {
    method: 'POST',
    url: '/api/v1/webhooks/:id/test',
    auth: 'admin',
    feature: 'webhooks',
    slow: true,
    params: z.object({ id: Id }),
    reply: ActionTestResult,
    handler: async (c) => {
      const [ep] = await c.db.query<{ id: string }>(
        `select id from public.webhook_endpoints where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!ep) throw new AppError('not_found', 'Not found');
      const result = await testWebhookEndpoint(c.deps, c.tenantId, c.params.id, o.fetchFn);
      await c.audit('webhook.test', `webhook_endpoint:${c.params.id}`, {
        ok: result.ok,
        http_status: result.http_status,
      });
      return result;
    },
  });

  // slow: webhook_deliveries is read-only under authenticated RLS; updates status and re-enqueues via deps.db
  route(app, {
    method: 'POST',
    url: '/api/v1/webhook-deliveries/:id/resend',
    auth: 'admin',
    feature: 'webhooks',
    slow: true,
    params: z.object({ id: Id }),
    reply: Ok,
    handler: async (c) => {
      await c.deps.db.tx(async (tx) => {
        const [row] = await tx.query<{ id: string; endpoint_id: string; enabled: boolean }>(
          `select d.id, d.endpoint_id, we.enabled
           from public.webhook_deliveries d
           join public.webhook_endpoints we on we.id = d.endpoint_id and we.tenant_id = d.tenant_id
           where d.id = $1 and d.tenant_id = $2
           for update of d`,
          [c.params.id, c.tenantId],
        );
        if (!row) throw new AppError('not_found', 'Not found');
        if (!row.enabled) {
          throw new AppError('conflict', 'Enable this webhook endpoint before resending');
        }
        await tx.query(
          `update public.webhook_deliveries
           set status = 'pending', response_code = null, response_body = null
           where id = $1 and tenant_id = $2`,
          [row.id, c.tenantId],
        );
        await enqueue(tx, 'webhook.deliver', { delivery_id: row.id }, { tenantId: c.tenantId, dedupe: row.id });
        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'webhook.resend', $3, $4::jsonb)`,
          [
            c.tenantId,
            c.userId,
            `webhook_delivery:${row.id}`,
            JSON.stringify({ endpoint_id: row.endpoint_id }),
          ],
        );
      });
      return { ok: true };
    },
  });
}
