import type { z } from 'zod';
import type { CostQuery, Leak } from '../contracts/billing.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { localParts } from '../lib/time.ts';
import { round4 } from './pnl.ts';

type LeakRow = z.infer<typeof Leak>;

const MONTH_LABEL = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

function monthsInRange(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endYm = to.slice(0, 7);
  while (`${y}-${String(m).padStart(2, '0')}` <= endYm) {
    out.push(`${y}-${String(m).padStart(2, '0')}-01`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

function capCalls(ids: Array<string | null> | null | undefined): string[] {
  if (!ids) return [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (id) seen.add(id);
    if (seen.size >= 20) break;
  }
  return [...seen];
}

export async function findLeaks(
  db: Db,
  q: z.infer<typeof CostQuery>,
  now: Date,
): Promise<LeakRow[]> {
  if (q.from > q.to) throw new AppError('validation_failed', 'from must be on or before to');

  const leaks: LeakRow[] = [];
  const rangeArgs: unknown[] = [q.from, q.to];
  const tFilter = (alias: string) =>
    q.tenant_id ? (rangeArgs.push(q.tenant_id), `and ${alias}.tenant_id = $${rangeArgs.length}`) : '';

  // 1. speculation_wasted: thrown-away early answers > 15% of all answers, over >= 200 turns (per agent)
  {
    const args: unknown[] = [q.from, q.to];
    const tf = q.tenant_id ? (args.push(q.tenant_id), `and e.tenant_id = $${args.length}`) : '';
    const rows = await db.query<{
      tenant_id: string | null;
      agent_id: string;
      agent_name: string;
      turns: number;
      wasted_paise: number;
      total_paise: number;
      call_ids: string[];
    }>(
      `select e.tenant_id, e.agent_id, coalesce(a.name, 'this agent') as agent_name,
              count(*)::int as turns,
              coalesce(sum(e.cost_paise) filter (where e.purpose = 'voice_speculative_wasted'), 0)::float8 as wasted_paise,
              coalesce(sum(e.cost_paise), 0)::float8 as total_paise,
              coalesce(array_agg(distinct e.call_id) filter (where e.purpose = 'voice_speculative_wasted' and e.call_id is not null), '{}') as call_ids
         from public.provider_cost_events e
         left join public.agents a on a.id = e.agent_id
        where e.purpose in ('voice_turn', 'voice_hedge', 'voice_speculative_wasted')
          and e.agent_id is not null
          and e.occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
          and e.occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
          ${tf}
        group by e.tenant_id, e.agent_id, a.name
       having count(*) >= 200
          and coalesce(sum(e.cost_paise), 0) > 0
          and coalesce(sum(e.cost_paise) filter (where e.purpose = 'voice_speculative_wasted'), 0) * 100 > coalesce(sum(e.cost_paise), 0) * 15`,
      args,
    );
    for (const r of rows) {
      leaks.push({
        key: 'speculation_wasted',
        severity: 'watch',
        tenant_id: r.tenant_id,
        text: `Early thinking guesses wrong too often for agent ${r.agent_name}`,
        lost_paise: round4(r.wasted_paise),
        calls: capCalls(r.call_ids),
      });
    }
  }

  // 2. silent_calls: answered calls > 45 s where customer said nothing, 5 or more
  {
    const args: unknown[] = [q.from, q.to];
    const tf = q.tenant_id ? (args.push(q.tenant_id), `and c.tenant_id = $${args.length}`) : '';
    const rows = await db.query<{
      tenant_id: string;
      n: number;
      lost_paise: number;
      call_ids: string[];
    }>(
      `with silent as (
         select c.id, c.tenant_id, c.duration_sec, c.created_at
           from public.calls c
          where c.answered_at is not null
            and coalesce(c.duration_sec, 0) > 45
            and coalesce(c.ended_at, c.answered_at) >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and coalesce(c.ended_at, c.answered_at) < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            and not exists (
              select 1 from public.call_turns ct
               where ct.call_id = c.id and ct.role = 'customer' and btrim(ct.text) <> ''
            )
            ${tf}
       )
       select s.tenant_id,
              count(*)::int as n,
              coalesce((select sum(e.cost_paise) from public.provider_cost_events e where e.call_id = any(array_agg(s.id))), 0)::float8 as lost_paise,
              (array_agg(s.id order by s.duration_sec desc, s.created_at desc))[1:20] as call_ids
         from silent s
        group by s.tenant_id
       having count(*) >= 5`,
      args,
    );
    for (const r of rows) {
      leaks.push({
        key: 'silent_calls',
        severity: 'act',
        tenant_id: r.tenant_id,
        text: `${r.n} calls were paid for silence`,
        lost_paise: round4(r.lost_paise),
        calls: capCalls(r.call_ids),
      });
    }
  }

  // 3. long_calls: > 5% of answered calls end at the time limit
  {
    const args: unknown[] = [q.from, q.to];
    const tf = q.tenant_id ? (args.push(q.tenant_id), `and c.tenant_id = $${args.length}`) : '';
    const rows = await db.query<{
      tenant_id: string;
      total: number;
      at_limit: number;
      call_ids: string[];
      lost_paise: number;
    }>(
      `with base as (
         select c.id, c.tenant_id, c.duration_sec, c.created_at,
                (c.max_seconds is not null and c.max_seconds > 0 and coalesce(c.duration_sec, 0) >= c.max_seconds) as hit_limit
           from public.calls c
          where c.answered_at is not null
            and coalesce(c.ended_at, c.answered_at) >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and coalesce(c.ended_at, c.answered_at) < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            ${tf}
       )
       select b.tenant_id,
              count(*)::int as total,
              count(*) filter (where b.hit_limit)::int as at_limit,
              (array_agg(b.id order by b.duration_sec desc, b.created_at desc) filter (where b.hit_limit))[1:20] as call_ids,
              coalesce((select sum(e.cost_paise) from public.provider_cost_events e
                         where e.call_id = any(array_agg(b.id) filter (where b.hit_limit))), 0)::float8 as lost_paise
         from base b
        group by b.tenant_id
       having count(*) > 0 and count(*) filter (where b.hit_limit) * 100 > count(*) * 5`,
      args,
    );
    for (const r of rows) {
      leaks.push({
        key: 'long_calls',
        severity: 'watch',
        tenant_id: r.tenant_id,
        text: `${r.at_limit} of ${r.total} calls ended at the time limit`,
        lost_paise: round4(r.lost_paise),
        calls: capCalls(r.call_ids),
      });
    }
  }

  // 4. ocr_failures: > 10% of pages refunded OR arbiter needed for > 30% of rows
  {
    const args: unknown[] = q.tenant_id ? [q.from, q.to, q.tenant_id] : [q.from, q.to];
    const tf = (alias: string) => (q.tenant_id ? `and ${alias}.tenant_id = $3` : '');
    const rows = await db.query<{
      tenant_id: string;
      tenant_name: string;
      charged_pages: number;
      refunded_pages: number;
      ext_rows: number;
      arbiter_runs: number;
      ocr_cost_paise: number;
    }>(
      `with pages as (
         select l.tenant_id,
                count(distinct l.ref) filter (where l.kind = 'ocr')::int as charged_pages,
                count(distinct substring(l.ref from 12)) filter (where l.kind = 'refund' and l.ref like 'refund:ocr:%')::int as refunded_pages
           from public.credit_ledger l
          where (l.kind = 'ocr' or (l.kind = 'refund' and l.ref like 'refund:ocr:%'))
            and l.created_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and l.created_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            ${tf('l')}
          group by l.tenant_id
       ),
       ext as (
         select o.tenant_id, count(*)::int as ext_rows
           from public.ocr_extractions o
          where o.created_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and o.created_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            ${tf('o')}
          group by o.tenant_id
       ),
       arb as (
         select e.tenant_id,
                count(*) filter (where e.purpose = 'ocr_arbiter')::int as arbiter_runs,
                coalesce(sum(e.cost_paise) filter (where e.purpose = 'ocr_arbiter'), 0)::float8 as arbiter_paise
           from public.provider_cost_events e
          where e.purpose in ('ocr_reader_1', 'ocr_reader_2', 'ocr_arbiter')
            and e.tenant_id is not null
            and e.occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and e.occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            ${tf('e')}
          group by e.tenant_id
       ),
       ids as (
         select tenant_id from pages union select tenant_id from ext union select tenant_id from arb
       )
       select i.tenant_id, t.name as tenant_name,
              coalesce(p.charged_pages, 0) as charged_pages,
              coalesce(p.refunded_pages, 0) as refunded_pages,
              coalesce(x.ext_rows, 0) as ext_rows,
              coalesce(a.arbiter_runs, 0) as arbiter_runs,
              coalesce(a.arbiter_paise, 0)::float8 as ocr_cost_paise
         from ids i
         join public.tenants t on t.id = i.tenant_id
         left join pages p on p.tenant_id = i.tenant_id
         left join ext x on x.tenant_id = i.tenant_id
         left join arb a on a.tenant_id = i.tenant_id`,
      args,
    );
    for (const r of rows) {
      const highRefunds = r.charged_pages > 0 && r.refunded_pages * 100 > r.charged_pages * 10;
      const highArbiter = r.ext_rows > 0 && r.arbiter_runs * 100 > r.ext_rows * 30;
      if (highRefunds || highArbiter) {
        leaks.push({
          key: 'ocr_failures',
          severity: 'watch',
          tenant_id: r.tenant_id,
          text: `Photos from client ${r.tenant_name} are hard to read`,
          lost_paise: round4(r.ocr_cost_paise),
          calls: [],
        });
      }
    }
  }

  // 5 & 6. negative_margin & below_target_margin: over the last 30 days relative to `now`
  {
    const todayIst = localParts(now, 'Asia/Kolkata').date;
    const pnl30 = await db.query<{
      tenant_id: string | null;
      subscription_paise: number;
      topup_paise: number;
      provider_paise: number;
      infra_paise: number;
    }>(
      `select * from app.pnl($1::date - 30, $1::date + 1)`,
      [todayIst],
    );
    const filtered = pnl30.filter((r) => r.tenant_id !== null && (!q.tenant_id || r.tenant_id === q.tenant_id));
    const tIds = filtered.map((r) => r.tenant_id!);
    if (tIds.length > 0) {
      const metas = await db.query<{ id: string; name: string; target_margin_pct: number | null }>(
        `select t.id, t.name, p.target_margin_pct
           from public.tenants t
           left join public.subscriptions s on s.tenant_id = t.id
           left join public.plans p on p.id = s.plan_id
          where t.id = any($1::uuid[])`,
        [tIds],
      );
      const metaMap = new Map(metas.map((m) => [m.id, m]));
      for (const r of filtered) {
        const rev = r.subscription_paise + r.topup_paise;
        const cost = round4(r.provider_paise + r.infra_paise);
        const profit = round4(rev - cost);
        const meta = metaMap.get(r.tenant_id!);
        const name = meta?.name ?? 'Unknown client';

        if (profit < 0 && cost >= 50_000) {
          leaks.push({
            key: 'negative_margin',
            severity: 'act',
            tenant_id: r.tenant_id,
            text: `Client ${name} costs more than it pays`,
            lost_paise: round4(-profit),
            calls: [],
          });
        }
        if (rev > 0 && meta?.target_margin_pct !== null && meta?.target_margin_pct !== undefined) {
          if (profit * 100 < rev * meta.target_margin_pct) {
            const shortfall = round4((rev * meta.target_margin_pct) / 100 - profit);
            leaks.push({
              key: 'below_target_margin',
              severity: 'watch',
              tenant_id: r.tenant_id,
              text: `Client ${name} is below the ${meta.target_margin_pct}% target margin`,
              lost_paise: shortfall,
              calls: [],
            });
          }
        }
      }
    }
  }

  // 7. estimates_old: estimated rows > 48h old or missing price, PLUS months in range with activity & no hosting entered
  {
    const args: unknown[] = [q.from, q.to, now];
    const tf = q.tenant_id ? (args.push(q.tenant_id), `and e.tenant_id = $${args.length}`) : '';
    const [est] = await db.query<{ n: number; paise: number; call_ids: string[] }>(
      `select count(*)::int as n,
              coalesce(sum(e.cost_paise), 0)::float8 as paise,
              (array_agg(distinct e.call_id) filter (where e.call_id is not null))[1:20] as call_ids
         from public.provider_cost_events e
        where e.source = 'estimated'
          and e.occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
          and e.occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
          and (
            e.occurred_at < ($3::timestamptz - interval '48 hours')
            or e.raw_amount like 'no price for %'
          )
          ${tf}`,
      args,
    );
    if (est && est.n > 0) {
      leaks.push({
        key: 'estimates_old',
        severity: 'watch',
        tenant_id: q.tenant_id ?? null,
        text: `${est.n} costs have no final price`,
        lost_paise: round4(est.paise),
        calls: capCalls(est.call_ids),
      });
    }

    const months = monthsInRange(q.from, q.to);
    if (months.length > 0) {
      const entered = await db.query<{ month: string }>(
        `select distinct month::text as month from public.monthly_infra_costs where month = any($1::date[])`,
        [months],
      );
      const enteredSet = new Set(entered.map((m) => m.month));
      const missingMonths = months.filter((m) => !enteredSet.has(m));
      for (const m of missingMonths) {
        const mArgs: unknown[] = q.tenant_id ? [m, q.from, q.to, q.tenant_id] : [m, q.from, q.to];
        const mTenant = (col: string) => (q.tenant_id ? `and ${col} = $4` : '');
        const [active] = await db.query<{ yes: boolean }>(
          `select (
             exists (
               select 1 from public.provider_cost_events e
                where e.occurred_at >= greatest(($1::date::timestamp at time zone 'Asia/Kolkata'), ($2::date::timestamp at time zone 'Asia/Kolkata'))
                  and e.occurred_at < least((($1::date + interval '1 month')::date::timestamp at time zone 'Asia/Kolkata'), (($3::date + 1)::timestamp at time zone 'Asia/Kolkata'))
                  ${mTenant('e.tenant_id')}
             )
             or exists (
               select 1 from public.revenue_ledger r
                where r.canceled_at is null
                  and r.on_date >= greatest($1::date, $2::date)
                  and r.on_date <= least(($1::date + interval '1 month' - interval '1 day')::date, $3::date)
                  ${mTenant('r.tenant_id')}
             )
             or exists (
               select 1 from public.calls c
                where c.duration_sec > 0
                  and c.ended_at >= greatest(($1::date::timestamp at time zone 'Asia/Kolkata'), ($2::date::timestamp at time zone 'Asia/Kolkata'))
                  and c.ended_at < least((($1::date + interval '1 month')::date::timestamp at time zone 'Asia/Kolkata'), (($3::date + 1)::timestamp at time zone 'Asia/Kolkata'))
                  ${mTenant('c.tenant_id')}
             )
           ) as yes`,
          mArgs,
        );
        if (active?.yes) {
          const label = MONTH_LABEL.format(new Date(`${m}T00:00:00+05:30`));
          leaks.push({
            key: 'estimates_old',
            severity: 'watch',
            tenant_id: null,
            text: `Hosting costs for ${label} have not been entered yet`,
            lost_paise: null,
            calls: [],
          });
        }
      }
    }
  }

  // 8. cost_without_client: > 5% of all cost and > ₹500 (50,000 paise)
  if (!q.tenant_id) {
    const [row] = await db.query<{ unowned: number; total: number; call_ids: string[] }>(
      `select coalesce(sum(cost_paise) filter (where tenant_id is null), 0)::float8 as unowned,
              coalesce(sum(cost_paise), 0)::float8 as total,
              (array_agg(distinct call_id) filter (where tenant_id is null and call_id is not null))[1:20] as call_ids
         from public.provider_cost_events
        where occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
          and occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')`,
      [q.from, q.to],
    );
    if (row && row.unowned > 50_000 && row.total > 0 && row.unowned * 100 > row.total * 5) {
      leaks.push({
        key: 'cost_without_client',
        severity: 'watch',
        tenant_id: null,
        text: 'Costs without a client are above 5% of total cost',
        lost_paise: round4(row.unowned),
        calls: capCalls(row.call_ids),
      });
    }
  }

  // 9. provider_jump: provider's cost per connected minute up > 30% vs the 7 days before
  {
    const todayIst = localParts(now, 'Asia/Kolkata').date;
    const secArgs: unknown[] = [todayIst];
    const secTf = q.tenant_id ? (secArgs.push(q.tenant_id), `and tenant_id = $2`) : '';
    const [secs] = await db.query<{ cur_sec: number; prev_sec: number }>(
      `select coalesce(sum(duration_sec) filter (
                where ended_at >= (($1::date - 6)::timestamp at time zone 'Asia/Kolkata')
                  and ended_at < (($1::date + 1)::timestamp at time zone 'Asia/Kolkata')
              ), 0)::bigint as cur_sec,
              coalesce(sum(duration_sec) filter (
                where ended_at >= (($1::date - 13)::timestamp at time zone 'Asia/Kolkata')
                  and ended_at < (($1::date - 6)::timestamp at time zone 'Asia/Kolkata')
              ), 0)::bigint as prev_sec
         from public.calls
        where duration_sec > 0
          and ended_at >= (($1::date - 13)::timestamp at time zone 'Asia/Kolkata')
          and ended_at < (($1::date + 1)::timestamp at time zone 'Asia/Kolkata')
          ${secTf}`,
      secArgs,
    );
    if (secs && secs.cur_sec > 0 && secs.prev_sec > 0) {
      const pArgs: unknown[] = [todayIst];
      const pTf = q.tenant_id ? (pArgs.push(q.tenant_id), `and tenant_id = $2`) : '';
      const provs = await db.query<{ provider: string; cur_cost: number; prev_cost: number }>(
        `select provider,
                coalesce(sum(cost_paise) filter (
                  where occurred_at >= (($1::date - 6)::timestamp at time zone 'Asia/Kolkata')
                    and occurred_at < (($1::date + 1)::timestamp at time zone 'Asia/Kolkata')
                ), 0)::float8 as cur_cost,
                coalesce(sum(cost_paise) filter (
                  where occurred_at >= (($1::date - 13)::timestamp at time zone 'Asia/Kolkata')
                    and occurred_at < (($1::date - 6)::timestamp at time zone 'Asia/Kolkata')
                ), 0)::float8 as prev_cost
           from public.provider_cost_events
          where purpose <> 'number_rental'
            and occurred_at >= (($1::date - 13)::timestamp at time zone 'Asia/Kolkata')
            and occurred_at < (($1::date + 1)::timestamp at time zone 'Asia/Kolkata')
            ${pTf}
          group by provider`,
        pArgs,
      );
      for (const p of provs) {
        if (p.prev_cost <= 0) continue;
        // cur_cost / cur_sec > (prev_cost / prev_sec) * 1.30  <=>  cur_cost * prev_sec * 100 > prev_cost * cur_sec * 130
        if (p.cur_cost * secs.prev_sec * 100 > p.prev_cost * secs.cur_sec * 130) {
          const curPerMin = p.cur_cost / (secs.cur_sec / 60);
          const prevPerMin = p.prev_cost / (secs.prev_sec / 60);
          const pct = Math.round(((curPerMin - prevPerMin) / prevPerMin) * 100);
          const extraPaise = round4((curPerMin - prevPerMin) * (secs.cur_sec / 60));
          const label = p.provider.charAt(0).toUpperCase() + p.provider.slice(1);
          leaks.push({
            key: 'provider_jump',
            severity: 'act',
            tenant_id: q.tenant_id ?? null,
            text: `${label} costs ${pct}% more per minute`,
            lost_paise: extraPaise,
            calls: [],
          });
        }
      }
    }
  }

  return leaks;
}
