import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { TaskKind } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { localParts, nextAllowed, type CallWindow } from '../lib/time.ts';
import { addLocalDays, wallToUtc } from '../dialer/callbacks.ts';

type TaskKindT = z.infer<typeof TaskKind>;

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

/** Tomorrow in client's timezone: same local time if within working window, else tomorrow's opening, then nextAllowed. */
function nextWorkingDayTarget(now: Date, win: CallWindow): Date {
  const p = localParts(now, win.timezone);
  const tomorrow = new Date(Date.parse(`${p.date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  if (p.time >= win.start && p.time < win.end) {
    return addLocalDays(now, 1, win.timezone);
  }
  return wallToUtc(tomorrow, win.start, win.timezone);
}

function computeDueAndUrgent(
  kind: TaskKindT,
  now: Date,
  win: CallWindow,
  explicitDue?: Date,
  explicitUrgent?: boolean,
): { dueAt: Date; urgent: boolean } {
  let target: Date;
  if (explicitDue) {
    target = explicitDue;
  } else {
    switch (kind) {
      case 'hot_lead':
        target = new Date(now.getTime() + 15 * 60_000);
        break;
      case 'callback':
        target = now;
        break;
      case 'question':
      case 'ticket':
        target = nextWorkingDayTarget(now, win);
        break;
      case 'complaint':
        target = new Date(now.getTime() + 2 * 3_600_000);
        break;
      case 'check_result':
        target = now;
        break;
    }
  }

  const dueAt = nextAllowed(target, win);

  if (explicitUrgent !== undefined) {
    return { dueAt, urgent: explicitUrgent };
  }

  switch (kind) {
    case 'hot_lead':
    case 'complaint':
      return { dueAt, urgent: true };
    case 'question':
    case 'ticket':
      return { dueAt, urgent: false };
    case 'callback':
      return { dueAt, urgent: dueAt.getTime() - now.getTime() <= 2 * 3_600_000 };
    case 'check_result':
      return { dueAt, urgent: localParts(target, win.timezone).date <= localParts(now, win.timezone).date };
  }
}

async function resolveAssignee(tx: Db, tenantId: string, leadId: string | null): Promise<string | null> {
  if (leadId) {
    const [leadOwner] = await tx.query<{ assigned_to: string }>(
      `select l.assigned_to
       from public.leads l
       join public.memberships m on m.tenant_id = l.tenant_id and m.user_id = l.assigned_to
       where l.tenant_id = $1 and l.id = $2 and l.deleted_at is null
         and m.disabled_at is null and m.role in ('telecaller', 'supervisor', 'admin')`,
      [tenantId, leadId],
    );
    if (leadOwner) return leadOwner.assigned_to;
  }

  const [telecaller] = await tx.query<{ user_id: string }>(
    `select m.user_id
     from public.memberships m
     left join public.tasks t
       on t.tenant_id = m.tenant_id and t.assigned_to = m.user_id and t.status = 'open'
     where m.tenant_id = $1 and m.role = 'telecaller' and m.disabled_at is null
     group by m.user_id, m.created_at
     order by count(t.id) asc, m.created_at asc, m.user_id asc
     limit 1`,
    [tenantId],
  );
  return telecaller?.user_id ?? null;
}

async function emitUrgentWebhook(
  tx: Db,
  tenantId: string,
  now: Date,
  data: {
    task_id: string;
    kind: TaskKindT;
    title: string;
    detail: string;
    urgent: boolean;
    lead_id: string | null;
    call_id: string | null;
    assigned_to: string | null;
    due_at: string;
  },
): Promise<void> {
  const endpoints = await tx.query<{ id: string }>(
    `select we.id
     from public.webhook_endpoints we
     join public.tenant_limits tl on tl.tenant_id = we.tenant_id
     where we.tenant_id = $1
       and we.enabled = true
       and 'task.created' = any(we.events)
       and 'webhooks' = any(tl.features)`,
    [tenantId],
  );

  for (const ep of endpoints) {
    const deliveryId = randomUUID();
    const payload = {
      id: deliveryId,
      type: 'task.created',
      created_at: now.toISOString(),
      tenant_id: tenantId,
      data,
    };
    await tx.query(
      `insert into public.webhook_deliveries (id, tenant_id, endpoint_id, event, payload, status)
       values ($1, $2, $3, 'task.created', $4::jsonb, 'pending')`,
      [deliveryId, tenantId, ep.id, JSON.stringify(payload)],
    );
    await enqueue(tx, 'webhook.deliver', { delivery_id: deliveryId }, { tenantId, dedupe: deliveryId });
  }
}

/**
 * Creates a follow-up task with due times inside the tenant's working hours (05 §6.5),
 * balanced telecaller assignment, `(call_id, kind)` deduplication, and urgent Realtime/webhook events.
 */
export async function createTask(
  deps: Deps,
  o: {
    tenantId: string;
    kind: TaskKindT;
    title: string;
    detail: string;
    leadId: string | null;
    callId: string | null;
    dueAt?: Date;
    urgent?: boolean;
  },
): Promise<string | null> {
  const now = deps.now();

  const created = await deps.db.tx(async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`tasks:${o.tenantId}`]);

    const [tenant] = await tx.query<{
      timezone: string;
      work_start: string;
      work_end: string;
      work_days: number[];
      closed_dates: unknown[];
    }>(
      `select timezone, work_start::text, work_end::text, work_days, closed_dates
       from public.tenants where id = $1`,
      [o.tenantId],
    );
    if (!tenant) throw new AppError('not_found', 'Not found');

    const win: CallWindow = {
      timezone: tenant.timezone,
      start: tenant.work_start.slice(0, 5),
      end: tenant.work_end.slice(0, 5),
      days: tenant.work_days.length ? tenant.work_days : [1, 2, 3, 4, 5, 6],
      blackout: (tenant.closed_dates ?? []).map(formatDate),
    };

    const { dueAt, urgent } = computeDueAndUrgent(o.kind, now, win, o.dueAt, o.urgent);
    const assignedTo = await resolveAssignee(tx, o.tenantId, o.leadId);

    // Do not write lead words into a task if the lead is already erased.
    let title = o.title.trim().slice(0, 200) || o.kind;
    let detail = o.detail;
    if (o.leadId) {
      const [lead] = await tx.query<{ deleted_at: Date | null }>(
        `select deleted_at from public.leads where tenant_id = $1 and id = $2`,
        [o.tenantId, o.leadId],
      );
      if (lead?.deleted_at) {
        title = '[erased]';
        detail = '';
      }
    }

    const [inserted] = await tx.query<{ id: string }>(
      `insert into public.tasks (tenant_id, kind, title, detail, urgent, lead_id, call_id, assigned_to, due_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (call_id, kind) where call_id is not null do nothing
       returning id`,
      [o.tenantId, o.kind, title, detail, urgent, o.leadId, o.callId, assignedTo, dueAt],
    );
    if (!inserted) return null;

    if (urgent) {
      await emitUrgentWebhook(tx, o.tenantId, now, {
        task_id: inserted.id,
        kind: o.kind,
        title,
        detail,
        urgent: true,
        lead_id: o.leadId,
        call_id: o.callId,
        assigned_to: assignedTo,
        due_at: dueAt.toISOString(),
      });
    }

    return { id: inserted.id, urgent, assignedTo };
  });

  if (!created) return null;

  if (created.urgent) {
    deps.realtime.broadcast(`tenant:${o.tenantId}:live`, 'task.created', {
      type: 'task.created',
      task_id: created.id,
      kind: o.kind,
      urgent: true,
      assigned_to: created.assignedTo,
    });
  }

  return created.id;
}
