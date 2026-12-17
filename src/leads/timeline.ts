import type { z } from 'zod';
import type { LeadDetail, TimelineItem } from '../contracts/api.ts';
import type { Lang, TenantRole } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { maskPhone } from '../lib/log.ts';

type LeadRowDb = {
  id: string;
  phone_e164: string;
  name: string;
  language: Lang | null;
  attributes: Record<string, unknown>;
  stage: string;
  consent_basis: string;
  consent_proof: string;
  dnd_status: string;
  assigned_to: string | null;
  batch_id: string | null;
  created_at: Date;
};

type TimelineRowDb = {
  kind: z.infer<typeof TimelineItem>['kind'];
  at: Date;
  title: string;
  detail: string;
  ref_id: string | null;
};

/** Loads one lead and its unified timeline (calls, messages, bookings, follow-ups, chats, DNC) newest first. */
export async function getLeadDetail(
  db: Db,
  tenantId: string,
  leadId: string,
  o: { role: TenantRole | 'platform'; userId: string },
): Promise<z.infer<typeof LeadDetail>> {
  const [lead] = await db.query<LeadRowDb>(
    `select id, phone_e164, name, language, attributes, stage, consent_basis, consent_proof,
            dnd_status, assigned_to, batch_id, created_at
     from public.leads
     where tenant_id = $1 and id = $2 and deleted_at is null`,
    [tenantId, leadId],
  );
  if (!lead) throw new AppError('not_found', 'Not found');
  if (o.role === 'telecaller' && lead.assigned_to !== o.userId) {
    throw new AppError('forbidden', 'You can only view leads assigned to you');
  }

  const [dncRows, campaigns, lastCallRows, events] = await Promise.all([
    db.query<{ id: string }>(
      `select id from public.dnc_registry where phone_e164 = $2 and (tenant_id = $1 or tenant_id is null) limit 1`,
      [tenantId, lead.phone_e164],
    ),
    db.query<{ id: string; name: string; state: string; next_attempt_at: Date | null }>(
      `select c.id, c.name, cl.state, cl.next_attempt_at
       from public.campaign_leads cl
       join public.campaigns c on c.id = cl.campaign_id and c.tenant_id = cl.tenant_id
       where cl.tenant_id = $1 and cl.lead_id = $2
       order by cl.created_at desc`,
      [tenantId, leadId],
    ),
    db.query<{ id: string; outcome: string | null; created_at: Date }>(
      `select id, outcome, created_at from public.calls
       where tenant_id = $1 and lead_id = $2
       order by created_at desc limit 1`,
      [tenantId, leadId],
    ),
    db.query<TimelineRowDb>(
      `select kind, at, title, detail, ref_id from (
         select 'call'::text as kind, created_at as at,
                (direction || ' call (' || coalesce(outcome, status) || ')') as title,
                coalesce(summary, outcome, '') as detail,
                id::text as ref_id
         from public.calls where tenant_id = $1 and lead_id = $2
         union all
         select 'message'::text as kind, created_at as at,
                (channel || ' message (' || status || ')') as title,
                coalesce(error, status) as detail,
                id::text as ref_id
         from public.messages where tenant_id = $1 and lead_id = $2
         union all
         select 'booking'::text as kind, created_at as at,
                ('Booking ' || status) as title,
                to_char(starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as detail,
                id::text as ref_id
         from public.appointments where tenant_id = $1 and lead_id = $2
         union all
         select 'task'::text as kind, created_at as at,
                title,
                coalesce(nullif(detail, ''), kind || ' (' || status || ')') as detail,
                id::text as ref_id
         from public.tasks where tenant_id = $1 and lead_id = $2
         union all
         select 'chat'::text as kind, coalesce(last_customer_at, created_at) as at,
                ('WhatsApp chat (' || status || ')') as title,
                mission as detail,
                id::text as ref_id
         from public.chats where tenant_id = $1 and lead_id = $2
         union all
         select 'do_not_call'::text as kind, created_at as at,
                'Do not call'::text as title,
                reason as detail,
                id::text as ref_id
         from public.dnc_registry where phone_e164 = $3 and (tenant_id = $1 or tenant_id is null)
       ) t
       order by at desc
       limit 199`,
      [tenantId, leadId, lead.phone_e164],
    ),
  ]);

  const timeline: z.infer<typeof TimelineItem>[] = [
    ...events.map((e) => ({
      kind: e.kind,
      at: e.at.toISOString(),
      title: e.title,
      detail: e.detail,
      ref_id: e.ref_id,
    })),
    {
      kind: 'created' as const,
      at: lead.created_at.toISOString(),
      title: 'Lead added',
      detail: `Consent: ${lead.consent_basis}`,
      ref_id: lead.batch_id,
    },
  ].sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0));

  const lastCall = lastCallRows[0];
  return {
    lead: {
      id: lead.id,
      phone_e164: o.role === 'viewer' ? maskPhone(lead.phone_e164) : lead.phone_e164,
      name: lead.name,
      language: lead.language,
      attributes: lead.attributes,
      stage: lead.stage,
      consent_basis: lead.consent_basis,
      dnd_status: lead.dnd_status,
      last_call: lastCall ? { id: lastCall.id, outcome: lastCall.outcome, at: lastCall.created_at.toISOString() } : null,
      created_at: lead.created_at.toISOString(),
      assigned_to: lead.assigned_to,
      consent_proof: lead.consent_proof,
      do_not_call: dncRows.length > 0,
      in_campaigns: campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        state: c.state,
        next_attempt_at: c.next_attempt_at ? c.next_attempt_at.toISOString() : null,
      })),
    },
    timeline: timeline.slice(0, 200),
  };
}
