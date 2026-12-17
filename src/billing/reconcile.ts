import type { z } from 'zod';
import { CostEvent, type BillRow, type CostEventIn, type CostPurpose } from '../contracts/billing.ts';
import type { Db } from '../db/client.ts';
import { plivoCost } from '../dialer/billing.ts';
import { AppError } from '../lib/errors.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { RateCard, costEvent } from './cost.ts';
import { round4 } from './pnl.ts';

const RECONCILE_LIMIT = 200;
const MAX_AGE_DAYS = 7;
const MATCH_FLOOR_PAISE = 5_000; // ₹50

const RECONCILABLE_FROM_WHERE = `
  from public.provider_cost_events e
  left join public.calls c on c.id = e.call_id
  left join public.telephony_accounts ta on ta.id = c.telephony_account_id
 where e.source = 'estimated'
   and e.occurred_at >= ($1::timestamptz - ($2 || ' days')::interval)
   and (
     (e.provider = 'openrouter' and e.idempotency_key like 'openrouter:%' and e.idempotency_key not like 'openrouter:noid-%')
     or (
       e.provider = 'plivo'
       and e.service = 'telephony'
       and e.idempotency_key like 'plivo:%'
       and e.idempotency_key not like 'plivo:rental:%'
       and (e.call_id is null or ta.amount_currency is not null)
     )
   )`;

type EstimatedEventRow = {
  idempotency_key: string;
  tenant_id: string | null;
  call_id: string | null;
  campaign_id: string | null;
  agent_id: string | null;
  provider: 'openrouter' | 'plivo';
  service: CostEventIn['service'];
  purpose: CostPurpose;
  model: string;
  quantity: number;
  tokens_in: number;
  tokens_cached: number;
  tokens_out: number;
  occurred_at: Date;
};

type CallLookupRow = {
  telephony_account_id: string;
  amount_currency: 'INR' | 'USD' | null;
};

export type BillDbRow = {
  id: string;
  provider: CostEventIn['provider'];
  period_start: string;
  period_end: string;
  invoice_no: string;
  amount_paise: number;
  gst_paise: number;
  our_paise: number | null;
  status: 'open' | 'matched' | 'mismatch';
  note: string;
};

export function billStatus(amountPaise: number, ourPaise: number): 'matched' | 'mismatch' {
  const diff = Math.abs(amountPaise - ourPaise);
  const limit = Math.max(MATCH_FLOOR_PAISE, amountPaise * 0.01);
  return diff <= limit ? 'matched' : 'mismatch';
}

export function toBillRow(r: BillDbRow): z.infer<typeof BillRow> {
  return {
    id: r.id,
    provider: r.provider,
    period_start: r.period_start,
    period_end: r.period_end,
    invoice_no: r.invoice_no,
    amount_paise: r.amount_paise,
    gst_paise: r.gst_paise,
    our_paise: r.our_paise === null ? null : round4(r.our_paise),
    difference_paise: r.our_paise === null ? null : round4(r.amount_paise - r.our_paise),
    status: r.status,
    note: r.note,
  };
}

/** Computes `our_paise` and `status` for one stored `provider_bills` row from `provider_cost_events` in India dates. */
export async function evaluateBill(db: Db, billId: string): Promise<z.infer<typeof BillRow> | null> {
  const [bill] = await db.query<BillDbRow>(
    `select id, provider, period_start::text as period_start, period_end::text as period_end,
            invoice_no, amount_paise, gst_paise, our_paise::float8 as our_paise, status, note
       from public.provider_bills
      where id = $1`,
    [billId],
  );
  if (!bill) return null;

  const [sumRow] = await db.query<{ total: number }>(
    `select coalesce(sum(cost_paise), 0)::float8 as total
       from public.provider_cost_events
      where provider = $1
        and occurred_at >= ($2::date::timestamp at time zone 'Asia/Kolkata')
        and occurred_at < (($3::date + 1)::timestamp at time zone 'Asia/Kolkata')`,
    [bill.provider, bill.period_start, bill.period_end],
  );
  const ourPaise = round4(sumRow?.total ?? 0);
  const status = billStatus(bill.amount_paise, ourPaise);

  await db.query(
    `update public.provider_bills set our_paise = $2, status = $3 where id = $1`,
    [bill.id, ourPaise, status],
  );
  return toBillRow({ ...bill, our_paise: ourPaise, status });
}

/**
 * Job `costs.reconcile`: replaces up to 200 oldest estimated OpenRouter/Plivo rows (< 7 days old)
 * with provider-reported figures, and re-evaluates all stored provider bills.
 */
export async function reconcile(
  deps: Deps,
  now: Date,
): Promise<{ replaced: number; stillOpen: number; bills: number }> {
  const candidates = await deps.db.query<EstimatedEventRow>(
    `select e.idempotency_key, e.tenant_id, e.call_id, e.campaign_id, e.agent_id, e.provider, e.service,
            e.purpose, e.model, e.quantity::float8 as quantity, e.tokens_in, e.tokens_cached, e.tokens_out, e.occurred_at
       ${RECONCILABLE_FROM_WHERE}
      order by e.occurred_at asc, e.id asc
      limit ${RECONCILE_LIMIT}`,
    [now, MAX_AGE_DAYS],
  );

  const hasPlivo = candidates.some((c) => c.provider === 'plivo');
  let card: RateCard | null = null;
  if (hasPlivo) {
    card = new RateCard(deps.db, deps.now);
    await card.load();
  }

  const updates: CostEvent[] = [];

  for (const row of candidates) {
    if (row.provider === 'openrouter') {
      if (!row.idempotency_key.startsWith('openrouter:')) continue;
      const genId = row.idempotency_key.slice('openrouter:'.length);
      if (!genId || genId.startsWith('noid-')) continue;
      try {
        const usdMicros = await deps.llm.generationCost(genId);
        if (usdMicros === null) continue;
        updates.push(
          CostEvent.parse({
            idempotency_key: row.idempotency_key,
            tenant_id: row.tenant_id,
            call_id: row.call_id,
            campaign_id: row.campaign_id,
            agent_id: row.agent_id,
            provider: 'openrouter',
            service: row.service,
            purpose: row.purpose,
            model: row.model,
            quantity: row.quantity,
            tokens_in: row.tokens_in,
            tokens_cached: row.tokens_cached,
            tokens_out: row.tokens_out,
            cost_paise: null,
            usd_micros: usdMicros,
            source: 'provider_reported',
            raw_amount: null,
            occurred_at: row.occurred_at.toISOString(),
          }),
        );
      } catch (e) {
        log.warn({ key: row.idempotency_key, err: String(e) }, 'openrouter reconcile lookup failed');
      }
    } else if (row.provider === 'plivo') {
      if (!row.idempotency_key.startsWith('plivo:') || row.idempotency_key.startsWith('plivo:rental:')) continue;
      const callUuid = row.idempotency_key.slice('plivo:'.length);
      if (!callUuid) continue;
      try {
        let lookup: CallLookupRow | undefined;
        if (row.call_id) {
          [lookup] = await deps.db.query<CallLookupRow>(
            `select c.telephony_account_id, ta.amount_currency
               from public.calls c
               join public.telephony_accounts ta on ta.id = c.telephony_account_id
              where c.id = $1`,
            [row.call_id],
          );
        } else {
          [lookup] = await deps.db.query<CallLookupRow>(
            `select c.telephony_account_id, ta.amount_currency
               from public.calls c
               join public.telephony_accounts ta on ta.id = c.telephony_account_id
              where c.provider_call_uuid = $1 or c.metrics->>'dial_b_leg_uuid' = $1 or c.metrics->>'b_leg_uuid' = $1
              limit 1`,
            [callUuid],
          );
        }
        if (!lookup || !lookup.amount_currency) continue;
        const rec = await deps.telephony.record(lookup.telephony_account_id, callUuid);
        if (!rec) continue;
        const ev = plivoCost(rec, lookup.amount_currency, card!, {
          tenantId: row.tenant_id,
          callId: row.call_id,
          campaignId: row.campaign_id,
          agentId: row.agent_id,
          purpose: row.purpose,
          key: row.idempotency_key,
          at: row.occurred_at,
        });
        if (ev.source !== 'estimated') {
          updates.push(CostEvent.parse(ev));
        }
      } catch (e) {
        log.warn({ key: row.idempotency_key, err: String(e) }, 'plivo reconcile lookup failed');
      }
    }
  }

  let replaced = 0;
  if (updates.length > 0) {
    const [res] = await deps.db.query<{ n: number }>(
      `select app.record_costs($1::jsonb) as n`,
      [JSON.stringify(updates)],
    );
    replaced = res?.n ?? 0;
  }

  const [openRow] = await deps.db.query<{ n: number }>(
    `select count(*)::int as n
       ${RECONCILABLE_FROM_WHERE}`,
    [now, MAX_AGE_DAYS],
  );
  const stillOpen = openRow?.n ?? 0;

  const billIds = await deps.db.query<{ id: string }>(`select id from public.provider_bills order by period_end, id`);
  for (const b of billIds) {
    await evaluateBill(deps.db, b.id);
  }

  return { replaced, stillOpen, bills: billIds.length };
}

/**
 * Job `costs.monthly`: records one `number_rental` cost row per number that belonged to us
 * on at least one day of `month` (`YYYY-MM` or `YYYY-MM-01`). Idempotent via `plivo:rental:<id>:<yyyy-mm>`.
 */
export async function chargeMonthly(deps: Deps, month: string): Promise<number> {
  const m = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?$/.exec(month);
  if (!m) {
    throw new AppError('validation_failed', 'month must be a valid YYYY-MM or YYYY-MM-01 date');
  }
  const ym = `${m[1]}-${m[2]}`;
  const monthStart = `${ym}-01`;

  const numbers = await deps.db.query<{ id: string; tenant_id: string | null; series: string }>(
    `select pn.id, pn.tenant_id, pn.series
       from public.phone_numbers pn
      where (pn.created_at at time zone 'Asia/Kolkata')::date < ($1::date + interval '1 month')::date
        and (
          pn.status <> 'released'
          or coalesce(
            (select max(a.created_at)
               from public.audit_log a
              where a.target = 'phone_numbers:' || pn.id
                and a.detail->'new'->>'status' = 'released'),
            '-infinity'::timestamptz
          ) >= ($1::date::timestamp at time zone 'Asia/Kolkata')
        )
      order by pn.id`,
    [monthStart],
  );
  if (numbers.length === 0) return 0;

  const card = new RateCard(deps.db, deps.now);
  await card.load();
  const at = new Date(`${monthStart}T00:00:00+05:30`);

  const events = numbers.map((n) =>
    CostEvent.parse(
      costEvent(
        { purpose: 'number_rental', tenantId: n.tenant_id },
        {
          key: `plivo:rental:${n.id}:${ym}`,
          provider: 'plivo',
          service: 'number',
          model: n.series,
          quantity: 1,
          at,
          card,
          rate: { provider: 'plivo', service: 'number', item: n.series, unit: 'month' },
        },
      ),
    ),
  );

  const [res] = await deps.db.query<{ n: number }>(
    `select app.record_costs($1::jsonb) as n`,
    [JSON.stringify(events)],
  );
  return res?.n ?? 0;
}
