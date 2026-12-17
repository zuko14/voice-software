import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { normalizePhone } from '../../lib/phone.ts';
import { formatLocalIso } from '../../omni/calendar.ts';
import type { ToolContext } from '../session.ts';

/** Reads the caller's own `leads.attributes` or active bookings only; never exposes another customer's record. */
export async function lookupRecordTool(
  args: z.infer<typeof TOOL_ARGS.lookup_record>,
  c: ToolContext,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };

  let leadId = c.leadId;
  let phone = c.phone ? normalizePhone(c.phone) : null;

  if ((!leadId || !phone) && c.callId) {
    const [call] = await c.deps.db.query<{ lead_id: string | null; customer_phone: string }>(
      `select lead_id, customer_phone from public.calls where id = $1 and tenant_id = $2`,
      [c.callId, c.tenantId],
    );
    if (!leadId && call?.lead_id) leadId = call.lead_id;
    if (!phone && call?.customer_phone) phone = normalizePhone(call.customer_phone);
  }

  if (!leadId && phone) {
    const [leadByPhone] = await c.deps.db.query<{ id: string }>(
      `select id from public.leads where tenant_id = $1 and phone_e164 = $2 and deleted_at is null limit 1`,
      [c.tenantId, phone],
    );
    leadId = leadByPhone?.id ?? null;
  }

  if (args.about === 'profile') {
    if (!leadId) return { ok: false, text: 'No caller profile is on file.' };
    const [lead] = await c.deps.db.query<{
      id: string;
      name: string;
      stage: string;
      attributes: Record<string, unknown>;
    }>(
      `select id, name, stage, attributes
       from public.leads
       where tenant_id = $1 and id = $2 and deleted_at is null`,
      [c.tenantId, leadId],
    );
    if (!lead) return { ok: false, text: 'No caller profile is on file.' };
    return {
      ok: true,
      text: JSON.stringify({
        name: lead.name,
        stage: lead.stage,
        attributes: lead.attributes ?? {},
      }),
    };
  }

  if (!leadId && !phone) {
    return { ok: false, text: 'Cannot look up bookings without caller identity.' };
  }

  const bookings = await c.deps.db.query<{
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
     where a.tenant_id = $1
       and a.status in ('held', 'confirmed')
       and (
         ($2::uuid is not null and a.lead_id = $2)
         or ($3::text is not null and l.phone_e164 = $3)
       )
     order by a.starts_at asc`,
    [c.tenantId, leadId, phone],
  );

  return {
    ok: true,
    text: JSON.stringify({
      bookings: bookings.map((b) => ({
        id: b.id,
        calendar: b.calendar_name,
        starts_at: formatLocalIso(b.starts_at, b.timezone),
        party_size: b.party_size,
        status: b.status,
      })),
    }),
  };
}
