import type { FastifyInstance } from 'fastify';
import { LiveCalls } from '../../contracts/api.ts';
import { LANGS, type Lang } from '../../contracts/common.ts';
import { maskPhone } from '../../lib/log.ts';
import { route } from '../route.ts';

const VALID_LANGS = new Set<string>(LANGS);

function asLang(v: string | null): Lang | null {
  return v && VALID_LANGS.has(v) ? (v as Lang) : null;
}

type LiveDbRow = {
  id: string;
  direction: string;
  customer_phone: string;
  lead_name: string | null;
  status: string;
  outcome: string | null;
  language: string | null;
  intent: string | null;
  interest_score: number | null;
  summary: string | null;
  duration_sec: number | null;
  quality: number | null;
  agent_id: string;
  agent_name: string;
  mission: string;
  campaign_name: string | null;
  created_at: Date;
  answered_at: Date | null;
  node_id: string | null;
  last_text: string | null;
  last_turn_at: Date | null;
  transfer_user_id: string | null;
  transfer_reason: string | null;
  needs_person: string | null;
};

function deriveNeedsPerson(r: LiveDbRow): string | null {
  if (r.needs_person) return r.needs_person;
  if (r.status === 'transferring') return 'transferring';
  if (r.outcome === 'asked_for_person' || r.intent === 'asked_for_human' || r.intent === 'asked_for_person') {
    return 'asked_for_human';
  }
  if (r.intent === 'upset' || r.intent === 'abusive' || r.intent === 'complaint' || r.outcome === 'complaint') {
    return 'upset';
  }
  if (r.intent === 'stuck' || r.outcome === 'stuck') return 'agent_stuck';
  return null;
}

export function liveRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/live',
    auth: 'viewer',
    reply: LiveCalls,
    handler: async (c) => {
      const [limits] = await c.db.query<{ max_concurrent_calls: number }>(
        `select max_concurrent_calls from public.tenant_limits where tenant_id = $1`,
        [c.tenantId],
      );

      const rows = await c.db.query<LiveDbRow>(
        `select c.id, c.direction, c.customer_phone, l.name as lead_name,
                c.status, c.outcome, c.language, c.intent, c.interest_score,
                coalesce(c.summary, c.metrics->>'transfer_summary') as summary, c.duration_sec, ev.overall as quality,
                c.agent_id, coalesce(a.name, '') as agent_name, c.mission, ca.name as campaign_name,
                c.created_at, c.answered_at, lt.node_id, lt.text as last_text, lt.created_at as last_turn_at,
                coalesce(
                  case
                    when (c.metrics->>'transfer_user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      then (c.metrics->>'transfer_user_id')::uuid
                    else null
                  end,
                  tx_user.user_id
                ) as transfer_user_id,
                c.transfer_reason,
                c.metrics->>'needs_person' as needs_person
         from public.calls c
         left join public.leads l on l.tenant_id = c.tenant_id and l.id = c.lead_id and l.deleted_at is null
         left join public.agents a on a.tenant_id = c.tenant_id and a.id = c.agent_id
         left join public.campaigns ca on ca.tenant_id = c.tenant_id and ca.id = c.campaign_id
         left join public.call_evaluations ev on ev.tenant_id = c.tenant_id and ev.call_id = c.id
         left join lateral (
           select m.user_id
           from public.memberships m
           join public.user_profiles up on up.user_id = m.user_id
           where m.tenant_id = c.tenant_id
             and m.disabled_at is null
             and c.transfer_to_e164 is not null
             and up.phone_e164 = c.transfer_to_e164
           order by m.created_at asc
           limit 1
         ) tx_user on true
         left join lateral (
           select ct.node_id, ct.text, ct.created_at
           from public.call_turns ct
           where ct.tenant_id = c.tenant_id and ct.call_id = c.id
           order by ct.seq desc
           limit 1
         ) lt on true
         where c.tenant_id = $1
           and c.status in ('dialing', 'ringing', 'in_progress', 'transferring')
         order by c.created_at desc, c.id desc`,
        [c.tenantId],
      );

      // Words and unmasked phones are hidden from telecallers and viewers (ADR-028).
      // Telecallers only see hand-over notes/reasons on calls actively transferring to them.
      const hideSensitive = c.role === 'viewer' || c.role === 'telecaller';

      const items = rows.map((r) => {
        const showHandover =
          c.role === 'admin'
          || c.role === 'supervisor'
          || (c.role === 'telecaller' && r.status === 'transferring' && r.transfer_user_id === c.userId);
        return {
          id: r.id,
          direction: r.direction,
          customer_phone: hideSensitive && r.customer_phone !== 'anonymous' ? maskPhone(r.customer_phone) : r.customer_phone,
          lead_name: r.lead_name,
          status: r.status,
          outcome: r.outcome,
          language: asLang(r.language),
          intent: r.intent,
          interest_score: r.interest_score,
          summary: showHandover ? r.summary : null,
          duration_sec: r.duration_sec,
          quality: r.quality,
          agent_id: r.agent_id,
          agent_name: r.agent_name,
          mission: r.mission,
          campaign_name: r.campaign_name,
          created_at: r.created_at.toISOString(),
          answered_at: r.answered_at ? r.answered_at.toISOString() : null,
          node_id: r.node_id,
          last_text: hideSensitive ? null : r.last_text,
          last_turn_at: r.last_turn_at ? r.last_turn_at.toISOString() : null,
          transfer_user_id: r.transfer_user_id,
          transfer_reason: showHandover ? r.transfer_reason : null,
          needs_person: deriveNeedsPerson(r),
        };
      });

      return {
        items,
        capacity: Number(limits?.max_concurrent_calls ?? 0),
        active: items.length,
      };
    },
  });
}
