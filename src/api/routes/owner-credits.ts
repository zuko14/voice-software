import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { creditHistory, decideRequest, encodeCursor, grantCredits, readCursor } from '../../billing/credits.ts';
import { CreditGrant, CreditHistory, CreditHistoryQuery, GrantResult, OwnerRequestPage, RequestDecision, RevenuePage, RevenuePatch, RevenuePatched, RevenueQuery } from '../../contracts/billing.ts';
import { PageQuery } from '../../contracts/common.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';
import { ISO, audit } from './owner-tenants.ts';

// Money screens: only `owner`; support gets 404 as if they did not exist (hideFromSupport). Same pattern as owner-plans.ts.

const tenantId = z.object({ id: z.uuid() });
const CANCEL_NOTE = 'Credits already given stay with the client. Use an adjustment to take some back.';

type Pack = { credits: number; price_paise: number };
/** What to charge for `credits`: the biggest pack that is not larger (or the smallest pack), at its price per credit, in whole paise. */
const suggestPrice = (credits: number | null, packs: Pack[]): number | null => {
  if (credits === null || !packs.length) return null;
  const sorted = [...packs].sort((a, b) => a.credits - b.credits);
  const p = sorted.filter((x) => x.credits <= credits).at(-1) ?? sorted[0]!;
  return Math.round((credits * p.price_paise) / p.credits);
};

async function requestPage(deps: Deps, q: z.infer<typeof PageQuery>): Promise<z.infer<typeof OwnerRequestPage>> {
  const offset = q.cursor ? readCursor(q.cursor) : 0;
  const [settings] = await deps.db.query<{ credit_packs: Pack[] }>('select credit_packs from platform_settings');
  // Open requests first, oldest on top: the owner answers the one who has waited longest. Then the answered ones, newest first.
  // shortcut: offset paging, the list is short and the owner reads the first page; upgrade to a keyset when answered requests pass a few thousand.
  const rows = await deps.db.query<Record<string, any>>(
    `select r.id, r.credits, r.note, r.resume_campaigns, r.status, r.granted_credits, r.reply, coalesce(p.full_name, '') as requested_by_name,
            ${ISO('r.created_at')} as created_at, ${ISO('r.decided_at')} as decided_at,
            r.tenant_id, t.name as tenant_name, coalesce(s.plan_name, '') as plan_name, coalesce(s.monthly_left + s.extra_left, 0) as credits_left,
            (select coalesce(-sum(l.credits), 0)::int from credit_ledger l where l.tenant_id = r.tenant_id and l.credits < 0 and l.kind in ('call','ocr','whatsapp','sms','chat')
               and l.created_at > $1::timestamptz - interval '30 days'
               and not exists (select 1 from credit_ledger x where x.tenant_id = l.tenant_id and x.kind = 'refund' and x.ref = 'refund:' || l.kind || ':' || l.ref)) as used_30d,
            p.phone_e164 as contact_phone,
            (select count(*)::int from campaigns k where k.tenant_id = r.tenant_id and k.status = 'paused' and k.pause_reason = 'credits') as paused_campaigns
       from credit_requests r join tenants t on t.id = r.tenant_id left join subscriptions s on s.tenant_id = r.tenant_id left join user_profiles p on p.user_id = r.requested_by
      order by (r.status <> 'open'), case when r.status = 'open' then r.created_at end, coalesce(r.decided_at, r.created_at) desc, r.id
      limit ${q.limit + 1} offset ${offset}`, [deps.now()]);
  const items = rows.slice(0, q.limit).map((r) => ({ ...r, suggested_price_paise: r.status === 'open' ? suggestPrice(r.credits, settings!.credit_packs) : null }));
  return { items, next_cursor: rows.length > q.limit ? encodeCursor([offset + q.limit]) : null } as never;
}

async function revenuePage(deps: Deps, q: z.infer<typeof RevenueQuery>): Promise<z.infer<typeof RevenuePage>> {
  const args: unknown[] = [];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where = ['true'];
  if (q.tenant_id) where.push(`r.tenant_id = ${arg(q.tenant_id)}`);
  if (q.unpaid) where.push('r.paid_at is null and r.canceled_at is null');
  if (q.cursor) where.push(`r.id < ${arg(readCursor(q.cursor))}`);
  const rows = await deps.db.query<{ id: number }>(
    `select r.id, r.tenant_id, t.name as tenant_name, r.kind, r.amount_paise, r.gst_paise, r.on_date::text as on_date, r.invoice_no, r.payment_ref,
            ${ISO('r.paid_at')} as paid_at, ${ISO('r.canceled_at')} as canceled_at, r.note
       from revenue_ledger r join tenants t on t.id = r.tenant_id where ${where.join(' and ')} order by r.id desc limit ${q.limit + 1}`, args);
  const items = rows.slice(0, q.limit);
  return { items, next_cursor: rows.length > q.limit ? encodeCursor([items.at(-1)!.id]) : null } as never;
}

export function ownerCreditRoutes(app: FastifyInstance): void {
  const owner = { auth: 'owner' as const, hideFromSupport: true, slow: true };

  route(app, { method: 'POST', url: '/api/v1/owner/tenants/:id/credits', ...owner, params: tenantId, body: CreditGrant, reply: GrantResult, idempotent: true,
    handler: (c) => grantCredits(c.deps, c.params.id, c.body, c.userId) });

  // Support reads a client's credits to help it, but the customer's name stays with the client.
  route(app, { method: 'GET', url: '/api/v1/owner/tenants/:id/credits', auth: 'platform', slow: true, params: tenantId, query: CreditHistoryQuery, reply: CreditHistory,
    handler: (c) => creditHistory(c.deps.db, c.params.id, c.query, { names: false }) });

  route(app, { method: 'GET', url: '/api/v1/owner/credit-requests', ...owner, query: PageQuery, reply: OwnerRequestPage, handler: (c) => requestPage(c.deps, c.query) });

  route(app, { method: 'POST', url: '/api/v1/owner/credit-requests/:id/decision', ...owner, params: tenantId, body: RequestDecision, reply: GrantResult, idempotent: true,
    handler: (c) => decideRequest(c.deps, c.params.id, c.body, c.userId) });

  route(app, { method: 'GET', url: '/api/v1/owner/revenue', ...owner, query: RevenueQuery, reply: RevenuePage, handler: (c) => revenuePage(c.deps, c.query) });

  // Amounts never change here (the table refuses it too). paid and canceled only go one way, and the first time stays.
  route(app, { method: 'PATCH', url: '/api/v1/owner/revenue/:id', ...owner, params: z.object({ id: z.coerce.number().int().positive() }), body: RevenuePatch, reply: RevenuePatched, handler: async (c) => {
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<{ tenant_id: string; invoice_no: string | null; payment_ref: string | null; note: string; paid: boolean; canceled: boolean }>(
        'select tenant_id, invoice_no, payment_ref, note, paid_at is not null as paid, canceled_at is not null as canceled from revenue_ledger where id = $1 for update', [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      const b = c.body;
      await tx.query(
        `update revenue_ledger set invoice_no = coalesce($2, invoice_no), payment_ref = coalesce($3, payment_ref), note = coalesce($4, note),
                paid_at = case when $5::boolean then coalesce(paid_at, $7::timestamptz) else paid_at end,
                canceled_at = case when $6::boolean then coalesce(canceled_at, $7::timestamptz) else canceled_at end where id = $1`,
        [c.params.id, b.invoice_no ?? null, b.payment_ref ?? null, b.note ?? null, b.paid === true, b.canceled === true, c.deps.now()]);
      await audit(tx, c.userId, old.tenant_id, 'revenue.update', `revenue_ledger:${c.params.id}`, old, { ...b });
    });
    return { ok: true as const, note: c.body.canceled ? CANCEL_NOTE : '' };
  } });
}
