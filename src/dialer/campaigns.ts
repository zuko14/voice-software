import { z } from 'zod';
import { ISO } from '../api/routes/owner-tenants.ts';
import { encodeCursor } from '../billing/credits.ts';
import type { AgentSpec } from '../contracts/agent-spec.ts';
import type {
  CampaignAction,
  CampaignDetail,
  CampaignPage,
  CampaignPreview,
  CampaignRow,
  CampaignSave,
  CampaignWindow,
} from '../contracts/api.ts';
import { BlockReason, Id, IsoTime, PageQuery } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { nextAllowed, type CallWindow } from '../lib/time.ts';
import { estimate } from './eta.ts';

const RING_SEC = 12;
const TALK_SEC = 90;
const TIMEOUT_SEC = 30;
const DEFAULT_CONNECT_RATE = 0.45;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CursorTuple = z.tuple([IsoTime, Id]);

const SYSTEM_OUTCOME_LABELS: Record<string, string> = {
  dnc: 'Asked not to call',
  callback: 'Callback promised',
  not_interested: 'Not interested',
  wrong_person: 'Wrong person',
  transferred: 'Transferred to team',
  no_response: 'No response',
  incomplete: 'Incomplete call',
  machine: 'Voicemail / machine',
  error_callback: 'Call error',
};

type BlockReasonT = z.infer<typeof BlockReason>;
const BLOCK_REASON_SET = new Set<string>(BlockReason.options);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

async function resolveMissionSpec(
  db: Db,
  tenantId: string,
  agentId: string,
  missionKey: string,
  opts: { requireLive?: boolean } = {},
): Promise<{
  purpose: string;
  spec: AgentSpec;
  liveVersionId: string | null;
}> {
  const [agent] = await db.query<{
    id: string;
    status: string;
    live_version_id: string | null;
    spec: AgentSpec | null;
  }>(
    `select a.id, a.status, a.live_version_id,
            coalesce(lv.spec, nv.spec) as spec
     from public.agents a
     left join public.agent_versions lv on lv.id = a.live_version_id and lv.tenant_id = a.tenant_id
     left join lateral (
       select spec from public.agent_versions av
       where av.tenant_id = a.tenant_id and av.agent_id = a.id
       order by av.version desc limit 1
     ) nv on true
     where a.tenant_id = $1 and a.id = $2`,
    [tenantId, agentId],
  );
  if (!agent) throw new AppError('not_found', 'Not found');
  if (agent.status === 'archived' || !agent.spec) {
    throw new AppError('validation_failed', 'This agent cannot run campaigns');
  }
  if (opts.requireLive && !agent.live_version_id) {
    throw new AppError('validation_failed', 'Publish this agent before launching a campaign');
  }
  const mission = agent.spec.missions?.find((m) => m.id === missionKey);
  if (!mission) throw new AppError('validation_failed', 'Unknown mission for this agent');
  if (mission.direction === 'inbound') {
    throw new AppError('validation_failed', 'This job only answers incoming calls');
  }
  return { purpose: mission.purpose, spec: agent.spec, liveVersionId: agent.live_version_id };
}

async function clampLegalWindow(
  db: Db,
  purpose: string,
  windowStart: string,
  windowEnd: string,
): Promise<z.infer<typeof CampaignWindow>> {
  const [rule] = await db.query<{ earliest: string; latest: string }>(
    `select earliest::text, latest::text from public.compliance_rules where purpose = $1`,
    [purpose],
  );
  const earliest = rule ? rule.earliest.slice(0, 5) : '09:00';
  const latest = rule ? rule.latest.slice(0, 5) : '21:00';
  const start = windowStart > earliest ? windowStart : earliest;
  const end = windowEnd < latest ? windowEnd : latest;
  if (start >= end) {
    throw new AppError('validation_failed', `Calling hours must fall within legal hours (${earliest} to ${latest})`);
  }
  return {
    start,
    end,
    clamped: start !== windowStart || end !== windowEnd,
  };
}

function buildAudienceSql(
  tenantId: string,
  audience: z.infer<typeof CampaignSave>['audience'] | undefined,
): { sql: string; params: unknown[] } | null {
  const batchIds = audience?.batch_ids?.length ? audience.batch_ids : null;
  const stages = audience?.stages?.length ? audience.stages : null;
  const leadIds = audience?.lead_ids?.length ? audience.lead_ids : null;
  if (!batchIds && !stages && !leadIds) return null;

  const params: unknown[] = [tenantId];
  const parts: string[] = [];

  if (batchIds) {
    const bIdx = params.push(batchIds);
    const sClause = stages ? ` and l.stage = any($${params.push(stages)}::text[])` : '';
    parts.push(
      `select l.id as lead_id, array_position($${bIdx}::uuid[], l.batch_id) as wave, l.created_at, l.ctid
       from public.leads l
       where l.tenant_id = $1 and l.deleted_at is null and l.batch_id = any($${bIdx}::uuid[])${sClause}`,
    );
  } else if (stages) {
    const sIdx = params.push(stages);
    parts.push(
      `select l.id as lead_id, 1 as wave, l.created_at, l.ctid
       from public.leads l
       where l.tenant_id = $1 and l.deleted_at is null and l.stage = any($${sIdx}::text[])`,
    );
  }

  if (leadIds) {
    const lIdx = params.push(leadIds);
    const leadWave = batchIds ? batchIds.length + 1 : 1;
    parts.push(
      `select l.id as lead_id, ${leadWave} as wave, l.created_at, l.ctid
       from public.leads l
       where l.tenant_id = $1 and l.deleted_at is null and l.id = any($${lIdx}::uuid[])`,
    );
  }

  // Dedupe keeping the earliest wave when a lead appears in multiple selections.
  const sql = `
    with raw_aud as (${parts.join(' union all ')}),
    dedup as (
      select distinct on (lead_id) lead_id, wave, created_at, ctid
      from raw_aud
      order by lead_id, wave asc, created_at asc, ctid asc
    )
    select lead_id, wave,
           (row_number() over (partition by wave order by created_at asc, ctid asc) - 1)::int as row_num
    from dedup
  `;
  return { sql, params };
}

async function tenantDialStats(
  db: Db,
  tenantId: string,
  phoneNumberId: string,
): Promise<{
  connectRate: number;
  settled: number;
  avgCredits: number;
  availableCredits: number;
  refillPerSec: number;
}> {
  const [stats] = await db.query<{
    dials: number;
    answered: number;
    settled: number;
    avg_credits: number;
    available_credits: number;
    refill_per_sec: number;
  }>(
    `select
       (select count(*)::int from (select answered_at from public.calls where tenant_id = $1 and direction = 'outbound' and status <> 'failed' order by created_at desc limit 500) d) as dials,
       (select count(*) filter (where answered_at is not null)::int from (select answered_at from public.calls where tenant_id = $1 and direction = 'outbound' and status <> 'failed' order by created_at desc limit 500) d2) as answered,
       (select count(*)::int from (select credits_used from public.calls where tenant_id = $1 and credits_settled_at is not null and credits_used > 0 order by credits_settled_at desc limit 200) s) as settled,
       (select coalesce(avg(credits_used), 0)::float8 from (select credits_used from public.calls where tenant_id = $1 and credits_settled_at is not null and credits_used > 0 order by credits_settled_at desc limit 200) s2) as avg_credits,
       coalesce((select monthly_left + extra_left - reserved from public.subscriptions where tenant_id = $1), 0)::int as available_credits,
       coalesce((select ta.refill_per_sec::float8 from public.phone_numbers pn join public.telephony_accounts ta on ta.id = pn.telephony_account_id where pn.id = $2 and pn.tenant_id = $1), 1.8)::float8 as refill_per_sec`,
    [tenantId, phoneNumberId],
  );

  const dials = stats?.dials ?? 0;
  const connectRate = dials >= 20 ? Math.max(0.05, (stats?.answered ?? 0) / dials) : DEFAULT_CONNECT_RATE;
  return {
    connectRate,
    settled: stats?.settled ?? 0,
    avgCredits: stats?.avg_credits ?? 0,
    availableCredits: stats?.available_credits ?? 0,
    refillPerSec: stats?.refill_per_sec ?? 1.8,
  };
}

function creditRange(
  leads: number,
  connectRate: number,
  settled: number,
  avgCredits: number,
): { low: number; high: number; perCall: number } {
  if (leads <= 0) return { low: 0, high: 0, perCall: settled >= 20 ? avgCredits : 3.5 };
  const expectedConnected = leads * connectRate;
  if (settled >= 20 && avgCredits > 0) {
    const low = Math.max(1, Math.round(expectedConnected * avgCredits * 0.75));
    const high = Math.max(low, Math.round(expectedConnected * avgCredits * 1.25));
    return { low, high, perCall: avgCredits };
  }
  const low = Math.max(1, Math.round(expectedConnected * 3));
  const high = Math.max(low, Math.round(expectedConnected * 4));
  return { low, high, perCall: 3.5 };
}

/** Previews audience eligibility using app.dial_block_reason, ETA, and credit estimates. */
export async function preview(
  db: Db,
  tenantId: string,
  body: z.infer<typeof CampaignSave>,
  now: Date,
): Promise<z.infer<typeof CampaignPreview>> {
  const { purpose } = await resolveMissionSpec(db, tenantId, body.agent_id, body.mission);
  const [pn] = await db.query<{ id: string }>(
    `select id from public.phone_numbers where id = $1 and tenant_id = $2`,
    [body.phone_number_id, tenantId],
  );
  if (!pn) throw new AppError('not_found', 'Not found');

  const clampedWin = await clampLegalWindow(db, purpose, body.window_start, body.window_end);
  const aud = buildAudienceSql(tenantId, body.audience);
  const counts = aud
    ? await db.query<{ reason: string | null; count: number }>(
        `select app.dial_block_reason($1, a.lead_id, $${aud.params.length + 1}, $${aud.params.length + 2}, $${aud.params.length + 3}::timestamptz) as reason,
                count(*)::int as count
         from (${aud.sql}) a
         group by 1`,
        [...aud.params, pn.id, purpose, now],
      )
    : [];

  let total = 0;
  let callable_now = 0;
  let outsideHours = 0;
  const blocked: Array<{ reason: BlockReasonT; count: number }> = [];
  for (const row of counts) {
    total += row.count;
    if (row.reason === null) {
      callable_now += row.count;
    } else {
      if (row.reason === 'outside_legal_hours') outsideHours += row.count;
      if (BLOCK_REASON_SET.has(row.reason)) {
        blocked.push({ reason: row.reason as BlockReasonT, count: row.count });
      }
    }
  }

  const stats = await tenantDialStats(db, tenantId, pn.id);
  const etaLeads = callable_now + outsideHours;
  const range = creditRange(etaLeads, stats.connectRate, stats.settled, stats.avgCredits);
  const startsAt = body.starts_at ? new Date(body.starts_at) : now;
  const from = startsAt.getTime() > now.getTime() ? startsAt : now;
  const win: CallWindow = {
    timezone: body.timezone,
    start: clampedWin.start,
    end: clampedWin.end,
    days: body.days_of_week,
    blackout: body.blackout_dates,
  };
  const etaOut = estimate({
    leads: etaLeads,
    lines: body.max_concurrent,
    refillPerSec: stats.refillPerSec,
    connectRate: stats.connectRate,
    ringSec: RING_SEC,
    talkSec: TALK_SEC,
    timeoutSec: TIMEOUT_SEC,
    credits: { available: Math.max(0, stats.availableCredits), perCall: range.perCall },
    window: win,
    from,
  });

  return {
    total,
    callable_now,
    blocked,
    window: clampedWin,
    eta: {
      throughput_per_min: etaOut.throughput_per_min,
      first_pass_minutes: etaOut.first_pass_minutes,
      finishes_at: etaOut.finishes_at ? etaOut.finishes_at.toISOString() : null,
      limited_by: etaOut.limited_by,
    },
    credits: {
      low: range.low,
      high: range.high,
      available: stats.availableCredits,
      enough: stats.availableCredits >= range.high,
    },
  };
}

async function insertAudienceLeads(
  db: Db,
  tenantId: string,
  campaignId: string,
  audience: z.infer<typeof CampaignSave>['audience'] | undefined,
  baseTime: Date,
): Promise<number> {
  const aud = buildAudienceSql(tenantId, audience);
  if (!aud) return 0;
  const cIdx = aud.params.push(campaignId);
  const tIdx = aud.params.push(baseTime);
  const inserted = await db.query<{ id: string }>(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, wave, next_attempt_at)
     select $1, $${cIdx}::uuid, a.lead_id, a.wave, $${tIdx}::timestamptz + (a.row_num * interval '1 millisecond')
     from (${aud.sql}) a
     on conflict (campaign_id, lead_id) do nothing
     returning id`,
    aud.params,
  );
  return inserted.length;
}

async function recordAudit(
  db: Db,
  tenantId: string,
  by: string,
  action: string,
  target: string,
  detail: unknown,
): Promise<void> {
  const isUuid = UUID_RE.test(by);
  await db.query(
    `insert into public.audit_log (tenant_id, actor_kind, actor_user_id, action, target, detail)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [tenantId, isUuid ? 'user' : 'system', isUuid ? by : null, action, target, JSON.stringify(detail ?? {})],
  );
}

/** Creates a draft campaign, copying `purpose` from the agent's mission and clamping calling hours. */
export async function createCampaign(
  db: Db,
  tenantId: string,
  body: z.infer<typeof CampaignSave>,
  by: string,
  now: Date,
): Promise<{ id: string; window: z.infer<typeof CampaignWindow> }> {
  return db.tx(async (tx) => {
    const { purpose } = await resolveMissionSpec(tx, tenantId, body.agent_id, body.mission);
    const [pn] = await tx.query<{ id: string }>(
      `select id from public.phone_numbers where id = $1 and tenant_id = $2`,
      [body.phone_number_id, tenantId],
    );
    if (!pn) throw new AppError('not_found', 'Not found');

    if (body.missed_call_template_id) {
      const [tpl] = await tx.query(`select 1 from public.message_templates where id = $1 and tenant_id = $2`, [body.missed_call_template_id, tenantId]);
      if (!tpl) throw new AppError('not_found', 'Not found');
    }

    const window = await clampLegalWindow(tx, purpose, body.window_start, body.window_end);
    const [row] = await tx.query<{ id: string }>(
      `insert into public.campaigns (
         tenant_id, name, kind, mission, purpose, brief, agent_id, phone_number_id,
         priority, max_concurrent, timezone, window_start, window_end, days_of_week,
         blackout_dates, retry_policy, starts_at, ends_at, pilot_size, max_new_per_day,
         missed_call_template_id, created_by, created_at
       )
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::time, $13::time, $14::int[],
               $15::date[], $16::jsonb, $17::timestamptz, $18::timestamptz, $19, $20, $21, $22, $23::timestamptz)
       returning id`,
      [
        tenantId,
        body.name,
        body.kind,
        body.mission,
        purpose,
        body.brief,
        body.agent_id,
        body.phone_number_id,
        body.priority,
        body.max_concurrent,
        body.timezone,
        window.start,
        window.end,
        body.days_of_week,
        body.blackout_dates,
        JSON.stringify(body.retry_policy),
        body.starts_at,
        body.ends_at,
        body.pilot_size,
        body.max_new_per_day,
        body.missed_call_template_id,
        UUID_RE.test(by) ? by : null,
        now,
      ],
    );

    const campaignId = row!.id;
    await insertAudienceLeads(tx, tenantId, campaignId, body.audience, now);
    await recordAudit(tx, tenantId, by, 'campaign.create', `campaigns:${campaignId}`, {
      name: body.name,
      mission: body.mission,
      purpose,
      window,
    });
    return { id: campaignId, window };
  });
}

/** Updates a campaign: drafts allow full changes; running/paused/scheduled allow lines, hours, and adding leads only. */
export async function updateCampaign(
  db: Db,
  tenantId: string,
  campaignId: string,
  body: z.infer<typeof CampaignSave>,
  by: string,
  now: Date,
): Promise<{ ok: true; window: z.infer<typeof CampaignWindow> }> {
  return db.tx(async (tx) => {
    const [cur] = await tx.query<{
      id: string;
      status: string;
      kind: string;
      mission: string;
      purpose: string;
      agent_id: string;
      phone_number_id: string;
    }>(
      `select id, status, kind, mission, purpose, agent_id, phone_number_id
       from public.campaigns
       where tenant_id = $1 and id = $2
       for update`,
      [tenantId, campaignId],
    );
    if (!cur) throw new AppError('not_found', 'Not found');
    if (cur.status === 'completed' || cur.status === 'canceled') {
      throw new AppError('conflict', 'A finished campaign cannot be changed');
    }

    const isDraft = cur.status === 'draft';
    if (!isDraft) {
      if (body.mission !== cur.mission || body.phone_number_id !== cur.phone_number_id || body.agent_id !== cur.agent_id || body.kind !== cur.kind) {
        throw new AppError('conflict', 'A running campaign cannot change its agent, job or caller ID');
      }
    }

    const purpose = isDraft ? (await resolveMissionSpec(tx, tenantId, body.agent_id, body.mission)).purpose : cur.purpose;
    if (isDraft) {
      const [pn] = await tx.query<{ id: string }>(
        `select id from public.phone_numbers where id = $1 and tenant_id = $2`,
        [body.phone_number_id, tenantId],
      );
      if (!pn) throw new AppError('not_found', 'Not found');
    }

    if (body.missed_call_template_id) {
      const [tpl] = await tx.query(`select 1 from public.message_templates where id = $1 and tenant_id = $2`, [body.missed_call_template_id, tenantId]);
      if (!tpl) throw new AppError('not_found', 'Not found');
    }

    const window = await clampLegalWindow(tx, purpose, body.window_start, body.window_end);
    await tx.query(
      `update public.campaigns
       set name = $3,
           kind = $4,
           mission = $5,
           purpose = $6,
           brief = $7,
           agent_id = $8,
           phone_number_id = $9,
           priority = $10,
           max_concurrent = $11,
           timezone = $12,
           window_start = $13::time,
           window_end = $14::time,
           days_of_week = $15::int[],
           blackout_dates = $16::date[],
           retry_policy = $17::jsonb,
           starts_at = $18::timestamptz,
           ends_at = $19::timestamptz,
           pilot_size = $20,
           max_new_per_day = $21,
           missed_call_template_id = $22
       where tenant_id = $1 and id = $2`,
      [
        tenantId,
        campaignId,
        body.name,
        body.kind,
        body.mission,
        purpose,
        body.brief,
        body.agent_id,
        body.phone_number_id,
        body.priority,
        body.max_concurrent,
        body.timezone,
        window.start,
        window.end,
        body.days_of_week,
        body.blackout_dates,
        JSON.stringify(body.retry_policy),
        body.starts_at,
        body.ends_at,
        body.pilot_size,
        body.max_new_per_day,
        body.missed_call_template_id,
      ],
    );

    if (isDraft && body.audience) {
      await tx.query(`delete from public.campaign_leads where tenant_id = $1 and campaign_id = $2`, [tenantId, campaignId]);
      await insertAudienceLeads(tx, tenantId, campaignId, body.audience, now);
    } else if (body.audience) {
      await insertAudienceLeads(tx, tenantId, campaignId, body.audience, now);
    }

    await recordAudit(tx, tenantId, by, 'campaign.update', `campaigns:${campaignId}`, {
      max_concurrent: body.max_concurrent,
      window,
    });
    return { ok: true as const, window };
  });
}

/** Marks running bulk campaigns `completed` once no leads remain pending, waiting, or active. */
export async function completeFinishedCampaigns(db: Db): Promise<number> {
  const rows = await db.query<{ id: string }>(
    `update public.campaigns ca
     set status = 'completed', pause_reason = null
     where ca.status = 'running'
       and ca.kind = 'bulk'
       and exists (select 1 from public.campaign_leads cl where cl.campaign_id = ca.id)
       and not exists (
         select 1 from public.campaign_leads cl
         where cl.campaign_id = ca.id
           and cl.state in ('pending', 'retry_wait', 'callback_wait', 'dialing', 'in_call')
       )
     returning ca.id`,
  );
  return rows.length;
}

type CampaignDbRow = {
  cursor_at: string;
  id: string;
  name: string;
  kind: string;
  mission: string;
  purpose: string;
  brief: string;
  agent_id: string;
  agent_version_id: string | null;
  phone_number_id: string;
  status: string;
  pause_reason: string | null;
  priority: number;
  max_concurrent: number;
  timezone: string;
  window_start: string;
  window_end: string;
  days_of_week: number[];
  blackout_dates: unknown[];
  pilot_size: number | null;
  max_new_per_day: number | null;
  missed_call_template_id: string | null;
  retry_policy: z.infer<typeof CampaignSave>['retry_policy'];
  starts_at: Date | null;
  ends_at: Date | null;
  created_at: Date;
  total: number;
  pending: number;
  active: number;
  done: number;
  blocked: number;
  wins: number;
  dials: number;
  answered: number;
  refill_per_sec: number;
  available_credits: number;
};

async function buildCampaignRow(db: Db, tenantId: string, r: CampaignDbRow, now: Date): Promise<z.infer<typeof CampaignRow>> {
  const connect_rate = r.dials > 0 ? Math.round((r.answered / r.dials) * 1000) / 1000 : null;
  let eta_at: string | null = null;
  const remaining = r.pending + r.active;
  if (remaining > 0 && (r.status === 'running' || r.status === 'scheduled' || r.status === 'paused')) {
    const start = r.starts_at && r.starts_at.getTime() > now.getTime() ? r.starts_at : now;
    const est = estimate({
      leads: remaining,
      lines: r.max_concurrent,
      refillPerSec: r.refill_per_sec || 1.8,
      connectRate: connect_rate ?? DEFAULT_CONNECT_RATE,
      ringSec: RING_SEC,
      talkSec: TALK_SEC,
      timeoutSec: TIMEOUT_SEC,
      credits: { available: Math.max(0, r.available_credits), perCall: 3.5 },
      window: {
        timezone: r.timezone,
        start: r.window_start.slice(0, 5),
        end: r.window_end.slice(0, 5),
        days: r.days_of_week,
        blackout: r.blackout_dates.map(formatDate),
      },
      from: start,
    });
    eta_at = est.finishes_at ? est.finishes_at.toISOString() : null;
  }

  // Recompute wins accurately using the agent's spec outcomes if any leads finished
  void db;
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    mission: r.mission,
    purpose: r.purpose,
    status: r.status,
    pause_reason: r.pause_reason,
    agent_id: r.agent_id,
    total: r.total,
    pending: r.pending,
    active: r.active,
    done: r.done,
    blocked: r.blocked,
    wins: r.wins,
    connect_rate,
    eta_at,
    created_at: r.created_at.toISOString(),
  };
}

const CAMPAIGN_SELECT = `
  select ca.*,
         coalesce((select count(*)::int from public.campaign_leads cl where cl.campaign_id = ca.id), 0) as total,
         coalesce((select count(*)::int from public.campaign_leads cl where cl.campaign_id = ca.id and cl.state in ('pending','retry_wait','callback_wait')), 0) as pending,
         coalesce((select count(*)::int from public.campaign_leads cl where cl.campaign_id = ca.id and cl.state in ('dialing','in_call')), 0) as active,
         coalesce((select count(*)::int from public.campaign_leads cl where cl.campaign_id = ca.id and cl.state in ('done','exhausted','canceled')), 0) as done,
         coalesce((select count(*)::int from public.campaign_leads cl where cl.campaign_id = ca.id and cl.state = 'blocked'), 0) as blocked,
         coalesce((
           select count(*)::int from public.campaign_leads cl
           join public.agents ag on ag.id = ca.agent_id
           left join public.agent_versions av on av.id = coalesce(ca.agent_version_id, ag.live_version_id)
           where cl.campaign_id = ca.id
             and cl.outcome is not null
             and exists (
               select 1 from jsonb_array_elements(coalesce(av.spec->'outcomes', '[]'::jsonb)) o
               where o->>'key' = cl.outcome and coalesce((o->>'win')::boolean, false)
             )
         ), 0) as wins,
         coalesce((select count(*)::int from public.calls c where c.campaign_id = ca.id and c.status not in ('dialing','ringing')), 0) as dials,
         coalesce((select count(*)::int from public.calls c where c.campaign_id = ca.id and c.answered_at is not null), 0) as answered,
         coalesce((select ta.refill_per_sec::float8 from public.phone_numbers pn join public.telephony_accounts ta on ta.id = pn.telephony_account_id where pn.id = ca.phone_number_id), 1.8)::float8 as refill_per_sec,
         coalesce((select monthly_left + extra_left - reserved from public.subscriptions s where s.tenant_id = ca.tenant_id), 0)::int as available_credits,
         ${ISO('ca.created_at')} as cursor_at
  from public.campaigns ca
`;

/** Lists campaigns for a tenant with keyset pagination. */
export async function listCampaigns(
  db: Db,
  tenantId: string,
  q: z.infer<typeof PageQuery>,
  now: Date,
): Promise<z.infer<typeof CampaignPage>> {
  await completeFinishedCampaigns(db);
  const cursor = q.cursor ? decodeCursor(q.cursor) : null;
  const rows = await db.query<CampaignDbRow>(
    `${CAMPAIGN_SELECT}
     where ca.tenant_id = $1
       and ($2::timestamptz is null or (ca.created_at, ca.id) < ($2::timestamptz, $3::uuid))
     order by ca.created_at desc, ca.id desc
     limit $4`,
    [tenantId, cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1],
  );
  const more = rows.length > q.limit;
  const slice = rows.slice(0, q.limit);
  const last = slice.at(-1);
  const items = await Promise.all(slice.map((r) => buildCampaignRow(db, tenantId, r, now)));
  return {
    items,
    next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
  };
}

/** Returns full detail for one campaign including outcomes, waiting breakdown, batch waves, and pilot stats. */
export async function getCampaign(
  db: Db,
  tenantId: string,
  campaignId: string,
  now: Date,
): Promise<z.infer<typeof CampaignDetail>> {
  await completeFinishedCampaigns(db);
  const [r] = await db.query<CampaignDbRow>(
    `${CAMPAIGN_SELECT} where ca.tenant_id = $1 and ca.id = $2`,
    [tenantId, campaignId],
  );
  if (!r) throw new AppError('not_found', 'Not found');

  const campaign = await buildCampaignRow(db, tenantId, r, now);
  const [ver] = await db.query<{ spec: AgentSpec }>(
    `select coalesce(
       (select spec from public.agent_versions where id = $2 and tenant_id = $1),
       (select av.spec from public.agents a join public.agent_versions av on av.id = a.live_version_id where a.id = $3 and a.tenant_id = $1),
       (select spec from public.agent_versions where agent_id = $3 and tenant_id = $1 order by version desc limit 1)
     ) as spec`,
    [tenantId, r.agent_version_id, r.agent_id],
  );
  const outcomeLabels = new Map<string, string>(Object.entries(SYSTEM_OUTCOME_LABELS));
  for (const o of ver?.spec?.outcomes ?? []) outcomeLabels.set(o.key, o.label);

  const [outcomesRaw, creditsRow, waitingRaw, batchesRaw, blockedRaw, pilotBatchIds] = await Promise.all([
    db.query<{ key: string; count: number }>(
      `select outcome as key, count(*)::int as count
       from public.campaign_leads
       where tenant_id = $1 and campaign_id = $2 and outcome is not null
       group by 1 order by count desc, 1`,
      [tenantId, campaignId],
    ),
    db.query<{ used: number }>(
      `select coalesce(-sum(credits), 0)::int as used
       from public.credit_ledger
       where tenant_id = $1 and campaign_id = $2 and kind = 'call'`,
      [tenantId, campaignId],
    ),
    db.query<{
      reason: 'first_call' | 'no_answer' | 'busy' | 'failed' | 'callback' | 'line_dropped';
      count: number;
      next_at: Date | null;
    }>(
      `select
         case
           when cl.state = 'pending' then 'first_call'
           when cl.state = 'callback_wait' and coalesce(c.outcome, '') <> 'callback' then 'line_dropped'
           when cl.state = 'callback_wait' or c.outcome = 'callback' then 'callback'
           when c.status = 'busy' then 'busy'
           when c.status = 'failed' or c.outcome = 'error_callback' or coalesce(c.error, '') <> '' then 'failed'
           else 'no_answer'
         end as reason,
         count(*)::int as count,
         min(cl.next_attempt_at) as next_at
       from public.campaign_leads cl
       left join public.calls c on c.id = cl.last_call_id and c.tenant_id = cl.tenant_id
       where cl.tenant_id = $1 and cl.campaign_id = $2
         and cl.state in ('pending', 'retry_wait', 'callback_wait')
       group by 1
       order by min(cl.next_attempt_at) asc nulls last`,
      [tenantId, campaignId],
    ),
    db.query<{ wave: number; label: string; total: number; done: number }>(
      `select cl.wave,
              coalesce(nullif(max(lb.label), ''), 'Wave ' || cl.wave::text) as label,
              count(*)::int as total,
              count(*) filter (where cl.state in ('done', 'exhausted', 'blocked', 'canceled'))::int as done
       from public.campaign_leads cl
       left join public.leads l on l.id = cl.lead_id and l.tenant_id = cl.tenant_id
       left join public.lead_batches lb on lb.id = l.batch_id and lb.tenant_id = cl.tenant_id
       where cl.tenant_id = $1 and cl.campaign_id = $2
       group by cl.wave
       order by cl.wave`,
      [tenantId, campaignId],
    ),
    db.query<{ reason: string; count: number }>(
      `select block_reason as reason, count(*)::int as count
       from public.campaign_leads
       where tenant_id = $1 and campaign_id = $2 and state = 'blocked' and block_reason is not null
       group by 1 order by count desc, 1`,
      [tenantId, campaignId],
    ),
    db.query<{ batch_id: string }>(
      `select l.batch_id
       from public.campaign_leads cl
       join public.leads l on l.id = cl.lead_id and l.tenant_id = cl.tenant_id
       where cl.tenant_id = $1 and cl.campaign_id = $2 and l.batch_id is not null
       group by l.batch_id
       order by min(cl.wave) asc`,
      [tenantId, campaignId],
    ),
  ]);

  let pilot: z.infer<typeof CampaignDetail>['pilot'] = null;
  if (r.pilot_size !== null) {
    const winKeys = (ver?.spec?.outcomes ?? []).filter((o) => o.win).map((o) => o.key);
    const [pCounts] = await db.query<{ called: number; answered: number; wins: number }>(
      `select
         (select count(*)::int from public.campaign_leads where tenant_id = $1 and campaign_id = $2 and attempts > 0) as called,
         (select count(*)::int from public.calls where tenant_id = $1 and campaign_id = $2 and answered_at is not null) as answered,
         (select count(*)::int from public.campaign_leads where tenant_id = $1 and campaign_id = $2 and outcome = any($3::text[])) as wins`,
      [tenantId, campaignId, winKeys],
    );
    const toListen = await db.query<{ id: string }>(
      `select id from public.calls
       where tenant_id = $1 and campaign_id = $2 and answered_at is not null
       order by ended_at desc nulls last, created_at desc
       limit 5`,
      [tenantId, campaignId],
    );
    pilot = {
      size: r.pilot_size,
      called: pCounts?.called ?? 0,
      answered: pCounts?.answered ?? 0,
      wins: pCounts?.wins ?? 0,
      to_listen: toListen.map((x) => x.id),
    };
  }

  return {
    campaign,
    settings: {
      name: r.name,
      kind: r.kind === 'instant' || r.kind === 'automation' ? r.kind : 'bulk',
      mission: r.mission,
      brief: r.brief,
      agent_id: r.agent_id,
      phone_number_id: r.phone_number_id,
      priority: r.priority,
      max_concurrent: r.max_concurrent,
      timezone: r.timezone,
      window_start: r.window_start.slice(0, 5),
      window_end: r.window_end.slice(0, 5),
      days_of_week: r.days_of_week,
      blackout_dates: r.blackout_dates.map(formatDate),
      retry_policy: r.retry_policy,
      starts_at: r.starts_at ? r.starts_at.toISOString() : null,
      ends_at: r.ends_at ? r.ends_at.toISOString() : null,
      pilot_size: r.pilot_size,
      max_new_per_day: r.max_new_per_day,
      missed_call_template_id: r.missed_call_template_id,
      audience: pilotBatchIds.length ? { batch_ids: pilotBatchIds.map((b) => b.batch_id) } : {},
    },
    outcomes: outcomesRaw.map((o) => ({ key: o.key, label: outcomeLabels.get(o.key) ?? o.key, count: o.count })),
    credits_used: creditsRow[0]?.used ?? 0,
    waiting: waitingRaw.map((w) => ({
      reason: w.reason,
      count: w.count,
      next_at: w.next_at ? w.next_at.toISOString() : null,
    })),
    batches: batchesRaw,
    blocked: blockedRaw,
    pilot,
  };
}

/** Transitions a campaign between lifecycle states: launch, pause, resume, or cancel. */
export async function actCampaign(
  db: Db,
  tenantId: string,
  campaignId: string,
  action: z.infer<typeof CampaignAction>['action'],
  by: string,
  now: Date,
): Promise<z.infer<typeof CampaignRow>> {
  await db.tx(async (tx) => {
    const [ca] = await tx.query<{
      id: string;
      status: string;
      pause_reason: string | null;
      agent_id: string;
      mission: string;
      purpose: string;
      phone_number_id: string;
      timezone: string;
      window_start: string;
      window_end: string;
      days_of_week: number[];
      blackout_dates: unknown[];
      starts_at: Date | null;
      pilot_size: number | null;
    }>(
      `select id, status, pause_reason, agent_id, mission, purpose, phone_number_id,
              timezone, window_start::text, window_end::text, days_of_week, blackout_dates, starts_at, pilot_size
       from public.campaigns
       where tenant_id = $1 and id = $2
       for update`,
      [tenantId, campaignId],
    );
    if (!ca) throw new AppError('not_found', 'Not found');

    if (action === 'launch') {
      if (ca.status !== 'draft') throw new AppError('conflict', 'Only a draft campaign can be launched');
      await resolveMissionSpec(tx, tenantId, ca.agent_id, ca.mission, { requireLive: true });

      const [sub] = await tx.query<{ available: number }>(
        `select coalesce(monthly_left + extra_left - reserved, 0)::int as available
         from public.subscriptions where tenant_id = $1`,
        [tenantId],
      );
      if ((sub?.available ?? 0) <= 0) {
        throw new AppError('no_credits', 'Your credits are used up. Calling is paused and nothing is lost. Ask for more credits and your campaigns go on.');
      }

      const [numCheck] = await tx.query<{
        status: string;
        series: string;
        a2p_declared_at: Date | null;
        allowed_series: string[];
        requires_a2p_declaration: boolean;
      }>(
        `select pn.status, pn.series, pn.a2p_declared_at, cr.allowed_series, cr.requires_a2p_declaration
         from public.phone_numbers pn
         join public.compliance_rules cr on cr.purpose = $3
         where pn.id = $1 and pn.tenant_id = $2`,
        [ca.phone_number_id, tenantId, ca.purpose],
      );
      if (!numCheck || numCheck.status !== 'active') {
        throw new AppError('call_blocked', 'This caller ID is not active right now.', { reason: 'number_unavailable' });
      }
      if (!numCheck.allowed_series.includes(numCheck.series)) {
        throw new AppError('call_blocked', "This caller ID isn't approved for this type of call. Ask your account manager for a 140-series number.", {
          reason: 'number_series_not_allowed',
        });
      }
      if (numCheck.requires_a2p_declaration && !numCheck.a2p_declared_at) {
        throw new AppError('call_blocked', "This number hasn't been declared for automated calling yet. Your account manager is handling it.", {
          reason: 'a2p_not_declared',
        });
      }

      // Check at least one callable lead at the next open window (so night launches for tomorrow still pass).
      const win: CallWindow = {
        timezone: ca.timezone,
        start: ca.window_start.slice(0, 5),
        end: ca.window_end.slice(0, 5),
        days: ca.days_of_week,
        blackout: ca.blackout_dates.map(formatDate),
      };
      const baseAt = ca.starts_at && ca.starts_at.getTime() > now.getTime() ? ca.starts_at : now;
      const checkAt = nextAllowed(baseAt, win);
      const [callable] = await tx.query<{ ok: boolean }>(
        `select exists (
           select 1 from public.campaign_leads cl
           where cl.tenant_id = $1 and cl.campaign_id = $2 and cl.state = 'pending'
             and app.dial_block_reason($1, cl.lead_id, $3, $4, $5::timestamptz) in (null, 'outside_legal_hours')
             or (cl.tenant_id = $1 and cl.campaign_id = $2 and cl.state = 'pending'
                 and app.dial_block_reason($1, cl.lead_id, $3, $4, $5::timestamptz) is null)
         ) as ok`,
        [tenantId, campaignId, ca.phone_number_id, ca.purpose, checkAt],
      );
      if (!callable?.ok) {
        throw new AppError('validation_failed', 'Add at least one callable lead before launching');
      }

      // Anchor pending lead next_attempt_at to exact launch time + file row order in milliseconds.
      await tx.query(
        `with ordered as (
           select cl.id,
                  (row_number() over (partition by cl.wave order by cl.next_attempt_at asc, l.created_at asc, l.ctid asc) - 1)::int as rn
           from public.campaign_leads cl
           join public.leads l on l.id = cl.lead_id and l.tenant_id = cl.tenant_id
           where cl.tenant_id = $1 and cl.campaign_id = $2 and cl.state = 'pending'
         )
         update public.campaign_leads cl
         set next_attempt_at = $3::timestamptz + (o.rn * interval '1 millisecond')
         from ordered o
         where cl.id = o.id`,
        [tenantId, campaignId, now],
      );

      const nextStatus = ca.starts_at && ca.starts_at.getTime() > now.getTime() ? 'scheduled' : 'running';
      await tx.query(
        `update public.campaigns set status = $3, pause_reason = null where tenant_id = $1 and id = $2`,
        [tenantId, campaignId, nextStatus],
      );
      await recordAudit(tx, tenantId, by, 'campaign.launch', `campaigns:${campaignId}`, { status: nextStatus });
    } else if (action === 'pause') {
      if (ca.status !== 'running' && ca.status !== 'scheduled') {
        throw new AppError('conflict', 'Only a running or scheduled campaign can be paused');
      }
      await tx.query(
        `update public.campaigns set status = 'paused', pause_reason = 'user' where tenant_id = $1 and id = $2`,
        [tenantId, campaignId],
      );
      await recordAudit(tx, tenantId, by, 'campaign.pause', `campaigns:${campaignId}`, {});
    } else if (action === 'resume') {
      if (ca.status !== 'paused') {
        throw new AppError('conflict', 'Only a paused campaign can be resumed');
      }
      const [sub] = await tx.query<{ available: number }>(
        `select coalesce(monthly_left + extra_left - reserved, 0)::int as available
         from public.subscriptions where tenant_id = $1`,
        [tenantId],
      );
      if ((sub?.available ?? 0) <= 0) {
        throw new AppError('no_credits', 'Your credits are used up. Calling is paused and nothing is lost. Ask for more credits and your campaigns go on.');
      }

      const nextStatus = ca.starts_at && ca.starts_at.getTime() > now.getTime() ? 'scheduled' : 'running';
      // Clearing pilot_size when resuming a pilot-paused campaign prevents claim_dials from immediately pausing it again.
      const clearPilot = ca.pause_reason === 'pilot';
      await tx.query(
        `update public.campaigns
         set status = $3,
             pause_reason = null,
             pilot_size = case when $4::boolean then null else pilot_size end
         where tenant_id = $1 and id = $2`,
        [tenantId, campaignId, nextStatus, clearPilot],
      );
      await recordAudit(tx, tenantId, by, 'campaign.resume', `campaigns:${campaignId}`, { cleared_pilot: clearPilot });
    } else if (action === 'cancel') {
      if (ca.status === 'completed' || ca.status === 'canceled') {
        throw new AppError('conflict', 'This campaign is already finished');
      }
      await tx.query(
        `update public.campaigns set status = 'canceled', pause_reason = null where tenant_id = $1 and id = $2`,
        [tenantId, campaignId],
      );
      await tx.query(
        `update public.campaign_leads
         set state = 'canceled'
         where tenant_id = $1 and campaign_id = $2
           and state in ('pending', 'retry_wait', 'callback_wait')`,
        [tenantId, campaignId],
      );
      await recordAudit(tx, tenantId, by, 'campaign.cancel', `campaigns:${campaignId}`, {});
    }
  });

  const [r] = await db.query<CampaignDbRow>(
    `${CAMPAIGN_SELECT} where ca.tenant_id = $1 and ca.id = $2`,
    [tenantId, campaignId],
  );
  return buildCampaignRow(db, tenantId, r!, now);
}
