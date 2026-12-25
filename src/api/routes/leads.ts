import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { ISO } from './owner-tenants.ts';
import { LeadDetail, LeadPage, LeadPatch, LeadQuery } from '../../contracts/api.ts';
import { Id, IsoTime, Ok, type Lang } from '../../contracts/common.ts';
import { enqueue } from '../../db/queue.ts';
import { getLeadDetail } from '../../leads/timeline.ts';
import { AppError } from '../../lib/errors.ts';
import { maskPhone } from '../../lib/log.ts';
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

type LeadListRow = {
  id: string;
  phone_e164: string;
  name: string;
  language: Lang | null;
  attributes: Record<string, unknown>;
  stage: string;
  consent_basis: string;
  dnd_status: string;
  last_call_id: string | null;
  last_call_outcome: string | null;
  last_call_at: Date | null;
  created_at: Date;
};

export function leadRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/leads',
    auth: 'viewer',
    query: LeadQuery,
    reply: LeadPage,
    handler: async (c) => {
      const q = c.query;
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const onlyAssignedTo = c.role === 'telecaller' ? c.userId : null;
      const search = q.q?.trim() ? `%${q.q.trim()}%` : null;

      const rows = await c.db.query<LeadListRow & { cursor_at: string }>(
        `select l.id, l.phone_e164, l.name, l.language, l.attributes, l.stage, l.consent_basis, l.dnd_status, l.created_at,
                ${ISO('l.created_at')} as cursor_at, -- whole microseconds: the rows of one import share their time, and a rounded cursor would skip them
                lc.id as last_call_id, lc.outcome as last_call_outcome, lc.created_at as last_call_at
         from public.leads l
         left join lateral (
           select id, outcome, created_at
           from public.calls ca
           where ca.tenant_id = l.tenant_id and ca.lead_id = l.id
           order by ca.created_at desc
           limit 1
         ) lc on true
         where l.tenant_id = $1
           and l.deleted_at is null
           and ($2::uuid is null or l.assigned_to = $2)
           and ($3::text is null or l.stage = $3)
           and ($4::uuid is null or l.batch_id = $4)
           and ($5::text is null or l.name ilike $5 or l.phone_e164 ilike $5)
           and ($6::timestamptz is null or (l.created_at, l.id) < ($6::timestamptz, $7::uuid))
         order by l.created_at desc, l.id desc
         limit $8`,
        [
          c.tenantId,
          onlyAssignedTo,
          q.stage ?? null,
          q.batch_id ?? null,
          search,
          cursor?.[0] ?? null,
          cursor?.[1] ?? null,
          q.limit + 1,
        ],
      );

      const more = rows.length > q.limit;
      const slice = rows.slice(0, q.limit);
      const last = slice.at(-1);
      const mask = c.role === 'viewer';

      return {
        items: slice.map((r) => ({
          id: r.id,
          phone_e164: mask ? maskPhone(r.phone_e164) : r.phone_e164,
          name: r.name,
          language: r.language,
          attributes: r.attributes ?? {},
          stage: r.stage,
          consent_basis: r.consent_basis,
          dnd_status: r.dnd_status,
          last_call: r.last_call_id && r.last_call_at
            ? { id: r.last_call_id, outcome: r.last_call_outcome, at: r.last_call_at.toISOString() }
            : null,
          created_at: r.created_at.toISOString(),
        })),
        next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/leads/:id',
    auth: 'viewer',
    params: z.object({ id: Id }),
    reply: LeadDetail,
    handler: (c) => getLeadDetail(c.db, c.tenantId, c.params.id, { role: c.role, userId: c.userId }),
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/leads/:id',
    auth: 'telecaller',
    params: z.object({ id: Id }),
    body: LeadPatch,
    reply: Ok,
    handler: async (c) => {
      const [existing] = await c.db.query<{ id: string; assigned_to: string | null }>(
        `select id, assigned_to from public.leads where tenant_id = $1 and id = $2 and deleted_at is null`,
        [c.tenantId, c.params.id],
      );
      if (!existing) throw new AppError('not_found', 'Not found');
      if (c.role === 'telecaller') {
        if (existing.assigned_to !== c.userId) {
          throw new AppError('forbidden', 'You can only update leads assigned to you');
        }
        if (c.body.assigned_to !== undefined && c.body.assigned_to !== c.userId) {
          throw new AppError('forbidden', 'You cannot reassign leads to someone else');
        }
      }

      if (c.body.assigned_to) {
        const [member] = await c.db.query(
          `select 1 from public.memberships where tenant_id = $1 and user_id = $2 and disabled_at is null`,
          [c.tenantId, c.body.assigned_to],
        );
        if (!member) throw new AppError('validation_failed', 'That team member is not active in this account');
      }

      const sets: string[] = [];
      const params: unknown[] = [c.tenantId, c.params.id];
      const push = (col: string, val: unknown, cast = '') => {
        params.push(val);
        sets.push(`${col} = $${params.length}${cast}`);
      };

      if (c.body.name !== undefined) push('name', c.body.name.trim());
      if (c.body.language !== undefined) push('language', c.body.language);
      if (c.body.stage !== undefined) push('stage', c.body.stage);
      if (c.body.attributes !== undefined) push('attributes', JSON.stringify(c.body.attributes), '::jsonb');
      if (c.body.assigned_to !== undefined) push('assigned_to', c.body.assigned_to);

      if (sets.length > 0) {
        await c.db.query(`update public.leads set ${sets.join(', ')} where tenant_id = $1 and id = $2`, params);
        await c.audit('lead.update', c.params.id, { fields: Object.keys(c.body) });
      }
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'DELETE',
    url: '/api/v1/leads/:id',
    auth: 'admin',
    params: z.object({ id: Id }),
    reply: Ok,
    handler: async (c) => {
      const now = c.deps.now();
      const [erased] = await c.db.query<{ id: string }>(
        `update public.leads
            set deleted_at = $3
          where tenant_id = $1 and id = $2 and deleted_at is null
          returning id`,
        [c.tenantId, c.params.id, now.toISOString()],
      );
      if (!erased) throw new AppError('not_found', 'Not found');

      await c.db.query(
        `update public.campaign_leads
            set state = 'canceled', block_reason = 'erased'
          where tenant_id = $1
            and lead_id = $2
            and state in ('pending', 'dialing', 'in_call', 'retry_wait', 'callback_wait')`,
        [c.tenantId, c.params.id],
      );

      await enqueue(
        c.db,
        'lead.erase',
        { tenant_id: c.tenantId, lead_id: c.params.id },
        { tenantId: c.tenantId, dedupe: c.params.id, runAt: now },
      );
      await c.audit('lead.erase', `leads:${c.params.id}`);
      return { ok: true as const };
    },
  });
}
