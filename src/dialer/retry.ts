import type { z } from 'zod';
import type { AgentSpec } from '../contracts/agent-spec.ts';
import type { CampaignSave } from '../contracts/api.ts';
import { PLIVO_HANGUP } from '../contracts/plivo.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { localParts, nextAllowed, type CallWindow } from '../lib/time.ts';
import { addLocalDays, pad2, parseCallbackFields, promiseCallback, wallToUtc } from './callbacks.ts';

export type HourRate = { hour: number; dials: number; rate: number };
export type RetryWindow = CallWindow & { hours?: HourRate[] };

const DONE_OUTCOMES = new Set(['dnc', 'not_interested', 'wrong_person', 'transferred']);
const MIN_HOUR_DIALS = 30;
const MIN_HOUR_SEPARATION = 3;
const ACCOUNT_PAUSE_MS = 3_600_000;

function hourDist(a: number, b: number): number {
  const d = Math.abs(((a % 24) + 24) % 24 - (((b % 24) + 24) % 24));
  return Math.min(d, 24 - d);
}

function clampDelay(arr: number[], attempts: number, fallback: number): number {
  if (!arr.length) return fallback;
  const idx = Math.min(Math.max(attempts - 1, 0), arr.length - 1);
  return arr[idx] ?? fallback;
}

function pickBestNoAnswerSlot(earliest: Date, lastLocalHour: number, w: RetryWindow): Date {
  const base = nextAllowed(earliest, w);
  const startParts = localParts(base, w.timezone);
  const startH = Number(w.start.slice(0, 2));
  const endH = Number(w.end.slice(0, 2)) + (w.end.slice(3, 5) > '00' ? 1 : 0);
  const hourStats = new Map((w.hours ?? []).map((h) => [((h.hour % 24) + 24) % 24, h]));

  const candidates = new Map<number, Date>();
  for (let dayOffset = 0; dayOffset <= 30; dayOffset++) {
    const date = new Date(Date.parse(`${startParts.date}T00:00:00Z`) + dayOffset * 86_400_000).toISOString().slice(0, 10);
    const isoDay = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
    if (!w.days.includes(isoDay) || w.blackout.includes(date)) continue;

    const winOpen = wallToUtc(date, w.start, w.timezone);
    const winClose = wallToUtc(date, w.end, w.timezone);

    for (let h = startH; h < endH; h++) {
      if (hourDist(h, lastLocalHour) < MIN_HOUR_SEPARATION) continue;
      if (candidates.has(h)) continue;
      const hStart = wallToUtc(date, `${pad2(h)}:00`, w.timezone);
      const slot = new Date(Math.max(earliest.getTime(), winOpen.getTime(), hStart.getTime()));
      if (slot < winClose && localParts(slot, w.timezone).time.startsWith(`${pad2(h)}:`)) {
        candidates.set(h, slot);
      }
    }
    if (candidates.size > 0 && dayOffset >= 1) break;
  }

  if (!candidates.size) return base;

  let bestSlot: Date | null = null;
  let bestScore = -2;
  for (const [h, slot] of candidates) {
    const stat = hourStats.get(h);
    const score = stat && stat.dials >= MIN_HOUR_DIALS ? stat.rate : -1;
    if (score > bestScore || (score === bestScore && bestSlot !== null && slot.getTime() < bestSlot.getTime())) {
      bestScore = score;
      bestSlot = slot;
    }
  }
  return bestSlot ?? base;
}

/**
 * Pure retry state machine implementing docs/05 §6.3 and §6.7.
 * Determines the next campaign_leads state, scheduled time, and opening line key after a call ends.
 */
export function nextLeadState(
  r: { status: string; outcome: string | null; win: boolean; callbackAt: Date | null; customerTurns: number; saidGoodbye: boolean },
  l: { attempts: number; reconnected: boolean; lastLocalHour: number },
  p: z.infer<typeof CampaignSave>['retry_policy'],
  w: RetryWindow,
  now: Date,
): { state: string; next_attempt_at: Date | null; opening: 'opening' | 'reconnect_opening' } {
  if (r.win || (r.outcome !== null && DONE_OUTCOMES.has(r.outcome))) {
    return { state: 'done', next_attempt_at: null, opening: 'opening' };
  }

  if (r.outcome === 'callback') {
    if (r.callbackAt !== null) {
      const target = r.callbackAt.getTime() > now.getTime() ? r.callbackAt : now;
      return { state: 'callback_wait', next_attempt_at: nextAllowed(target, w), opening: 'opening' };
    }
    if (l.attempts >= p.max_attempts) {
      return { state: 'exhausted', next_attempt_at: null, opening: 'opening' };
    }
    const nextDay = addLocalDays(now, 1, w.timezone);
    return { state: 'retry_wait', next_attempt_at: nextAllowed(nextDay, w), opening: 'opening' };
  }

  const isUnanswered = r.status === 'no_answer' || r.status === 'busy' || r.outcome === 'machine' || r.outcome === 'no_response';
  if (!l.reconnected && r.customerTurns >= 1 && !r.saidGoodbye && !isUnanswered) {
    return {
      state: 'callback_wait',
      next_attempt_at: nextAllowed(new Date(now.getTime() + 2 * 60_000), w),
      opening: 'reconnect_opening',
    };
  }

  if (l.attempts >= p.max_attempts) {
    return { state: 'exhausted', next_attempt_at: null, opening: 'opening' };
  }

  if (r.status === 'no_answer' || r.outcome === 'machine' || r.outcome === 'no_response') {
    const delayMin = clampDelay(p.no_answer_min, l.attempts, 60);
    const earliest = new Date(now.getTime() + delayMin * 60_000);
    return { state: 'retry_wait', next_attempt_at: pickBestNoAnswerSlot(earliest, l.lastLocalHour, w), opening: 'opening' };
  }

  if (r.status === 'busy') {
    const delayMin = clampDelay(p.busy_min, l.attempts, 15);
    return {
      state: 'retry_wait',
      next_attempt_at: nextAllowed(new Date(now.getTime() + delayMin * 60_000), w),
      opening: 'opening',
    };
  }

  const delayMin = clampDelay(p.failed_min, l.attempts, 10);
  return {
    state: 'retry_wait',
    next_attempt_at: nextAllowed(new Date(now.getTime() + delayMin * 60_000), w),
    opening: 'opening',
  };
}

/** Computes answer rate per local hour over the tenant's last 2,000 outbound dials (docs/05 §6.7). */
export async function answerRateByHour(db: Db, tenantId: string): Promise<HourRate[]> {
  return db.query<HourRate>(
    `select extract(hour from (c.created_at at time zone c.timezone))::int as hour,
            count(*)::int as dials,
            round(count(*) filter (where c.answered_at is not null and c.answered_by not in ('machine', 'ivr'))::numeric / count(*), 6)::float8 as rate
     from (
       select c.created_at, c.answered_at, c.answered_by, t.timezone
       from public.calls c
       join public.tenants t on t.id = c.tenant_id
       where c.tenant_id = $1
         and c.direction = 'outbound'
         and c.status <> 'failed'
       order by c.created_at desc
       limit 2000
     ) c
     group by 1
     order by 1`,
    [tenantId],
  );
}

/** Applies Plivo hangup cause actions (pause_account, pause_number, invalid_number) and informs owner/client. */
export async function applyPlivoHangupAction(
  deps: Deps,
  o: {
    callId: string;
    tenantId: string;
    leadId: string | null;
    phoneNumberId: string;
    telephonyAccountId: string;
    causeCode?: number | null;
    causeName?: string | null;
    now: Date;
  },
): Promise<void> {
  const code = o.causeCode ?? undefined;
  const mapped = code !== undefined ? PLIVO_HANGUP[code] : undefined;

  if (mapped?.then === 'pause_account') {
    const pausedUntil = new Date(o.now.getTime() + ACCOUNT_PAUSE_MS);
    await deps.db.query(
      `update public.telephony_accounts
       set paused_until = greatest(coalesce(paused_until, $2::timestamptz), $2::timestamptz)
       where id = $1`,
      [o.telephonyAccountId, pausedUntil],
    );
    const why = code === 1010 ? 'Plivo account has no balance (code 1010)'
      : (code === 2070 || code === 4590) ? `Plivo refused call: audio left India / region restriction (code ${code})`
      : `Plivo paused account (code ${code ?? 'unknown'})`;
    if (code === 1010) {
      await deps.db.query(
        `insert into public.audit_log (tenant_id, actor_kind, action, target, detail, created_at)
         values ($1, 'system', 'provider.no_money', $2, $3::jsonb, $4)`,
        [o.tenantId, `telephony_accounts:${o.telephonyAccountId}`, JSON.stringify({ provider: 'plivo', code: 1010 }), o.now],
      );
    }
    void notifyOwner(deps, {
      key: `plivo:pause:${o.telephonyAccountId}:${code ?? 'unknown'}`,
      severity: 'page',
      text: `${why}; telephony account ${o.telephonyAccountId} paused`,
    });
    return;
  }

  if (code !== undefined && code >= 7011 && code <= 8014) {
    void notifyOwner(deps, {
      key: `plivo:voice_url:${o.telephonyAccountId}:${code}`,
      severity: 'page',
      text: `Plivo could not reach PUBLIC_VOICE_URL (code ${code})`,
    });
    return;
  }

  if (mapped?.then === 'pause_number') {
    const reason = `Caller ID was refused or marked as spam by the phone network (code ${code}${o.causeName ? ` ${o.causeName}` : ''}). Check caller ID registration before resuming.`;
    const health = {
      state: 'tired',
      reason,
      advice: reason,
      code,
      paused_at: o.now.toISOString(),
    };
    const [updated] = await deps.db.query<{ e164: string }>(
      `update public.phone_numbers
       set status = 'paused',
           health = coalesce(health, '{}'::jsonb) || $2::jsonb
       where id = $1
       returning e164`,
      [o.phoneNumberId, JSON.stringify(health)],
    );
    await deps.db.query(
      `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
       values ($1, 'system', 'number.paused', $2, $3::jsonb)`,
      [
        o.tenantId,
        `phone_numbers:${o.phoneNumberId}`,
        JSON.stringify({ code, reason, e164: updated?.e164 ?? null }),
      ],
    );
    void notifyOwner(deps, {
      key: `plivo:number_paused:${o.phoneNumberId}:${code}`,
      severity: 'warn',
      text: `Number ${updated?.e164 ?? o.phoneNumberId} paused (code ${code})`,
    });
    return;
  }

  if (mapped?.then === 'invalid_number' && o.leadId) {
    await deps.db.query(
      `update public.leads set stage = 'invalid' where tenant_id = $1 and id = $2`,
      [o.tenantId, o.leadId],
    );
    await deps.db.query(
      `update public.campaign_leads
       set state = 'blocked', block_reason = 'lead_invalid'
       where tenant_id = $1 and lead_id = $2 and state in ('pending', 'retry_wait', 'callback_wait')`,
      [o.tenantId, o.leadId],
    );
  }
}

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

/**
 * Advances campaign_leads / DNC / missed-call template / inbound callbacks after a call reaches a terminal state.
 * Safe to invoke multiple times; transitions campaign_leads only while state is dialing/in_call for that call.
 */
export async function handleCallEnded(
  deps: Deps,
  callId: string,
  o: { customerTurns?: number; saidGoodbye?: boolean; callbackAt?: Date | null } = {},
): Promise<void> {
  const [call] = await deps.db.query<{
    id: string;
    tenant_id: string;
    direction: 'inbound' | 'outbound';
    campaign_id: string | null;
    campaign_lead_id: string | null;
    lead_id: string | null;
    agent_id: string;
    agent_version_id: string;
    phone_number_id: string;
    mission: string;
    customer_phone: string;
    status: string;
    outcome: string | null;
    ended_by: string | null;
    fields: Record<string, unknown> | null;
    created_at: Date;
    ended_at: Date | null;
    tz: string;
  }>(
    `select c.id, c.tenant_id, c.direction, c.campaign_id, c.campaign_lead_id, c.lead_id,
            c.agent_id, c.agent_version_id, c.phone_number_id, c.mission, c.customer_phone,
            c.status, c.outcome, c.ended_by, c.fields, c.created_at, c.ended_at, t.timezone as tz
     from public.calls c
     join public.tenants t on t.id = c.tenant_id
     where c.id = $1`,
    [callId],
  );
  if (!call) return;
  if (!['completed', 'failed', 'busy', 'no_answer', 'canceled'].includes(call.status)) return;

  await enqueue(deps.db, 'calls.finalize', { call_id: call.id }, {
    tenantId: call.tenant_id,
    dedupe: call.id,
  }).catch((err) => {
    log.warn({ callId: call.id, err: String(err) }, 'enqueue_finalize_failed');
  });

  const now = call.ended_at ?? deps.now();

  if (call.outcome === 'dnc' && call.customer_phone !== 'anonymous') {
    await deps.db.query(
      `insert into public.dnc_registry (tenant_id, phone_e164, reason, source_call_id)
       values ($1, $2, 'caller_request', $3)
       on conflict (tenant_id, phone_e164) do nothing`,
      [call.tenant_id, call.customer_phone, call.id],
    );
    await deps.db.query(
      `update public.campaign_leads cl
       set state = 'blocked', block_reason = 'dnc'
       from public.leads l
       where l.id = cl.lead_id and l.tenant_id = cl.tenant_id
         and cl.tenant_id = $1 and l.phone_e164 = $2
         and ($3::uuid is null or cl.id <> $3)
         and cl.state in ('pending', 'dialing', 'retry_wait', 'callback_wait')`,
      [call.tenant_id, call.customer_phone, call.campaign_lead_id],
    );
  }

  if (call.campaign_lead_id && call.campaign_id) {
    const [cl] = await deps.db.query<{
      id: string;
      state: string;
      attempts: number;
      context: Record<string, unknown> | null;
      last_call_id: string | null;
      timezone: string;
      window_start: string;
      window_end: string;
      days_of_week: number[];
      blackout_dates: unknown[];
      retry_policy: z.infer<typeof CampaignSave>['retry_policy'];
      missed_call_template_id: string | null;
    }>(
      `select cl.id, cl.state, cl.attempts, cl.context, cl.last_call_id,
              ca.timezone, ca.window_start::text, ca.window_end::text, ca.days_of_week,
              ca.blackout_dates, ca.retry_policy, ca.missed_call_template_id
       from public.campaign_leads cl
       join public.campaigns ca on ca.id = cl.campaign_id
       where cl.id = $1 and cl.tenant_id = $2`,
      [call.campaign_lead_id, call.tenant_id],
    );
    if (!cl || cl.last_call_id !== call.id || (cl.state !== 'dialing' && cl.state !== 'in_call')) return;

    const [ver] = await deps.db.query<{ spec: AgentSpec | null }>(
      `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
      [call.tenant_id, call.agent_version_id],
    );
    const win = Boolean(call.outcome && ver?.spec?.outcomes?.some((x) => x.key === call.outcome && x.win));

    let customerTurns = o.customerTurns;
    if (customerTurns === undefined) {
      const [cnt] = await deps.db.query<{ c: number }>(
        `select count(*)::int as c from public.call_turns where call_id = $1 and role = 'customer'`,
        [call.id],
      );
      customerTurns = cnt?.c ?? 0;
    }

    const saidGoodbye = o.saidGoodbye ?? (
      call.ended_by === 'agent'
      || (call.outcome !== null && call.outcome !== 'incomplete' && call.outcome !== 'error_callback')
    );
    const callbackAt = o.callbackAt !== undefined ? o.callbackAt : parseCallbackFields(call.fields, cl.timezone);
    const reconnected = Boolean(cl.context?.reconnected);
    const lastLocalHour = Number(localParts(call.created_at, cl.timezone).time.slice(0, 2));
    const hours = await answerRateByHour(deps.db, call.tenant_id);

    const w: RetryWindow = {
      timezone: cl.timezone,
      start: cl.window_start.slice(0, 5),
      end: cl.window_end.slice(0, 5),
      days: cl.days_of_week,
      blackout: (cl.blackout_dates ?? []).map(formatDate),
      hours,
    };

    const next = nextLeadState(
      { status: call.status, outcome: call.outcome, win, callbackAt, customerTurns, saidGoodbye },
      { attempts: cl.attempts, reconnected, lastLocalHour },
      cl.retry_policy,
      w,
      now,
    );

    const nextContext = {
      ...(cl.context ?? {}),
      opening: next.opening,
      reconnected: reconnected || next.opening === 'reconnect_opening',
    };

    const updated = await deps.db.query<{ id: string }>(
      `update public.campaign_leads
       set state = $2,
           next_attempt_at = coalesce($3::timestamptz, next_attempt_at),
           outcome = coalesce($4, outcome),
           context = $5::jsonb
       where id = $1 and last_call_id = $6 and state in ('dialing', 'in_call')
       returning id`,
      [cl.id, next.state, next.next_attempt_at, call.outcome, JSON.stringify(nextContext), call.id],
    );

    if (
      updated.length > 0
      && cl.attempts === 1
      && cl.missed_call_template_id
      && call.lead_id
      && (call.status === 'no_answer' || call.outcome === 'machine' || call.outcome === 'no_response')
    ) {
      await queueMissedCallMessage(deps.db, {
        tenantId: call.tenant_id,
        campaignId: call.campaign_id,
        callId: call.id,
        leadId: call.lead_id,
        templateId: cl.missed_call_template_id,
      }).catch((err) => {
        log.warn({ callId: call.id, err: String(err) }, 'missed_call_message_failed');
      });
    }
    return;
  }

  if (call.campaign_id === null && call.outcome === 'callback' && call.lead_id) {
    const callbackAt = o.callbackAt !== undefined && o.callbackAt !== null
      ? o.callbackAt
      : (parseCallbackFields(call.fields, call.tz) ?? addLocalDays(now, 1, call.tz));
    await promiseCallback(deps.db, {
      tenantId: call.tenant_id,
      leadId: call.lead_id,
      phoneNumberId: call.phone_number_id,
      agentId: call.agent_id,
      mission: call.mission,
      at: callbackAt,
      callId: call.id,
      now,
    });
  }
}

async function queueMissedCallMessage(
  db: Db,
  o: { tenantId: string; campaignId: string; callId: string; leadId: string; templateId: string },
): Promise<void> {
  const [tpl] = await db.query<{ channel: 'whatsapp' | 'sms'; variables: string[] }>(
    `select channel, variables from public.message_templates where id = $1 and tenant_id = $2 and enabled = true`,
    [o.templateId, o.tenantId],
  );
  const [lead] = await db.query<{
    phone_e164: string;
    name: string;
    attributes: Record<string, unknown>;
    stage: string;
    dnd_status: string;
    consent_basis: string;
  }>(
    `select phone_e164, name, attributes, stage, dnd_status, consent_basis
     from public.leads where id = $1 and tenant_id = $2 and deleted_at is null`,
    [o.leadId, o.tenantId],
  );
  const [camp] = await db.query<{ purpose: string }>(
    `select purpose from public.campaigns where id = $1 and tenant_id = $2`,
    [o.campaignId, o.tenantId],
  );
  if (!tpl || !lead || !camp) return;
  if (lead.stage === 'invalid') return;
  if (camp.purpose === 'promotional' && lead.dnd_status === 'blocked' && lead.consent_basis !== 'explicit') return;
  if (camp.purpose !== 'promotional' && lead.consent_basis === 'none') return;

  const dnc = await db.query(
    `select 1 from public.dnc_registry
     where (tenant_id = $1 or tenant_id is null) and phone_e164 = $2
     limit 1`,
    [o.tenantId, lead.phone_e164],
  );
  if (dnc.length > 0) return;

  const vars = (tpl.variables ?? []).map((k) => {
    if (k === 'name') return lead.name ?? '';
    const v = lead.attributes?.[k];
    return typeof v === 'string' ? v : v != null ? String(v) : '';
  });
  const key = `missed:${o.campaignId}:${o.leadId}`;
  const [inserted] = await db.query<{ id: string }>(
    `insert into public.messages (tenant_id, template_id, call_id, lead_id, channel, to_e164, variables, status, idempotency_key)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'queued', $8)
     on conflict (idempotency_key) do nothing
     returning id`,
    [o.tenantId, o.templateId, o.callId, o.leadId, tpl.channel, lead.phone_e164, JSON.stringify(vars), key],
  );
  if (inserted) {
    await enqueue(db, 'message.send', { message_id: inserted.id }, { tenantId: o.tenantId, dedupe: key });
  }
}
