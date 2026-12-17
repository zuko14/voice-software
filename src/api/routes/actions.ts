import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ActionParam, ActionTest, ActionTestResult, CustomActionList, CustomActionSave } from '../../contracts/api.ts';
import { Created, Id, Ok } from '../../contracts/common.ts';
import { encrypt } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import type { safeFetch } from '../../lib/http.ts';
import { runAction } from '../../voice/tools/run-action.ts';
import { route } from '../route.ts';

const Params = z.object({ id: Id });

export function actionRoutes(app: FastifyInstance, o: { fetchFn?: typeof safeFetch } = {}): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/actions',
    auth: 'admin',
    reply: CustomActionList,
    handler: async (c) => {
      const rows = await c.db.query<{
        id: string;
        key: string;
        description: string;
        method: 'GET' | 'POST';
        url: string;
        secret_id: string | null;
        params: unknown;
        reply_map: Record<string, string>;
        changes_data: boolean;
        enabled: boolean;
        last_error: string | null;
      }>(
        `select id, key, description, method, url, secret_id, params, reply_map, changes_data, enabled, last_error
         from public.custom_actions
         where tenant_id = $1
         order by created_at asc, id asc`,
        [c.tenantId],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          key: r.key,
          description: r.description,
          method: r.method,
          url: r.url,
          params: ActionParam.array().parse(r.params),
          reply_map: r.reply_map,
          changes_data: r.changes_data,
          enabled: r.enabled,
          has_auth: Boolean(r.secret_id),
          last_error: r.last_error,
        })),
      };
    },
  });

  // slow: writes encrypted credentials into public.secrets (service_role only under RLS).
  route(app, {
    method: 'POST',
    url: '/api/v1/actions',
    auth: 'admin',
    feature: 'custom_actions',
    slow: true,
    body: CustomActionSave,
    reply: Created,
    handler: async (c) => {
      try {
        const id = await c.deps.db.tx(async (tx) => {
          let secretId: string | null = null;
          let secretHeader = 'Authorization';
          if (c.body.auth) {
            secretHeader = c.body.auth.header;
            const ciphertext = encrypt(c.body.auth.value, c.deps.env.ENCRYPTION_KEY);
            const hint = c.body.auth.value.slice(-4);
            const [sec] = await tx.query<{ id: string }>(
              `insert into public.secrets (tenant_id, kind, ciphertext, hint)
               values ($1, 'custom_action', $2, $3)
               returning id`,
              [c.tenantId, ciphertext, hint],
            );
            secretId = sec!.id;
          }

          const [act] = await tx.query<{ id: string }>(
            `insert into public.custom_actions (
               tenant_id, key, description, method, url, secret_id, secret_header, params, reply_map, changes_data, enabled
             ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11)
             returning id`,
            [
              c.tenantId,
              c.body.key,
              c.body.description,
              c.body.method,
              c.body.url,
              secretId,
              secretHeader,
              JSON.stringify(c.body.params),
              JSON.stringify(c.body.reply_map),
              c.body.changes_data,
              c.body.enabled,
            ],
          );

          await tx.query(
            `update public.agents set knowledge_revision = knowledge_revision + 1 where tenant_id = $1`,
            [c.tenantId],
          );

          await tx.query(
            `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
             values ($1, $2, 'user', 'action.create', $3, $4::jsonb)`,
            [
              c.tenantId,
              c.userId,
              `custom_action:${act!.id}`,
              JSON.stringify({ key: c.body.key, method: c.body.method, enabled: c.body.enabled, changes_data: c.body.changes_data }),
            ],
          );
          return act!.id;
        });
        return { id };
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError('conflict', 'An action with this key already exists');
        }
        throw err;
      }
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/actions/:id',
    auth: 'admin',
    feature: 'custom_actions',
    slow: true,
    params: Params,
    body: CustomActionSave,
    reply: Ok,
    handler: async (c) => {
      try {
        await c.deps.db.tx(async (tx) => {
          const [cur] = await tx.query<{ id: string; secret_id: string | null; secret_header: string }>(
            `select id, secret_id, secret_header from public.custom_actions where id = $1 and tenant_id = $2 for update`,
            [c.params.id, c.tenantId],
          );
          if (!cur) throw new AppError('not_found', 'Not found');

          let secretId = cur.secret_id;
          let secretHeader = cur.secret_header;
          if (c.body.auth) {
            secretHeader = c.body.auth.header;
            const ciphertext = encrypt(c.body.auth.value, c.deps.env.ENCRYPTION_KEY);
            const hint = c.body.auth.value.slice(-4);
            if (secretId) {
              await tx.query(
                `update public.secrets set ciphertext = $2, hint = $3, created_at = now() where id = $1 and tenant_id = $4`,
                [secretId, ciphertext, hint, c.tenantId],
              );
            } else {
              const [sec] = await tx.query<{ id: string }>(
                `insert into public.secrets (tenant_id, kind, ciphertext, hint)
                 values ($1, 'custom_action', $2, $3)
                 returning id`,
                [c.tenantId, ciphertext, hint],
              );
              secretId = sec!.id;
            }
          }

          await tx.query(
            `update public.custom_actions
             set key = $3,
                 description = $4,
                 method = $5,
                 url = $6,
                 secret_id = $7,
                 secret_header = $8,
                 params = $9::jsonb,
                 reply_map = $10::jsonb,
                 changes_data = $11,
                 enabled = $12
             where id = $1 and tenant_id = $2`,
            [
              c.params.id,
              c.tenantId,
              c.body.key,
              c.body.description,
              c.body.method,
              c.body.url,
              secretId,
              secretHeader,
              JSON.stringify(c.body.params),
              JSON.stringify(c.body.reply_map),
              c.body.changes_data,
              c.body.enabled,
            ],
          );

          await tx.query(
            `update public.agents set knowledge_revision = knowledge_revision + 1 where tenant_id = $1`,
            [c.tenantId],
          );

          await tx.query(
            `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
             values ($1, $2, 'user', 'action.update', $3, $4::jsonb)`,
            [
              c.tenantId,
              c.userId,
              `custom_action:${c.params.id}`,
              JSON.stringify({ key: c.body.key, method: c.body.method, enabled: c.body.enabled, changes_data: c.body.changes_data }),
            ],
          );
        });
        return { ok: true };
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError('conflict', 'An action with this key already exists');
        }
        throw err;
      }
    },
  });

  route(app, {
    method: 'DELETE',
    url: '/api/v1/actions/:id',
    auth: 'admin',
    feature: 'custom_actions',
    slow: true,
    params: Params,
    reply: Ok,
    handler: async (c) => {
      await c.deps.db.tx(async (tx) => {
        const [del] = await tx.query<{ id: string; key: string; secret_id: string | null }>(
          `delete from public.custom_actions where id = $1 and tenant_id = $2 returning id, key, secret_id`,
          [c.params.id, c.tenantId],
        );
        if (!del) throw new AppError('not_found', 'Not found');

        if (del.secret_id) {
          await tx.query(`delete from public.secrets where id = $1 and tenant_id = $2`, [del.secret_id, c.tenantId]);
        }

        await tx.query(
          `update public.agents set knowledge_revision = knowledge_revision + 1 where tenant_id = $1`,
          [c.tenantId],
        );

        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'action.delete', $3, $4::jsonb)`,
          [c.tenantId, c.userId, `custom_action:${c.params.id}`, JSON.stringify({ key: del.key })],
        );
      });
      return { ok: true };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/actions/:id/test',
    auth: 'admin',
    feature: 'custom_actions',
    slow: true,
    params: Params,
    body: ActionTest,
    reply: ActionTestResult,
    handler: async (c) => {
      const [row] = await c.deps.db.query<{ key: string; params: unknown }>(
        `select key, params from public.custom_actions where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!row) throw new AppError('not_found', 'Not found');

      const paramDefs = ActionParam.array().parse(row.params);
      const phoneParam = paramDefs.find((p) => p.from === 'caller_phone');
      const callerPhone = (phoneParam ? c.body.values[phoneParam.key] : undefined) ?? c.body.values.caller_phone ?? null;

      const res = await runAction(c.deps, {
        tenantId: c.tenantId,
        callId: null,
        callerPhone,
        key: row.key,
        args: c.body.values,
        fields: c.body.values,
        fetchFn: o.fetchFn,
        allowDisabled: true,
      });
      return {
        ok: res.ok,
        took_ms: res.tookMs,
        http_status: res.httpStatus,
        seen_by_agent: res.values,
        error: res.error,
      };
    },
  });
}
