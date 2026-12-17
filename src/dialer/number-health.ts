import { z } from 'zod';
import { NumberHealth } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { log, maskPhone } from '../lib/log.ts';

export type HealthItem = z.infer<typeof NumberHealth>['items'][number];
export type HealthState = HealthItem['state'];

const MIN_DIALS_7D = 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * Computes caller-ID health state from current and previous 7-day call stats (05 §6.7).
 * Never mutates caller IDs or routing; used for advising admins and alerting on `tired`.
 */
export function healthOf(
  w: { dials: number; answered: number; dnc: number; short: number; conversations: number },
  prev: { dials: number; answered: number },
): HealthState {
  if (w.dials < MIN_DIALS_7D) return 'too_few_calls';

  // Exact integer cross-multiplication avoids IEEE-754 drift at 15% and 35% boundaries:
  // (prev.answered/prev.dials - w.answered/w.dials) / (prev.answered/prev.dials) > pct/100
  const dropNum = prev.dials > 0 && prev.answered > 0 ? prev.answered * w.dials - w.answered * prev.dials : 0;
  const dropDen = prev.dials > 0 && prev.answered > 0 ? prev.answered * w.dials : 0;

  if ((dropDen > 0 && dropNum * 100 > dropDen * 35) || (w.conversations > 0 && w.dnc * 100 > w.conversations * 5)) {
    return 'tired';
  }
  if ((dropDen > 0 && dropNum * 100 >= dropDen * 15) || (w.answered > 0 && w.short * 100 > w.answered * 40)) {
    return 'watch';
  }
  return 'good';
}

/** Plain-English guidance shown for each health state (05 §6.7). */
export function adviceFor(state: HealthState): string {
  switch (state) {
    case 'tired':
      return 'Stop promotional calls from this number for 7 days; check whether phones show it as spam';
    case 'watch':
      return 'Use fewer calls a day; listen to three short calls';
    case 'too_few_calls':
      return 'Too few calls in the last 7 days to check health yet.';
    case 'good':
      return '';
  }
}

type StatsRow = {
  number_id: string;
  tenant_id: string;
  e164: string;
  prev_health: unknown;
  dials_7d: number;
  answered_7d: number;
  conversations_7d: number;
  dnc_7d: number;
  short_7d: number;
  dials_prev_7d: number;
  answered_prev_7d: number;
};

function toHealthItem(r: StatsRow): HealthItem {
  const w = {
    dials: r.dials_7d,
    answered: r.answered_7d,
    dnc: r.dnc_7d,
    short: r.short_7d,
    conversations: r.conversations_7d,
  };
  const prev = {
    dials: r.dials_prev_7d,
    answered: r.answered_prev_7d,
  };
  const state = healthOf(w, prev);
  return {
    number_id: r.number_id,
    e164: r.e164,
    dials_7d: w.dials,
    answer_rate_7d: w.dials > 0 ? round4(w.answered / w.dials) : null,
    answer_rate_prev_7d: prev.dials > 0 ? round4(prev.answered / prev.dials) : null,
    dnc_rate_7d: w.conversations > 0 ? round4(w.dnc / w.conversations) : null,
    short_call_rate_7d: w.answered > 0 ? round4(w.short / w.answered) : null,
    state,
    advice: adviceFor(state),
  };
}

const STATS_SQL = `
  select
    pn.id as number_id,
    pn.tenant_id,
    pn.e164,
    pn.health as prev_health,
    count(*) filter (where c.id is not null and c.created_at >= $1::timestamptz - interval '7 days')::int as dials_7d,
    count(*) filter (where c.id is not null and c.created_at >= $1::timestamptz - interval '7 days' and c.answered_by = 'human')::int as answered_7d,
    count(*) filter (where c.id is not null and c.created_at >= $1::timestamptz - interval '7 days'
      and exists (select 1 from public.call_turns ct where ct.call_id = c.id and ct.role = 'customer'))::int as conversations_7d,
    count(*) filter (where c.id is not null and c.created_at >= $1::timestamptz - interval '7 days' and c.outcome = 'dnc')::int as dnc_7d,
    count(*) filter (where c.id is not null and c.created_at >= $1::timestamptz - interval '7 days' and c.answered_by = 'human' and c.status not in ('dialing', 'ringing', 'in_progress', 'transferring') and coalesce(c.duration_sec, 0) < 5)::int as short_7d,
    count(*) filter (where c.id is not null and c.created_at < $1::timestamptz - interval '7 days')::int as dials_prev_7d,
    count(*) filter (where c.id is not null and c.created_at < $1::timestamptz - interval '7 days' and c.answered_by = 'human')::int as answered_prev_7d
  from public.phone_numbers pn
  left join public.calls c
    on c.phone_number_id = pn.id
    and c.tenant_id = pn.tenant_id
    and c.direction = 'outbound'
    and c.created_at >= $1::timestamptz - interval '14 days'
    and c.created_at <= $1::timestamptz
  where pn.tenant_id is not null
    and pn.status <> 'released'
`;

/**
 * Nightly job `numbers.health`: computes 7-day health for every allocated caller ID,
 * writes `phone_numbers.health`, and alerts the client admin and platform owner once when
 * a number transitions into `tired`. Never changes caller IDs or number status.
 */
export async function runNumberHealthJob(deps: Deps): Promise<{ checked: number; tired: number }> {
  const now = deps.now();
  const rows = await deps.db.query<StatsRow>(
    `${STATS_SQL} group by pn.id, pn.tenant_id, pn.e164, pn.health order by pn.created_at, pn.id`,
    [now],
  );

  let tiredCount = 0;
  for (const r of rows) {
    const item = toHealthItem(r);
    const prevState =
      r.prev_health && typeof r.prev_health === 'object' && 'state' in r.prev_health
        ? (r.prev_health as { state?: unknown }).state
        : null;

    await deps.db.query(
      `update public.phone_numbers set health = $2::jsonb where id = $1`,
      [r.number_id, JSON.stringify({ ...item, updated_at: now.toISOString() })],
    );

    if (item.state === 'tired') {
      tiredCount++;
      if (prevState !== 'tired') {
        await deps.db.query(
          `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
           values ($1, 'system', 'number.tired', $2, $3::jsonb)`,
          [r.tenant_id, `phone_numbers:${r.number_id}`, JSON.stringify(item)],
        );
        log.warn(
          { tenantId: r.tenant_id, numberId: r.number_id, e164: maskPhone(r.e164), dials7d: item.dials_7d },
          'caller ID turned tired',
        );
        await notifyOwner(deps, {
          key: `number.tired:${r.number_id}`,
          severity: 'warn',
          text: `Caller ID ${maskPhone(r.e164)} turned tired: ${item.advice}`,
        });
      }
    }
  }

  return { checked: rows.length, tired: tiredCount };
}

const HealthItemSchema = NumberHealth.shape.items.element;

/** Returns `NumberHealth` for one tenant, using stored nightly snapshots or live stats before the first run. */
export async function getTenantNumberHealth(db: Db, tenantId: string, now: Date): Promise<z.infer<typeof NumberHealth>> {
  const rows = await db.query<{ id: string; e164: string; health: unknown }>(
    `select id, e164, health
     from public.phone_numbers
     where tenant_id = $1 and status <> 'released'
     order by created_at, id`,
    [tenantId],
  );
  if (rows.length === 0) return { items: [] };

  const missingIds: string[] = [];
  const parsedById = new Map<string, HealthItem>();
  for (const r of rows) {
    if (r.health && typeof r.health === 'object') {
      const candidate = HealthItemSchema.safeParse({
        ...(r.health as Record<string, unknown>),
        number_id: r.id,
        e164: r.e164,
      });
      if (candidate.success) {
        parsedById.set(r.id, candidate.data);
        continue;
      }
    }
    missingIds.push(r.id);
  }

  if (missingIds.length > 0) {
    const liveRows = await db.query<StatsRow>(
      `${STATS_SQL} and pn.tenant_id = $2 and pn.id = any($3::uuid[])
       group by pn.id, pn.tenant_id, pn.e164, pn.health`,
      [now, tenantId, missingIds],
    );
    for (const lr of liveRows) {
      parsedById.set(lr.number_id, toHealthItem(lr));
    }
  }

  return {
    items: rows.map((r) => parsedById.get(r.id)!).filter(Boolean),
  };
}
