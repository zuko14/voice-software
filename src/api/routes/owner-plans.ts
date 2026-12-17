import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assignPlan, listPlans } from '../../billing/plans.ts';
import { PlanAssign, PlanAssigned, PlanList, PlanSave, PlatformSettings, SubscriptionPatch } from '../../contracts/billing.ts';
import { Created, Ok } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';
import { audit, isUnique, pick, setList } from './owner-tenants.ts';

// Money screens: only `owner`; support gets 404 as if they did not exist (hideFromSupport). Same pattern as owner-ops.ts.

const id = z.object({ id: z.uuid() });
const PLAN_KEYS = ['key', 'name', 'monthly_price_paise', 'monthly_credits', 'rollover_credits_cap', 'pulse_seconds', 'credits_per_pulse', 'credits_per_ocr_page', 'credits_per_whatsapp',
  'credits_per_sms', 'credits_per_chat_reply', 'limits', 'target_margin_pct', 'internal_note', 'active'] as const;
const SETTING_KEYS = ['contact_whatsapp', 'contact_phone', 'contact_email', 'payment_note', 'low_credit_pct', 'credit_packs'] as const;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const changed = (old: Record<string, unknown>, next: Record<string, unknown>, keys: readonly string[]) => keys.filter((k) => !same(old[k], next[k]));
const cols = (keys: readonly string[], from = 1) => keys.map((k, i) => `${k} = $${i + from}${k === 'limits' || k === 'credit_packs' ? '::jsonb' : ''}`).join(', ');
const vals = (b: Record<string, unknown>, keys: readonly string[]) => keys.map((k) => (k === 'limits' || k === 'credit_packs' ? JSON.stringify(b[k]) : b[k]));

export function ownerPlanRoutes(app: FastifyInstance): void {
  const owner = { auth: 'owner' as const, hideFromSupport: true, slow: true };

  route(app, { method: 'GET', url: '/api/v1/owner/plans', ...owner, reply: PlanList, handler: (c) => listPlans(c.deps) });

  route(app, { method: 'POST', url: '/api/v1/owner/plans', ...owner, body: PlanSave, reply: Created, idempotent: true, handler: async (c) => {
    return c.deps.db.tx(async (tx) => {
      let p: { id: string } | undefined;
      try {
        [p] = await tx.query<{ id: string }>(`insert into plans(${PLAN_KEYS.join(', ')}) values(${PLAN_KEYS.map((k, i) => `$${i + 1}${k === 'limits' ? '::jsonb' : ''}`).join(', ')}) returning id`, vals(c.body, PLAN_KEYS));
      } catch (e) {
        if (isUnique(e)) throw new AppError('conflict', 'A plan with that key already exists');
        throw e;
      }
      await audit(tx, c.userId, null, 'plan.create', `plans:${p!.id}`, null, c.body); // no client's log: it holds our margin
      return { id: p!.id };
    });
  } });

  // Existing clients hold a copy (subscriptions), so nothing here reaches them.
  route(app, { method: 'PATCH', url: '/api/v1/owner/plans/:id', ...owner, params: id, body: PlanSave, reply: Ok, handler: async (c) => {
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown>>(`select ${PLAN_KEYS.join(', ')} from plans where id = $1 for update`, [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      try {
        await tx.query(`update plans set ${cols(PLAN_KEYS, 2)} where id = $1`, [c.params.id, ...vals(c.body, PLAN_KEYS)]);
      } catch (e) {
        if (isUnique(e)) throw new AppError('conflict', 'A plan with that key already exists');
        throw e;
      }
      const keys = changed(old, c.body, PLAN_KEYS);
      if (keys.length) await audit(tx, c.userId, null, 'plan.update', `plans:${c.params.id}`, pick(old, keys), pick(c.body, keys));
    });
    return { ok: true as const };
  } });

  route(app, { method: 'POST', url: '/api/v1/owner/tenants/:id/plan', ...owner, params: id, body: PlanAssign, reply: PlanAssigned, idempotent: true, handler: (c) => assignPlan(c.deps, c.params.id, c.body, c.userId) });

  route(app, { method: 'PATCH', url: '/api/v1/owner/tenants/:id/subscription', ...owner, params: id, body: SubscriptionPatch, reply: Ok, handler: async (c) => {
    const set = setList(c.body, ['auto_renew', 'inbound_zero_mode', 'inbound_grace_credits', 'resume_after_credits'], 2);
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown>>('select auto_renew, inbound_zero_mode, inbound_grace_credits, resume_after_credits from subscriptions where tenant_id = $1 for update', [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      if (!set.keys.length) return;
      await tx.query(`update subscriptions set ${set.sql} where tenant_id = $1`, [c.params.id, ...set.args]);
      await audit(tx, c.userId, c.params.id, 'subscription.update', `subscriptions:${c.params.id}`, pick(old, set.keys), pick(c.body, set.keys));
    });
    return { ok: true as const };
  } });

  const SETTINGS = `select ${SETTING_KEYS.join(', ')} from platform_settings`;
  route(app, { method: 'GET', url: '/api/v1/owner/settings', ...owner, reply: PlatformSettings, handler: async (c) => (await c.deps.db.query(SETTINGS))[0] as never });

  route(app, { method: 'PATCH', url: '/api/v1/owner/settings', ...owner, body: PlatformSettings, reply: Ok, handler: async (c) => {
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown>>(`${SETTINGS} for update`);
      await tx.query(`update platform_settings set ${cols(SETTING_KEYS)}, updated_at = $${SETTING_KEYS.length + 1}`, [...vals(c.body, SETTING_KEYS), c.deps.now()]);
      const keys = changed(old!, c.body, SETTING_KEYS);
      if (keys.length) await audit(tx, c.userId, null, 'settings.update', 'platform_settings:1', pick(old, keys), pick(c.body, keys));
    });
    return { ok: true as const };
  } });
}
