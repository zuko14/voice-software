import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LimitsPatch } from '../../contracts/billing.ts';
import { MemberInvite, MemberPatch, TenantCreate, TenantCreated, TenantDetail, TenantPage, TenantPatch } from '../../contracts/api.ts';
import { Created, Ok, PageQuery } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { inviteMember } from '../auth.ts';
import { route } from '../route.ts';
import { changeMember, listMembers } from './members.ts';

// All of these use deps.db with ids written out: the owner reads and writes across clients, and auth.users sits behind the API (04 §1).
// `slow` keeps the route's own transaction from being held while these run theirs.

export const ISO = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const isUnique = (e: unknown) => (e as { code?: string }).code === '23505';
const params = z.object({ id: z.uuid() });

export const audit = (db: Db, by: string, tenantId: string | null, action: string, target: string, old: unknown, next: unknown, extra: object = {}) =>
  db.query(`insert into audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail) values($1, $2, 'platform_admin', $3, $4, $5::jsonb)`,
    [tenantId, by, action, target, JSON.stringify({ old, new: next, ...extra })]);

// A client keeps some lines free for people who call in; if that is all of them, campaigns could never dial.
export function assertLines(l: { max_concurrent_calls: number; inbound_reserved_lines: number }): void {
  if (l.inbound_reserved_lines > 0 && l.inbound_reserved_lines >= l.max_concurrent_calls) {
    throw new AppError('validation_failed', 'Lines kept free for callers must be fewer than the lines allowed', { max_concurrent_calls: l.max_concurrent_calls, inbound_reserved_lines: l.inbound_reserved_lines });
  }
}

/** One client, from an invitation to a plan, or nothing at all. The person is invited first, so a failed invitation leaves no client behind. */
export async function createTenant(deps: Deps, body: z.infer<typeof TenantCreate>, by: string): Promise<z.infer<typeof TenantCreated>> {
  try { new Intl.DateTimeFormat('en', { timeZone: body.timezone }); } catch { throw new AppError('validation_failed', 'That time zone is not known'); }
  const email = body.admin.email.trim().toLowerCase();
  if ((await deps.db.query('select 1 from tenants where slug = $1', [body.slug])).length) throw new AppError('conflict', 'That web address is already used by another client');
  const [known] = await deps.db.query<{ id: string }>('select id from auth.users where lower(email) = $1', [email]);
  // shortcut: if the database step below fails, the invited account stays unused; a retry finds it by email and does not invite again.
  const adminId = known?.id ?? (await deps.auth.invite(email, body.admin.full_name)).userId;

  const tenantId = await deps.db.tx(async (tx) => {
    let id: string;
    try {
      const [row] = await tx.query<{ id: string }>(
        'insert into tenants(name, slug, industry, timezone, default_language, created_by) values($1, $2, $3, $4, $5, $6) returning id',
        [body.name, body.slug, body.industry, body.timezone, body.default_language, by]);
      id = row!.id;
    } catch (e) {
      if (isUnique(e)) throw new AppError('conflict', 'That web address is already used by another client'); // two clicks at once
      throw e;
    }
    await tx.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, 'admin')`, [id, adminId]);
    await tx.query('insert into user_profiles(user_id, full_name, phone_e164) values($1, $2, $3) on conflict do nothing', [adminId, body.admin.full_name, body.admin.phone_e164 ?? null]);
    if (body.plan_id) {
      try { await tx.query('select app.assign_plan($1, $2, $3::jsonb, $4)', [id, body.plan_id, JSON.stringify(body.plan_overrides), 'now']); } catch (e) {
        if ((e as { code?: string }).code === 'P0002') throw new AppError('validation_failed', 'That plan is not available');
        throw e;
      }
    }
    const [l] = await tx.query<{ max_concurrent_calls: number; inbound_reserved_lines: number }>('select max_concurrent_calls, inbound_reserved_lines from tenant_limits where tenant_id = $1', [id]);
    assertLines(l!);
    // shortcut: template_key is only recorded; starting templates arrive with the agent builder (P1), and the audit row keeps what was asked for.
    await audit(tx, by, id, 'tenant.create', `tenants:${id}`, null, { name: body.name, slug: body.slug, industry: body.industry, plan_id: body.plan_id, plan_overrides: body.plan_overrides, template_key: body.template_key });
    return id;
  });
  return { tenant_id: tenantId, admin_user_id: adminId, invite_sent: !known };
}

const GO_LIVE = {
  kyc: 'Check the papers, then mark the identity as verified',
  dlt_entity: 'Save the client\'s DLT entity id',
  number: 'Give the client an active number of the right series',
  a2p_declared: 'File the automated-calling declaration for that number and save its date',
  credits: 'Start a plan or add credits',
  live_agent: 'Publish the client\'s first agent',
  test_call: 'Make one test call and let it finish',
} as const;

/** The checklist of 02 §4.2, read from the database each time. */
export async function goLive(db: Db, tenantId: string): Promise<z.infer<typeof TenantDetail>['go_live']> {
  const goodNumber = `select 1 from phone_numbers n join compliance_rules r on r.purpose = n.purpose where n.tenant_id = $1 and n.status = 'active' and n.series = any(r.allowed_series)`;
  const [r] = await db.query<Record<keyof typeof GO_LIVE, boolean>>(
    `select coalesce((select kyc_status = 'verified' from tenants where id = $1), false) as kyc,
            coalesce((select coalesce(dlt_entity_id, '') <> '' from tenants where id = $1), false) as dlt_entity,
            exists (${goodNumber}) as number,
            exists (${goodNumber} and n.a2p_declared_at is not null) as a2p_declared,
            coalesce((select monthly_left + extra_left > 0 from subscriptions where tenant_id = $1), false) as credits,
            exists (select 1 from agents where tenant_id = $1 and live_version_id is not null) as live_agent,
            exists (select 1 from calls where tenant_id = $1 and status = 'completed') as test_call`, [tenantId]); // shortcut: any completed call counts until browser test calls are stored (P2-09)
  return (Object.keys(GO_LIVE) as Array<keyof typeof GO_LIVE>).map((key) => ({ key, done: r![key], hint: GO_LIVE[key] }));
}

// ---------- reading ----------
const encode = (a: unknown) => Buffer.from(JSON.stringify(a)).toString('base64url');
function decode(cursor: string): [string, string] {
  try { return z.tuple([z.iso.datetime(), z.uuid()]).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString())); } catch { throw new AppError('validation_failed', 'That page cursor is not valid'); }
}

async function tenantRows(db: Db, o: { where: string; args: unknown[]; limit: number; money: boolean }): Promise<Array<z.infer<typeof TenantPage>['items'][number] & { sort_at: string }>> {
  const rows = await db.query<Record<string, unknown> & { id: string; sort_at: string }>(
    `select t.id, t.name, t.slug, t.industry, t.status, t.kyc_status, s.plan_name,
            coalesce(s.monthly_left + s.extra_left, 0)::int as credits_left, coalesce(s.credit_alert, 'none') as credit_alert,
            exists (select 1 from credit_requests r where r.tenant_id = t.id and r.status = 'open') as open_request,
            (select count(*)::int from calls c where c.tenant_id = t.id and c.status in ('dialing','ringing','in_progress','transferring')) as active_calls,
            round(coalesce((select sum(duration_sec) from calls c where c.tenant_id = t.id and c.ended_at > now() - interval '30 days'), 0) / 60.0, 1) as minutes_30d,
            ${ISO('t.created_at')} as created_at, ${ISO('t.created_at')} as sort_at
       from tenants t left join subscriptions s on s.tenant_id = t.id
      where ${o.where} order by t.created_at desc, t.id desc limit ${o.limit}`, o.args);
  const money = new Map<string, { revenue_paise: number; cost_paise: number; margin_pct: number | null }>();
  if (o.money && rows.length) {
    const pnl = await db.query<{ tenant_id: string | null; subscription_paise: number; topup_paise: number; provider_paise: number; infra_paise: number }>(
      `select * from app.pnl((now() at time zone 'Asia/Kolkata')::date - 30, (now() at time zone 'Asia/Kolkata')::date + 1)`);
    for (const p of pnl) {
      if (!p.tenant_id) continue;
      const revenue_paise = p.subscription_paise + p.topup_paise;
      const cost_paise = Math.round((p.provider_paise + p.infra_paise) * 1e4) / 1e4;
      money.set(p.tenant_id, { revenue_paise, cost_paise, margin_pct: revenue_paise > 0 ? Math.round(((revenue_paise - cost_paise) / revenue_paise) * 1000) / 10 : null });
    }
  }
  return rows.map((r) => ({ ...r, money_30d: o.money ? (money.get(r.id) ?? { revenue_paise: 0, cost_paise: 0, margin_pct: null }) : null }) as never);
}

export const isOwner = async (deps: Deps, userId: string) => (await deps.db.query<{ role: string }>('select role from platform_admins where user_id = $1', [userId]))[0]?.role === 'owner';

async function detail(deps: Deps, id: string, money: boolean): Promise<z.infer<typeof TenantDetail>> {
  const [tenant] = await tenantRows(deps.db, { where: 't.id = $1', args: [id], limit: 1, money });
  if (!tenant) throw new AppError('not_found', 'Not found');
  const [limits] = await deps.db.query('select max_concurrent_calls, inbound_reserved_lines, max_daily_calls, max_agents, max_users, max_leads, max_call_seconds, languages, features, recording_retention_days from tenant_limits where tenant_id = $1', [id]);
  const [subscription] = await deps.db.query(
    `select plan_id, plan_name, status, overrides, monthly_price_paise, monthly_credits, rollover_credits_cap, pulse_seconds, credits_per_pulse, credits_per_ocr_page, credits_per_whatsapp,
            credits_per_sms, credits_per_chat_reply, cycle_start::text as cycle_start, cycle_end::text as cycle_end, next_plan_id, monthly_left, extra_left, reserved,
            auto_renew, inbound_zero_mode, inbound_grace_credits, resume_after_credits
       from subscriptions where tenant_id = $1`, [id]);
  const numbers = await deps.db.query(
    `select id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at::text as a2p_declared_at, carrier_dnd_scrub, status, inbound_agent_id, transfer_to_e164
       from phone_numbers where tenant_id = $1 order by created_at`, [id]);
  const { sort_at: _, ...row } = tenant;
  return { tenant: row, limits, subscription: subscription ?? null, numbers, users: await listMembers(deps.db, id), go_live: await goLive(deps.db, id) } as never;
}

// ---------- changing ----------
// Builds "col = $n" for the columns of `allowed` that the body sets; arrays need their type said.
export function setList(body: Record<string, unknown>, allowed: string[], first: number): { sql: string; args: unknown[]; keys: string[] } {
  const keys = allowed.filter((k) => body[k] !== undefined);
  return { keys, args: keys.map((k) => body[k]), sql: keys.map((k, i) => `${k} = $${first + i}${Array.isArray(body[k]) ? '::text[]' : ''}`).join(', ') };
}
export const pick = (row: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row?.[k]]));

export function ownerTenantRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/owner/tenants', auth: 'platform', query: PageQuery, reply: TenantPage, slow: true, handler: async (c) => {
    const cur = c.query.cursor ? decode(c.query.cursor) : null;
    const rows = await tenantRows(c.deps.db, { where: cur ? '(t.created_at, t.id) < ($1::timestamptz, $2::uuid)' : 'true', args: cur ?? [], limit: c.query.limit + 1, money: await isOwner(c.deps, c.userId) });
    const items = rows.slice(0, c.query.limit);
    return { items: items.map(({ sort_at: _, ...r }) => r), next_cursor: rows.length > items.length ? encode([items.at(-1)!.sort_at, items.at(-1)!.id]) : null };
  } });

  route(app, { method: 'POST', url: '/api/v1/owner/tenants', auth: 'owner', body: TenantCreate, reply: TenantCreated, idempotent: true, slow: true, handler: (c) => createTenant(c.deps, c.body, c.userId) });

  route(app, { method: 'GET', url: '/api/v1/owner/tenants/:id', auth: 'platform', params, reply: TenantDetail, slow: true, handler: async (c) => detail(c.deps, c.params.id, await isOwner(c.deps, c.userId)) });

  route(app, { method: 'PATCH', url: '/api/v1/owner/tenants/:id', auth: 'owner', params, body: TenantPatch, reply: Ok, slow: true, handler: async (c) => {
    const { reason, ...fields } = c.body;
    const set = setList(fields, ['name', 'status', 'industry', 'dlt_entity_id', 'kyc_status'], 2);
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown>>('select name, status, industry, dlt_entity_id, kyc_status from tenants where id = $1 for update', [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      if (!set.keys.length) return;
      await tx.query(`update tenants set ${set.sql} where id = $1`, [c.params.id, ...set.args]);
      // Live calls finish by themselves; the dialer already refuses a suspended client, this just makes campaigns say so.
      if ((fields.status === 'suspended' || fields.status === 'closed') && old.status !== fields.status) {
        await tx.query(`update campaigns set status = 'paused', pause_reason = 'compliance' where tenant_id = $1 and status = 'running'`, [c.params.id]);
      }
      await audit(tx, c.userId, c.params.id, 'tenant.update', `tenants:${c.params.id}`, pick(old, set.keys), pick(fields, set.keys), { reason });
    });
    return { ok: true as const };
  } });

  route(app, { method: 'PATCH', url: '/api/v1/owner/tenants/:id/limits', auth: 'owner', params, body: LimitsPatch, reply: Ok, slow: true, handler: async (c) => {
    const set = setList(c.body, ['max_concurrent_calls', 'inbound_reserved_lines', 'max_daily_calls', 'max_agents', 'max_users', 'max_leads', 'max_call_seconds', 'languages', 'features', 'recording_retention_days'], 2);
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown> & { max_concurrent_calls: number; inbound_reserved_lines: number }>('select * from tenant_limits where tenant_id = $1 for update', [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      if (!set.keys.length) return;
      assertLines({ ...old, ...c.body } as { max_concurrent_calls: number; inbound_reserved_lines: number }); // calls already running are never cut: nothing here touches them
      await tx.query(`update tenant_limits set ${set.sql} where tenant_id = $1`, [c.params.id, ...set.args]);
      await audit(tx, c.userId, c.params.id, 'limits.update', `tenant_limits:${c.params.id}`, pick(old, set.keys), pick(c.body, set.keys));
    });
    return { ok: true as const };
  } });

  route(app, { method: 'POST', url: '/api/v1/owner/tenants/:id/admins', auth: 'owner', params, body: MemberInvite, reply: Created, slow: true, handler: async (c) => {
    if (!(await c.deps.db.query('select 1 from tenants where id = $1', [c.params.id])).length) throw new AppError('not_found', 'Not found');
    const id = await inviteMember(c.deps, c.params.id, c.body, c.userId);
    await audit(c.deps.db, c.userId, c.params.id, 'member.invite', `memberships:${id}`, null, { role: c.body.role });
    return { id };
  } });

  route(app, { method: 'PATCH', url: '/api/v1/owner/tenants/:id/members/:user_id', auth: 'owner', params: z.object({ id: z.uuid(), user_id: z.uuid() }), body: MemberPatch, reply: Ok, slow: true, handler: async (c) => {
    const read = async () => (await c.deps.db.query<Record<string, unknown>>('select role, disabled_at is not null as disabled, available_for_transfer from memberships where tenant_id = $1 and user_id = $2', [c.params.id, c.params.user_id]))[0];
    const old = await read();
    if (!old) throw new AppError('not_found', 'Not found');
    await changeMember(c.deps, c.params.id, c.params.user_id, c.body);
    await audit(c.deps.db, c.userId, c.params.id, 'member.update', `memberships:${c.params.user_id}`, old, await read());
    return { ok: true as const };
  } });
}
