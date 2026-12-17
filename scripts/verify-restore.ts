import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { connect, type Db } from '../src/db/client.ts';
import { loadEnv } from '../src/lib/env.ts';

export type LedgerSums = {
  credit_ledger: { count: number; monthly_sum: number; extra_sum: number };
  subscriptions: { count: number; monthly_left_sum: number; extra_left_sum: number; reserved_sum: number };
  revenue_ledger: { count: number; active_amount_paise_sum: number; active_gst_paise_sum: number; canceled_count: number };
  provider_cost_events: { count: number; cost_paise_sum: number; usd_micros_sum: number };
};

export type NewestRow = {
  id: string | number | null;
  created_at: string | null;
};

export type DbSnapshot = {
  captured_at: string;
  migrations: Array<{ name: string; sha256: string }>;
  table_counts: Record<string, number>;
  ledger_sums: LedgerSums;
  newest_rows: Record<string, NewestRow | null>;
  balance_mismatches: Array<{ tenant_id: string; bucket: 'monthly' | 'extra'; subscription_left: number; ledger_sum: number }>;
};

export type RestoreDiff = {
  category: 'migration' | 'table_count' | 'ledger_sum' | 'newest_row' | 'balance_integrity';
  target: string;
  restored: unknown;
  prod: unknown;
  message: string;
};

export type RestoreReport = {
  ok: boolean;
  diffs: RestoreDiff[];
  restored: DbSnapshot;
  prod: DbSnapshot;
};

const NEWEST_TABLES = [
  'calls',
  'call_turns',
  'credit_ledger',
  'revenue_ledger',
  'provider_cost_events',
  'audit_log',
  'leads',
  'campaigns',
  'tasks',
  'chats',
  'chat_messages',
  'appointments',
  'agent_versions',
] as const;

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const VALID_IDENT = /^[a-z_][a-z0-9_]*$/;

function safeIdent(name: string): string {
  if (!VALID_IDENT.test(name)) throw new Error(`Invalid SQL identifier: ${name}`);
  return `"${name}"`;
}

export async function snapshotDb(db: Db): Promise<DbSnapshot> {
  const migrations = await db.query<{ name: string; sha256: string }>(
    `select name, sha256 from app.schema_migrations order by name`,
  );

  const tables = await db.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' order by tablename`,
  );
  const table_counts: Record<string, number> = {};
  for (const { tablename } of tables) {
    const [row] = await db.query<{ n: number }>(`select count(*)::int as n from public.${safeIdent(tablename)}`);
    table_counts[tablename] = row?.n ?? 0;
  }

  const [cl] = await db.query<{ count: number; monthly_sum: number; extra_sum: number }>(
    `select count(*)::int as count,
            coalesce(sum(credits) filter (where bucket = 'monthly'), 0)::bigint as monthly_sum,
            coalesce(sum(credits) filter (where bucket = 'extra'), 0)::bigint as extra_sum
       from public.credit_ledger`,
  );
  const [sub] = await db.query<{ count: number; monthly_left_sum: number; extra_left_sum: number; reserved_sum: number }>(
    `select count(*)::int as count,
            coalesce(sum(monthly_left), 0)::bigint as monthly_left_sum,
            coalesce(sum(extra_left), 0)::bigint as extra_left_sum,
            coalesce(sum(reserved), 0)::bigint as reserved_sum
       from public.subscriptions`,
  );
  const [rev] = await db.query<{ count: number; active_amount_paise_sum: number; active_gst_paise_sum: number; canceled_count: number }>(
    `select count(*)::int as count,
            coalesce(sum(amount_paise) filter (where canceled_at is null), 0)::bigint as active_amount_paise_sum,
            coalesce(sum(gst_paise) filter (where canceled_at is null), 0)::bigint as active_gst_paise_sum,
            count(*) filter (where canceled_at is not null)::int as canceled_count
       from public.revenue_ledger`,
  );
  const [cost] = await db.query<{ count: number; cost_paise_sum: number; usd_micros_sum: number }>(
    `select count(*)::int as count,
            coalesce(sum(cost_paise), 0)::float8 as cost_paise_sum,
            coalesce(sum(coalesce(usd_micros, 0)), 0)::bigint as usd_micros_sum
       from public.provider_cost_events`,
  );

  const ledger_sums: LedgerSums = {
    credit_ledger: cl ?? { count: 0, monthly_sum: 0, extra_sum: 0 },
    subscriptions: sub ?? { count: 0, monthly_left_sum: 0, extra_left_sum: 0, reserved_sum: 0 },
    revenue_ledger: rev ?? { count: 0, active_amount_paise_sum: 0, active_gst_paise_sum: 0, canceled_count: 0 },
    provider_cost_events: {
      count: cost?.count ?? 0,
      cost_paise_sum: round4(cost?.cost_paise_sum ?? 0),
      usd_micros_sum: cost?.usd_micros_sum ?? 0,
    },
  };

  const newest_rows: Record<string, NewestRow | null> = {};
  for (const tbl of NEWEST_TABLES) {
    if (table_counts[tbl] === undefined) {
      newest_rows[tbl] = null;
      continue;
    }
    const [r] = await db.query<{ id: string | number; created_at: Date | string }>(
      `select id::text as id, created_at from public.${safeIdent(tbl)} order by created_at desc, id desc limit 1`,
    );
    newest_rows[tbl] = r
      ? { id: r.id, created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) }
      : null;
  }

  const balance_mismatches = await db.query<{
    tenant_id: string;
    bucket: 'monthly' | 'extra';
    subscription_left: number;
    ledger_sum: number;
  }>(
    `with sums as (
       select tenant_id,
              coalesce(sum(credits) filter (where bucket = 'monthly'), 0)::bigint as monthly_sum,
              coalesce(sum(credits) filter (where bucket = 'extra'), 0)::bigint as extra_sum
         from public.credit_ledger
        group by tenant_id
     )
     select s.tenant_id, 'monthly'::text as bucket, s.monthly_left as subscription_left, coalesce(l.monthly_sum, 0)::bigint as ledger_sum
       from public.subscriptions s left join sums l on l.tenant_id = s.tenant_id
      where s.monthly_left <> coalesce(l.monthly_sum, 0)
     union all
     select s.tenant_id, 'extra'::text as bucket, s.extra_left as subscription_left, coalesce(l.extra_sum, 0)::bigint as ledger_sum
       from public.subscriptions s left join sums l on l.tenant_id = s.tenant_id
      where s.extra_left <> coalesce(l.extra_sum, 0)
     order by tenant_id, bucket`,
  );

  return {
    captured_at: new Date().toISOString(),
    migrations,
    table_counts,
    ledger_sums,
    newest_rows,
    balance_mismatches,
  };
}

export function compareSnapshots(restored: DbSnapshot, prod: DbSnapshot): RestoreDiff[] {
  const diffs: RestoreDiff[] = [];

  // 1. Migrations
  const rMig = new Map(restored.migrations.map((m) => [m.name, m.sha256]));
  const pMig = new Map(prod.migrations.map((m) => [m.name, m.sha256]));
  for (const name of new Set([...rMig.keys(), ...pMig.keys()])) {
    if (rMig.get(name) !== pMig.get(name)) {
      diffs.push({
        category: 'migration',
        target: name,
        restored: rMig.get(name) ?? null,
        prod: pMig.get(name) ?? null,
        message: `Migration ${name} differs (restored=${rMig.get(name) ?? 'missing'}, prod=${pMig.get(name) ?? 'missing'})`,
      });
    }
  }

  // 2. Table counts
  const allTables = new Set([...Object.keys(restored.table_counts), ...Object.keys(prod.table_counts)]);
  for (const tbl of [...allTables].sort()) {
    const rc = restored.table_counts[tbl];
    const pc = prod.table_counts[tbl];
    if (rc !== pc) {
      diffs.push({
        category: 'table_count',
        target: tbl,
        restored: rc ?? null,
        prod: pc ?? null,
        message: `Table public.${tbl} count mismatch (restored=${rc ?? 'missing'}, prod=${pc ?? 'missing'})`,
      });
    }
  }

  // 3. Ledger sums
  const ledgerChecks: Array<[string, number, number]> = [
    ['credit_ledger.count', restored.ledger_sums.credit_ledger.count, prod.ledger_sums.credit_ledger.count],
    ['credit_ledger.monthly_sum', restored.ledger_sums.credit_ledger.monthly_sum, prod.ledger_sums.credit_ledger.monthly_sum],
    ['credit_ledger.extra_sum', restored.ledger_sums.credit_ledger.extra_sum, prod.ledger_sums.credit_ledger.extra_sum],
    ['subscriptions.count', restored.ledger_sums.subscriptions.count, prod.ledger_sums.subscriptions.count],
    ['subscriptions.monthly_left_sum', restored.ledger_sums.subscriptions.monthly_left_sum, prod.ledger_sums.subscriptions.monthly_left_sum],
    ['subscriptions.extra_left_sum', restored.ledger_sums.subscriptions.extra_left_sum, prod.ledger_sums.subscriptions.extra_left_sum],
    ['subscriptions.reserved_sum', restored.ledger_sums.subscriptions.reserved_sum, prod.ledger_sums.subscriptions.reserved_sum],
    ['revenue_ledger.count', restored.ledger_sums.revenue_ledger.count, prod.ledger_sums.revenue_ledger.count],
    ['revenue_ledger.active_amount_paise_sum', restored.ledger_sums.revenue_ledger.active_amount_paise_sum, prod.ledger_sums.revenue_ledger.active_amount_paise_sum],
    ['revenue_ledger.active_gst_paise_sum', restored.ledger_sums.revenue_ledger.active_gst_paise_sum, prod.ledger_sums.revenue_ledger.active_gst_paise_sum],
    ['revenue_ledger.canceled_count', restored.ledger_sums.revenue_ledger.canceled_count, prod.ledger_sums.revenue_ledger.canceled_count],
    ['provider_cost_events.count', restored.ledger_sums.provider_cost_events.count, prod.ledger_sums.provider_cost_events.count],
    ['provider_cost_events.cost_paise_sum', restored.ledger_sums.provider_cost_events.cost_paise_sum, prod.ledger_sums.provider_cost_events.cost_paise_sum],
    ['provider_cost_events.usd_micros_sum', restored.ledger_sums.provider_cost_events.usd_micros_sum, prod.ledger_sums.provider_cost_events.usd_micros_sum],
  ];
  for (const [target, rv, pv] of ledgerChecks) {
    if (rv !== pv) {
      diffs.push({
        category: 'ledger_sum',
        target,
        restored: rv,
        prod: pv,
        message: `Ledger sum ${target} mismatch (restored=${rv}, prod=${pv})`,
      });
    }
  }

  // 4. Newest rows
  for (const tbl of NEWEST_TABLES) {
    const rn = restored.newest_rows[tbl] ?? null;
    const pn = prod.newest_rows[tbl] ?? null;
    if (rn?.id !== pn?.id || rn?.created_at !== pn?.created_at) {
      diffs.push({
        category: 'newest_row',
        target: tbl,
        restored: rn,
        prod: pn,
        message: `Newest row on public.${tbl} differs (restored=${JSON.stringify(rn)}, prod=${JSON.stringify(pn)})`,
      });
    }
  }

  // 5. Internal balance integrity on restored DB
  for (const m of restored.balance_mismatches) {
    diffs.push({
      category: 'balance_integrity',
      target: `${m.tenant_id}:${m.bucket}`,
      restored: m.subscription_left,
      prod: m.ledger_sum,
      message: `Restored balance integrity error for tenant ${m.tenant_id} (${m.bucket}): subscription=${m.subscription_left} != ledger_sum=${m.ledger_sum}`,
    });
  }

  return diffs;
}

export async function verifyRestore(restored: Db, prod: Db): Promise<RestoreReport> {
  const [rSnap, pSnap] = await Promise.all([snapshotDb(restored), snapshotDb(prod)]);
  const diffs = compareSnapshots(rSnap, pSnap);
  return { ok: diffs.length === 0, diffs, restored: rSnap, prod: pSnap };
}

async function seedProdSample(db: Db, ids: {
  userId: string;
  tenantId: string;
  secretId: string;
  accountId: string;
  numberId: string;
  agentId: string;
  versionId: string;
  leadId: string;
  callId: string;
  planId: string;
}) {
  const tFixed = '2026-12-17T08:00:00.000Z';
  await db.query(`insert into auth.users (id, email) values ($1, 'owner@restore.example.test')`, [ids.userId]);
  await db.query(`insert into public.tenants (id, name, slug, status, kyc_status, created_at) values ($1, 'Restore Clinic', 'restore-clinic', 'active', 'verified', $2)`, [ids.tenantId, tFixed]);
  await db.query(`insert into public.memberships (tenant_id, user_id, role, created_at) values ($1, $2, 'admin', $3)`, [ids.tenantId, ids.userId, tFixed]);
  await db.query(`insert into public.secrets (id, kind, ciphertext, created_at) values ($1, 'plivo', 'cipher', $2)`, [ids.secretId, tFixed]);
  await db.query(`insert into public.telephony_accounts (id, label, auth_id, secret_id, created_at) values ($1, 'Main', 'MA_RESTORE', $2, $3)`, [ids.accountId, ids.secretId, tFixed]);
  await db.query(
    `insert into public.phone_numbers (id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, created_at)
     values ($1, $2, $3, '+911400000001', '140', 'promotional', '2026-11-01', $4)`,
    [ids.numberId, ids.accountId, ids.tenantId, tFixed],
  );
  await db.query(`insert into public.agents (id, tenant_id, name, created_at) values ($1, $2, 'Ira', $3)`, [ids.agentId, ids.tenantId, tFixed]);
  await db.query(
    `insert into public.agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash, created_at)
     values ($1, $2, $3, 1, 'published', '{}'::jsonb, 'hash1', $4)`,
    [ids.versionId, ids.tenantId, ids.agentId, tFixed],
  );
  await db.query(`update public.agents set live_version_id = $1 where id = $2`, [ids.versionId, ids.agentId]);
  await db.query(
    `insert into public.leads (id, tenant_id, phone_e164, name, created_at) values ($1, $2, '+919876500001', 'Asha', $3)`,
    [ids.leadId, ids.tenantId, tFixed],
  );
  await db.query(`select app.assign_plan($1, $2)`, [ids.tenantId, ids.planId]);
  await db.query(
    `insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, created_at)
     values ($1, 'topup', 'extra', 500, 'inv-101', $2),
            ($1, 'call', 'monthly', -2, 'call:' || $3, $2)`,
    [ids.tenantId, tFixed, ids.callId],
  );
  await db.query(
    `insert into public.revenue_ledger (tenant_id, kind, amount_paise, gst_paise, ref, on_date, created_at)
     values ($1, 'topup', 150000, 27000, 'inv-101', '2026-12-17', $2)`,
    [ids.tenantId, tFixed],
  );
  await db.query(
    `insert into public.calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, mission, phone_number_id, telephony_account_id, customer_phone, status, outcome, duration_sec, created_at)
     values ($1, $2, 'outbound', $3, $4, $5, 'invite_visit', $6, $7, '+919876500001', 'completed', 'visit_booked', 45, $8)`,
    [ids.callId, ids.tenantId, ids.leadId, ids.agentId, ids.versionId, ids.numberId, ids.accountId, tFixed],
  );
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, started_ms, created_at)
     values ($1, $2, 1, 'agent', 'Hello Asha', 100, $3)`,
    [ids.tenantId, ids.callId, tFixed],
  );
  await db.query(
    `insert into public.provider_cost_events (idempotency_key, tenant_id, call_id, provider, service, purpose, quantity, cost_paise, usd_micros, usd_inr_rate, source, occurred_at, created_at)
     values ('cost-1', $1, $2, 'plivo', 'telephony', 'voice_call', 60, 38.0000, 4130, 92.0000, 'provider_reported', $3, $3)`,
    [ids.tenantId, ids.callId, tFixed],
  );
  await db.query(
    `insert into public.audit_log (tenant_id, actor_kind, action, target, created_at)
     values ($1, 'system', 'restore.seed', 'calls:' || $2, $3)`,
    [ids.tenantId, ids.callId, tFixed],
  );
}

async function copyProdToRestored(prod: Db, restored: Db): Promise<void> {
  // Ordered copy preserving exact IDs, timestamps, and ledger trigger outputs
  for (const u of await prod.query<Record<string, unknown>>(`select id, email from auth.users order by id`)) {
    await restored.query(`insert into auth.users (id, email) values ($1, $2)`, [u.id, u.email]);
  }
  for (const t of await prod.query<Record<string, unknown>>(`select id, name, slug, status, kyc_status, created_at from public.tenants order by id`)) {
    await restored.query(`insert into public.tenants (id, name, slug, status, kyc_status, created_at) values ($1, $2, $3, $4, $5, $6)`, [t.id, t.name, t.slug, t.status, t.kyc_status, t.created_at]);
  }
  for (const m of await prod.query<Record<string, unknown>>(`select tenant_id, user_id, role, created_at from public.memberships`)) {
    await restored.query(`insert into public.memberships (tenant_id, user_id, role, created_at) values ($1, $2, $3, $4)`, [m.tenant_id, m.user_id, m.role, m.created_at]);
  }
  for (const s of await prod.query<Record<string, unknown>>(`select id, kind, ciphertext, created_at from public.secrets`)) {
    await restored.query(`insert into public.secrets (id, kind, ciphertext, created_at) values ($1, $2, $3, $4)`, [s.id, s.kind, s.ciphertext, s.created_at]);
  }
  for (const a of await prod.query<Record<string, unknown>>(`select id, label, auth_id, secret_id, created_at from public.telephony_accounts`)) {
    await restored.query(`insert into public.telephony_accounts (id, label, auth_id, secret_id, created_at) values ($1, $2, $3, $4, $5)`, [a.id, a.label, a.auth_id, a.secret_id, a.created_at]);
  }
  for (const p of await prod.query<Record<string, unknown>>(`select id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, created_at from public.phone_numbers`)) {
    await restored.query(`insert into public.phone_numbers (id, telephony_account_id, tenant_id, e164, series, purpose, a2p_declared_at, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [p.id, p.telephony_account_id, p.tenant_id, p.e164, p.series, p.purpose, p.a2p_declared_at, p.created_at]);
  }
  for (const ag of await prod.query<Record<string, unknown>>(`select id, tenant_id, name, created_at from public.agents`)) {
    await restored.query(`insert into public.agents (id, tenant_id, name, created_at) values ($1, $2, $3, $4)`, [ag.id, ag.tenant_id, ag.name, ag.created_at]);
  }
  for (const v of await prod.query<Record<string, unknown>>(`select id, tenant_id, agent_id, version, status, spec, spec_hash, created_at from public.agent_versions`)) {
    await restored.query(`insert into public.agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`, [v.id, v.tenant_id, v.agent_id, v.version, v.status, JSON.stringify(v.spec), v.spec_hash, v.created_at]);
  }
  for (const ag of await prod.query<Record<string, unknown>>(`select id, live_version_id from public.agents where live_version_id is not null`)) {
    await restored.query(`update public.agents set live_version_id = $1 where id = $2`, [ag.live_version_id, ag.id]);
  }
  for (const l of await prod.query<Record<string, unknown>>(`select id, tenant_id, phone_e164, name, created_at from public.leads`)) {
    await restored.query(`insert into public.leads (id, tenant_id, phone_e164, name, created_at) values ($1, $2, $3, $4, $5)`, [l.id, l.tenant_id, l.phone_e164, l.name, l.created_at]);
  }
  const [restoredPlan] = await restored.query<{ id: string }>(`select id from public.plans where key = 'growth'`);
  for (const s of await prod.query<Record<string, unknown>>(`select * from public.subscriptions`)) {
    await restored.query(
      `insert into public.subscriptions (
         tenant_id, plan_id, plan_name, overrides, status, monthly_price_paise, monthly_credits,
         rollover_credits_cap, pulse_seconds, credits_per_pulse, credits_per_ocr_page,
         credits_per_whatsapp, credits_per_sms, credits_per_chat_reply, anchor_date, cycle_no,
         cycle_start, cycle_end, auto_renew, monthly_left, extra_left, reserved, credit_alert
       ) values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,0,0,$20,$21)`,
      [
        s.tenant_id, restoredPlan!.id, s.plan_name, JSON.stringify(s.overrides), s.status, s.monthly_price_paise, s.monthly_credits,
        s.rollover_credits_cap, s.pulse_seconds, s.credits_per_pulse, s.credits_per_ocr_page,
        s.credits_per_whatsapp, s.credits_per_sms, s.credits_per_chat_reply, s.anchor_date, s.cycle_no,
        s.cycle_start, s.cycle_end, s.auto_renew, s.reserved, s.credit_alert,
      ],
    );
  }
  for (const c of await prod.query<Record<string, unknown>>(`select tenant_id, kind, bucket, credits, ref, created_at from public.credit_ledger order by id`)) {
    await restored.query(`insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, created_at) values ($1, $2, $3, $4, $5, $6)`, [c.tenant_id, c.kind, c.bucket, c.credits, c.ref, c.created_at]);
  }
  for (const r of await prod.query<Record<string, unknown>>(`select tenant_id, kind, amount_paise, gst_paise, ref, on_date, created_at from public.revenue_ledger order by id`)) {
    await restored.query(`insert into public.revenue_ledger (tenant_id, kind, amount_paise, gst_paise, ref, on_date, created_at) values ($1, $2, $3, $4, $5, $6, $7)`, [r.tenant_id, r.kind, r.amount_paise, r.gst_paise, r.ref, r.on_date, r.created_at]);
  }
  for (const c of await prod.query<Record<string, unknown>>(`select id, tenant_id, direction, lead_id, agent_id, agent_version_id, mission, phone_number_id, telephony_account_id, customer_phone, status, outcome, duration_sec, created_at from public.calls`)) {
    await restored.query(`insert into public.calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, mission, phone_number_id, telephony_account_id, customer_phone, status, outcome, duration_sec, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [c.id, c.tenant_id, c.direction, c.lead_id, c.agent_id, c.agent_version_id, c.mission, c.phone_number_id, c.telephony_account_id, c.customer_phone, c.status, c.outcome, c.duration_sec, c.created_at]);
  }
  for (const t of await prod.query<Record<string, unknown>>(`select tenant_id, call_id, seq, role, text, started_ms, created_at from public.call_turns order by id`)) {
    await restored.query(`insert into public.call_turns (tenant_id, call_id, seq, role, text, started_ms, created_at) values ($1,$2,$3,$4,$5,$6,$7)`, [t.tenant_id, t.call_id, t.seq, t.role, t.text, t.started_ms, t.created_at]);
  }
  for (const e of await prod.query<Record<string, unknown>>(`select idempotency_key, tenant_id, call_id, provider, service, purpose, quantity, cost_paise, usd_micros, usd_inr_rate, source, occurred_at, created_at from public.provider_cost_events order by id`)) {
    await restored.query(`insert into public.provider_cost_events (idempotency_key, tenant_id, call_id, provider, service, purpose, quantity, cost_paise, usd_micros, usd_inr_rate, source, occurred_at, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [e.idempotency_key, e.tenant_id, e.call_id, e.provider, e.service, e.purpose, e.quantity, e.cost_paise, e.usd_micros, e.usd_inr_rate, e.source, e.occurred_at, e.created_at]);
  }
  for (const a of await prod.query<Record<string, unknown>>(`select tenant_id, actor_kind, action, target, detail, created_at from public.audit_log order by id`)) {
    await restored.query(`insert into public.audit_log (tenant_id, actor_kind, action, target, detail, created_at) values ($1,$2,$3,$4,$5::jsonb,$6)`, [a.tenant_id, a.actor_kind, a.action, a.target, JSON.stringify(a.detail ?? {}), a.created_at]);
  }
  for (const j of await prod.query<Record<string, unknown>>(`select tenant_id, kind, payload, dedupe_key, status, created_at from public.job_queue order by id`)) {
    await restored.query(`insert into public.job_queue (tenant_id, kind, payload, dedupe_key, status, created_at) values ($1,$2,$3::jsonb,$4,$5,$6)`, [j.tenant_id, j.kind, JSON.stringify(j.payload ?? {}), j.dedupe_key, j.status, j.created_at]);
  }
}

async function runSelfTest(): Promise<void> {
  const { makeDb } = await import('../test/helpers/db.ts');
  const [prod, restored] = await Promise.all([makeDb(), makeDb()]);
  const [plan] = await prod.query<{ id: string }>(`select id from public.plans where key = 'growth'`);
  const ids = {
    userId: '00000000-0000-4000-8000-000000000001',
    tenantId: '00000000-0000-4000-8000-000000000002',
    secretId: '00000000-0000-4000-8000-000000000003',
    accountId: '00000000-0000-4000-8000-000000000004',
    numberId: '00000000-0000-4000-8000-000000000005',
    agentId: '00000000-0000-4000-8000-000000000006',
    versionId: '00000000-0000-4000-8000-000000000007',
    leadId: '00000000-0000-4000-8000-000000000008',
    callId: '00000000-0000-4000-8000-000000000009',
    planId: plan!.id,
  };
  await seedProdSample(prod, ids);
  await copyProdToRestored(prod, restored);

  const exact = await verifyRestore(restored, prod);
  assert.equal(exact.ok, true, `expected exact match, got: ${exact.diffs.map((d) => d.message).join('; ')}`);

  // 1. Table count & newest row mismatch
  await restored.query(
    `insert into public.leads (tenant_id, phone_e164, name, created_at)
     values ($1, '+919876500002', 'Extra', '2026-12-17T09:00:00Z')`,
    [ids.tenantId],
  );
  const countMismatch = await verifyRestore(restored, prod);
  assert.equal(countMismatch.ok, false);
  assert.ok(countMismatch.diffs.some((d) => d.category === 'table_count' && d.target === 'leads'));
  assert.ok(countMismatch.diffs.some((d) => d.category === 'newest_row' && d.target === 'leads'));

  // 2. Ledger sum & balance integrity mismatch
  await restored.query(
    `update public.subscriptions set monthly_left = monthly_left + 10 where tenant_id = $1`,
    [ids.tenantId],
  );
  const ledgerMismatch = await verifyRestore(restored, prod);
  assert.ok(ledgerMismatch.diffs.some((d) => d.category === 'ledger_sum' && d.target === 'subscriptions.monthly_left_sum'));
  assert.ok(ledgerMismatch.diffs.some((d) => d.category === 'balance_integrity'));

  // 3. Migration mismatch
  await restored.query(
    `insert into app.schema_migrations (name, sha256) values ('9999_extra.sql', 'deadbeef')`,
  );
  const migMismatch = await verifyRestore(restored, prod);
  assert.ok(migMismatch.diffs.some((d) => d.category === 'migration' && d.target === '9999_extra.sql'));

  console.log('verify-restore self-test passed (exact match + count/newest/ledger/balance/migration diff detection)');
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      'self-test': { type: 'boolean', default: false },
      prod: { type: 'string' },
      snapshot: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: true,
  });

  if (values['self-test']) {
    await runSelfTest();
    return;
  }

  const targetUrl = positionals[0];
  if (!targetUrl) {
    console.error('usage: node scripts/verify-restore.ts <restored-db-url> [<prod-db-url>] | [--prod <url>] | [--snapshot <file>] | [--out <file>] | [--self-test]');
    process.exit(1);
  }

  if (values.out) {
    const db = connect(targetUrl, { max: 1 });
    try {
      const snap = await snapshotDb(db);
      writeFileSync(values.out, JSON.stringify(snap, null, 2));
      console.log(`wrote snapshot to ${values.out}`);
    } finally {
      await db.close();
    }
    return;
  }

  const restoredDb = connect(targetUrl, { max: 1 });
  try {
    if (values.snapshot) {
      const prodSnap = JSON.parse(readFileSync(values.snapshot, 'utf8')) as DbSnapshot;
      const restoredSnap = await snapshotDb(restoredDb);
      const diffs = compareSnapshots(restoredSnap, prodSnap);
      console.log(JSON.stringify({ ok: diffs.length === 0, diffs }, null, 2));
      if (diffs.length > 0) process.exitCode = 1;
      return;
    }

    const prodUrl = positionals[1] ?? values.prod ?? loadEnv({ SERVICE: 'worker', ...process.env }).DATABASE_URL;
    if (!prodUrl || prodUrl === targetUrl) {
      throw new Error('Provide a separate production DB URL (<restored-db-url> <prod-db-url>) or --snapshot <file>');
    }
    const prodDb = connect(prodUrl, { max: 1 });
    try {
      const report = await verifyRestore(restoredDb, prodDb);
      console.log(JSON.stringify({
        ok: report.ok,
        diffs: report.diffs,
        tables_checked: Object.keys(report.restored.table_counts).length,
        ledger_sums: report.restored.ledger_sums,
      }, null, 2));
      if (!report.ok) process.exitCode = 1;
    } finally {
      await prodDb.close();
    }
  } finally {
    await restoredDb.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
