import { findLeaks } from '../billing/leaks.ts';
import type { Db } from '../db/client.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { localParts } from '../lib/time.ts';

export type HealthAlert = {
  key: string;
  severity: 'warn' | 'page';
  text: string;
};

const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const BIZ_START_MS = 10 * 3_600_000;
const BIZ_END_MS = 19 * 3_600_000;
const BIZ_DAY_MS = BIZ_END_MS - BIZ_START_MS;
const TWO_HOURS_MS = 2 * 3_600_000;

/** Milliseconds between `start` and `end` that fall within 10:00–19:00 India time (Asia/Kolkata). */
export function istBusinessMsBetween(start: Date, end: Date): number {
  const s = start.getTime() + IST_OFFSET_MS;
  const e = end.getTime() + IST_OFFSET_MS;
  if (e <= s) return 0;

  const startDay = Math.floor(s / DAY_MS);
  const endDay = Math.floor(e / DAY_MS);
  if (startDay === endDay) {
    const base = startDay * DAY_MS;
    return Math.max(0, Math.min(e, base + BIZ_END_MS) - Math.max(s, base + BIZ_START_MS));
  }

  const firstBase = startDay * DAY_MS;
  const lastBase = endDay * DAY_MS;
  const first = Math.max(0, firstBase + BIZ_END_MS - Math.max(s, firstBase + BIZ_START_MS));
  const middle = Math.max(0, endDay - startDay - 1) * BIZ_DAY_MS;
  const last = Math.max(0, Math.min(e, lastBase + BIZ_END_MS) - (lastBase + BIZ_START_MS));
  return first + middle + last;
}

function addDaysYmd(ymd: string, delta: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function detectNoMoneyProviders(msg: string): Array<'plivo' | 'sarvam' | 'deepgram' | 'openrouter'> {
  const out: Array<'plivo' | 'sarvam' | 'deepgram' | 'openrouter'> = [];
  if (/\b1010\b|\bplivo\b.*\b402\b|\b402\b.*\bplivo\b/i.test(msg)) out.push('plivo');
  if (/\bsarvam\b.*\b402\b|\b402\b.*\bsarvam\b/i.test(msg)) out.push('sarvam');
  if (/\bdeepgram\b.*\b402\b|\b402\b.*\bdeepgram\b/i.test(msg)) out.push('deepgram');
  if (/\bopenrouter\b.*\b402\b|\b402\b.*\bopenrouter\b|provider_no_money/i.test(msg)) out.push('openrouter');
  return out;
}

const PROVIDER_NAME: Record<'plivo' | 'sarvam' | 'deepgram' | 'openrouter', string> = {
  plivo: 'Plivo',
  sarvam: 'Sarvam',
  deepgram: 'Deepgram',
  openrouter: 'OpenRouter',
};

/** Evaluates all platform health alert rules from docs/03 §10 against the database at `now`. */
export async function evaluateAlerts(db: Db, now: Date): Promise<HealthAlert[]> {
  const alerts: HealthAlert[] = [];

  // 1. content latency p95, per language, 15 min > 2000 ms
  const latRows = await db.query<{ lang: string; p95_ms: number }>(
    `with samples as (
       select coalesce(ct.language, c.language) as lang,
              (ct.latency->>'first_content_sent')::float8 as ms
         from public.call_turns ct
         join public.calls c on c.id = ct.call_id
        where ct.role = 'agent'
          and jsonb_typeof(ct.latency->'first_content_sent') = 'number'
          and ct.created_at >= $1::timestamptz - interval '15 minutes'
          and ct.created_at <= $1::timestamptz
          and coalesce(ct.language, c.language) is not null
       union all
       select c.language as lang,
              (c.metrics->>'content_p95')::float8 as ms
         from public.calls c
        where c.language is not null
          and jsonb_typeof(c.metrics->'content_p95') = 'number'
          and coalesce(c.ended_at, c.created_at) >= $1::timestamptz - interval '15 minutes'
          and coalesce(c.ended_at, c.created_at) <= $1::timestamptz
          and not exists (
            select 1 from public.call_turns ct
             where ct.call_id = c.id
               and jsonb_typeof(ct.latency->'first_content_sent') = 'number'
          )
     )
     select lang, percentile_cont(0.95) within group (order by ms)::float8 as p95_ms
       from samples
      group by lang
     having percentile_cont(0.95) within group (order by ms) > 2000`,
    [now],
  );
  for (const r of latRows) {
    alerts.push({
      key: `latency:content_p95:${r.lang}`,
      severity: 'warn',
      text: `Content latency p95 for ${r.lang} is ${Math.round(r.p95_ms)} ms (> 2000 ms) over the last 15 min`,
    });
  }

  // 2. error_callback share, 15 min > 3%
  const [errRow] = await db.query<{ total: number; errs: number }>(
    `select count(*)::int as total,
            count(*) filter (where outcome = 'error_callback')::int as errs
       from public.calls
      where coalesce(ended_at, created_at) >= $1::timestamptz - interval '15 minutes'
        and coalesce(ended_at, created_at) <= $1::timestamptz
        and (status in ('completed', 'failed', 'busy', 'no_answer', 'canceled') or outcome = 'error_callback')`,
    [now],
  );
  if (errRow && errRow.total > 0 && errRow.errs * 100 > errRow.total * 3) {
    const pct = Math.round((errRow.errs / errRow.total) * 1000) / 10;
    alerts.push({
      key: 'calls:error_callback_share',
      severity: 'page',
      text: `Call error share is ${pct}% (${errRow.errs} of ${errRow.total} calls) in the last 15 min`,
    });
  }

  // 3. guardrail locked_fact or denied_being_ai (any in last 15 min)
  const [guardRow] = await db.query<{ locked_n: number; denied_n: number }>(
    `select count(*) filter (where 'locked_fact' = any(guardrail_hits))::int as locked_n,
            count(*) filter (where 'denied_being_ai' = any(guardrail_hits))::int as denied_n
       from public.call_turns
      where created_at >= $1::timestamptz - interval '15 minutes'
        and created_at <= $1::timestamptz
        and (guardrail_hits && array['locked_fact', 'denied_being_ai']::text[])`,
    [now],
  );
  if (guardRow && guardRow.locked_n > 0) {
    alerts.push({
      key: 'guardrail:locked_fact',
      severity: 'page',
      text: `Guardrail triggered locked_fact ${guardRow.locked_n} time(s) in the last 15 min`,
    });
  }
  if (guardRow && guardRow.denied_n > 0) {
    alerts.push({
      key: 'guardrail:denied_being_ai',
      severity: 'page',
      text: `Guardrail triggered denied_being_ai ${guardRow.denied_n} time(s) in the last 15 min`,
    });
  }

  // 4. job queue oldest ready job > 60 s
  const [readyRow] = await db.query<{ age_sec: number | null }>(
    `select extract(epoch from ($1::timestamptz - min(run_at)))::float8 as age_sec
       from public.job_queue
      where status = 'queued' and run_at <= $1::timestamptz`,
    [now],
  );
  if (readyRow?.age_sec !== null && readyRow?.age_sec !== undefined && readyRow.age_sec > 60) {
    alerts.push({
      key: 'queue:oldest_ready',
      severity: 'warn',
      text: `Job queue oldest ready job has been waiting ${Math.round(readyRow.age_sec)} s (> 60 s)`,
    });
  }

  // 5. dead jobs (any)
  const [deadRow] = await db.query<{ n: number }>(
    `select count(*)::int as n from public.job_queue where status = 'dead'`,
  );
  if (deadRow && deadRow.n > 0) {
    alerts.push({
      key: 'queue:dead_jobs',
      severity: 'page',
      text: `${deadRow.n} dead job(s) in job_queue need attention`,
    });
  }

  // 6. voice capacity used > 80%
  const [capRow] = await db.query<{ hb_active: number; capacity: number; db_active: number }>(
    `select coalesce((select sum(active_calls)::int from public.worker_heartbeats
                       where service = 'voice' and not draining and seen_at > $1::timestamptz - interval '90 seconds'), 0) as hb_active,
            coalesce((select sum(capacity)::int from public.worker_heartbeats
                       where service = 'voice' and not draining and seen_at > $1::timestamptz - interval '90 seconds'), 0) as capacity,
            coalesce((select count(*)::int from public.calls
                       where status in ('dialing', 'ringing', 'in_progress', 'transferring')), 0) as db_active`,
    [now],
  );
  if (capRow && capRow.capacity > 0) {
    const used = Math.max(capRow.hb_active, capRow.db_active);
    if (used * 100 > capRow.capacity * 80) {
      const pct = Math.round((used / capRow.capacity) * 100);
      alerts.push({
        key: 'voice:capacity',
        severity: 'warn',
        text: `Voice capacity used is ${pct}% (${used} of ${capRow.capacity} calls)`,
      });
    }
  }

  // 7. calls without a stream >= 3 in 10 min
  const [noStreamRow] = await db.query<{ n: number }>(
    `select count(*)::int as n
       from public.calls
      where answered_at is not null
        and stream_id is null
        and coalesce(error, '') not like 'provider_busy:%'
        and (status in ('completed', 'failed') or answered_at <= $1::timestamptz - interval '15 seconds')
        and coalesce(ended_at, answered_at) >= $1::timestamptz - interval '10 minutes'
        and coalesce(ended_at, answered_at) <= $1::timestamptz`,
    [now],
  );
  if (noStreamRow && noStreamRow.n >= 3) {
    alerts.push({
      key: 'voice:no_stream',
      severity: 'page',
      text: `${noStreamRow.n} answered calls had no audio stream in the last 10 min`,
    });
  }

  // 8. client credits low or used up
  const lowCreditRows = await db.query<{ tenant_id: string; name: string; credit_alert: 'low' | 'zero' }>(
    `select s.tenant_id, t.name, s.credit_alert
       from public.subscriptions s
       join public.tenants t on t.id = s.tenant_id
      where s.status = 'active'
        and t.status = 'active'
        and s.credit_alert in ('low', 'zero')
      order by t.name`,
  );
  for (const r of lowCreditRows) {
    alerts.push({
      key: `credits:client:${r.tenant_id}`,
      severity: 'warn',
      text: r.credit_alert === 'zero' ? `${r.name} has used up its credits` : `${r.name} is running low on credits`,
    });
  }

  // 9. credit request open > 2 hours counting 10:00–19:00 India time
  const openReqs = await db.query<{ id: string; tenant_name: string; created_at: Date }>(
    `select r.id, t.name as tenant_name, r.created_at
       from public.credit_requests r
       join public.tenants t on t.id = r.tenant_id
      where r.status = 'open'
        and r.created_at <= $1::timestamptz`,
    [now],
  );
  for (const r of openReqs) {
    const bizMs = istBusinessMsBetween(new Date(r.created_at), now);
    if (bizMs > TWO_HOURS_MS) {
      const mins = Math.round(bizMs / 60_000);
      alerts.push({
        key: `credits:request_overdue:${r.id}`,
        severity: 'warn',
        text: `Credit request from ${r.tenant_name} has been open for ${mins} business minutes (> 2 h IST 10:00–19:00)`,
      });
    }
  }

  // 10. Plivo 1010 or HTTP 402 from Plivo, Sarvam, Deepgram or OpenRouter
  const noMoneyProviders = new Set<'plivo' | 'sarvam' | 'deepgram' | 'openrouter'>();
  const auditNoMoney = await db.query<{ provider: string | null }>(
    `select detail->>'provider' as provider
       from public.audit_log
      where action = 'provider.no_money'
        and created_at >= $1::timestamptz - interval '15 minutes'
        and created_at <= $1::timestamptz`,
    [now],
  );
  for (const row of auditNoMoney) {
    if (row.provider === 'plivo' || row.provider === 'sarvam' || row.provider === 'deepgram' || row.provider === 'openrouter') {
      noMoneyProviders.add(row.provider);
    }
  }
  const errorRows = await db.query<{ msg: string }>(
    `select error as msg from public.calls
      where error is not null
        and coalesce(ended_at, created_at) >= $1::timestamptz - interval '15 minutes'
        and coalesce(ended_at, created_at) <= $1::timestamptz
        and error ~* '(1010|402|provider_no_money)'
     union all
     select last_error as msg from public.job_queue
      where last_error is not null
        and coalesce(finished_at, created_at) >= $1::timestamptz - interval '15 minutes'
        and coalesce(finished_at, created_at) <= $1::timestamptz
        and last_error ~* '(1010|402|provider_no_money)'`,
    [now],
  );
  for (const row of errorRows) {
    for (const p of detectNoMoneyProviders(row.msg)) noMoneyProviders.add(p);
  }
  for (const p of noMoneyProviders) {
    alerts.push({
      key: `provider:no_money:${p}`,
      severity: 'page',
      text: `${PROVIDER_NAME[p]} refused requests due to empty account balance (Plivo 1010 / HTTP 402)`,
    });
  }

  // 11. a leak with severity `act` (05 §8.4)
  const todayIst = localParts(now, 'Asia/Kolkata').date;
  const weekAgoIst = addDaysYmd(todayIst, -6);
  const leaks = await findLeaks(db, { from: weekAgoIst, to: todayIst }, now);
  for (const l of leaks) {
    if (l.severity !== 'act') continue;
    alerts.push({
      key: `leak:${l.key}:${l.tenant_id ?? 'platform'}`,
      severity: 'warn',
      text: l.text,
    });
  }

  return alerts;
}

/**
 * Compares current active alerts against `public.alert_states`, sending `notifyOwner`
 * once when each alert starts and once when it ends.
 */
export async function syncAlerts(
  deps: Deps,
  now = deps.now(),
): Promise<{ started: number; ended: number; active: number }> {
  const current = await evaluateAlerts(deps.db, now);
  const currentMap = new Map(current.map((a) => [a.key, a]));

  const { started, ended } = await deps.db.tx(async (tx) => {
    await tx.query('select pg_advisory_xact_lock(7302)');
    const open = await tx.query<{ key: string; severity: 'warn' | 'page'; text: string }>(
      `select key, severity, text from public.alert_states where resolved_at is null`,
    );
    const openKeys = new Set(open.map((r) => r.key));

    const toStart: HealthAlert[] = [];
    for (const a of current) {
      if (!openKeys.has(a.key)) toStart.push(a);
      await tx.query(
        `insert into public.alert_states (key, severity, text, started_at, last_seen_at, resolved_at)
         values ($1, $2, $3, $4, $4, null)
         on conflict (key) do update
         set severity = excluded.severity,
             text = excluded.text,
             started_at = case when public.alert_states.resolved_at is not null then excluded.started_at else public.alert_states.started_at end,
             last_seen_at = excluded.last_seen_at,
             resolved_at = null`,
        [a.key, a.severity, a.text, now],
      );
    }

    const toEnd: Array<{ key: string; text: string }> = [];
    for (const prev of open) {
      if (!currentMap.has(prev.key)) {
        toEnd.push({ key: prev.key, text: prev.text });
        await tx.query(
          `update public.alert_states
              set resolved_at = $2,
                  last_seen_at = $2
            where key = $1 and resolved_at is null`,
          [prev.key, now],
        );
      }
    }

    return { started: toStart, ended: toEnd };
  });

  for (const a of started) {
    await notifyOwner(deps, { key: a.key, severity: a.severity, text: a.text });
  }
  for (const a of ended) {
    await notifyOwner(deps, { key: `${a.key}:resolved`, severity: 'info', text: `Resolved: ${a.text}` });
  }

  return { started: started.length, ended: ended.length, active: current.length };
}
