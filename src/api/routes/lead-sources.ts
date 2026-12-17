import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ItemList, LeadSourceCreate, LeadSourceCreated, LeadSourcePatch } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import { encrypt, sha256Hex } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

type LeadSourceDb = {
  id: string;
  kind: string;
  label: string;
  campaign_id: string | null;
  field_map: Record<string, string>;
  enabled: boolean;
  has_secret: boolean;
  counts: Record<string, number>;
  last_received_at: Date | null;
  created_at: Date;
};

function generateToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: sha256Hex(raw) };
}

function ingestUrl(publicWebUrl: string, rawToken: string): string {
  return new URL(`/hooks/leads/${rawToken}`, publicWebUrl).href;
}

export function leadSourceRoutes(app: FastifyInstance): void {
  // slow: writes encrypted secret via deps.db (secrets table has no authenticated RLS policy)
  route(app, {
    method: 'POST',
    url: '/api/v1/lead-sources',
    auth: 'admin',
    feature: 'api_ingest',
    slow: true,
    body: LeadSourceCreate,
    reply: LeadSourceCreated,
    handler: async (c) => {
      const b = c.body;
      if (b.kind === 'meta_lead_ads' && (!b.app_secret || !b.page_access_token)) {
        throw new AppError('validation_failed', 'Meta Lead Ads requires both App Secret and Page Access Token');
      }
      if (b.kind === 'google_ads' && !b.app_secret) {
        throw new AppError('validation_failed', 'Google Ads requires a google_key secret');
      }

      if (b.campaign_id) {
        const [camp] = await c.db.query<{ id: string }>(
          `select id from public.campaigns where tenant_id = $1 and id = $2`,
          [c.tenantId, b.campaign_id],
        );
        if (!camp) throw new AppError('validation_failed', 'That campaign does not exist');
      }

      const id = randomUUID();
      const { raw, hash } = generateToken();
      const secretPayload = b.app_secret || b.page_access_token
        ? {
            ciphertext: encrypt(
              JSON.stringify({ app_secret: b.app_secret ?? '', page_access_token: b.page_access_token ?? '' }),
              c.deps.env.ENCRYPTION_KEY,
            ),
            hint: (b.app_secret || b.page_access_token || '').slice(-4),
          }
        : null;

      await c.deps.db.tx(async (tx) => {
        let secretId: string | null = null;
        if (secretPayload) {
          const [sec] = await tx.query<{ id: string }>(
            `insert into public.secrets (tenant_id, kind, ciphertext, hint)
             values ($1, 'lead_source', $2, $3)
             returning id`,
            [c.tenantId, secretPayload.ciphertext, secretPayload.hint],
          );
          secretId = sec!.id;
        }

        await tx.query(
          `insert into public.lead_sources (id, tenant_id, kind, label, token_hash, secret_id, campaign_id, field_map)
           values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [id, c.tenantId, b.kind, b.label.trim(), hash, secretId, b.campaign_id, JSON.stringify(b.field_map)],
        );

        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', $3, $4, $5::jsonb)`,
          [
            c.tenantId,
            c.userId,
            'lead_source.create',
            id,
            JSON.stringify({ kind: b.kind, label: b.label.trim(), campaign_id: b.campaign_id }),
          ],
        );
      });

      return { id, ingest_url: ingestUrl(c.deps.env.PUBLIC_WEB_URL, raw) };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/lead-sources',
    auth: 'admin',
    reply: ItemList,
    handler: async (c) => {
      const rows = await c.db.query<LeadSourceDb>(
        `select id, kind, label, campaign_id, field_map, enabled, (secret_id is not null) as has_secret,
                counts, last_received_at, created_at
         from public.lead_sources
         where tenant_id = $1
         order by created_at desc, id desc`,
        [c.tenantId],
      );

      return {
        items: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          label: r.label,
          campaign_id: r.campaign_id,
          field_map: r.field_map ?? {},
          enabled: r.enabled,
          has_secret: r.has_secret,
          counts: r.counts ?? { found: 0, accepted: 0, duplicate: 0, invalid: 0 },
          last_received_at: r.last_received_at ? r.last_received_at.toISOString() : null,
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/lead-sources/:id',
    auth: 'admin',
    feature: 'api_ingest',
    params: z.object({ id: Id }),
    body: LeadSourcePatch,
    reply: LeadSourceCreated,
    handler: async (c) => {
      const [existing] = await c.db.query<{ id: string }>(
        `select id from public.lead_sources where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!existing) throw new AppError('not_found', 'Not found');

      const b = c.body;
      if (b.campaign_id) {
        const [camp] = await c.db.query<{ id: string }>(
          `select id from public.campaigns where tenant_id = $1 and id = $2`,
          [c.tenantId, b.campaign_id],
        );
        if (!camp) throw new AppError('validation_failed', 'That campaign does not exist');
      }

      const sets: string[] = [];
      const params: unknown[] = [c.tenantId, c.params.id];
      const push = (col: string, val: unknown, cast = '') => {
        params.push(val);
        sets.push(`${col} = $${params.length}${cast}`);
      };

      if (b.label !== undefined) push('label', b.label.trim());
      if (b.campaign_id !== undefined) push('campaign_id', b.campaign_id);
      if (b.field_map !== undefined) push('field_map', JSON.stringify(b.field_map), '::jsonb');
      if (b.enabled !== undefined) push('enabled', b.enabled);

      let newRawToken: string | null = null;
      if (b.new_token === true) {
        const tok = generateToken();
        newRawToken = tok.raw;
        push('token_hash', tok.hash);
      }

      if (sets.length > 0) {
        await c.db.query(`update public.lead_sources set ${sets.join(', ')} where tenant_id = $1 and id = $2`, params);
        await c.audit('lead_source.update', c.params.id, {
          fields: Object.keys(b),
          token_rotated: newRawToken !== null,
        });
      }

      return {
        id: c.params.id,
        ingest_url: newRawToken ? ingestUrl(c.deps.env.PUBLIC_WEB_URL, newRawToken) : '',
      };
    },
  });
}
