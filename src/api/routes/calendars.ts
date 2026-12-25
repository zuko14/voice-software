import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import {
  AppointmentPage,
  AppointmentPatch,
  AppointmentSave,
  CalendarSave,
  ItemList,
  SlotList,
  SlotQuery,
} from '../../contracts/api.ts';
import { Created, Id, IsoTime, Ok, PageQuery } from '../../contracts/common.ts';
import { upsertLeads } from '../../leads/dedupe.ts';
import { AppError } from '../../lib/errors.ts';
import { maskPhone } from '../../lib/log.ts';
import { normalizePhone } from '../../lib/phone.ts';
import {
  emitBookingCreatedWebhook,
  isValidTimeZone,
  slots,
  validateWeeklyHours,
} from '../../omni/calendar.ts';
import { route } from '../route.ts';

const CursorTuple = z.tuple([IsoTime, Id]);
const MAX_SLOT_RANGE_MS = 62 * 86_400_000;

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

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

function assertValidCalendar(body: z.infer<typeof CalendarSave>): void {
  if (!isValidTimeZone(body.timezone)) {
    throw new AppError('validation_failed', 'Enter a valid time zone');
  }
  if (!validateWeeklyHours(body.weekly_hours)) {
    throw new AppError('validation_failed', 'Each opening range must end after it starts');
  }
}

export function calendarRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/calendars',
    auth: 'viewer',
    reply: ItemList,
    handler: async (c) => {
      const rows = await c.db.query<{
        id: string;
        name: string;
        timezone: string;
        slot_minutes: number;
        capacity: number;
        weekly_hours: Record<string, Array<[string, string]>>;
        closed_dates: unknown[];
        created_at: Date;
      }>(
        `select id, name, timezone, slot_minutes, capacity, weekly_hours, closed_dates, created_at
         from public.calendars
         where tenant_id = $1
         order by created_at asc, id asc`,
        [c.tenantId],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          timezone: r.timezone,
          slot_minutes: r.slot_minutes,
          capacity: r.capacity,
          weekly_hours: r.weekly_hours ?? {},
          closed_dates: (r.closed_dates ?? []).map(formatDate),
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/calendars',
    auth: 'admin',
    body: CalendarSave,
    reply: Created,
    handler: async (c) => {
      assertValidCalendar(c.body);
      const [row] = await c.db.query<{ id: string }>(
        `insert into public.calendars (tenant_id, name, timezone, slot_minutes, capacity, weekly_hours, closed_dates)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7::date[])
         returning id`,
        [
          c.tenantId,
          c.body.name.trim(),
          c.body.timezone,
          c.body.slot_minutes,
          c.body.capacity,
          JSON.stringify(c.body.weekly_hours),
          c.body.closed_dates,
        ],
      );
      await c.audit('calendar.create', `calendar:${row!.id}`, { name: c.body.name.trim() });
      return { id: row!.id };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/calendars/:id',
    auth: 'admin',
    params: z.object({ id: Id }),
    body: CalendarSave,
    reply: Ok,
    handler: async (c) => {
      assertValidCalendar(c.body);
      const updated = await c.db.query<{ id: string }>(
        `update public.calendars
         set name = $3,
             timezone = $4,
             slot_minutes = $5,
             capacity = $6,
             weekly_hours = $7::jsonb,
             closed_dates = $8::date[]
         where id = $1 and tenant_id = $2
         returning id`,
        [
          c.params.id,
          c.tenantId,
          c.body.name.trim(),
          c.body.timezone,
          c.body.slot_minutes,
          c.body.capacity,
          JSON.stringify(c.body.weekly_hours),
          c.body.closed_dates,
        ],
      );
      if (updated.length === 0) throw new AppError('not_found', 'Not found');
      await c.audit('calendar.update', `calendar:${c.params.id}`, { name: c.body.name.trim() });
      return { ok: true };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/calendars/:id/slots',
    auth: 'viewer',
    params: z.object({ id: Id }),
    query: SlotQuery,
    reply: SlotList,
    handler: async (c) => {
      const [cal] = await c.db.query<{ id: string }>(
        `select id from public.calendars where id = $1 and tenant_id = $2`,
        [c.params.id, c.tenantId],
      );
      if (!cal) throw new AppError('not_found', 'Not found');
      const [from, to] = [new Date(c.query.from), new Date(c.query.to)];
      if (to.getTime() - from.getTime() > MAX_SLOT_RANGE_MS) throw new AppError('validation_failed', 'Ask for at most 62 days at a time');
      const list = await slots(c.db, cal.id, from, to);
      return {
        items: list.map((s) => ({ starts_at: s.starts_at.toISOString(), free: s.free })),
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/appointments',
    auth: 'viewer',
    query: PageQuery,
    reply: AppointmentPage,
    handler: async (c) => {
      const q = c.query;
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const mask = c.role === 'viewer';

      const rows = await c.db.query<{
        id: string;
        starts_at: Date;
        status: string;
        lead_name: string | null;
        phone: string | null;
        call_id: string | null;
        party_size: number;
        details: unknown;
      }>(
        `select a.id, a.starts_at, a.status, l.name as lead_name,
                coalesce(l.phone_e164, ca.customer_phone) as phone,
                a.call_id, a.party_size, a.details
         from public.appointments a
         left join public.leads l on l.tenant_id = a.tenant_id and l.id = a.lead_id and l.deleted_at is null
         left join public.calls ca on ca.tenant_id = a.tenant_id and ca.id = a.call_id
         where a.tenant_id = $1
           and ($2::timestamptz is null or (a.starts_at, a.id) > ($2::timestamptz, $3::uuid))
         order by a.starts_at asc, a.id asc
         limit $4`,
        [c.tenantId, cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1],
      );

      const more = rows.length > q.limit;
      const slice = rows.slice(0, q.limit);
      const last = slice.at(-1);

      return {
        items: slice.map((r) => ({
          id: r.id,
          starts_at: r.starts_at.toISOString(),
          status: r.status,
          lead_name: r.lead_name,
          phone: r.phone ? (mask ? maskPhone(r.phone) : r.phone) : null,
          call_id: r.call_id,
          party_size: r.party_size,
          details: r.details ?? {},
        })),
        next_cursor: more && last ? encodeCursor([last.starts_at.toISOString(), last.id]) : null,
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/appointments',
    auth: 'supervisor',
    idempotent: true,
    slow: true,
    body: AppointmentSave,
    reply: Created,
    handler: async (c) => {
      const phone = normalizePhone(c.body.phone);
      if (!phone) throw new AppError('validation_failed', 'Enter a valid phone number');

      const now = c.deps.now();
      const heldId = await c.deps.db.tx(async (tx) => {
        const [cal] = await tx.query<{ id: string }>(
          `select id from public.calendars where id = $1 and tenant_id = $2`,
          [c.body.calendar_id, c.tenantId],
        );
        if (!cal) throw new AppError('not_found', 'Calendar not found');

        await upsertLeads(tx, {
          tenantId: c.tenantId,
          batchId: null,
          consent: { basis: 'existing_customer', at: now, proof: 'staff_booking' },
          rows: [{ phone, name: c.body.name, attributes: {} }],
        });
        const [lead] = await tx.query<{ id: string }>(
          `select id from public.leads where tenant_id = $1 and phone_e164 = $2 and deleted_at is null limit 1`,
          [c.tenantId, phone],
        );
        const leadId = lead?.id ?? null;

        const [held] = await tx.query<{ id: string | null }>(
          `select app.hold_slot($1, $2, $3::timestamptz, $4, null, $5, 180) as id`,
          [c.tenantId, cal.id, c.body.starts_at, leadId, c.body.party_size],
        );
        if (!held?.id) {
          throw new AppError('conflict', 'That time does not have enough free seats');
        }

        const [conf] = await tx.query<{ ok: boolean }>(
          `select app.confirm_slot($1, $2) as ok`,
          [c.tenantId, held.id],
        );
        if (!conf?.ok) {
          throw new AppError('conflict', 'Could not confirm the booking');
        }

        await tx.query(
          `update public.appointments set details = $3::jsonb where id = $1 and tenant_id = $2`,
          [held.id, c.tenantId, JSON.stringify({ note: c.body.note, created_by: c.userId })],
        );
        if (leadId) {
          await tx.query(
            `update public.leads set stage = 'booked'
             where tenant_id = $1 and id = $2 and deleted_at is null and stage not in ('converted', 'invalid')`,
            [c.tenantId, leadId],
          );
        }

        await emitBookingCreatedWebhook(tx, c.tenantId, now, {
          appointment_id: held.id,
          calendar_id: cal.id,
          starts_at: c.body.starts_at,
          party_size: c.body.party_size,
          lead_id: leadId,
          call_id: null,
        });
        return held.id;
      });
      await c.audit('appointment.create', `appointment:${heldId}`, {
        calendar_id: c.body.calendar_id,
        starts_at: c.body.starts_at,
        party_size: c.body.party_size,
      });
      return { id: heldId };
    },
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/appointments/:id',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    body: AppointmentPatch,
    reply: Ok,
    handler: async (c) => {
      await c.deps.db.tx(async (tx) => {
        const [appt] = await tx.query<{
          id: string;
          calendar_id: string;
          starts_at: Date;
          party_size: number;
          status: string;
        }>(
          `select id, calendar_id, starts_at, party_size, status
           from public.appointments
           where id = $1 and tenant_id = $2`,
          [c.params.id, c.tenantId],
        );
        if (!appt) throw new AppError('not_found', 'Not found');

        const [cal] = await tx.query<{ id: string; capacity: number }>(
          `select id, capacity from public.calendars where id = $1 and tenant_id = $2 for update`,
          [appt.calendar_id, c.tenantId],
        );
        if (!cal) throw new AppError('not_found', 'Not found');

        const nextStatus = c.body.status ?? appt.status;
        const nextStartsAt = c.body.starts_at ? new Date(c.body.starts_at) : appt.starts_at;

        if (appt.status === 'held' && c.body.status === 'confirmed') {
          const [activeHold] = await tx.query<{ id: string }>(
            `select id from public.appointments
             where id = $1 and tenant_id = $2 and status = 'held' and hold_expires_at >= now()`,
            [appt.id, c.tenantId],
          );
          if (!activeHold) {
            await tx.query(
              `update public.appointments set status = 'canceled', hold_expires_at = null where id = $1 and tenant_id = $2`,
              [appt.id, c.tenantId],
            );
            throw new AppError('conflict', 'That hold has expired');
          }
        }

        const takesSeat = nextStatus === 'confirmed' && (appt.status === 'canceled' || appt.status === 'no_show'); // its seat may have been given to someone else
        if (takesSeat || (c.body.starts_at && nextStatus !== 'canceled' && nextStatus !== 'no_show')) {
          await tx.query(
            `update public.appointments
             set status = 'canceled', hold_expires_at = null
             where calendar_id = $1 and starts_at = $2::timestamptz and status = 'held' and hold_expires_at < now()`,
            [cal.id, nextStartsAt.toISOString()],
          );
          const [usage] = await tx.query<{ used: number }>(
            `select coalesce(sum(party_size), 0)::int as used
             from public.appointments
             where calendar_id = $1
               and starts_at = $2::timestamptz
               and status in ('held', 'confirmed')
               and id <> $3`,
            [cal.id, nextStartsAt.toISOString(), appt.id],
          );
          if ((usage?.used ?? 0) + appt.party_size > cal.capacity) {
            throw new AppError('conflict', 'That time does not have enough free seats');
          }
        }

        await tx.query(
          `update public.appointments
           set starts_at = $3::timestamptz,
               status = $4,
               hold_expires_at = case when $4 in ('confirmed', 'canceled', 'no_show', 'completed') then null else hold_expires_at end
           where id = $1 and tenant_id = $2`,
          [appt.id, c.tenantId, nextStartsAt.toISOString(), nextStatus],
        );
      });

      await c.audit('appointment.update', `appointment:${c.params.id}`, {
        starts_at: c.body.starts_at,
        status: c.body.status,
      });
      return { ok: true };
    },
  });
}
