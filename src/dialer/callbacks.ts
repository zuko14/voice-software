import type { AgentSpec } from '../contracts/agent-spec.ts';
import type { Db } from '../db/client.ts';
import { localParts, nextAllowed, type CallWindow } from '../lib/time.ts';

const ISO_WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const pad2 = (n: number) => String(n).padStart(2, '0');

const fmts = new Map<string, Intl.DateTimeFormat>();
function tzParts(at: Date, tz: string): Record<string, string> {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmts.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value])) as Record<string, string>;
}

/** Converts a local YYYY-MM-DD and HH:MM wall clock in `tz` to a UTC Date. */
export function wallToUtc(date: string, hhmm: string, tz: string): Date {
  const wall = Date.parse(`${date}T${hhmm}:00Z`);
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = tzParts(new Date(t), tz);
    t = wall - (Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - t);
  }
  return new Date(t);
}

/** Adds `days` local calendar days to `at` in `tz`, keeping the same local hour and minute. */
export function addLocalDays(at: Date, days: number, tz: string): Date {
  const p = localParts(at, tz);
  const nextDate = new Date(Date.parse(`${p.date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  return wallToUtc(nextDate, p.time, tz);
}

/** Parses an ISO datetime (with optional offset) into a UTC Date using `tz` when offset is omitted. */
export function parseLocalDateTime(raw: string, tz: string): Date | null {
  const m = ISO_WALL_RE.exec(raw.trim());
  if (!m) return null;
  if (m[7]) {
    const d = new Date(raw.trim());
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  const hhmm = `${m[4]}:${m[5]}`;
  const d = wallToUtc(date, hhmm, tz);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Extracts a callback Date from captured call fields if any datetime-like callback field is present. */
export function parseCallbackFields(fields: Record<string, unknown> | null | undefined, tz: string): Date | null {
  if (!fields) return null;
  for (const key of ['callback_at', 'callback_time', 'callback_date']) {
    const v = fields[key];
    if (typeof v === 'string' && v.trim()) {
      const parsed = parseLocalDateTime(v, tz);
      if (parsed) return parsed;
    }
  }
  return null;
}

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

async function createCallbackTask(
  tx: Db,
  o: { tenantId: string; leadId: string; at: Date; callId: string },
  now: Date,
): Promise<'task'> {
  const [lead] = await tx.query<{ name: string; phone_e164: string }>(
    `select name, phone_e164 from public.leads where tenant_id = $1 and id = $2`,
    [o.tenantId, o.leadId],
  );
  const who = lead?.name?.trim() || lead?.phone_e164 || 'Lead';
  const urgent = o.at.getTime() - now.getTime() <= 2 * 3_600_000;
  await tx.query(
    `insert into public.tasks (tenant_id, kind, title, detail, urgent, lead_id, call_id, due_at)
     values ($1, 'callback', $2, $3, $4, $5, $6, $7)
     on conflict (call_id, kind) where call_id is not null do nothing`,
    [
      o.tenantId,
      `Call back ${who}`.slice(0, 200),
      'Promised callback (no eligible caller ID for automated redial)',
      urgent,
      o.leadId,
      o.callId,
      o.at,
    ],
  );
  return 'task';
}

/**
 * Queues a callback promised outside a campaign into the per-(agent, mission, number) always-on
 * `callbacks` campaign, or creates a `callback` task when no eligible caller ID exists for the mission's purpose.
 */
export async function promiseCallback(
  db: Db,
  o: { tenantId: string; leadId: string; phoneNumberId: string; agentId: string; mission: string; at: Date; callId: string; now?: Date },
): Promise<'queued' | 'task'> {
  return db.tx(async (tx) => {
    const [tenant] = await tx.query<{
      timezone: string;
      work_start: string;
      work_end: string;
      work_days: number[];
      closed_dates: unknown[];
    }>(
      `select timezone, work_start::text, work_end::text, work_days, closed_dates
       from public.tenants where id = $1`,
      [o.tenantId],
    );
    const [agent] = await tx.query<{
      spec: AgentSpec | null;
    }>(
      `select coalesce(lv.spec, cv.spec) as spec
       from public.agents a
       left join public.agent_versions lv on lv.id = a.live_version_id and lv.tenant_id = a.tenant_id
       left join public.calls c on c.id = $3 and c.tenant_id = a.tenant_id
       left join public.agent_versions cv on cv.id = c.agent_version_id and cv.tenant_id = a.tenant_id
       where a.tenant_id = $1 and a.id = $2`,
      [o.tenantId, o.agentId, o.callId],
    );
    const missionObj = agent?.spec?.missions?.find((m) => m.id === o.mission) ?? null;
    const now = o.now ?? new Date();
    if (!tenant || !missionObj) {
      return createCallbackTask(tx, o, now);
    }

    const [rule] = await tx.query<{
      earliest: string;
      latest: string;
      allowed_series: string[];
      requires_a2p_declaration: boolean;
    }>(
      `select earliest::text, latest::text, allowed_series, requires_a2p_declaration
       from public.compliance_rules where purpose = $1`,
      [missionObj.purpose],
    );
    if (!rule) {
      return createCallbackTask(tx, o, now);
    }

    const numbers = await tx.query<{
      id: string;
      series: string;
      a2p_declared_at: Date | null;
    }>(
      `select id, series, a2p_declared_at
       from public.phone_numbers
       where tenant_id = $1 and status = 'active'
       order by (id = $2) desc, created_at asc`,
      [o.tenantId, o.phoneNumberId],
    );
    const eligible = numbers.find(
      (n) => rule.allowed_series.includes(n.series) && (!rule.requires_a2p_declaration || n.a2p_declared_at !== null),
    );
    if (!eligible) {
      return createCallbackTask(tx, o, now);
    }

    const rStart = rule.earliest.slice(0, 5);
    const rEnd = rule.latest.slice(0, 5);
    const wStartRaw = tenant.work_start.slice(0, 5);
    const wEndRaw = tenant.work_end.slice(0, 5);
    const clampedStart = wStartRaw > rStart ? wStartRaw : rStart;
    const clampedEnd = wEndRaw < rEnd ? wEndRaw : rEnd;
    const winStart = clampedStart < clampedEnd ? clampedStart : rStart;
    const winEnd = clampedStart < clampedEnd ? clampedEnd : rEnd;

    const win: CallWindow = {
      timezone: tenant.timezone,
      start: winStart,
      end: winEnd,
      days: tenant.work_days.length ? tenant.work_days : [1, 2, 3, 4, 5, 6],
      blackout: (tenant.closed_dates ?? []).map(formatDate),
    };
    const scheduledAt = nextAllowed(o.at, win);

    const lockKey = `callbacks:${o.tenantId}:${o.agentId}:${o.mission}:${eligible.id}`;
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [lockKey]);

    let [camp] = await tx.query<{ id: string; status: string }>(
      `select id, status
       from public.campaigns
       where tenant_id = $1 and kind = 'callbacks' and agent_id = $2 and mission = $3 and phone_number_id = $4 and status <> 'canceled'
       order by created_at asc
       limit 1`,
      [o.tenantId, o.agentId, o.mission, eligible.id],
    );

    if (!camp) {
      const name = `Callbacks — ${missionObj.label}`.slice(0, 120);
      [camp] = await tx.query<{ id: string; status: string }>(
        `insert into public.campaigns (
           tenant_id, name, kind, mission, purpose, agent_id, phone_number_id, status,
           priority, max_concurrent, timezone, window_start, window_end, days_of_week, blackout_dates, pilot_size
         ) values ($1, $2, 'callbacks', $3, $4, $5, $6, 'running', 8, 5, $7, $8::time, $9::time, $10::int[], $11::date[], null)
         returning id, status`,
        [
          o.tenantId,
          name,
          o.mission,
          missionObj.purpose,
          o.agentId,
          eligible.id,
          win.timezone,
          win.start,
          win.end,
          win.days,
          win.blackout,
        ],
      );
    } else if (camp.status === 'completed' || camp.status === 'draft') {
      await tx.query(`update public.campaigns set status = 'running' where id = $1`, [camp.id]);
    }

    const ctx = JSON.stringify({ callback_from_call: o.callId });
    await tx.query(
      `select app.add_campaign_lead($1, $2, $3, $4::timestamptz, 1, $5::jsonb, true)`,
      [o.tenantId, camp!.id, o.leadId, scheduledAt, ctx],
    );
    await tx.query(
      `update public.campaign_leads
       set state = 'callback_wait',
           next_attempt_at = $3::timestamptz,
           context = $4::jsonb
       where tenant_id = $1 and campaign_id = $2 and lead_id = $5
         and state in ('pending', 'retry_wait', 'callback_wait', 'done', 'exhausted', 'canceled')`,
      [o.tenantId, camp!.id, scheduledAt, ctx, o.leadId],
    );
    return 'queued';
  });
}

export { pad2 };
