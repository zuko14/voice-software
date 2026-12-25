import { PLIVO_HANGUP } from '../contracts/plivo.ts';
import { enqueue } from '../db/queue.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { applyPlivoHangupAction, handleCallEnded } from './retry.ts';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);

type ReapedRow = {
  id: string;
  tenant_id: string;
  telephony_account_id: string;
  provider_call_uuid: string | null;
  status: string;
};

/**
 * Job `calls.reap` (runs every minute):
 * - fails calls stuck in dialing/ringing > 3 min, in_progress > max_call_seconds + 120 s,
 *   or whose voice worker_id has had no heartbeat for > 30 s; completes transferring calls > 2 h
 * - hangs up reaped active calls at Plivo
 * - advances campaign_leads via nextLeadState (scheduling the 2-min reconnect if customer spoke)
 * - enqueues `calls.reconcile` for any non-terminal call older than 5 min with a Plivo CallUUID
 */
export async function reapCalls(deps: Deps): Promise<{ reaped: number; reconciled: number }> {
  const now = deps.now();

  const dead = await deps.db.query<ReapedRow>(
    `update public.calls c
     set ended_at = coalesce(c.ended_at, $1::timestamptz),
         ended_by = coalesce(c.ended_by, 'system'),
         error = coalesce(c.error, case
           when c.status in ('dialing', 'ringing', 'in_progress') and c.worker_id is not null
                and not exists (
                  select 1 from public.worker_heartbeats wh
                  where wh.worker_id = c.worker_id
                    and wh.seen_at >= $1::timestamptz - interval '30 seconds'
                )
             then 'reaped: worker heartbeat stale'
           else 'reaped: no progress'
         end),
         status = case when c.status = 'transferring' then 'completed' else 'failed' end,
         outcome = coalesce(c.outcome, case when c.status = 'transferring' then 'transferred' else 'error_callback' end)
     from public.tenant_limits li
     where li.tenant_id = c.tenant_id
       and (
         (c.status in ('dialing', 'ringing') and c.created_at < $1::timestamptz - interval '3 minutes')
         or (c.status = 'in_progress' and coalesce(c.answered_at, c.created_at) < $1::timestamptz - make_interval(secs => li.max_call_seconds + 120))
         or (c.status = 'transferring' and coalesce(c.answered_at, c.created_at) < $1::timestamptz - interval '2 hours')
         or (
           c.status in ('dialing', 'ringing', 'in_progress')
           and c.worker_id is not null
           and not exists (
             select 1 from public.worker_heartbeats wh
             where wh.worker_id = c.worker_id
               and wh.seen_at >= $1::timestamptz - interval '30 seconds'
           )
         )
       )
     returning c.id, c.tenant_id, c.telephony_account_id, c.provider_call_uuid, c.status`,
    [now],
  );

  for (const row of dead) {
    if (row.provider_call_uuid && row.status !== 'completed') {
      await deps.telephony.hangUp(row.telephony_account_id, row.provider_call_uuid).catch((err) => {
        log.warn({ callId: row.id, err: String(err) }, 'reap_hangup_failed');
      });
    }
    await handleCallEnded(deps, row.id, { saidGoodbye: row.status === 'completed' }).catch((err) => {
      log.warn({ callId: row.id, err: String(err) }, 'reap_call_ended_failed'); // found again below
    });
  }

  // A call that ended while the process that ran it could not tell the campaign (crash, database error): its lead would wait for ever.
  const forgotten = await deps.db.query<{ id: string }>(
    `select c.id
     from public.campaign_leads cl
     join public.calls c on c.id = cl.last_call_id
     where cl.state in ('dialing', 'in_call')
       and c.status in ('completed', 'failed', 'busy', 'no_answer', 'canceled')
       and coalesce(c.ended_at, c.created_at) < $1::timestamptz - interval '2 minutes'
     limit 200`,
    [now],
  );
  for (const f of forgotten) {
    await handleCallEnded(deps, f.id).catch((err) => { log.warn({ callId: f.id, err: String(err) }, 'reap_call_ended_failed'); });
  }

  // Enqueue reconciliation for any lingering non-terminal call >= 5 minutes old
  const stale = await deps.db.query<{ id: string; tenant_id: string }>(
    `select id, tenant_id
     from public.calls
     where status in ('dialing', 'ringing', 'in_progress')
       and created_at <= $1::timestamptz - interval '5 minutes'
       and provider_call_uuid is not null`,
    [now],
  );
  for (const s of stale) {
    await enqueue(deps.db, 'calls.reconcile', { call_id: s.id }, {
      tenantId: s.tenant_id,
      dedupe: `reconcile:${s.id}`,
      runAt: now,
    }).catch(() => {});
  }

  return { reaped: dead.length, reconciled: stale.length };
}

/**
 * Job `calls.reconcile`: asks Plivo for the true status and duration of a call that has no final status,
 * updates `calls`, runs any `PLIVO_HANGUP` side effects, and advances `campaign_leads`.
 */
export async function reconcileCall(deps: Deps, callId: string): Promise<void> {
  const [call] = await deps.db.query<{
    id: string;
    tenant_id: string;
    lead_id: string | null;
    phone_number_id: string;
    telephony_account_id: string;
    provider_call_uuid: string | null;
    status: string;
    answered_at: Date | null;
    created_at: Date;
  }>(
    `select id, tenant_id, lead_id, phone_number_id, telephony_account_id, provider_call_uuid, status, answered_at, created_at
     from public.calls
     where id = $1`,
    [callId],
  );
  if (!call || TERMINAL_STATUSES.has(call.status)) return;

  const now = deps.now();

  if (!call.provider_call_uuid) {
    if (now.getTime() - call.created_at.getTime() >= 5 * 60_000) {
      await deps.db.query(
        `update public.calls
         set status = 'failed',
             ended_at = coalesce(ended_at, $2::timestamptz),
             ended_by = coalesce(ended_by, 'system'),
             outcome = coalesce(outcome, 'error_callback'),
             error = coalesce(error, 'reconcile: missing provider_call_uuid')
         where id = $1 and status not in ('completed','failed','busy','no_answer','canceled')`,
        [call.id, now],
      );
      await handleCallEnded(deps, call.id);
    }
    return;
  }

  const rec = await deps.telephony.record(call.telephony_account_id, call.provider_call_uuid);
  if (!rec) return;

  const mapped = rec.hangup_cause_code != null ? PLIVO_HANGUP[rec.hangup_cause_code] : undefined;
  const hasEnded = Boolean(rec.end_time) || rec.hangup_cause_code != null || mapped !== undefined;
  if (!hasEnded) return;

  const nextStatus = mapped
    ? mapped.status
    : (rec.answer_time || call.answered_at || rec.bill_duration > 0 ? 'completed' : 'failed');
  const parsedEnd = rec.end_time ? new Date(rec.end_time) : null;
  const endedAt = parsedEnd && !Number.isNaN(parsedEnd.getTime()) ? parsedEnd : now;
  const parsedAns = rec.answer_time ? new Date(rec.answer_time) : null;
  const answeredAt = parsedAns && !Number.isNaN(parsedAns.getTime()) ? parsedAns : null;
  const dur = rec.call_duration ?? rec.bill_duration;

  const updated = await deps.db.query<{ id: string }>(
    `update public.calls
     set status = $2,
         ended_at = coalesce(ended_at, $3::timestamptz),
         ended_by = coalesce(ended_by, 'provider'),
         answered_at = coalesce(answered_at, $4::timestamptz),
         duration_sec = coalesce(duration_sec, $5),
         billed_sec = coalesce(billed_sec, $6)
     where id = $1 and status not in ('completed','failed','busy','no_answer','canceled')
     returning id`,
    [call.id, nextStatus, endedAt, answeredAt, Math.round(dur), Math.round(rec.bill_duration)],
  );

  if (updated.length > 0) {
    await applyPlivoHangupAction(deps, {
      callId: call.id,
      tenantId: call.tenant_id,
      leadId: call.lead_id,
      phoneNumberId: call.phone_number_id,
      telephonyAccountId: call.telephony_account_id,
      causeCode: rec.hangup_cause_code,
      causeName: rec.hangup_cause_name,
      now,
    });
    await handleCallEnded(deps, call.id);
  }
}
