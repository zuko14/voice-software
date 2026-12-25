import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { ISO } from './owner-tenants.ts';
import { TaskKind, TaskPage, TaskPatch, TaskQuery } from '../../contracts/api.ts';
import { Id, IsoTime, Ok } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const CursorTuple = z.tuple([z.boolean(), IsoTime, IsoTime, Id]);

function decodeCursor(raw: string): [boolean, string, string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

type TaskDbRow = {
  id: string;
  kind: z.infer<typeof TaskKind>;
  title: string;
  detail: string;
  urgent: boolean;
  status: string;
  lead_id: string | null;
  lead_name: string | null;
  lead_phone: string | null;
  call_id: string | null;
  assigned_to: string | null;
  due_at: Date;
  created_at: Date;
};

export function taskRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/tasks',
    auth: 'telecaller',
    query: TaskQuery,
    reply: TaskPage,
    handler: async (c) => {
      const q = c.query;
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const onlyAssignedTo = c.role === 'telecaller' || q.mine ? c.userId : null;

      const rows = await c.db.query<TaskDbRow & { cursor_due: string; cursor_at: string }>(
        `select t.id, t.kind, t.title, t.detail, t.urgent, t.status, t.call_id, t.assigned_to, t.due_at, t.created_at,
                ${ISO('t.due_at')} as cursor_due, ${ISO('t.created_at')} as cursor_at,
                l.id as lead_id, l.name as lead_name, l.phone_e164 as lead_phone
         from public.tasks t
         left join public.leads l
           on l.tenant_id = t.tenant_id and l.id = t.lead_id and l.deleted_at is null
         where t.tenant_id = $1
           and t.status = $2
           and ($3::uuid is null or t.assigned_to = $3)
           and ($4::text is null or t.kind = $4)
           and (
             $5::boolean is null
             or (
               (case when t.urgent then 0 else 1 end, t.due_at, t.created_at, t.id)
               > (case when $5 then 0 else 1 end, $6::timestamptz, $7::timestamptz, $8::uuid)
             )
           )
         order by (case when t.urgent then 0 else 1 end) asc, t.due_at asc, t.created_at asc, t.id asc
         limit $9`,
        [
          c.tenantId,
          q.status,
          onlyAssignedTo,
          q.kind ?? null,
          cursor ? cursor[0] : null,
          cursor ? cursor[1] : null,
          cursor ? cursor[2] : null,
          cursor ? cursor[3] : null,
          q.limit + 1,
        ],
      );

      const more = rows.length > q.limit;
      const slice = rows.slice(0, q.limit);
      const last = slice.at(-1);

      return {
        items: slice.map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          detail: r.detail,
          urgent: r.urgent,
          status: r.status,
          lead: r.lead_id && r.lead_phone ? { id: r.lead_id, name: r.lead_name ?? '', phone_e164: r.lead_phone } : null,
          call_id: r.call_id,
          assigned_to: r.assigned_to,
          due_at: r.due_at.toISOString(),
          created_at: r.created_at.toISOString(),
        })),
        next_cursor:
          more && last
            ? encodeCursor([last.urgent, last.cursor_due, last.cursor_at, last.id])
            : null,
      };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/tasks/:id',
    auth: 'telecaller',
    params: z.object({ id: Id }),
    body: TaskPatch,
    reply: Ok,
    handler: async (c) => {
      const [existing] = await c.db.query<{ id: string; assigned_to: string | null; status: string }>(
        `select id, assigned_to, status from public.tasks where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!existing) throw new AppError('not_found', 'Not found');

      if (c.role === 'telecaller') {
        if (existing.assigned_to !== c.userId) {
          throw new AppError('forbidden', 'You can only update follow-ups assigned to you');
        }
        if (c.body.assigned_to !== undefined && c.body.assigned_to !== c.userId) {
          throw new AppError('forbidden', 'You cannot reassign follow-ups to someone else');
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

      if (c.body.status !== undefined) {
        push('status', c.body.status);
        if (c.body.status === 'done' || c.body.status === 'dismissed') {
          push('closed_by', c.userId, '::uuid');
          push('closed_at', c.deps.now(), '::timestamptz');
        } else {
          sets.push('closed_by = null', 'closed_at = null');
        }
      }
      if (c.body.assigned_to !== undefined) push('assigned_to', c.body.assigned_to, '::uuid');
      if (c.body.due_at !== undefined) push('due_at', new Date(c.body.due_at), '::timestamptz');

      if (sets.length > 0) {
        await c.db.query(`update public.tasks set ${sets.join(', ')} where tenant_id = $1 and id = $2`, params);
        await c.audit('task.update', `tasks:${c.params.id}`, c.body);
      }

      return { ok: true as const };
    },
  });
}
