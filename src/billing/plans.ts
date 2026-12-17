import type { z } from 'zod';
import type { PlanAssign, PlanAssigned, PlanList } from '../contracts/billing.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { ISO, assertLines, audit } from '../api/routes/owner-tenants.ts';

/** Every plan, with its clients and what a connected minute cost us for them in the last 30 days (provider cost plus their share of hosting, over their minutes). */
export async function listPlans(deps: Deps): Promise<z.infer<typeof PlanList>> {
  const items = await deps.db.query(
    `with m as (select * from app.pnl(($1::timestamptz at time zone 'Asia/Kolkata')::date - 30, ($1::timestamptz at time zone 'Asia/Kolkata')::date + 1))
     select p.id, p.key, p.name, p.monthly_price_paise, p.monthly_credits, p.rollover_credits_cap, p.pulse_seconds, p.credits_per_pulse, p.credits_per_ocr_page, p.credits_per_whatsapp,
            p.credits_per_sms, p.credits_per_chat_reply, p.limits, p.target_margin_pct, p.internal_note, p.active, ${ISO('p.updated_at')} as updated_at,
            (select count(*)::int from subscriptions s where s.plan_id = p.id and s.status <> 'ended') as clients,
            (select case when sum(m.connected_sec) > 0 then round(sum(m.provider_paise + m.infra_paise) / (sum(m.connected_sec) / 60.0), 4)::float8 end
               from subscriptions s join m on m.tenant_id = s.tenant_id where s.plan_id = p.id) as cost_per_minute_paise
       from plans p order by p.monthly_price_paise, p.name`, [deps.now()]);
  return { items } as never;
}

/**
 * Gives a client a plan, now or from the next cycle. The same plan with the same exceptions is `unchanged` on any day: only a change
 * restarts the month (the SQL alone would restart it after the first day).
 */
export async function assignPlan(deps: Deps, tenantId: string, body: z.infer<typeof PlanAssign>, by: string): Promise<z.infer<typeof PlanAssigned>> {
  if (!(await deps.db.query('select 1 from tenants where id = $1', [tenantId])).length) throw new AppError('not_found', 'Not found');
  const overrides = JSON.stringify(body.overrides);
  const [cur] = await deps.db.query<{ plan_id: string; plan_name: string; status: string; overrides: unknown; same: boolean }>(
    'select plan_id, plan_name, status, overrides, overrides = $2::jsonb as same from subscriptions where tenant_id = $1', [tenantId, overrides]);
  if (body.when === 'now' && cur?.plan_id === body.plan_id && cur.status === 'active' && cur.same) return { result: 'unchanged' };

  const result = await deps.db.tx(async (tx) => {
    let r: string;
    try {
      r = (await tx.query<{ r: string }>(
        `select app.assign_plan($1, $2, $3::jsonb, $4, (select ($5::timestamptz at time zone timezone)::date from tenants where id = $1)) as r`, [tenantId, body.plan_id, overrides, body.when, deps.now()]))[0]!.r;
    } catch (e) {
      if ((e as { code?: string }).code === 'P0002') throw new AppError('validation_failed', 'That plan is not available');
      throw e;
    }
    if (r === 'unchanged') return r; // two clicks at once: the other one did it
    const [l] = await tx.query<{ max_concurrent_calls: number; inbound_reserved_lines: number }>('select max_concurrent_calls, inbound_reserved_lines from tenant_limits where tenant_id = $1', [tenantId]);
    if (r === 'started') assertLines(l!); // nothing is kept if the plan leaves no line for people who call in
    await audit(tx, by, tenantId, 'plan.assign', `subscriptions:${tenantId}`, cur ? { plan_id: cur.plan_id, plan_name: cur.plan_name, status: cur.status, overrides: cur.overrides } : null,
      { plan_id: body.plan_id, overrides: body.overrides, when: body.when, result: r });
    return r;
  });
  return { result: result as 'started' | 'scheduled' | 'unchanged' };
}
