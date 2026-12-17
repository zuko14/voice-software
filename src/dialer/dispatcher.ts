import { enqueue } from '../db/queue.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log, maskPhone } from '../lib/log.ts';
import { emit as emitWebhook } from '../omni/webhooks.ts';
import { ProviderBusy } from '../telephony/plivo.ts';
import { completeFinishedCampaigns } from './campaigns.ts';
import { checkQuality } from './quality.ts';

const CLAIM_LIMIT = 20;
const RING_SEC = 30;
const DEFAULT_POLL_MS = 1000;
const AUTH_PAUSE_MS = 3_600_000;
const NO_STREAM_STREAK = 5;

type ClaimedDial = {
  call_id: string;
  tenant_id: string;
  campaign_id: string;
  campaign_lead_id: string;
  lead_id: string;
  customer_phone: string;
  phone_number_id: string;
  telephony_account_id: string;
  agent_version_id: string;
  mission: string;
  max_seconds: number;
};

type RetryPolicy = { max_attempts?: number; failed_min?: number[] };

function isPauseAccountError(err: unknown): boolean {
  if (!(err instanceof AppError) || !err.details || typeof err.details !== 'object') return false;
  const d = err.details as { pauseAccount?: boolean; status?: number };
  return d.pauseAccount === true || d.status === 401;
}

async function pauseProviderStreaks(deps: Deps): Promise<void> {
  const paused = await deps.db.query<{ id: string; tenant_id: string; name: string; last_created_at: Date; last_call_id: string }>(
    `with last_pause as (
       select distinct on (target)
              target,
              (detail->>'last_created_at')::timestamptz as cutoff_at,
              (detail->>'last_call_id')::uuid as cutoff_id
       from public.audit_log
       where action = 'campaign.provider_paused'
       order by target, created_at desc, id desc
     ),
     recent as (
       select c.campaign_id, c.id as call_id, c.created_at, c.stream_id,
              row_number() over (partition by c.campaign_id order by c.created_at desc, c.id desc) as rn
       from public.calls c
       join public.campaigns ca on ca.id = c.campaign_id
       left join last_pause lp on lp.target = 'campaign:' || ca.id
       where ca.status = 'running'
         and c.direction = 'outbound'
         and c.status in ('completed', 'failed')
         and coalesce(c.error, '') not like 'provider_busy:%'
         and (lp.cutoff_at is null or (c.created_at, c.id) > (lp.cutoff_at, lp.cutoff_id))
     ),
     streaks as (
       select campaign_id,
              count(*)::int as n,
              count(*) filter (where stream_id is null)::int as no_stream,
              max(created_at) as last_created_at,
              (array_agg(call_id order by created_at desc, call_id desc))[1] as last_call_id
       from recent
       where rn <= $1
       group by campaign_id
     )
     update public.campaigns ca
     set status = 'paused',
         pause_reason = 'provider'
     from streaks s
     where ca.id = s.campaign_id
       and ca.status = 'running'
       and s.n = $1
       and s.no_stream = $1
     returning ca.id, ca.tenant_id, ca.name, s.last_created_at, s.last_call_id`,
    [NO_STREAM_STREAK],
  );
  for (const row of paused) {
    await deps.db.query(
      `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
       values ($1, 'system', 'campaign.provider_paused', $2, $3::jsonb)`,
      [
        row.tenant_id,
        `campaign:${row.id}`,
        JSON.stringify({ last_created_at: new Date(row.last_created_at).toISOString(), last_call_id: row.last_call_id }),
      ],
    );
    log.warn({ tenantId: row.tenant_id, campaignId: row.id }, 'campaign paused: 5 calls in a row without a stream');
    void notifyOwner(deps, {
      key: `campaign:provider:${row.id}`,
      severity: 'page',
      text: `Campaign ${row.name} paused: 5 calls in a row connected without an audio stream`,
    });
  }
}

/** Sends `campaign.completed` once per campaign, whichever path completed it (dispatcher, list read, or `claim_dials` at `ends_at`). */
async function announceCompletedCampaigns(deps: Deps, now: Date): Promise<void> {
  await deps.db.tx(async (tx) => {
    if (!(await tx.query<{ ok: boolean }>('select pg_try_advisory_xact_lock(4207002) as ok'))[0]?.ok) return;
    const done = await tx.query<{ id: string; tenant_id: string }>(
      `insert into public.audit_log (tenant_id, actor_kind, action, target)
       select ca.tenant_id, 'system', 'campaign.completed', 'campaign:' || ca.id
       from public.campaigns ca
       where ca.status = 'completed'
         and ca.updated_at >= now() - interval '1 day' -- shortcut: a campaign completed while no dispatcher ran for a day is never announced
         and not exists (select 1 from public.audit_log a where a.action = 'campaign.completed' and a.target = 'campaign:' || ca.id)
       returning tenant_id, substr(target, 10) as id`,
    );
    for (const c of done) await emitWebhook(tx, c.tenant_id, 'campaign.completed', { campaign_id: c.id }, now);
  });
}

async function voiceRoom(deps: Deps, now: Date): Promise<number> {
  const [row] = await deps.db.query<{ room: number }>(
    `select greatest(
       coalesce((
         select sum(greatest(capacity - active_calls, 0))
         from public.worker_heartbeats
         where service = 'voice'
           and not draining
           and seen_at > $1::timestamptz - interval '30 seconds'
           and active_calls < capacity
       ), 0)
       - coalesce((
         select count(*)
         from public.calls
         where status in ('dialing', 'ringing')
       ), 0),
       0
     )::int as room`,
    [now],
  );
  return row?.room ?? 0;
}

async function returnLeadWithoutAttempt(deps: Deps, row: ClaimedDial, at: Date): Promise<void> {
  await deps.db.query(
    `update public.campaign_leads
     set state = 'retry_wait',
         attempts = greatest(attempts - 1, 0),
         first_attempt_at = case when attempts <= 1 then null else first_attempt_at end,
         next_attempt_at = $2::timestamptz
     where id = $1 and last_call_id = $3 and state = 'dialing'`,
    [row.campaign_lead_id, at, row.call_id],
  );
}

async function markCallFailed(deps: Deps, row: ClaimedDial, at: Date, error: string, outcome?: string): Promise<void> {
  await deps.db.query(
    `update public.calls
     set status = 'failed',
         ended_at = coalesce(ended_at, $2::timestamptz),
         ended_by = coalesce(ended_by, 'system'),
         outcome = coalesce(outcome, $4),
         error = coalesce(error, $3)
     where id = $1 and status = 'dialing'`,
    [row.call_id, at, error.slice(0, 500), outcome ?? null],
  );
}

async function moveLeadToFailedRetry(deps: Deps, row: ClaimedDial, at: Date): Promise<void> {
  const [cl] = await deps.db.query<{ attempts: number; retry_policy: RetryPolicy | null }>(
    `select cl.attempts, ca.retry_policy
     from public.campaign_leads cl
     join public.campaigns ca on ca.id = cl.campaign_id
     where cl.id = $1`,
    [row.campaign_lead_id],
  );
  const maxAttempts = cl?.retry_policy?.max_attempts ?? 4;
  const failedMin = cl?.retry_policy?.failed_min ?? [10, 60];
  const attempts = cl?.attempts ?? 1;
  const nextState = attempts >= maxAttempts ? 'exhausted' : 'retry_wait';
  const delayMin = failedMin[Math.min(Math.max(attempts - 1, 0), Math.max(failedMin.length - 1, 0))] ?? 10;
  const nextAt = new Date(at.getTime() + delayMin * 60_000);
  await deps.db.query(
    `update public.campaign_leads
     set state = $2,
         next_attempt_at = $3::timestamptz,
         outcome = 'error_callback'
     where id = $1 and last_call_id = $4 and state = 'dialing'`,
    [row.campaign_lead_id, nextState, nextAt, row.call_id],
  );
}

async function placeOne(deps: Deps, row: ClaimedDial, from: string | undefined, mayTransfer: boolean): Promise<boolean> {
  const at = deps.now();
  if (!from) {
    await markCallFailed(deps, row, at, 'missing caller id', 'error_callback');
    await moveLeadToFailedRetry(deps, row, at);
    return false;
  }

  let requestUuid: string;
  try {
    ({ requestUuid } = await deps.telephony.placeCall(row.telephony_account_id, {
      from,
      to: row.customer_phone,
      callId: row.call_id,
      ringSec: RING_SEC,
      maxSec: row.max_seconds,
      mayTransfer,
      amd: true,
    }));
  } catch (err) {
    const errAt = deps.now();
    if (err instanceof ProviderBusy) {
      const pausedUntil = new Date(errAt.getTime() + err.retryAfterMs);
      await deps.db.query(
        `update public.telephony_accounts
         set paused_until = greatest(coalesce(paused_until, $2::timestamptz), $2::timestamptz)
         where id = $1`,
        [row.telephony_account_id, pausedUntil],
      );
      if (err.maybePlaced) {
        log.warn({ callId: row.call_id, accountId: row.telephony_account_id, phone: maskPhone(row.customer_phone) }, 'plivo timeout: leaving call dialing for reaper');
        await enqueue(deps.db, 'calls.reconcile', { call_id: row.call_id }, {
          tenantId: row.tenant_id,
          runAt: new Date(errAt.getTime() + 5 * 60_000),
          dedupe: `reconcile:${row.call_id}`,
        }).catch(() => {});
        return false;
      }
      await markCallFailed(deps, row, errAt, `provider_busy: ${err.message}`);
      await returnLeadWithoutAttempt(deps, row, errAt);
      return false;
    }

    if (isPauseAccountError(err)) {
      const pausedUntil = new Date(errAt.getTime() + AUTH_PAUSE_MS);
      await deps.db.query(
        `update public.telephony_accounts
         set paused_until = greatest(coalesce(paused_until, $2::timestamptz), $2::timestamptz)
         where id = $1`,
        [row.telephony_account_id, pausedUntil],
      );
      void notifyOwner(deps, {
        key: `plivo:auth:${row.telephony_account_id}`,
        severity: 'page',
        text: `Plivo authentication failed (401); telephony account ${row.telephony_account_id} paused`,
      });
      await markCallFailed(deps, row, errAt, err instanceof Error ? err.message : String(err));
      await returnLeadWithoutAttempt(deps, row, errAt);
      return false;
    }

    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ callId: row.call_id, phone: maskPhone(row.customer_phone), err: msg }, 'placeCall failed');
    await markCallFailed(deps, row, errAt, msg, 'error_callback');
    await moveLeadToFailedRetry(deps, row, errAt);
    return false;
  }

  try {
    await deps.db.query(
      `update public.calls set provider_request_id = coalesce(provider_request_id, $1) where id = $2`,
      [requestUuid || null, row.call_id],
    );
    await enqueue(deps.db, 'calls.reconcile', { call_id: row.call_id }, {
      tenantId: row.tenant_id,
      runAt: new Date(deps.now().getTime() + 5 * 60_000),
      dedupe: `reconcile:${row.call_id}`,
    });
  } catch (err) {
    log.warn({ callId: row.call_id, err: err instanceof Error ? err.message : String(err) }, 'failed to persist provider_request_id');
  }
  return true;
}

export async function dispatchOnce(deps: Deps): Promise<{ claimed: number; placed: number; failed: number }> {
  const now = deps.now();
  await checkQuality(deps.db, now, { deps });
  await pauseProviderStreaks(deps);
  await completeFinishedCampaigns(deps.db);
  await announceCompletedCampaigns(deps, now);

  const room = await voiceRoom(deps, now);
  if (room <= 0) return { claimed: 0, placed: 0, failed: 0 };

  const claimed = await deps.db.query<ClaimedDial>(
    `select * from app.claim_dials($1, $2)`,
    [Math.min(CLAIM_LIMIT, room), now],
  );
  if (!claimed.length) return { claimed: 0, placed: 0, failed: 0 };

  const phoneIds = [...new Set(claimed.map((r) => r.phone_number_id))];
  const verIds = [...new Set(claimed.map((r) => r.agent_version_id))];
  const [phones, versions] = await Promise.all([
    deps.db.query<{ id: string; e164: string }>(
      `select id, e164 from public.phone_numbers where id = any($1::uuid[])`,
      [phoneIds],
    ),
    deps.db.query<{ id: string; may_transfer: boolean }>(
      `select id, coalesce((spec->'transfer'->>'enabled')::boolean, false) as may_transfer
       from public.agent_versions where id = any($1::uuid[])`,
      [verIds],
    ),
  ]);
  const phoneMap = new Map(phones.map((p) => [p.id, p.e164]));
  const transferMap = new Map(versions.map((v) => [v.id, v.may_transfer]));

  const results = await Promise.all(
    claimed.map((row) => placeOne(deps, row, phoneMap.get(row.phone_number_id), transferMap.get(row.agent_version_id) ?? false)),
  );
  const placed = results.filter(Boolean).length;
  return { claimed: claimed.length, placed, failed: claimed.length - placed };
}

export async function runDispatcher(deps: Deps, signal: AbortSignal, o: { pollMs?: number } = {}): Promise<void> {
  const pollMs = o.pollMs ?? DEFAULT_POLL_MS;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done);
    });

  while (!signal.aborted) {
    try {
      await dispatchOnce(deps);
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, 'dispatcher tick failed');
    }
    if (!signal.aborted) await pause(pollMs);
  }
}
