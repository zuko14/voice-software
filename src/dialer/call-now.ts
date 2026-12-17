import type { z } from 'zod';
import type { AgentSpec } from '../contracts/agent-spec.ts';
import type { CallNow } from '../contracts/api.ts';
import type { BlockReason } from '../contracts/common.ts';
import { upsertLeads } from '../leads/dedupe.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log, maskPhone } from '../lib/log.ts';
import { normalizePhone } from '../lib/phone.ts';
import { ProviderBusy } from '../telephony/plivo.ts';

const DIAL_LOCK_KEY = 4207001;
const RING_SEC = 30;
const AUTH_PAUSE_MS = 3_600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NO_CREDITS_TEXT = 'Your credits are used up. Calling is paused and nothing is lost. Ask for more credits and your campaigns go on.';
const PROVIDER_TEXT = 'Something went wrong on the phone network. We are trying again.';
const NO_CAPACITY_TEXT = 'All your lines are busy. This call is queued and starts as soon as one is free.';

const BLOCK_TEXT: Record<z.infer<typeof BlockReason>, string> = {
  dnc: "This person asked not to be called. We can't dial them.",
  outside_legal_hours: "Calls to this person are allowed only between the legal hours. We'll try in the next window.",
  number_series_not_allowed: "This caller ID isn't approved for this type of call. Ask your account manager for a 140-series number.",
  a2p_not_declared: "This number hasn't been declared for automated calling yet. Your account manager is handling it.",
  inquiry_expired: 'This enquiry is more than 7 days old. Get fresh consent before calling.',
  no_credits: NO_CREDITS_TEXT,
  tenant_inactive: 'This account is not active right now.',
  kyc_pending: 'Account verification is still pending before calls can be placed.',
  lead_invalid: 'This phone number or lead is not valid for calling.',
  purpose_unknown: 'This call purpose is not configured.',
  number_unavailable: 'This caller ID is not active right now.',
  dnd_registered: 'This person is on the Do Not Disturb registry and has not given explicit consent.',
  dnd_unchecked: 'This person needs a DND check or explicit consent before promotional calls.',
  no_service_relationship: 'There is no active service relationship or consent to place this call.',
  daily_attempt_cap: 'We have already reached the daily call limit for this person.',
};

function blockMessage(reason: string): string {
  return (BLOCK_TEXT as Record<string, string>)[reason] ?? 'This call is blocked by compliance rules.';
}

function isPauseAccountError(err: unknown): boolean {
  if (!(err instanceof AppError) || !err.details || typeof err.details !== 'object') return false;
  const d = err.details as { pauseAccount?: boolean; status?: number };
  return d.pauseAccount === true || d.status === 401;
}

type PreparedCall = {
  callId: string;
  telephonyAccountId: string;
  from: string;
  to: string;
  maxSeconds: number;
  mayTransfer: boolean;
};

/** Places a single outbound call immediately, enforcing the same compliance gate, caps, and lock as campaigns. */
export async function callNow(
  deps: Deps,
  tenantId: string,
  body: z.infer<typeof CallNow>,
  by: string,
): Promise<{ id: string }> {
  const phoneE164 = normalizePhone(body.phone);
  if (!phoneE164) {
    throw new AppError('validation_failed', 'Enter a valid phone number', {
      in: 'body',
      issues: [{ path: 'phone', message: 'Invalid phone number' }],
    });
  }

  const now = deps.now();
  const prepared = await deps.db.tx<PreparedCall>(async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [DIAL_LOCK_KEY]);

    const [agent] = await tx.query<{
      id: string;
      status: string;
      live_version_id: string | null;
      spec: AgentSpec | null;
    }>(
      `select a.id, a.status, a.live_version_id, v.spec
       from public.agents a
       left join public.agent_versions v on v.id = a.live_version_id and v.tenant_id = a.tenant_id
       where a.tenant_id = $1 and a.id = $2`,
      [tenantId, body.agent_id],
    );
    if (!agent) throw new AppError('not_found', 'Not found');
    if (agent.status === 'archived' || !agent.live_version_id || !agent.spec) {
      throw new AppError('validation_failed', 'Publish this agent before making calls');
    }

    const mission = agent.spec.missions?.find((m) => m.id === body.mission);
    if (!mission) throw new AppError('validation_failed', 'Unknown mission for this agent');
    if (mission.direction === 'inbound') {
      throw new AppError('validation_failed', 'This job only answers incoming calls');
    }

    const [pn] = await tx.query<{
      id: string;
      e164: string;
      telephony_account_id: string;
      series: string;
    }>(
      `select id, e164, telephony_account_id, series
       from public.phone_numbers
       where id = $1 and tenant_id = $2`,
      [body.phone_number_id, tenantId],
    );
    if (!pn) throw new AppError('not_found', 'Not found');

    const [acct] = await tx.query<{
      acct_max: number;
      series_cap: number | null;
      tokens: number;
      paused_until: Date | null;
    }>(
      `update public.telephony_accounts a
       set tokens = least(a.bucket_capacity, a.tokens + greatest(0, extract(epoch from $2::timestamptz - a.refilled_at)) * a.refill_per_sec),
           refilled_at = greatest(a.refilled_at, $2::timestamptz)
       where a.id = $1
       returning a.max_concurrent_calls as acct_max, (a.series_max ->> $3)::int as series_cap, a.tokens, a.paused_until`,
      [pn.telephony_account_id, now, pn.series],
    );
    if (!acct) throw new AppError('not_found', 'Not found');
    if (acct.paused_until && acct.paused_until.getTime() > now.getTime()) {
      throw new AppError('provider_error', PROVIDER_TEXT);
    }

    const activePerson = await tx.query(
      `select 1 from public.calls
       where tenant_id = $1 and customer_phone = $2 and direction = 'outbound'
         and status in ('dialing', 'ringing', 'in_progress', 'transferring')
       limit 1`,
      [tenantId, phoneE164],
    );
    if (activePerson.length) {
      throw new AppError('conflict', 'This person is already on a call');
    }

    const [limits] = await tx.query<{
      max_concurrent_calls: number;
      inbound_reserved_lines: number;
      max_daily_calls: number;
    }>(
      `select max_concurrent_calls, inbound_reserved_lines, max_daily_calls
       from public.tenant_limits
       where tenant_id = $1`,
      [tenantId],
    );

    const [counts] = await tx.query<{
      acct_active: number;
      series_active: number;
      tenant_active: number;
      tenant_outbound_active: number;
      tenant_daily: number;
    }>(
      `select
         (select count(*)::int from public.calls where telephony_account_id = $2 and status in ('dialing','ringing','in_progress','transferring')) as acct_active,
         (select count(*)::int from public.calls x join public.phone_numbers xn on xn.id = x.phone_number_id
          where x.telephony_account_id = $2 and xn.series = $3 and x.status in ('dialing','ringing','in_progress','transferring')) as series_active,
         (select count(*)::int from public.calls where tenant_id = $1 and status in ('dialing','ringing','in_progress','transferring')) as tenant_active,
         (select count(*)::int from public.calls where tenant_id = $1 and direction = 'outbound' and status in ('dialing','ringing','in_progress','transferring')) as tenant_outbound_active,
         (select count(*)::int from public.calls where tenant_id = $1 and direction = 'outbound' and created_at >= $4::timestamptz - interval '24 hours') as tenant_daily`,
      [tenantId, pn.telephony_account_id, pn.series, now],
    );

    if (acct.tokens < 1 || (counts?.acct_active ?? 0) >= acct.acct_max) {
      throw new AppError('no_capacity', NO_CAPACITY_TEXT);
    }
    if (acct.series_cap !== null && (counts?.series_active ?? 0) >= acct.series_cap) {
      throw new AppError('no_capacity', NO_CAPACITY_TEXT);
    }
    if (limits) {
      if ((counts?.tenant_active ?? 0) >= limits.max_concurrent_calls) {
        throw new AppError('no_capacity', NO_CAPACITY_TEXT);
      }
      if (limits.inbound_reserved_lines > 0 && (counts?.tenant_outbound_active ?? 0) >= limits.max_concurrent_calls - limits.inbound_reserved_lines) {
        throw new AppError('no_capacity', NO_CAPACITY_TEXT);
      }
      if ((counts?.tenant_daily ?? 0) >= limits.max_daily_calls) {
        throw new AppError('limit_reached', 'You have reached your daily call limit');
      }
    }

    await upsertLeads(tx, {
      tenantId,
      batchId: null,
      consent: { basis: body.consent_basis, at: now, proof: body.consent_note },
      rows: [{ phone: phoneE164, name: body.name.trim(), attributes: {} }],
    });
    const [lead] = await tx.query<{ id: string }>(
      `select id from public.leads where tenant_id = $1 and phone_e164 = $2`,
      [tenantId, phoneE164],
    );
    if (!lead) throw new AppError('internal_error', 'Could not record lead');

    const [gate] = await tx.query<{ reason: string | null }>(
      `select app.dial_block_reason($1, $2, $3, $4, $5::timestamptz) as reason`,
      [tenantId, lead.id, pn.id, mission.purpose, now],
    );
    const reason = gate?.reason ?? null;
    if (reason === 'no_credits') {
      throw new AppError('no_credits', NO_CREDITS_TEXT);
    }
    if (reason !== null) {
      throw new AppError('call_blocked', blockMessage(reason), { reason });
    }

    let versionId = agent.live_version_id;
    let expId: string | null = null;
    let chosenArm: 'control' | 'candidate' | null = null;
    const [exp] = await tx.query<{
      id: string;
      control_version_id: string;
      candidate_version_id: string;
      candidate_share: number;
    }>(
      `select id, control_version_id, candidate_version_id, candidate_share
       from public.experiments
       where tenant_id = $1 and agent_id = $2 and status = 'running'`,
      [tenantId, agent.id],
    );
    if (exp) {
      const [prev] = await tx.query<{ arm: 'control' | 'candidate' }>(
        `select arm from public.calls
         where tenant_id = $1 and experiment_id = $2 and lead_id = $3 and arm is not null
         order by created_at desc limit 1`,
        [tenantId, exp.id, lead.id],
      );
      if (prev) {
        chosenArm = prev.arm;
      } else {
        const [armRow] = await tx.query<{ pick: boolean }>(
          `select ((('x' || substr(md5($1::text || $2::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0 < $3) as pick`,
          [lead.id, exp.id, exp.candidate_share],
        );
        chosenArm = armRow?.pick ? 'candidate' : 'control';
      }
      expId = exp.id;
      versionId = chosenArm === 'candidate' ? exp.candidate_version_id : exp.control_version_id;
    }

    const [call] = await tx.query<{ id: string }>(
      `insert into public.calls (
         tenant_id, direction, lead_id, agent_id, agent_version_id, mission,
         phone_number_id, telephony_account_id, customer_phone, status, experiment_id, arm, created_at
       )
       values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, 'dialing', $9, $10, $11::timestamptz)
       returning id`,
      [tenantId, lead.id, agent.id, versionId, body.mission, pn.id, pn.telephony_account_id, phoneE164, expId, chosenArm, now],
    );
    const [resv] = await tx.query<{ max_seconds: number | null }>(
      `select app.reserve_call($1) as max_seconds`,
      [call!.id],
    );
    if (resv?.max_seconds === null || resv?.max_seconds === undefined) {
      throw new AppError('no_credits', NO_CREDITS_TEXT);
    }

    await tx.query(`update public.telephony_accounts set tokens = tokens - 1 where id = $1`, [pn.telephony_account_id]);

    const actorIsUuid = UUID_RE.test(by);
    await tx.query(
      `insert into public.audit_log (tenant_id, actor_kind, actor_user_id, action, target, detail)
       values ($1, $2, $3, 'call.allowed', $4, $5::jsonb)`,
      [
        tenantId,
        actorIsUuid ? 'user' : 'system',
        actorIsUuid ? by : null,
        `calls:${call!.id}`,
        JSON.stringify({
          purpose: mission.purpose,
          consent_basis: body.consent_basis,
          consent_note: body.consent_note,
          lead_id: lead.id,
          phone_number_id: pn.id,
        }),
      ],
    );

    return {
      callId: call!.id,
      telephonyAccountId: pn.telephony_account_id,
      from: pn.e164,
      to: phoneE164,
      maxSeconds: resv.max_seconds,
      mayTransfer: Boolean(agent.spec.transfer?.enabled),
    };
  });

  // Place the call outside the transaction so no DB connection is held waiting on Plivo.
  let requestUuid: string;
  try {
    ({ requestUuid } = await deps.telephony.placeCall(prepared.telephonyAccountId, {
      from: prepared.from,
      to: prepared.to,
      callId: prepared.callId,
      ringSec: RING_SEC,
      maxSec: prepared.maxSeconds,
      mayTransfer: prepared.mayTransfer,
      amd: false,
    }));
  } catch (err) {
    const errAt = deps.now();
    if (err instanceof ProviderBusy) {
      const pausedUntil = new Date(errAt.getTime() + err.retryAfterMs);
      await deps.db.query(
        `update public.telephony_accounts
         set paused_until = greatest(coalesce(paused_until, $2::timestamptz), $2::timestamptz)
         where id = $1`,
        [prepared.telephonyAccountId, pausedUntil],
      );
      if (err.maybePlaced) {
        log.warn({ callId: prepared.callId, phone: maskPhone(prepared.to) }, 'call-now plivo timeout: leaving dialing for reaper');
        return { id: prepared.callId };
      }
      await failDialedCall(deps, prepared.callId, errAt, `provider_busy: ${err.message}`);
      throw new AppError('provider_error', PROVIDER_TEXT);
    }

    if (isPauseAccountError(err)) {
      const pausedUntil = new Date(errAt.getTime() + AUTH_PAUSE_MS);
      await deps.db.query(
        `update public.telephony_accounts
         set paused_until = greatest(coalesce(paused_until, $2::timestamptz), $2::timestamptz)
         where id = $1`,
        [prepared.telephonyAccountId, pausedUntil],
      );
      void notifyOwner(deps, {
        key: `plivo:auth:${prepared.telephonyAccountId}`,
        severity: 'page',
        text: `Plivo authentication failed (401); telephony account ${prepared.telephonyAccountId} paused`,
      });
      await failDialedCall(deps, prepared.callId, errAt, err instanceof Error ? err.message : String(err));
      throw new AppError('provider_error', PROVIDER_TEXT);
    }

    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ callId: prepared.callId, phone: maskPhone(prepared.to), err: msg }, 'callNow placeCall failed');
    await failDialedCall(deps, prepared.callId, errAt, msg);
    if (err instanceof AppError) throw err;
    throw new AppError('provider_error', PROVIDER_TEXT);
  }

  try {
    await deps.db.query(
      `update public.calls set provider_request_id = coalesce(provider_request_id, $1) where id = $2`,
      [requestUuid || null, prepared.callId],
    );
  } catch (err) {
    log.warn({ callId: prepared.callId, err: err instanceof Error ? err.message : String(err) }, 'failed to save provider_request_id');
  }

  return { id: prepared.callId };
}

async function failDialedCall(deps: Deps, callId: string, at: Date, error: string): Promise<void> {
  await deps.db.query(
    `update public.calls
     set status = 'failed',
         ended_at = coalesce(ended_at, $2::timestamptz),
         ended_by = coalesce(ended_by, 'system'),
         outcome = coalesce(outcome, 'error_callback'),
         error = coalesce(error, $3)
     where id = $1 and status = 'dialing'`,
    [callId, at, error.slice(0, 500)],
  );
}
