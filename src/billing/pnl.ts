import type { z } from 'zod';
import type { CallCost, CostPurpose, CostQuery, Pnl } from '../contracts/billing.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
export const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export const UNIT_BY_SERVICE: Record<string, string> = {
  telephony: 'second',
  stt: 'second',
  tts: 'chars',
  number: 'month',
  message: 'message',
  llm: 'tokens',
  embedding: 'tokens',
};

type PnlSqlRow = {
  tenant_id: string | null;
  subscription_paise: number;
  topup_paise: number;
  unpaid_paise: number;
  provider_paise: number;
  infra_paise: number;
  connected_sec: number;
  estimated_paise: number;
};

type CostAggRow = {
  grp: number;
  provider: string | null;
  service: string | null;
  model: string | null;
  purpose: CostPurpose | null;
  day: string | null;
  quantity: number;
  tokens_in: number;
  tokens_cached: number;
  tokens_out: number;
  cost_paise: number;
  est_paise: number;
  est_events: number;
  usd_micros: number | null;
  events: number;
};

export async function pnl(db: Db, q: z.infer<typeof CostQuery>): Promise<z.infer<typeof Pnl>> {
  if (q.from > q.to) throw new AppError('validation_failed', 'from must be on or before to');

  const rawPnl = await db.query<PnlSqlRow>(
    `select * from app.pnl($1::date, ($2::date + 1))`,
    [q.from, q.to],
  );

  const pnlRows = q.tenant_id
    ? rawPnl.filter((r) => r.tenant_id === q.tenant_id)
    : rawPnl.filter(
        (r) =>
          r.tenant_id !== null ||
          r.provider_paise > 0 ||
          r.infra_paise > 0 ||
          r.connected_sec > 0 ||
          r.subscription_paise !== 0 ||
          r.topup_paise !== 0,
      );

  const tenantIds = pnlRows.map((r) => r.tenant_id).filter((id): id is string => id !== null);
  const metaMap = new Map<string, { name: string; target_margin_pct: number | null }>();
  if (tenantIds.length > 0) {
    const metaRows = await db.query<{ id: string; name: string; target_margin_pct: number | null }>(
      `select t.id, t.name, p.target_margin_pct
         from public.tenants t
         left join public.subscriptions s on s.tenant_id = t.id
         left join public.plans p on p.id = s.plan_id
        where t.id = any($1::uuid[])`,
      [tenantIds],
    );
    for (const m of metaRows) {
      metaMap.set(m.id, { name: m.name, target_margin_pct: m.target_margin_pct });
    }
  }

  let subscriptions_paise = 0;
  let topups_paise = 0;
  let unpaid_paise = 0;
  let providers_paise = 0;
  let hosting_paise = 0;
  let estimated_paise = 0;
  let totalSec = 0;

  const clients: z.infer<typeof Pnl>['clients'] = pnlRows.map((r) => {
    const rev = r.subscription_paise + r.topup_paise;
    const host = round4(r.infra_paise);
    const prov = round4(r.provider_paise);
    const cost = round4(prov + host);
    const profit = round4(rev - cost);
    const margin = rev > 0 ? round1((profit / rev) * 100) : null;
    const meta = r.tenant_id ? metaMap.get(r.tenant_id) : null;

    subscriptions_paise += r.subscription_paise;
    topups_paise += r.topup_paise;
    unpaid_paise += r.unpaid_paise;
    providers_paise += prov;
    hosting_paise += host;
    estimated_paise += round4(r.estimated_paise);
    totalSec += r.connected_sec;

    return {
      tenant_id: r.tenant_id,
      name: r.tenant_id === null ? 'Our own tests' : (meta?.name ?? 'Unknown client'),
      revenue_paise: rev,
      cost_paise: cost,
      hosting_paise: host,
      profit_paise: profit,
      margin_pct: margin,
      target_margin_pct: r.tenant_id === null ? null : (meta?.target_margin_pct ?? null),
      minutes: round2(r.connected_sec / 60),
    };
  });

  clients.sort((a, b) => {
    if (a.margin_pct !== null && b.margin_pct !== null && a.margin_pct !== b.margin_pct) {
      return a.margin_pct - b.margin_pct;
    }
    if (a.margin_pct !== null && b.margin_pct === null) return -1;
    if (a.margin_pct === null && b.margin_pct !== null) return 1;
    if (a.profit_paise !== b.profit_paise) return a.profit_paise - b.profit_paise;
    return a.name.localeCompare(b.name);
  });

  providers_paise = round4(providers_paise);
  hosting_paise = round4(hosting_paise);
  estimated_paise = round4(estimated_paise);
  const totalRevenue = subscriptions_paise + topups_paise;
  const totalCost = round4(providers_paise + hosting_paise);
  const totalProfit = round4(totalRevenue - totalCost);
  const margin_pct = totalRevenue > 0 ? round1((totalProfit / totalRevenue) * 100) : null;
  const minutes = round2(totalSec / 60);
  const cost_per_minute_paise = totalSec > 0 ? round4(totalCost / (totalSec / 60)) : null;

  // Single-pass GROUPING SETS over provider_cost_events for providers, purposes, and daily cost.
  // grouping(provider, service, model, purpose, day):
  //   (provider, service, model) = 0b00011 = 3
  //   (purpose)                  = 0b11101 = 29
  //   (day)                      = 0b11110 = 30
  const args: unknown[] = [q.from, q.to];
  const tenantFilter = q.tenant_id ? (args.push(q.tenant_id), `and e.tenant_id = $${args.length}`) : '';

  const aggRows = await db.query<CostAggRow>(
    `select
       grouping(e.provider, e.service, e.model, e.purpose, to_char((e.occurred_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')) as grp,
       e.provider,
       e.service,
       e.model,
       e.purpose,
       to_char((e.occurred_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD') as day,
       coalesce(sum(e.quantity), 0)::float8 as quantity,
       coalesce(sum(e.tokens_in), 0)::bigint as tokens_in,
       coalesce(sum(e.tokens_cached), 0)::bigint as tokens_cached,
       coalesce(sum(e.tokens_out), 0)::bigint as tokens_out,
       coalesce(sum(e.cost_paise), 0)::float8 as cost_paise,
       coalesce(sum(e.cost_paise) filter (where e.source = 'estimated'), 0)::float8 as est_paise,
       count(*) filter (where e.source = 'estimated')::int as est_events,
       case when count(e.usd_micros) > 0 then sum(e.usd_micros)::bigint else null end as usd_micros,
       count(*)::int as events
     from public.provider_cost_events e
     where e.occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
       and e.occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
       ${tenantFilter}
     group by grouping sets (
       (e.provider, e.service, e.model),
       (e.purpose),
       (to_char((e.occurred_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD'))
     )`,
    args,
  );

  const providers: z.infer<typeof Pnl>['providers'] = [];
  const purposes: z.infer<typeof Pnl>['purposes'] = [];
  const dayCostMap = new Map<string, number>();

  for (const r of aggRows) {
    if (r.grp === 3 && r.provider && r.service) {
      const costPaise = round4(r.cost_paise);
      const estPaise = round4(r.est_paise);
      providers.push({
        provider: r.provider,
        service: r.service,
        item: r.model || r.service,
        quantity: round3(r.quantity),
        unit: UNIT_BY_SERVICE[r.service] ?? 'unit',
        tokens_in: r.tokens_in,
        tokens_cached: r.tokens_cached,
        tokens_out: r.tokens_out,
        cost_paise: costPaise,
        usd_micros: r.usd_micros,
        estimated_pct: costPaise > 0 ? round1((estPaise / costPaise) * 100) : (r.est_events > 0 ? 100 : 0),
      });
    } else if (r.grp === 29 && r.purpose) {
      purposes.push({
        purpose: r.purpose,
        cost_paise: round4(r.cost_paise),
        events: r.events,
      });
    } else if (r.grp === 30 && r.day) {
      dayCostMap.set(r.day, round4(r.cost_paise));
    }
  }

  providers.sort((a, b) => b.cost_paise - a.cost_paise || a.provider.localeCompare(b.provider) || a.item.localeCompare(b.item));
  purposes.sort((a, b) => b.cost_paise - a.cost_paise || a.purpose.localeCompare(b.purpose));

  const revArgs: unknown[] = [q.from, q.to];
  const revTenantFilter = q.tenant_id ? (revArgs.push(q.tenant_id), `and r.tenant_id = $${revArgs.length}`) : '';
  const dayRevRows = await db.query<{ day: string; revenue_paise: number }>(
    `select r.on_date::text as day, coalesce(sum(r.amount_paise), 0)::bigint as revenue_paise
       from public.revenue_ledger r
      where r.canceled_at is null
        and r.on_date >= $1::date
        and r.on_date <= $2::date
        ${revTenantFilter}
      group by r.on_date`,
    revArgs,
  );
  const dayRevMap = new Map(dayRevRows.map((d) => [d.day, d.revenue_paise]));

  const allDays = [...new Set([...dayCostMap.keys(), ...dayRevMap.keys()])].sort();
  const by_day = allDays.map((day) => ({
    day,
    revenue_paise: dayRevMap.get(day) ?? 0,
    cost_paise: dayCostMap.get(day) ?? 0,
  }));

  return {
    revenue: {
      subscriptions_paise,
      topups_paise,
      unpaid_paise,
      total_paise: totalRevenue,
    },
    cost: {
      providers_paise,
      hosting_paise,
      estimated_paise,
      total_paise: totalCost,
    },
    profit_paise: totalProfit,
    margin_pct,
    minutes,
    cost_per_minute_paise,
    providers,
    purposes,
    clients,
    by_day,
  };
}

export async function callCostDetail(db: Db, callId: string): Promise<z.infer<typeof CallCost>> {
  const [call] = await db.query<{
    id: string;
    credits_used: number | null;
    monthly_price_paise: number | null;
    monthly_credits: number | null;
  }>(
    `select c.id, c.credits_used, s.monthly_price_paise, s.monthly_credits
       from public.calls c
       left join public.subscriptions s on s.tenant_id = c.tenant_id
      where c.id = $1`,
    [callId],
  );
  if (!call) throw new AppError('not_found', 'Not found');

  const rows = await db.query<{
    purpose: CostPurpose;
    provider: string;
    model: string;
    service: string;
    events: number;
    quantity: number;
    tokens_in: number;
    tokens_cached: number;
    tokens_out: number;
    cost_paise: number;
    usd_micros: number | null;
    usd_inr_rate: number | null;
    source: string;
  }>(
    `select e.purpose, e.provider, e.model, e.service,
            count(*)::int as events,
            coalesce(sum(e.quantity), 0)::float8 as quantity,
            coalesce(sum(e.tokens_in), 0)::bigint as tokens_in,
            coalesce(sum(e.tokens_cached), 0)::bigint as tokens_cached,
            coalesce(sum(e.tokens_out), 0)::bigint as tokens_out,
            coalesce(sum(e.cost_paise), 0)::float8 as cost_paise,
            case when count(e.usd_micros) > 0 then sum(e.usd_micros)::bigint else null end as usd_micros,
            e.usd_inr_rate::float8 as usd_inr_rate,
            e.source
       from public.provider_cost_events e
      where e.call_id = $1
      group by e.purpose, e.provider, e.model, e.service, e.usd_inr_rate, e.source
      order by cost_paise desc, e.purpose`,
    [callId],
  );

  const items = rows.map((r) => ({
    purpose: r.purpose,
    provider: r.provider,
    model: r.model,
    events: r.events,
    quantity: round3(r.quantity),
    unit: UNIT_BY_SERVICE[r.service] ?? 'unit',
    tokens_in: r.tokens_in,
    tokens_cached: r.tokens_cached,
    tokens_out: r.tokens_out,
    cost_paise: round4(r.cost_paise),
    usd_micros: r.usd_micros,
    usd_inr_rate: r.usd_inr_rate,
    source: r.source,
  }));

  const total_paise = round4(items.reduce((sum, item) => sum + item.cost_paise, 0));
  const complete = items.every((item) => item.source !== 'estimated');

  let revenue_share_paise: number | null = null;
  if (call.credits_used !== null) {
    if (call.credits_used === 0) {
      revenue_share_paise = 0;
    } else if (call.monthly_price_paise !== null && call.monthly_credits !== null && call.monthly_credits > 0) {
      revenue_share_paise = Math.round((call.credits_used * call.monthly_price_paise) / call.monthly_credits);
    }
  }

  return {
    call_id: call.id,
    credits_used: call.credits_used,
    revenue_share_paise,
    total_paise,
    complete,
    items,
  };
}
