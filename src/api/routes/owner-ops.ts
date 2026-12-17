import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AuditPage, ComplianceRulePatch, NumberCreate, NumberPatch, NumberRow, PlatformOverview, SupportSession, SupportSessionCreate, TelephonyAccountCreate, TelephonyAccountPatch, TelephonyAccountRow } from '../../contracts/api.ts';
import { Created, Ok, PageQuery } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { encrypt } from '../../lib/crypto.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { applicationUrls } from '../../telephony/accounts.ts';
import { route } from '../route.ts';
import { ISO, audit, isOwner, isUnique, pick, setList } from './owner-tenants.ts';

// Same pattern as owner-tenants.ts: deps.db with ids written out, `slow` so no transaction is held meanwhile, one audit row per change.

const id = z.object({ id: z.uuid() });
const SAFETY = 0.9; // Plivo confirms 2 calls a second; we refill at 1.8 (01 §6)
const ACTIVE = `('dialing','ringing','in_progress','transferring')`;
const secretJson = (token: string) => ({ ciphertext: (key: string) => encrypt(JSON.stringify({ auth_token: token }), key), hint: token.slice(-4) });
const exists = async (db: Db, table: 'tenants' | 'telephony_accounts', value: string) => (await db.query(`select 1 from ${table} where id = $1`, [value])).length > 0;

// ---------- telephony accounts ----------
const ACCOUNT = `select a.id, a.tenant_id, a.label, a.auth_id, a.max_concurrent_calls, round(a.refill_per_sec / ${SAFETY}, 2)::float8 as calls_per_second, a.series_max,
    s.hint as key_hint, (select count(*)::int from calls c where c.telephony_account_id = a.id and c.status in ${ACTIVE}) as active_calls,
    ${ISO('a.paused_until')} as paused_until, a.amount_currency
  from telephony_accounts a join secrets s on s.id = a.secret_id`;
const accountRow = (env: Deps['env'], r: { id: string }) => ({ ...r, application_urls: applicationUrls(env, r.id) }) as never;

// ---------- numbers ----------
const NUMBER = `select id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at::text as a2p_declared_at, carrier_dnd_scrub, status, inbound_agent_id, transfer_to_e164 from phone_numbers`;

// shortcut: "promotional means 140" is written here, not read from compliance_rules.allowed_series; upgrade if the owner starts editing that rule for numbers.
function checkNumber(n: { series: string; purpose: string; tenant_id: string | null }, accountTenant: string | null): void {
  if (n.purpose === 'promotional' && n.series !== '140') throw new AppError('validation_failed', 'Promotional calls must go from a 140-series number');
  if (accountTenant && n.tenant_id !== accountTenant) throw new AppError('validation_failed', 'This number is on a client\'s own Plivo account, so it can belong to that client only');
}
const needTenant = async (db: Db, tenantId: string | null) => {
  if (tenantId && !(await exists(db, 'tenants', tenantId))) throw new AppError('validation_failed', 'That client does not exist');
};

// ---------- audit ----------
const encode = (a: unknown) => Buffer.from(JSON.stringify(a)).toString('base64url');
function decode(cursor: string): number {
  try { return z.tuple([z.iso.datetime(), z.number()]).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()))[1]; } catch { throw new AppError('validation_failed', 'That page cursor is not valid'); }
}
async function auditPage(db: Db, tenantId: string | null, q: z.infer<typeof PageQuery>): Promise<z.infer<typeof AuditPage>> {
  const args: unknown[] = [];
  const where = [tenantId ? (args.push(tenantId), `tenant_id = $${args.length}`) : 'true', q.cursor ? (args.push(decode(q.cursor)), `id < $${args.length}`) : 'true'].join(' and ');
  const rows = await db.query<z.infer<typeof AuditPage>['items'][number]>(
    `select id::int as id, tenant_id, actor_user_id, actor_kind, action, target, detail, ${ISO('created_at')} as created_at from audit_log where ${where} order by id desc limit ${q.limit + 1}`, args);
  const items = rows.slice(0, q.limit);
  return { items, next_cursor: rows.length > items.length ? encode([items.at(-1)!.created_at, items.at(-1)!.id]) : null };
}

async function overview(deps: Deps, money: boolean): Promise<z.infer<typeof PlatformOverview>> {
  const now = deps.now();
  const IST = `$1::timestamptz at time zone 'Asia/Kolkata'`;
  const [t] = await deps.db.query<Omit<z.infer<typeof PlatformOverview>, 'low_credits' | 'money_month' | 'providers' | 'workers'>>(
    `select (select count(*)::int from calls where status in ${ACTIVE}) as active_calls,
            (select coalesce(sum(capacity), 0)::int from worker_heartbeats where service = 'voice' and not draining and seen_at > $1::timestamptz - interval '90 seconds') as capacity,
            (select count(*)::int from calls where (created_at at time zone 'Asia/Kolkata')::date = (${IST})::date) as calls_today,
            (select round(coalesce(sum(duration_sec), 0) / 60.0, 1)::float8 from calls where ended_at > $1::timestamptz - interval '30 days') as minutes_30d,
            (select count(*)::int from tenants where status = 'active') as tenants_active,
            (select count(*)::int from credit_requests where status = 'open') as open_requests`, [now]);
  const low_credits = await deps.db.query<z.infer<typeof PlatformOverview>['low_credits'][number]>(
    `select t.id as tenant_id, t.name, (s.monthly_left + s.extra_left)::int as credits_left, s.credit_alert as alert
       from subscriptions s join tenants t on t.id = s.tenant_id where s.credit_alert <> 'none' order by credits_left limit 20`); // shortcut: the 20 lowest; upgrade when a page of them is wanted
  const workers = await deps.db.query<z.infer<typeof PlatformOverview>['workers'][number]>(
    `select worker_id, service, active_calls, capacity, draining, ${ISO('seen_at')} as seen_at from worker_heartbeats where seen_at > $1::timestamptz - interval '5 minutes' order by service, worker_id`, [now]);
  const alerts = await deps.db.query<z.infer<typeof PlatformOverview>['alerts'][number]>(
    `select key, severity, text, ${ISO('started_at')} as started_at from public.alert_states where resolved_at is null order by (severity = 'page') desc, started_at`);
  let money_month: z.infer<typeof PlatformOverview>['money_month'] = null;
  if (money) {
    const rows = await deps.db.query<{ subscription_paise: number; topup_paise: number; provider_paise: number; infra_paise: number }>(
      `select * from app.pnl(date_trunc('month', ${IST})::date, (date_trunc('month', ${IST}) + interval '1 month')::date)`, [now]);
    const revenue_paise = rows.reduce((a, r) => a + r.subscription_paise + r.topup_paise, 0);
    const cost_paise = Math.round(rows.reduce((a, r) => a + r.provider_paise + r.infra_paise, 0) * 1e4) / 1e4;
    const profit_paise = Math.round((revenue_paise - cost_paise) * 1e4) / 1e4;
    money_month = { revenue_paise, cost_paise, profit_paise, margin_pct: revenue_paise > 0 ? Math.round((profit_paise / revenue_paise) * 1000) / 10 : null };
  }
  // shortcut: provider health lives in each process's breaker (P0-09); there is no shared store yet, so the list is empty until observability (P5).
  return { ...t!, low_credits, money_month, providers: [], workers, alerts };
}

export function ownerOpsRoutes(app: FastifyInstance): void {
  // ----- telephony accounts -----
  route(app, { method: 'GET', url: '/api/v1/owner/telephony-accounts', auth: 'platform', reply: z.array(TelephonyAccountRow), slow: true, handler: async (c) =>
    (await c.deps.db.query<{ id: string }>(`${ACCOUNT} order by a.created_at, a.id`)).map((r) => accountRow(c.deps.env, r)) });

  route(app, { method: 'POST', url: '/api/v1/owner/telephony-accounts', auth: 'owner', body: TelephonyAccountCreate, reply: TelephonyAccountRow, slow: true, handler: async (c) => {
    const b = c.body;
    await needTenant(c.deps.db, b.tenant_id);
    const secret = secretJson(b.auth_token);
    const accountId = await c.deps.db.tx(async (tx) => {
      const [s] = await tx.query<{ id: string }>(`insert into secrets(tenant_id, kind, ciphertext, hint) values($1, 'plivo', $2, $3) returning id`, [b.tenant_id, secret.ciphertext(c.deps.env.ENCRYPTION_KEY), secret.hint]);
      let a: { id: string } | undefined;
      try {
        [a] = await tx.query<{ id: string }>(
          `insert into telephony_accounts(tenant_id, label, auth_id, secret_id, max_concurrent_calls, series_max, bucket_capacity, refill_per_sec, tokens)
           values($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $7) returning id`,
          [b.tenant_id, b.label, b.auth_id, s!.id, b.max_concurrent_calls, JSON.stringify(b.series_max), Math.max(1, b.calls_per_second), b.calls_per_second * SAFETY]);
      } catch (e) {
        if (isUnique(e)) throw new AppError('conflict', 'That Plivo Auth ID is already added');
        throw e;
      }
      await audit(tx, c.userId, b.tenant_id, 'telephony_account.create', `telephony_accounts:${a!.id}`, null, { label: b.label, auth_id: b.auth_id, max_concurrent_calls: b.max_concurrent_calls, calls_per_second: b.calls_per_second, series_max: b.series_max });
      return a!.id;
    });
    return accountRow(c.deps.env, (await c.deps.db.query<{ id: string }>(`${ACCOUNT} where a.id = $1`, [accountId]))[0]!);
  } });

  route(app, { method: 'PATCH', url: '/api/v1/owner/telephony-accounts/:id', auth: 'owner', params: id, body: TelephonyAccountPatch, reply: Ok, slow: true, handler: async (c) => {
    const b = c.body;
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown> & { secret_id: string; tenant_id: string | null }>(
        `select a.secret_id, a.tenant_id, a.label, a.max_concurrent_calls, a.series_max, a.amount_currency, round(a.refill_per_sec / ${SAFETY}, 2)::float8 as calls_per_second, s.hint as key_hint
           from telephony_accounts a join secrets s on s.id = a.secret_id where a.id = $1 for update of a`, [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      await tx.query(
        `update telephony_accounts set label = coalesce($2, label), max_concurrent_calls = coalesce($3, max_concurrent_calls), series_max = coalesce($4::jsonb, series_max),
                amount_currency = coalesce($5, amount_currency), refill_per_sec = coalesce($6, refill_per_sec), bucket_capacity = coalesce($7, bucket_capacity) where id = $1`,
        [c.params.id, b.label ?? null, b.max_concurrent_calls ?? null, b.series_max ? JSON.stringify(b.series_max) : null, b.amount_currency ?? null,
          b.calls_per_second === undefined ? null : b.calls_per_second * SAFETY, b.calls_per_second === undefined ? null : Math.max(1, b.calls_per_second)]);
      const keys = ['label', 'max_concurrent_calls', 'series_max', 'amount_currency', 'calls_per_second'].filter((k) => (b as Record<string, unknown>)[k] !== undefined);
      let was = pick(old, keys), now = pick(b, keys);
      if (b.auth_token) { // same secret row, so the account and the addresses in Plivo stay; the audit row never holds a token
        const secret = secretJson(b.auth_token);
        await tx.query('update secrets set ciphertext = $2, hint = $3 where id = $1', [old.secret_id, secret.ciphertext(c.deps.env.ENCRYPTION_KEY), secret.hint]);
        was = { ...was, key_hint: old.key_hint }; now = { ...now, key_hint: secret.hint };
      }
      await audit(tx, c.userId, old.tenant_id, 'telephony_account.update', `telephony_accounts:${c.params.id}`, was, now);
    });
    return { ok: true as const };
  } });

  // ----- numbers -----
  route(app, { method: 'GET', url: '/api/v1/numbers', auth: 'viewer', reply: z.array(NumberRow), handler: (c) => c.db.query(`${NUMBER} where tenant_id = $1 order by created_at, id`, [c.tenantId]) as never });
  // shortcut: no paging, a platform has hundreds of numbers at most; upgrade past a few thousand.
  route(app, { method: 'GET', url: '/api/v1/owner/numbers', auth: 'platform', reply: z.array(NumberRow), slow: true, handler: (c) => c.deps.db.query(`${NUMBER} order by created_at, id`) as never });

  route(app, { method: 'POST', url: '/api/v1/owner/numbers', auth: 'owner', body: NumberCreate, reply: Created, slow: true, handler: async (c) => {
    const b = c.body;
    const [acc] = await c.deps.db.query<{ tenant_id: string | null }>('select tenant_id from telephony_accounts where id = $1', [b.telephony_account_id]);
    if (!acc) throw new AppError('validation_failed', 'That Plivo account does not exist');
    await needTenant(c.deps.db, b.tenant_id);
    checkNumber(b, acc.tenant_id);
    return c.deps.db.tx(async (tx) => {
      let n: { id: string } | undefined;
      try {
        [n] = await tx.query<{ id: string }>(
          'insert into phone_numbers(telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, carrier_dnd_scrub) values($1, $2, $3, $4, $5, $6, $7) returning id',
          [b.telephony_account_id, b.tenant_id, b.e164, b.series, b.purpose, b.a2p_declared_at, b.carrier_dnd_scrub]);
      } catch (e) {
        if (isUnique(e)) throw new AppError('conflict', 'That number is already added');
        throw e;
      }
      await audit(tx, c.userId, b.tenant_id, 'number.create', `phone_numbers:${n!.id}`, null, { e164: b.e164, series: b.series, purpose: b.purpose, tenant_id: b.tenant_id, a2p_declared_at: b.a2p_declared_at, carrier_dnd_scrub: b.carrier_dnd_scrub });
      return { id: n!.id };
    });
  } });

  route(app, { method: 'PATCH', url: '/api/v1/owner/numbers/:id', auth: 'owner', params: id, body: NumberPatch, reply: Ok, slow: true, handler: async (c) => {
    const KEYS = ['tenant_id', 'series', 'purpose', 'a2p_declared_at', 'carrier_dnd_scrub', 'status'];
    const set = setList(c.body, KEYS, 2);
    await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown> & { tenant_id: string | null; series: string; purpose: string; account_tenant: string | null }>(
        `select n.tenant_id, n.series, n.purpose, n.a2p_declared_at::text as a2p_declared_at, n.carrier_dnd_scrub, n.status, a.tenant_id as account_tenant
           from phone_numbers n join telephony_accounts a on a.id = n.telephony_account_id where n.id = $1 for update of n`, [c.params.id]);
      if (!old) throw new AppError('not_found', 'Not found');
      if (!set.keys.length) return;
      const next = { ...old, ...c.body } as typeof old;
      await needTenant(tx, next.tenant_id);
      checkNumber(next, old.account_tenant);
      const moving = next.tenant_id !== old.tenant_id;
      if (moving) {
        // The old client's routing and transfer line must not follow the number to a new client. Any campaign row also blocks the move (a foreign key on tenant and number).
        if ((await tx.query(`select 1 from campaigns where phone_number_id = $1 and status = 'running'`, [c.params.id])).length) throw new AppError('conflict', 'A running campaign uses this number. Pause it first');
      }
      try {
        await tx.query(`update phone_numbers set ${set.sql}${moving ? ', inbound_agent_id = null, transfer_to_e164 = null' : ''} where id = $1`, [c.params.id, ...set.args]);
      } catch (e) {
        if ((e as { code?: string }).code === '23503') throw new AppError('conflict', 'This client has campaigns that used this number, so it cannot move to another client');
        throw e;
      }
      const tenants = new Set([old.tenant_id, next.tenant_id]);
      if (tenants.size > 1) tenants.delete(null);
      for (const t of tenants) await audit(tx, c.userId, t, 'number.update', `phone_numbers:${c.params.id}`, pick(old, set.keys), pick(c.body, set.keys), moving ? { cleared: ['inbound_agent_id', 'transfer_to_e164'] } : {});
    });
    return { ok: true as const };
  } });

  // ----- compliance rules -----
  const RULE = `select purpose, to_char(earliest, 'HH24:MI') as earliest, to_char(latest, 'HH24:MI') as latest, allowed_series, requires_a2p_declaration, inquiry_valid_days, dnd_valid_days, max_attempts_per_day, source_note, ${ISO('updated_at')} as updated_at from compliance_rules`;
  route(app, { method: 'GET', url: '/api/v1/owner/compliance-rules', auth: 'platform', slow: true, handler: async (c) => ({ items: await c.deps.db.query(`${RULE} order by purpose`) }) });

  // `Ok` plus how many running campaigns the new rule applies to (06 §4.1 says Ok; the extra field keeps it valid).
  route(app, { method: 'PATCH', url: '/api/v1/owner/compliance-rules/:purpose', auth: 'owner', params: z.object({ purpose: z.string() }), body: ComplianceRulePatch, reply: Ok, slow: true, handler: async (c) => {
    const { source_note, ...rule } = c.body;
    const affected = await c.deps.db.tx(async (tx) => {
      const [old] = await tx.query<Record<string, unknown>>(`${RULE} where purpose = $1 for update`, [c.params.purpose]);
      if (!old) throw new AppError('not_found', 'Not found');
      await tx.query(
        `update compliance_rules set earliest = $2, latest = $3, allowed_series = $4::text[], requires_a2p_declaration = $5, inquiry_valid_days = $6, dnd_valid_days = $7,
                max_attempts_per_day = $8, source_note = $9, updated_at = $10 where purpose = $1`,
        [c.params.purpose, rule.earliest, rule.latest, rule.allowed_series, rule.requires_a2p_declaration, rule.inquiry_valid_days, rule.dnd_valid_days, rule.max_attempts_per_day, source_note, c.deps.now()]);
      const [n] = await tx.query<{ n: number }>(`select count(*)::int as n from campaigns where purpose = $1 and status = 'running'`, [c.params.purpose]);
      await audit(tx, c.userId, null, 'compliance_rule.update', `compliance_rules:${c.params.purpose}`, old, { ...rule, source_note }, { affected_campaigns: n!.n });
      return n!.n;
    });
    return { ok: true as const, affected_campaigns: affected };
  } });

  // ----- support sessions -----
  route(app, { method: 'POST', url: '/api/v1/owner/support-sessions', auth: 'platform', body: SupportSessionCreate, reply: SupportSession, slow: true, handler: async (c) => {
    if (!(await exists(c.deps.db, 'tenants', c.body.tenant_id))) throw new AppError('not_found', 'Not found');
    const expires = new Date(c.deps.now().getTime() + 30 * 60_000);
    return c.deps.db.tx(async (tx) => {
      const [s] = await tx.query<{ id: string }>('insert into support_sessions(admin_user_id, tenant_id, reason, expires_at) values($1, $2, $3, $4) returning id', [c.userId, c.body.tenant_id, c.body.reason, expires]);
      await audit(tx, c.userId, c.body.tenant_id, 'support.start', `support_sessions:${s!.id}`, null, null, { reason: c.body.reason, expires_at: expires.toISOString() });
      return { id: s!.id, tenant_id: c.body.tenant_id, expires_at: expires.toISOString() };
    });
  } });

  route(app, { method: 'DELETE', url: '/api/v1/owner/support-sessions/:id', auth: 'platform', params: id, reply: Ok, slow: true, handler: async (c) => {
    await c.deps.db.tx(async (tx) => {
      const [s] = await tx.query<{ tenant_id: string }>(
        'update support_sessions set ended_at = $3 where id = $1 and admin_user_id = $2 and ended_at is null and expires_at > $3 returning tenant_id', [c.params.id, c.userId, c.deps.now()]);
      if (!s) throw new AppError('not_found', 'Not found'); // someone else's, over already, or never there
      await audit(tx, c.userId, s.tenant_id, 'support.end', `support_sessions:${c.params.id}`, null, null);
    });
    return { ok: true as const };
  } });

  // ----- audit and overview -----
  route(app, { method: 'GET', url: '/api/v1/audit', auth: 'admin', query: PageQuery, reply: AuditPage, handler: (c) => auditPage(c.db, c.tenantId, c.query) });
  route(app, { method: 'GET', url: '/api/v1/owner/audit', auth: 'platform', query: PageQuery, reply: AuditPage, slow: true, handler: (c) => auditPage(c.deps.db, null, c.query) });
  route(app, { method: 'GET', url: '/api/v1/owner/overview', auth: 'platform', reply: PlatformOverview, slow: true, handler: async (c) => overview(c.deps, await isOwner(c.deps, c.userId)) });
}
