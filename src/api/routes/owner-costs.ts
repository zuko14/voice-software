import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { findLeaks } from '../../billing/leaks.ts';
import { callCostDetail, pnl, round4 } from '../../billing/pnl.ts';
import { evaluateBill, toBillRow, type BillDbRow } from '../../billing/reconcile.ts';
import {
  BillList,
  BillRow,
  BillSave,
  CallCost,
  CostQuery,
  FxSave,
  InfraList,
  InfraSave,
  LeakList,
  Pnl,
  RateList,
  RateSave,
} from '../../contracts/billing.ts';
import { Created, Ok } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';
import { audit, isUnique } from './owner-tenants.ts';

const CSV_BATCH_SIZE = 2000;

function csvCell(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

type CostCsvRow = {
  id: number;
  occurred_ist: string;
  idempotency_key: string;
  tenant_name: string | null;
  provider: string;
  service: string;
  purpose: string;
  model: string;
  quantity: number;
  tokens_in: number;
  tokens_cached: number;
  tokens_out: number;
  usd_micros: number | null;
  usd_inr_rate: number | null;
  cost_paise: number;
  source: string;
  raw_amount: string | null;
};

function costsCsvStream(db: Db, q: z.infer<typeof CostQuery>): Readable {
  if (q.from > q.to) throw new AppError('validation_failed', 'from must be on or before to');

  async function* rows() {
    yield Buffer.from('\uFEFF', 'utf8');
    yield 'Occurred At (IST),Key,Tenant,Provider,Service,Purpose,Model,Quantity,Tokens In,Tokens Cached,Tokens Out,USD,USD-INR Rate,Rupees,Paise,Source,Raw Amount\r\n';
    let lastId = 0;
    while (true) {
      const args: unknown[] = [q.from, q.to, lastId];
      const tf = q.tenant_id ? (args.push(q.tenant_id), `and e.tenant_id = $${args.length}`) : '';
      const batch = await db.query<CostCsvRow>(
        `select e.id,
                to_char(e.occurred_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') as occurred_ist,
                e.idempotency_key,
                t.name as tenant_name,
                e.provider, e.service, e.purpose, e.model,
                e.quantity::float8 as quantity,
                e.tokens_in, e.tokens_cached, e.tokens_out,
                e.usd_micros,
                e.usd_inr_rate::float8 as usd_inr_rate,
                e.cost_paise::float8 as cost_paise,
                e.source,
                e.raw_amount
           from public.provider_cost_events e
           left join public.tenants t on t.id = e.tenant_id
          where e.occurred_at >= ($1::date::timestamp at time zone 'Asia/Kolkata')
            and e.occurred_at < (($2::date + 1)::timestamp at time zone 'Asia/Kolkata')
            and e.id > $3
            ${tf}
          order by e.id asc
          limit ${CSV_BATCH_SIZE}`,
        args,
      );
      if (batch.length === 0) break;
      const lines = batch.map((r) => {
        const usd = r.usd_micros !== null ? (r.usd_micros / 1_000_000).toFixed(6) : '';
        const rate = r.usd_inr_rate !== null ? String(r.usd_inr_rate) : '';
        const rupees = String(round4(r.cost_paise) / 100);
        return [
          csvCell(r.occurred_ist),
          csvCell(r.idempotency_key),
          csvCell(r.tenant_name ?? 'Our own tests'),
          csvCell(r.provider),
          csvCell(r.service),
          csvCell(r.purpose),
          csvCell(r.model),
          csvCell(r.quantity),
          csvCell(r.tokens_in),
          csvCell(r.tokens_cached),
          csvCell(r.tokens_out),
          csvCell(usd),
          csvCell(rate),
          csvCell(rupees),
          csvCell(round4(r.cost_paise)),
          csvCell(r.source),
          csvCell(r.raw_amount ?? ''),
        ].join(',');
      });
      yield lines.join('\r\n') + '\r\n';
      lastId = batch.at(-1)!.id;
      if (batch.length < CSV_BATCH_SIZE) break;
    }
  }
  return Readable.from(rows());
}

export function ownerCostRoutes(app: FastifyInstance): void {
  const owner = { auth: 'owner' as const, hideFromSupport: true, slow: true };

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/costs',
    ...owner,
    query: CostQuery,
    reply: Pnl,
    handler: (c) => pnl(c.deps.db, c.query),
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/costs.csv',
    ...owner,
    query: CostQuery,
    csv: 'costs',
    handler: async (c) => costsCsvStream(c.deps.db, c.query),
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/costs/leaks',
    ...owner,
    query: CostQuery,
    reply: LeakList,
    handler: async (c) => ({ items: await findLeaks(c.deps.db, c.query, c.deps.now()) }),
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/calls/:id/cost',
    ...owner,
    params: z.object({ id: z.uuid() }),
    reply: CallCost,
    handler: (c) => callCostDetail(c.deps.db, c.params.id),
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/rates',
    ...owner,
    reply: RateList,
    handler: async (c) => {
      const items = await c.deps.db.query<z.infer<typeof RateList>['items'][number]>(
        `select id, provider, service, item, unit, price_paise::float8 as price_paise, price_usd_micros,
                effective_from::text as effective_from, source_note
           from public.provider_rates
          order by provider, service, item, effective_from desc`,
      );
      const fx = await c.deps.db.query<z.infer<typeof RateList>['fx'][number]>(
        `select day::text as day, usd_inr::float8 as usd_inr, source from public.fx_rates order by day desc`,
      );
      return { items, fx };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/owner/rates',
    ...owner,
    body: RateSave,
    reply: Created,
    handler: async (c) =>
      c.deps.db.tx(async (tx) => {
        const b = c.body;
        let row: { id: string } | undefined;
        try {
          [row] = await tx.query<{ id: string }>(
            `insert into public.provider_rates(provider, service, item, unit, price_paise, price_usd_micros, effective_from, source_note)
             values($1, $2, $3, $4, $5, $6, $7::date, $8) returning id`,
            [b.provider, b.service, b.item, b.unit, b.price_paise, b.price_usd_micros, b.effective_from, b.source_note],
          );
        } catch (e) {
          if (isUnique(e)) throw new AppError('conflict', 'A rate for that provider, item, unit and date already exists');
          throw e;
        }
        await audit(tx, c.userId, null, 'rate.create', `provider_rates:${row!.id}`, null, b);
        return { id: row!.id };
      }),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/owner/fx',
    ...owner,
    body: FxSave,
    reply: Ok,
    handler: async (c) => {
      await c.deps.db.tx(async (tx) => {
        const b = c.body;
        const [old] = await tx.query<{ day: string; usd_inr: number; source: string }>(
          `select day::text as day, usd_inr::float8 as usd_inr, source from public.fx_rates where day = $1::date for update`,
          [b.day],
        );
        await tx.query(
          `insert into public.fx_rates(day, usd_inr, source) values($1::date, $2, $3)
           on conflict (day) do update set usd_inr = excluded.usd_inr, source = excluded.source`,
          [b.day, b.usd_inr, b.source],
        );
        await audit(tx, c.userId, null, 'fx.save', `fx_rates:${b.day}`, old ?? null, b);
      });
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/infra',
    ...owner,
    reply: InfraList,
    handler: async (c) => {
      const items = await c.deps.db.query<z.infer<typeof InfraList>['items'][number]>(
        `select id, month::text as month, vendor, label, amount_paise, invoice_ref
           from public.monthly_infra_costs
          order by month desc, vendor, label`,
      );
      return { items };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/owner/infra',
    ...owner,
    body: InfraSave,
    reply: Ok,
    handler: async (c) => {
      const b = c.body;
      if (!z.iso.date().safeParse(b.month).success) {
        throw new AppError('validation_failed', 'month must be a valid YYYY-MM-01 date');
      }
      await c.deps.db.tx(async (tx) => {
        const [old] = await tx.query<Record<string, unknown>>(
          `select id, month::text as month, vendor, label, amount_paise, invoice_ref
             from public.monthly_infra_costs
            where month = $1::date and vendor = $2 and label = $3
            for update`,
          [b.month, b.vendor, b.label],
        );
        const [saved] = await tx.query<{ id: string }>(
          `insert into public.monthly_infra_costs(month, vendor, label, amount_paise, invoice_ref, created_by)
           values($1::date, $2, $3, $4, $5, $6)
           on conflict (month, vendor, label)
           do update set amount_paise = excluded.amount_paise, invoice_ref = excluded.invoice_ref, created_by = excluded.created_by
           returning id`,
          [b.month, b.vendor, b.label, b.amount_paise, b.invoice_ref, c.userId],
        );
        await audit(tx, c.userId, null, 'infra.save', `monthly_infra_costs:${saved!.id}`, old ?? null, b);
      });
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/owner/bills',
    ...owner,
    reply: BillList,
    handler: async (c) => {
      const rows = await c.deps.db.query<BillDbRow>(
        `select id, provider, period_start::text as period_start, period_end::text as period_end,
                invoice_no, amount_paise, gst_paise, our_paise::float8 as our_paise, status, note
           from public.provider_bills
          order by period_end desc, created_at desc, id`,
      );
      return { items: rows.map(toBillRow) };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/owner/bills',
    ...owner,
    body: BillSave,
    reply: BillRow,
    handler: async (c) => {
      const b = c.body;
      if (b.period_start > b.period_end) {
        throw new AppError('validation_failed', 'period_start must be on or before period_end');
      }
      return c.deps.db.tx(async (tx) => {
        let inserted: { id: string } | undefined;
        try {
          [inserted] = await tx.query<{ id: string }>(
            `insert into public.provider_bills(provider, period_start, period_end, invoice_no, amount_paise, gst_paise, note, created_by)
             values($1, $2::date, $3::date, $4, $5, $6, $7, $8) returning id`,
            [b.provider, b.period_start, b.period_end, b.invoice_no, b.amount_paise, b.gst_paise, b.note, c.userId],
          );
        } catch (e) {
          if (isUnique(e)) throw new AppError('conflict', 'That invoice number already exists for this provider');
          throw e;
        }
        const evaluated = (await evaluateBill(tx, inserted!.id))!;
        await audit(tx, c.userId, null, 'bill.create', `provider_bills:${inserted!.id}`, null, evaluated);
        return evaluated;
      });
    },
  });
}
