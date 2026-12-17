import { RateCard, costEvent } from '../billing/cost.ts';
import { CostEvent, type CostEventIn, type CostPurpose } from '../contracts/billing.ts';
import { AgentSpec } from '../contracts/agent-spec.ts';
import type { PlivoCallRecord } from '../contracts/plivo.ts';
import type { Db } from '../db/client.ts';
import type { Deps } from '../lib/deps.ts';

export type PlivoCostMeta = {
  tenantId?: string | null;
  callId?: string | null;
  campaignId?: string | null;
  agentId?: string | null;
  purpose?: CostPurpose;
  at?: Date;
  key?: string;
  rawAmount?: string | null;
};

/**
 * Computes a `CostEventIn` for a Plivo call record (05 §8.3).
 * When `currency` is `null` (V-25 open), computes an `estimated` rate-card cost while keeping `raw_amount`.
 */
export function plivoCost(
  r: PlivoCallRecord,
  currency: 'INR' | 'USD' | null,
  card: RateCard,
  meta: PlivoCostMeta = {},
): CostEventIn {
  const parsedEnd = r.end_time ? Date.parse(r.end_time) : NaN;
  const at = meta.at ?? (Number.isFinite(parsedEnd) ? new Date(parsedEnd) : new Date());
  const durationSec = Math.max(0, r.bill_duration);
  const rawAmount = meta.rawAmount !== undefined ? meta.rawAmount : r.total_amount;
  const base = {
    idempotency_key: meta.key ?? `plivo:${r.call_uuid}`,
    tenant_id: meta.tenantId ?? null,
    call_id: meta.callId ?? null,
    campaign_id: meta.campaignId ?? null,
    agent_id: meta.agentId ?? null,
    provider: 'plivo' as const,
    service: 'telephony' as const,
    purpose: meta.purpose ?? ('call' as const),
    model: 'voice_in_out',
    quantity: durationSec,
    raw_amount: rawAmount,
    occurred_at: at.toISOString(),
  };

  if (currency === 'INR') {
    const trimmed = r.total_amount.trim();
    const inr = trimmed === '' ? NaN : Number(trimmed);
    if (Number.isFinite(inr) && inr >= 0) {
      return {
        ...base,
        cost_paise: Math.round(inr * 100 * 1e4) / 1e4,
        usd_micros: null,
        source: 'provider_reported',
      };
    }
  } else if (currency === 'USD') {
    const trimmed = r.total_amount.trim();
    const usd = trimmed === '' ? NaN : Number(trimmed);
    if (Number.isFinite(usd) && usd >= 0) {
      return {
        ...base,
        cost_paise: null,
        usd_micros: Math.round(usd * 1_000_000),
        source: 'provider_reported',
      };
    }
  }

  // Unconfirmed currency (or fallback): ceil(bill_duration / 30) / 2 min * rate, source = 'estimated'
  const billedSeconds = Math.ceil(durationSec / 30) * 30;
  const p = card.price({ provider: 'plivo', service: 'telephony', item: 'voice_in_out', unit: 'minute' }, at, billedSeconds);
  if (p === null) {
    return { ...base, cost_paise: 0, usd_micros: null, source: 'estimated' };
  }
  if ('usd_micros' in p) {
    return { ...base, cost_paise: null, usd_micros: p.usd_micros, source: 'estimated' };
  }
  return { ...base, cost_paise: p.cost_paise, usd_micros: null, source: 'estimated' };
}

async function recordCostRows(db: Db, events: CostEventIn[]): Promise<void> {
  if (!events.length) return;
  const clean = events.map((e) => CostEvent.parse(e));
  await db.query(`select app.record_costs($1::jsonb)`, [JSON.stringify(clean)]);
}

async function ensureSttEstimateIfMissing(
  db: Db,
  card: RateCard,
  call: {
    id: string;
    tenant_id: string;
    campaign_id: string | null;
    agent_id: string;
    agent_version_id: string;
    language: string | null;
  },
  durationSec: number,
  at: Date,
): Promise<void> {
  if (durationSec <= 0) return;
  const existing = await db.query(
    `select 1 from public.provider_cost_events where call_id = $1 and service = 'stt' limit 1`,
    [call.id],
  );
  if (existing.length > 0) return;

  const [ver] = await db.query<{ spec: unknown }>(
    `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
    [call.tenant_id, call.agent_version_id],
  );
  const parsed = ver ? AgentSpec.safeParse(ver.spec) : null;
  const lang = call.language ?? parsed?.data?.languages[0] ?? 'en-IN';
  const voiceCfg = parsed?.success ? parsed.data.voices[lang as keyof typeof parsed.data.voices] : undefined;
  const sttProvider = voiceCfg?.stt.provider === 'deepgram' ? 'deepgram' : 'sarvam';
  const sttModel = voiceCfg?.stt.model ?? 'saaras:v4';

  const ev = costEvent(
    {
      purpose: 'stt_live',
      tenantId: call.tenant_id,
      callId: call.id,
      campaignId: call.campaign_id ?? undefined,
      agentId: call.agent_id,
    },
    {
      key: `stt:${call.id}:1`,
      provider: sttProvider,
      service: 'stt',
      model: sttModel,
      quantity: durationSec,
      at,
      card,
      rate: { provider: sttProvider, service: 'stt', item: sttModel, unit: 'minute' },
    },
  );
  await recordCostRows(db, [{ ...ev, source: 'estimated' }]);
}

type CallBillRow = {
  id: string;
  tenant_id: string;
  direction: string;
  campaign_id: string | null;
  agent_id: string;
  agent_version_id: string;
  telephony_account_id: string;
  provider_call_uuid: string | null;
  language: string | null;
  answered_at: Date | null;
  ended_at: Date | null;
  duration_sec: number | null;
  credits_used: number | null;
  credits_settled_at: Date | null;
  metrics: Record<string, unknown> | null;
  amount_currency: 'INR' | 'USD' | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Job `calls.bill` (05 §8.1, §8.3): reads Plivo's call record, settles credits via `app.settle_call`,
 * and records Plivo cost rows (`call` and optional transfer `transfer_leg`).
 * Retries up to attempt 5 if Plivo's record is missing; from attempt 6 settles with our own clock
 * and writes an `estimated` cost row so a later real figure can replace it without changing credits.
 */
export async function billCall(
  deps: Deps,
  callId: string,
  attempt: number,
): Promise<{ credits: number; final: boolean }> {
  if (!UUID_RE.test(callId)) return { credits: 0, final: true };

  const [call] = await deps.db.query<CallBillRow>(
    `select c.id, c.tenant_id, c.direction, c.campaign_id, c.agent_id, c.agent_version_id,
            c.telephony_account_id, c.provider_call_uuid, c.language,
            c.answered_at, c.ended_at, c.duration_sec, c.credits_used, c.credits_settled_at,
            c.metrics, ta.amount_currency
     from public.calls c
     join public.telephony_accounts ta on ta.id = c.telephony_account_id
     where c.id = $1`,
    [callId],
  );
  if (!call) return { credits: 0, final: true };

  // Never connected -> 0 credits.
  if (call.answered_at === null) {
    if (call.credits_settled_at === null) {
      await deps.db.query(`select app.settle_call($1, 0)`, [call.id]);
    }
    return { credits: 0, final: true };
  }

  const card = new RateCard(deps.db, deps.now);
  await card.load();
  const isBusy = Boolean(call.metrics && typeof call.metrics.busy_reason === 'string' && call.metrics.busy_reason);
  const at = call.ended_at ?? call.answered_at ?? deps.now();
  const bLegUuid =
    typeof call.metrics?.dial_b_leg_uuid === 'string'
      ? call.metrics.dial_b_leg_uuid
      : typeof call.metrics?.b_leg_uuid === 'string'
        ? call.metrics.b_leg_uuid
        : null;

  const rec = call.provider_call_uuid
    ? await deps.telephony.record(call.telephony_account_id, call.provider_call_uuid)
    : null;

  if (!rec && call.provider_call_uuid && attempt < 6) {
    throw new Error(`Plivo call record not ready for call ${call.id}`);
  }

  let mainFinal = false;
  if (rec) {
    mainFinal = true;
    const mainCost = plivoCost(rec, call.amount_currency, card, {
      tenantId: call.tenant_id,
      callId: call.id,
      campaignId: call.campaign_id,
      agentId: call.agent_id,
      purpose: 'call',
      at,
    });
    await recordCostRows(deps.db, [mainCost]);

    const billedSec = Math.max(0, Math.round(rec.bill_duration));
    if (call.credits_settled_at === null) {
      await deps.db.query(`select app.settle_call($1, $2)`, [call.id, billedSec]);
    }
    if (!isBusy) {
      await ensureSttEstimateIfMissing(deps.db, card, call, billedSec, at);
    }
  } else {
    const clockSec =
      call.duration_sec !== null
        ? Math.max(0, call.duration_sec)
        : call.ended_at && call.answered_at
          ? Math.max(0, Math.ceil((call.ended_at.getTime() - call.answered_at.getTime()) / 1000))
          : 0;

    if (call.credits_settled_at === null) {
      await deps.db.query(`select app.settle_call($1, $2)`, [call.id, clockSec]);
    }
    if (call.provider_call_uuid) {
      const estCost = plivoCost(
        {
          call_uuid: call.provider_call_uuid,
          bill_duration: clockSec,
          total_amount: '0',
          end_time: at.toISOString(),
        },
        null,
        card,
        {
          tenantId: call.tenant_id,
          callId: call.id,
          campaignId: call.campaign_id,
          agentId: call.agent_id,
          purpose: 'call',
          at,
          rawAmount: 'clock_estimate',
        },
      );
      await recordCostRows(deps.db, [estCost]);
    }
    if (!isBusy) {
      await ensureSttEstimateIfMissing(deps.db, card, call, clockSec, at);
    }
  }

  let bLegFinal = true;
  if (bLegUuid) {
    const bRec = await deps.telephony.record(call.telephony_account_id, bLegUuid);
    if (bRec) {
      const bCost = plivoCost(bRec, call.amount_currency, card, {
        tenantId: call.tenant_id,
        callId: call.id,
        campaignId: call.campaign_id,
        agentId: call.agent_id,
        purpose: 'transfer_leg',
        key: `plivo:${bRec.call_uuid}`,
        at,
      });
      await recordCostRows(deps.db, [bCost]);
    } else if (attempt < 6) {
      throw new Error(`Plivo B-leg record not ready for call ${call.id}`);
    } else {
      bLegFinal = false;
      const bEst = plivoCost(
        {
          call_uuid: bLegUuid,
          bill_duration: 0,
          total_amount: '0',
          end_time: at.toISOString(),
        },
        null,
        card,
        {
          tenantId: call.tenant_id,
          callId: call.id,
          campaignId: call.campaign_id,
          agentId: call.agent_id,
          purpose: 'transfer_leg',
          key: `plivo:${bLegUuid}`,
          at,
          rawAmount: 'b_leg_pending',
        },
      );
      await recordCostRows(deps.db, [bEst]);
    }
  }

  const [settled] = await deps.db.query<{ credits_used: number | null }>(
    `select credits_used from public.calls where id = $1`,
    [call.id],
  );
  return { credits: settled?.credits_used ?? 0, final: mainFinal && bLegFinal };
}
