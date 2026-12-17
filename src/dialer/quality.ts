import type { Db } from '../db/client.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { log, maskPhone } from '../lib/log.ts';

const WINDOW_CONVERSATIONS = 100;
const DNC_LIMIT_PCT = 5;
const MIN_CONVERSATIONS = 20;
const MIN_SMALL_SAMPLE_DNC = 3;
const DAILY_UNIQUE_LIMIT = 1000;

/**
 * Compliance quality checks (05 §6.4):
 * - pauses a running campaign when > 5% of its last 100 conversations ended with `dnc`
 * - alerts once per local day when a caller ID dials > 1,000 unique numbers in a day
 */
export async function checkQuality(db: Db, now: Date, o?: { deps?: Deps }): Promise<void> {
  const paused = await db.query<{
    id: string;
    tenant_id: string;
    name: string;
    n: number;
    dnc_count: number;
    last_created_at: Date;
    last_call_id: string;
  }>(
    `with last_pause as (
       select distinct on (target)
              split_part(target, ':', 2)::uuid as campaign_id,
              (detail->>'last_created_at')::timestamptz as cutoff_at,
              (detail->>'last_call_id')::uuid as cutoff_id
       from public.audit_log
       where action = 'campaign.quality_paused'
         and target ~ '^campaigns:[0-9a-f-]{36}$'
         and detail->>'last_created_at' is not null
       order by target, created_at desc, id desc
     ),
     recent as (
       select c.campaign_id,
              c.id as call_id,
              c.created_at,
              c.outcome,
              row_number() over (partition by c.campaign_id order by c.created_at desc, c.id desc) as rn
       from public.calls c
       join public.campaigns ca on ca.id = c.campaign_id
       left join last_pause lp on lp.campaign_id = ca.id
       where ca.status = 'running'
         and c.direction = 'outbound'
         and c.status in ('completed', 'failed', 'busy', 'no_answer', 'canceled')
         and (c.answered_at is not null or (c.status = 'completed' and c.outcome is not null))
         and coalesce(c.answered_by, 'unknown') not in ('machine', 'ivr', 'screening')
         and coalesce(c.outcome, '') <> 'machine'
         and (lp.cutoff_at is null or (c.created_at, c.id) > (lp.cutoff_at, coalesce(lp.cutoff_id, '00000000-0000-0000-0000-000000000000'::uuid)))
     ),
     stats as (
       select campaign_id,
              count(*)::int as n,
              count(*) filter (where outcome = 'dnc')::int as dnc_count,
              max(created_at) as last_created_at,
              (array_agg(call_id order by created_at desc, call_id desc))[1] as last_call_id
       from recent
       where rn <= $1
       group by campaign_id
     )
     update public.campaigns ca
     set status = 'paused',
         pause_reason = 'quality'
     from stats s
     where ca.id = s.campaign_id
       and ca.status = 'running'
       and s.dnc_count * 100 > s.n * $2
       and (s.n >= $3 or s.dnc_count >= $4)
     returning ca.id, ca.tenant_id, ca.name, s.n, s.dnc_count, s.last_created_at, s.last_call_id`,
    [WINDOW_CONVERSATIONS, DNC_LIMIT_PCT, MIN_CONVERSATIONS, MIN_SMALL_SAMPLE_DNC],
  );

  for (const row of paused) {
    await db.query(
      `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
       values ($1, 'system', 'campaign.quality_paused', $2, $3::jsonb)`,
      [
        row.tenant_id,
        `campaigns:${row.id}`,
        JSON.stringify({
          n: row.n,
          dnc_count: row.dnc_count,
          last_created_at: new Date(row.last_created_at).toISOString(),
          last_call_id: row.last_call_id,
        }),
      ],
    );
    log.warn({ tenantId: row.tenant_id, campaignId: row.id, n: row.n, dnc: row.dnc_count }, 'campaign paused: quality (dnc > 5%)');
    if (o?.deps) {
      void notifyOwner(o.deps, {
        key: `campaign:quality:${row.id}`,
        severity: 'page',
        text: `Campaign ${row.name} paused: ${row.dnc_count} of last ${row.n} conversations asked not to be called`,
      });
    }
  }

  const volumeAlerts = await db.query<{
    tenant_id: string;
    phone_number_id: string;
    e164: string;
    day: string;
    unique_numbers: number;
  }>(
    `with counts as (
       select c.tenant_id,
              c.phone_number_id,
              pn.e164,
              ($1::timestamptz at time zone t.timezone)::date as local_day,
              count(distinct c.customer_phone)::int as unique_numbers
       from public.calls c
       join public.tenants t on t.id = c.tenant_id
       join public.phone_numbers pn on pn.id = c.phone_number_id and pn.tenant_id = c.tenant_id
       where c.direction = 'outbound'
         and c.customer_phone <> 'anonymous'
         and c.created_at >= ($1::timestamptz - interval '2 days')
         and c.created_at <= ($1::timestamptz + interval '2 days')
         and (c.created_at at time zone t.timezone)::date = ($1::timestamptz at time zone t.timezone)::date
       group by c.tenant_id, c.phone_number_id, pn.e164, local_day
       having count(distinct c.customer_phone) > $2
     )
     select ct.tenant_id, ct.phone_number_id, ct.e164, ct.local_day::text as day, ct.unique_numbers
     from counts ct
     where not exists (
       select 1 from public.audit_log al
       where al.tenant_id = ct.tenant_id
         and al.action = 'number.daily_volume_alert'
         and al.target = 'phone_numbers:' || ct.phone_number_id
         and al.detail->>'day' = ct.local_day::text
     )`,
    [now, DAILY_UNIQUE_LIMIT],
  );

  for (const row of volumeAlerts) {
    await db.query(
      `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
       values ($1, 'system', 'number.daily_volume_alert', $2, $3::jsonb)`,
      [
        row.tenant_id,
        `phone_numbers:${row.phone_number_id}`,
        JSON.stringify({
          phone_number_id: row.phone_number_id,
          e164: row.e164,
          unique_numbers: row.unique_numbers,
          day: row.day,
        }),
      ],
    );
    log.warn(
      { tenantId: row.tenant_id, phoneNumberId: row.phone_number_id, e164: maskPhone(row.e164), uniqueNumbers: row.unique_numbers, day: row.day },
      'caller_id_daily_volume_alert',
    );
    if (o?.deps) {
      void notifyOwner(o.deps, {
        key: `quality:volume:${row.phone_number_id}:${row.day}`,
        severity: 'warn',
        text: `Caller ID ${maskPhone(row.e164)} dialed ${row.unique_numbers} unique numbers on ${row.day}`,
      });
    }
  }
}
