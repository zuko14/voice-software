import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { normalizePhone } from '../../lib/phone.ts';
import { formatLocalIso } from '../../omni/calendar.ts';
import type { ToolContext } from '../session.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveCallerPhone(c: ToolContext): Promise<string | null> {
  if (c.phone) {
    const p = normalizePhone(c.phone);
    if (p) return p;
  }
  if (c.deps && c.callId) {
    const [call] = await c.deps.db.query<{ customer_phone: string }>(
      `select customer_phone from public.calls where id = $1 and tenant_id = $2`,
      [c.callId, c.tenantId],
    );
    const p = call?.customer_phone ? normalizePhone(call.customer_phone) : null;
    if (p) return p;
  }
  if (c.deps && c.leadId) {
    const [lead] = await c.deps.db.query<{ phone_e164: string }>(
      `select phone_e164 from public.leads where id = $1 and tenant_id = $2 and deleted_at is null`,
      [c.leadId, c.tenantId],
    );
    const p = lead?.phone_e164 ? normalizePhone(lead.phone_e164) : null;
    if (p) return p;
  }
  return null;
}

/** Cancels a booking owned by the caller's verified phone number only. */
export async function cancelBookingTool(
  args: z.infer<typeof TOOL_ARGS.cancel_booking>,
  c: ToolContext,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };
  const callerPhone = await resolveCallerPhone(c);
  if (!callerPhone) {
    return { ok: false, text: 'Cannot verify caller phone number to cancel a booking.' };
  }

  const rows = await c.deps.db.query<{
    id: string;
    starts_at: Date;
    party_size: number;
    status: string;
    calendar_name: string;
    timezone: string;
  }>(
    `select a.id, a.starts_at, a.party_size, a.status, cal.name as calendar_name, cal.timezone
     from public.appointments a
     join public.calendars cal on cal.tenant_id = a.tenant_id and cal.id = a.calendar_id
     left join public.leads l on l.tenant_id = a.tenant_id and l.id = a.lead_id and l.deleted_at is null
     left join public.calls ca on ca.tenant_id = a.tenant_id and ca.id = a.call_id
     where a.tenant_id = $1
       and a.status in ('held', 'confirmed')
       and a.starts_at > $3::timestamptz
       and (l.phone_e164 = $2 or ca.customer_phone = $2)
     order by a.starts_at asc`,
    [c.tenantId, callerPhone, c.deps.now()],
  );

  if (rows.length === 0) {
    return { ok: false, text: 'No active bookings found for your phone number.' };
  }

  const ref = args.booking.trim();
  let target = UUID_RE.test(ref) ? rows.find((r) => r.id.toLowerCase() === ref.toLowerCase()) : undefined;
  if (UUID_RE.test(ref) && !target) {
    return { ok: false, text: 'Booking not found for your phone number.' };
  }
  if (!target && rows.length === 1) {
    target = rows[0];
  }
  if (!target && ref) {
    const q = ref.toLowerCase();
    const matched = rows.filter(
      (r) =>
        r.calendar_name.toLowerCase().includes(q)
        || formatLocalIso(r.starts_at, r.timezone).toLowerCase().includes(q),
    );
    if (matched.length === 1) target = matched[0];
  }

  if (!target) {
    return {
      ok: false,
      text: JSON.stringify({
        message: 'Multiple bookings found for your number. Ask which one to cancel.',
        bookings: rows.map((r) => ({
          id: r.id,
          calendar: r.calendar_name,
          starts_at: formatLocalIso(r.starts_at, r.timezone),
          party_size: r.party_size,
        })),
      }),
    };
  }

  await c.deps.db.query(
    `update public.appointments
     set status = 'canceled', hold_expires_at = null
     where id = $1 and tenant_id = $2`,
    [target.id, c.tenantId],
  );

  return {
    ok: true,
    text: JSON.stringify({
      status: 'canceled',
      appointment_id: target.id,
      calendar: target.calendar_name,
      starts_at: formatLocalIso(target.starts_at, target.timezone),
    }),
  };
}
