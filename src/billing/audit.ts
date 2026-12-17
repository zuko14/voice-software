import { enqueue } from '../db/queue.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';

export type MoneyAuditIssue = {
  tenant_id: string;
  kind: 'monthly' | 'extra' | 'reserved' | 'unsettled_call' | 'call_without_cost';
  expected: number;
  found: number;
};

type AlertItem = {
  key: string;
  severity: 'info' | 'warn' | 'page';
  text: string;
};

const ENDED_MORE_THAN_2H_AGO = `(
  (c.ended_at is not null and c.ended_at < ($1::timestamptz - interval '2 hours'))
  or (
    c.ended_at is null
    and c.status in ('completed', 'failed', 'busy', 'no_answer', 'canceled')
    and c.created_at < ($1::timestamptz - interval '2 hours')
  )
)`;

/**
 * Job `money.audit` (nightly, 05 §8.4):
 * - Checks `monthly_left` and `extra_left` against `credit_ledger` sums; alerts owner, never auto-corrects.
 * - Checks `reserved` against unsettled `calls.reserved_credits` under the same lock order as `app.reserve_call`
 *   (`calls` first, then `subscriptions`), and corrects `reserved`.
 * - Re-queues `calls.bill` for calls ended > 2h ago and unsettled, and for answered calls ended > 2h ago without a Plivo cost row.
 * - Alerts owner if any approved `credit_requests` row lacks its `credit_ledger` topup entry or `revenue_ledger` invoice line.
 */
export async function auditMoney(deps: Deps, now: Date): Promise<MoneyAuditIssue[]> {
  const issues: MoneyAuditIssue[] = [];
  const alerts: AlertItem[] = [];

  const subs = await deps.db.query<{ tenant_id: string }>(
    `select tenant_id from public.subscriptions order by tenant_id`,
  );

  for (const { tenant_id: tenantId } of subs) {
    await deps.db.tx(async (tx) => {
      // Lock order matches app.reserve_call / app.settle_call: calls first, then subscriptions.
      await tx.query(
        `select id
           from public.calls
          where tenant_id = $1
            and credits_settled_at is null
          order by id
          for update`,
        [tenantId],
      );

      const [sub] = await tx.query<{
        monthly_left: number;
        extra_left: number;
        reserved: number;
        tenant_name: string;
      }>(
        `select s.monthly_left, s.extra_left, s.reserved, t.name as tenant_name
           from public.subscriptions s
           join public.tenants t on t.id = s.tenant_id
          where s.tenant_id = $1
          for update of s`,
        [tenantId],
      );
      if (!sub) return;

      // Re-read unsettled reserved_credits AFTER locking subscriptions so a concurrent reserve_call
      // that committed between our calls scan and subscriptions lock cannot cause a phantom mismatch.
      const [reservedRow] = await tx.query<{ reserved_sum: number }>(
        `select coalesce(sum(reserved_credits), 0)::bigint as reserved_sum
           from public.calls
          where tenant_id = $1
            and credits_settled_at is null`,
        [tenantId],
      );

      const [sums] = await tx.query<{ monthly_sum: number; extra_sum: number }>(
        `select coalesce(sum(credits) filter (where bucket = 'monthly'), 0)::bigint as monthly_sum,
                coalesce(sum(credits) filter (where bucket = 'extra'), 0)::bigint as extra_sum
           from public.credit_ledger
          where tenant_id = $1`,
        [tenantId],
      );
      const monthlyExpected = sums?.monthly_sum ?? 0;
      const extraExpected = sums?.extra_sum ?? 0;

      if (sub.monthly_left !== monthlyExpected) {
        issues.push({
          tenant_id: tenantId,
          kind: 'monthly',
          expected: monthlyExpected,
          found: sub.monthly_left,
        });
        alerts.push({
          key: `money.audit:monthly:${tenantId}`,
          severity: 'page',
          text: `${sub.tenant_name} monthly credits (${sub.monthly_left}) do not match credit_ledger (${monthlyExpected})`,
        });
      }

      if (sub.extra_left !== extraExpected) {
        issues.push({
          tenant_id: tenantId,
          kind: 'extra',
          expected: extraExpected,
          found: sub.extra_left,
        });
        alerts.push({
          key: `money.audit:extra:${tenantId}`,
          severity: 'page',
          text: `${sub.tenant_name} extra credits (${sub.extra_left}) do not match credit_ledger (${extraExpected})`,
        });
      }

      const reservedExpected = reservedRow?.reserved_sum ?? 0;
      if (sub.reserved !== reservedExpected) {
        await tx.query(
          `update public.subscriptions set reserved = $2 where tenant_id = $1`,
          [tenantId, reservedExpected],
        );
        issues.push({
          tenant_id: tenantId,
          kind: 'reserved',
          expected: reservedExpected,
          found: sub.reserved,
        });
        alerts.push({
          key: `money.audit:reserved:${tenantId}`,
          severity: 'warn',
          text: `${sub.tenant_name} reserved credits (${sub.reserved}) corrected to ${reservedExpected}`,
        });
      }
    });
  }

  const queuedCallIds = new Set<string>();

  // Calls ended more than 2h ago and not settled -> re-queue calls.bill
  const unsettledCalls = await deps.db.query<{ id: string; tenant_id: string; tenant_name: string }>(
    `select c.id, c.tenant_id, t.name as tenant_name
       from public.calls c
       join public.tenants t on t.id = c.tenant_id
      where c.credits_settled_at is null
        and ${ENDED_MORE_THAN_2H_AGO}
      order by c.tenant_id, c.created_at, c.id`,
    [now],
  );
  const unsettledByTenant = new Map<string, { name: string; count: number }>();
  for (const row of unsettledCalls) {
    if (!queuedCallIds.has(row.id)) {
      queuedCallIds.add(row.id);
      await enqueue(deps.db, 'calls.bill', { call_id: row.id }, {
        tenantId: row.tenant_id,
        dedupe: row.id,
        runAt: now,
      });
    }
    const entry = unsettledByTenant.get(row.tenant_id);
    if (entry) entry.count++;
    else unsettledByTenant.set(row.tenant_id, { name: row.tenant_name, count: 1 });
  }
  for (const [tenantId, info] of unsettledByTenant) {
    issues.push({
      tenant_id: tenantId,
      kind: 'unsettled_call',
      expected: 0,
      found: info.count,
    });
    alerts.push({
      key: `money.audit:unsettled_call:${tenantId}`,
      severity: 'warn',
      text: `${info.name} has ${info.count} unsettled call(s) ended more than 2 hours ago`,
    });
  }

  // Answered calls ended more than 2h ago without a Plivo telephony cost row -> re-queue calls.bill
  const callsWithoutCost = await deps.db.query<{ id: string; tenant_id: string; tenant_name: string }>(
    `select c.id, c.tenant_id, t.name as tenant_name
       from public.calls c
       join public.tenants t on t.id = c.tenant_id
      where c.answered_at is not null
        and ${ENDED_MORE_THAN_2H_AGO}
        and not exists (
          select 1
            from public.provider_cost_events e
           where e.provider = 'plivo'
             and e.service = 'telephony'
             and (
               (e.call_id = c.id and e.purpose = 'call')
               or (c.provider_call_uuid is not null and e.idempotency_key = 'plivo:' || c.provider_call_uuid)
             )
        )
      order by c.tenant_id, c.created_at, c.id`,
    [now],
  );
  const noCostByTenant = new Map<string, { name: string; count: number }>();
  for (const row of callsWithoutCost) {
    if (!queuedCallIds.has(row.id)) {
      queuedCallIds.add(row.id);
      await enqueue(deps.db, 'calls.bill', { call_id: row.id }, {
        tenantId: row.tenant_id,
        dedupe: row.id,
        runAt: now,
      });
    }
    const entry = noCostByTenant.get(row.tenant_id);
    if (entry) entry.count++;
    else noCostByTenant.set(row.tenant_id, { name: row.tenant_name, count: 1 });
  }
  for (const [tenantId, info] of noCostByTenant) {
    issues.push({
      tenant_id: tenantId,
      kind: 'call_without_cost',
      expected: 0,
      found: info.count,
    });
    alerts.push({
      key: `money.audit:call_without_cost:${tenantId}`,
      severity: 'warn',
      text: `${info.name} has ${info.count} answered call(s) without a Plivo cost row`,
    });
  }

  // Every approved credit request must have its credit_ledger topup entry and its revenue_ledger invoice line.
  const brokenRequests = await deps.db.query<{
    id: string;
    tenant_id: string;
    tenant_name: string;
    missing_credits: boolean;
    missing_invoice: boolean;
  }>(
    `select r.id,
            r.tenant_id,
            t.name as tenant_name,
            not exists (
              select 1
                from public.credit_ledger l
               where l.tenant_id = r.tenant_id
                 and l.kind = 'topup'
                 and l.ref = 'request:' || r.id
                 and (
                   (r.granted_credits is not null and l.credits = r.granted_credits)
                   or (r.granted_credits is null and l.credits > 0)
                 )
            ) as missing_credits,
            (
              not exists (
                select 1
                  from public.audit_log a
                 where a.tenant_id = r.tenant_id
                   and a.action = 'credit.request.approve'
                   and a.target = 'credit_requests:' || r.id
                   and coalesce((a.detail->'new'->>'amount_paise')::bigint, 1) = 0
              )
              and not exists (
                select 1
                  from public.revenue_ledger rl
                 where rl.tenant_id = r.tenant_id
                   and rl.kind = 'topup'
                   and rl.ref = 'request:' || r.id
                   and not exists (
                     select 1
                       from public.audit_log a
                      where a.tenant_id = r.tenant_id
                        and a.action = 'credit.request.approve'
                        and a.target = 'credit_requests:' || r.id
                        and (a.detail->'new'->>'amount_paise') is not null
                        and rl.amount_paise <> (a.detail->'new'->>'amount_paise')::bigint
                   )
              )
            ) as missing_invoice
       from public.credit_requests r
       join public.tenants t on t.id = r.tenant_id
      where r.status = 'approved'
      order by r.created_at, r.id`,
  );
  for (const r of brokenRequests) {
    if (!r.missing_credits && !r.missing_invoice) continue;
    const missing = [r.missing_credits ? 'credit_ledger' : null, r.missing_invoice ? 'revenue_ledger' : null]
      .filter((x): x is string => x !== null)
      .join(' and ');
    log.error({ requestId: r.id, tenantId: r.tenant_id, missingCredits: r.missing_credits, missingInvoice: r.missing_invoice }, 'approved credit request missing ledger entry');
    alerts.push({
      key: `money.audit:request:${r.id}`,
      severity: 'page',
      text: `Approved credit request ${r.id} for ${r.tenant_name} is missing its ${missing} entry`,
    });
  }

  for (const alert of alerts) {
    await notifyOwner(deps, alert);
  }

  return issues;
}
