import { z } from 'zod';
import { AutomationConfig, AutomationPreview, AutomationSave } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { nextAllowed, type CallWindow } from '../lib/time.ts';

const SIX_HOURS_MS = 6 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidYmd(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const toYmd = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;

/** Parses a date stored in a lead attribute using Indian DD/MM/YY(YY) convention or ISO YYYY-MM-DD. Returns YYYY-MM-DD or null if unreadable. */
export function parseDateField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // ISO YYYY-MM-DD or YYYY/MM/DD (or ISO timestamp prefix)
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    return isValidYmd(y, m, d) ? toYmd(y, m, d) : null;
  }

  // Indian D/M/YY or DD-MM-YYYY or DD.MM.YYYY
  const dmy = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(s);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const yr = Number(dmy[3]);
    const y = dmy[3]!.length === 2 ? (yr >= 70 ? 1900 + yr : 2000 + yr) : yr;
    return isValidYmd(y, m, d) ? toYmd(y, m, d) : null;
  }

  // Named month: "5 Jan 2027", "05-Jan-2027", "5 January 2027"
  const named = /^(\d{1,2})[\s\-]+([A-Za-z]+)[\s,\-]+(\d{2}|\d{4})$/.exec(s);
  if (named) {
    const d = Number(named[1]);
    const m = MONTHS[named[2]!.toLowerCase()];
    const yr = Number(named[3]);
    const y = named[3]!.length === 2 ? (yr >= 70 ? 1900 + yr : 2000 + yr) : yr;
    if (!m) return null;
    return isValidYmd(y, m, d) ? toYmd(y, m, d) : null;
  }

  return null;
}

const tzFmt = new Map<string, Intl.DateTimeFormat>();
function tzParts(at: Date, tz: string): Record<string, string> {
  let f = tzFmt.get(tz);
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
    tzFmt.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value])) as Record<string, string>;
}

function wallToUtc(date: string, hhmm: string, tz: string): Date {
  const wall = Date.parse(`${date}T${hhmm}:00Z`);
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = tzParts(new Date(t), tz);
    t = wall - (Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - t);
  }
  return new Date(t);
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function formatWhen(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(at);
}

function formatDateYmd(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

function clampCampaignWindow(row: {
  timezone: string;
  window_start: string;
  window_end: string;
  days_of_week: number[];
  blackout_dates: unknown[];
  earliest: string;
  latest: string;
}): CallWindow {
  const ws = row.window_start.slice(0, 5);
  const we = row.window_end.slice(0, 5);
  const earliest = row.earliest.slice(0, 5);
  const latest = row.latest.slice(0, 5);
  const start = ws > earliest ? ws : earliest;
  const end = we < latest ? we : latest;
  return {
    timezone: row.timezone,
    start: start < end ? start : earliest,
    end: start < end ? end : latest,
    days: row.days_of_week,
    blackout: row.blackout_dates.map(formatDateYmd),
  };
}

export type DueEvent = {
  leadId: string;
  subject: string;
  at: Date;
  context: Record<string, string>;
};

async function collectDateFieldEvents(
  db: Db,
  tenantId: string,
  config: Extract<z.infer<typeof AutomationConfig>, { trigger: 'date_field' }>,
  opts: { automationId?: string; minAt?: Date; maxAt: Date },
): Promise<{
  due: Array<DueEvent & { leadName: string; because: string }>;
  unreadable: Array<{ leadId: string; value: string }>;
}> {
  const [tenant] = await db.query<{ timezone: string }>(
    `select timezone from public.tenants where id = $1`,
    [tenantId],
  );
  const tz = tenant?.timezone ?? 'Asia/Kolkata';
  const rows = await db.query<{ id: string; name: string; raw_val: string }>(
    `select id, name, attributes ->> $2 as raw_val
     from public.leads
     where tenant_id = $1
       and deleted_at is null
       and attributes ? $2
       and nullif(trim(attributes ->> $2), '') is not null`,
    [tenantId, config.field],
  );

  const seenSubjects = opts.automationId
    ? new Set(
      (await db.query<{ subject: string }>(
        `select subject from public.automation_runs where automation_id = $1`,
        [opts.automationId],
      )).map((r) => r.subject),
    )
    : new Set<string>();

  const due: Array<DueEvent & { leadName: string; because: string }> = [];
  const unreadable: Array<{ leadId: string; value: string }> = [];

  for (const r of rows) {
    const parsed = parseDateField(r.raw_val);
    if (!parsed) {
      unreadable.push({ leadId: r.id, value: r.raw_val });
      continue;
    }
    const targetYmd = addDaysYmd(parsed, -config.days);
    const at = wallToUtc(targetYmd, config.at, tz);
    if (at.getTime() > opts.maxAt.getTime()) continue;
    if (opts.minAt && at.getTime() < opts.minAt.getTime()) continue;
    const subject = `lead:${r.id}:${parsed}`;
    if (seenSubjects.has(subject)) continue;
    due.push({
      leadId: r.id,
      leadName: r.name || 'Customer',
      subject,
      at,
      because: `${config.field.replace(/_/g, ' ')} on ${parsed}`,
      context: {
        trigger: 'date_field',
        field: config.field,
        date: parsed,
        context: `${config.field.replace(/_/g, ' ')} on ${parsed}`,
      },
    });
  }
  return { due, unreadable };
}

/** Returns due automation events (`at <= now`) not yet recorded in `automation_runs`. */
export async function dueNow(
  db: Db,
  a: { id: string; tenantId: string; config: z.infer<typeof AutomationConfig> },
  now: Date,
): Promise<DueEvent[]> {
  const cfg = AutomationConfig.parse(a.config);

  if (cfg.trigger === 'before_booking') {
    const calFilter = cfg.calendar_ids.length > 0 ? `and a.calendar_id = any($4::uuid[])` : '';
    const params: unknown[] = [a.tenantId, cfg.minutes, now, ...(cfg.calendar_ids.length > 0 ? [cfg.calendar_ids] : [])];
    const rows = await db.query<{
      id: string;
      lead_id: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select a.id, a.lead_id, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'confirmed'
         and a.lead_id is not null
         and a.starts_at - make_interval(mins => $2) <= $3::timestamptz
         and a.created_at <= a.starts_at - make_interval(mins => $2)
         ${calFilter}`,
      params,
    );
    const seen = new Set(
      (await db.query<{ subject: string }>(`select subject from public.automation_runs where automation_id = $1`, [a.id])).map((r) => r.subject),
    );
    const out: DueEvent[] = [];
    for (const r of rows) {
      const subject = `appointment:${r.id}:${r.starts_at.toISOString()}`;
      if (seen.has(subject)) continue;
      const at = new Date(r.starts_at.getTime() - cfg.minutes * 60_000);
      const when = formatWhen(r.starts_at, r.timezone);
      out.push({
        leadId: r.lead_id,
        subject,
        at,
        context: {
          trigger: 'before_booking',
          appointment_id: r.id,
          calendar: r.calendar_name,
          starts_at: r.starts_at.toISOString(),
          when,
          context: `your visit at ${r.calendar_name} on ${when}`,
        },
      });
    }
    return out;
  }

  if (cfg.trigger === 'after_booking') {
    const calFilter = cfg.calendar_ids.length > 0 ? `and a.calendar_id = any($4::uuid[])` : '';
    const params: unknown[] = [a.tenantId, cfg.minutes, now, ...(cfg.calendar_ids.length > 0 ? [cfg.calendar_ids] : [])];
    const rows = await db.query<{
      id: string;
      lead_id: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select a.id, a.lead_id, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'completed'
         and a.lead_id is not null
         and a.starts_at + make_interval(mins => $2) <= $3::timestamptz
         ${calFilter}
         and not exists (
           select 1 from public.automation_runs ar
           where ar.automation_id = $${cfg.calendar_ids.length > 0 ? 5 : 4}
             and ar.subject = 'after:' || a.id::text
         )`,
      [...params, a.id],
    );
    return rows.map((r) => {
      const when = formatWhen(r.starts_at, r.timezone);
      return {
        leadId: r.lead_id,
        subject: `after:${r.id}`,
        at: new Date(r.starts_at.getTime() + cfg.minutes * 60_000),
        context: {
          trigger: 'after_booking',
          appointment_id: r.id,
          calendar: r.calendar_name,
          starts_at: r.starts_at.toISOString(),
          when,
          context: `your visit at ${r.calendar_name} on ${when}`,
        },
      };
    });
  }

  if (cfg.trigger === 'booking_no_show') {
    const rows = await db.query<{
      id: string;
      lead_id: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select a.id, a.lead_id, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'no_show'
         and a.lead_id is not null
         and a.starts_at + make_interval(mins => $2) <= $3::timestamptz
         and not exists (
           select 1 from public.automation_runs ar
           where ar.automation_id = $4
             and ar.subject = 'no_show:' || a.id::text
         )`,
      [a.tenantId, cfg.minutes, now, a.id],
    );
    return rows.map((r) => {
      const when = formatWhen(r.starts_at, r.timezone);
      return {
        leadId: r.lead_id,
        subject: `no_show:${r.id}`,
        at: new Date(r.starts_at.getTime() + cfg.minutes * 60_000),
        context: {
          trigger: 'booking_no_show',
          appointment_id: r.id,
          calendar: r.calendar_name,
          starts_at: r.starts_at.toISOString(),
          when,
          context: `your missed booking at ${r.calendar_name} on ${when}`,
        },
      };
    });
  }

  if (cfg.trigger === 'date_field') {
    const { due } = await collectDateFieldEvents(db, a.tenantId, cfg, { automationId: a.id, maxAt: now });
    return due.map(({ leadId, subject, at, context }) => ({ leadId, subject, at, context }));
  }

  // stage_reached
  const rows = await db.query<{ id: string; stage: string; stage_at: Date }>(
    `select l.id, l.stage, l.stage_at
     from public.leads l
     where l.tenant_id = $1
       and l.deleted_at is null
       and l.stage = $2
       and l.stage_at + make_interval(mins => $3) <= $4::timestamptz`,
    [a.tenantId, cfg.stage, cfg.minutes, now],
  );
  const seen = new Set(
    (await db.query<{ subject: string }>(`select subject from public.automation_runs where automation_id = $1`, [a.id])).map((r) => r.subject),
  );
  const out: DueEvent[] = [];
  for (const r of rows) {
    const subject = `stage:${r.id}:${r.stage}:${r.stage_at.toISOString()}`;
    if (seen.has(subject)) continue;
    out.push({
      leadId: r.id,
      subject,
      at: new Date(r.stage_at.getTime() + cfg.minutes * 60_000),
      context: {
        trigger: 'stage_reached',
        stage: r.stage,
        stage_at: r.stage_at.toISOString(),
        context: `your ${r.stage} enquiry`,
      },
    });
  }
  return out;
}

/** Cancels waiting campaign_leads rows whose appointment was canceled or moved. */
async function cancelStaleAppointmentRows(db: Db): Promise<void> {
  await db.query(
    `update public.campaign_leads cl
     set state = 'canceled'
     from public.campaigns ca
     where ca.id = cl.campaign_id
       and ca.tenant_id = cl.tenant_id
       and cl.state in ('pending', 'retry_wait', 'callback_wait')
       and cl.context ? 'appointment_id'
       and cl.context ->> 'trigger' in ('before_booking', 'after_booking', 'booking_no_show')
       and (
         not exists (
           select 1 from public.appointments a
           where a.id = (cl.context ->> 'appointment_id')::uuid
             and a.tenant_id = cl.tenant_id
         )
         or exists (
           select 1 from public.appointments a
           where a.id = (cl.context ->> 'appointment_id')::uuid
             and a.tenant_id = cl.tenant_id
             and (
               a.status = 'canceled'
               or (
                 cl.context ->> 'trigger' = 'before_booking'
                 and (a.status <> 'confirmed' or a.starts_at <> (cl.context ->> 'starts_at')::timestamptz)
               )
             )
         )
       )`,
  );
}

/** Runs every enabled automation on a running campaign whose tenant has the `automations` feature. */
export async function tick(deps: Deps): Promise<{ added: number; skippedLate: number }> {
  const now = deps.now();
  await cancelStaleAppointmentRows(deps.db);

  const autos = await deps.db.query<{
    id: string;
    tenant_id: string;
    campaign_id: string;
    config: z.infer<typeof AutomationConfig>;
    timezone: string;
    window_start: string;
    window_end: string;
    days_of_week: number[];
    blackout_dates: unknown[];
    earliest: string;
    latest: string;
  }>(
    `select a.id, a.tenant_id, a.campaign_id, a.config,
            c.timezone, c.window_start::text, c.window_end::text, c.days_of_week,
            array(select to_char(d, 'YYYY-MM-DD') from unnest(c.blackout_dates) as d) as blackout_dates,
            r.earliest::text, r.latest::text
     from public.automations a
     join public.campaigns c on c.id = a.campaign_id and c.tenant_id = a.tenant_id
     join public.tenants t on t.id = a.tenant_id
     join public.tenant_limits tl on tl.tenant_id = a.tenant_id
     join public.compliance_rules r on r.purpose = c.purpose
     where a.enabled = true
       and c.status = 'running'
       and t.status = 'active'
       and 'automations' = any(tl.features)`,
  );

  let added = 0;
  let skippedLate = 0;

  const runOne = async (a: (typeof autos)[number]): Promise<void> => {
    const parsedCfg = AutomationConfig.safeParse(a.config);
    if (!parsedCfg.success) return;
    const cfg = parsedCfg.data;

    if (cfg.trigger === 'date_field') {
      const { unreadable } = await collectDateFieldEvents(deps.db, a.tenant_id, cfg, { automationId: a.id, maxAt: now });
      for (const bad of unreadable) {
        const sub = `unreadable:${bad.leadId}:${cfg.field}:${bad.value.slice(0, 64)}`;
        const [ins] = await deps.db.query<{ subject: string }>(
          `insert into public.automation_runs (automation_id, tenant_id, subject, created_at)
           values ($1, $2, $3, $4::timestamptz)
           on conflict do nothing
           returning subject`,
          [a.id, a.tenant_id, sub, now],
        );
        if (ins) {
          await deps.db.query(
            `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
             values ($1, 'system', 'automation.unreadable_date', $2, $3::jsonb)`,
            [
              a.tenant_id,
              `automation:${a.id}`,
              JSON.stringify({ lead_id: bad.leadId, field: cfg.field, value: bad.value.slice(0, 120) }),
            ],
          );
          log.warn({ tenantId: a.tenant_id, automationId: a.id, leadId: bad.leadId, field: cfg.field }, 'automation_unreadable_date');
        }
      }
    }

    const items = await dueNow(deps.db, { id: a.id, tenantId: a.tenant_id, config: cfg }, now);
    if (!items.length) return;

    const win = clampCampaignWindow(a);
    // The mark and the campaign row are written together: a mark without the row would mean this person is never called.
    for (const item of items) await deps.db.tx(async (db) => {
      const [claimed] = await db.query<{ subject: string }>(
        `insert into public.automation_runs (automation_id, tenant_id, subject, created_at)
         values ($1, $2, $3, $4::timestamptz)
         on conflict do nothing
         returning subject`,
        [a.id, a.tenant_id, item.subject, now],
      );
      if (!claimed) return;

      const nextAt = nextAllowed(now, win);
      const startsAtMs = item.context.trigger === 'before_booking' && item.context.starts_at
        ? Date.parse(item.context.starts_at)
        : Number.NaN;
      const pastAppointment = Number.isFinite(startsAtMs)
        && (now.getTime() >= startsAtMs || nextAt.getTime() >= startsAtMs);

      if (now.getTime() - item.at.getTime() > SIX_HOURS_MS || pastAppointment) {
        skippedLate += 1;
        await db.query(
          `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
           values ($1, 'system', 'automation.skipped_late', $2, $3::jsonb)`,
          [
            a.tenant_id,
            `automation:${a.id}`,
            JSON.stringify({ lead_id: item.leadId, subject: item.subject, due_at: item.at.toISOString() }),
          ],
        );
        log.warn({ tenantId: a.tenant_id, automationId: a.id, leadId: item.leadId }, 'automation_skipped_late');
        return;
      }

      const [res] = await db.query<{ ok: boolean }>(
        `select app.add_campaign_lead($1, $2, $3, $4::timestamptz, 1, $5::jsonb, true) as ok`,
        [a.tenant_id, a.campaign_id, item.leadId, nextAt.toISOString(), JSON.stringify(item.context)],
      );
      if (res?.ok) added += 1;
    });
  };

  for (const a of autos) {
    await runOne(a).catch((err) => log.error({ tenantId: a.tenant_id, automationId: a.id, err: String(err) }, 'automation_failed')); // the others still run
  }

  return { added, skippedLate };
}

/** Shows who would be called in the next 7 days for an AutomationSave configuration. */
export async function previewAutomation(
  db: Db,
  tenantId: string,
  body: z.infer<typeof AutomationSave>,
  now: Date,
): Promise<z.infer<typeof AutomationPreview>> {
  const [camp] = await db.query<{ id: string }>(
    `select id from public.campaigns where tenant_id = $1 and id = $2`,
    [tenantId, body.campaign_id],
  );
  if (!camp) throw new AppError('not_found', 'Not found');

  const end = new Date(now.getTime() + SEVEN_DAYS_MS);
  const cfg = body.config;
  const items: Array<{ name: string; at: Date; because: string }> = [];

  if (cfg.trigger === 'before_booking') {
    const calFilter = cfg.calendar_ids.length > 0 ? `and a.calendar_id = any($5::uuid[])` : '';
    const params: unknown[] = [tenantId, cfg.minutes, now, end, ...(cfg.calendar_ids.length > 0 ? [cfg.calendar_ids] : [])];
    const rows = await db.query<{
      lead_name: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select l.name as lead_name, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'confirmed'
         and a.lead_id is not null
         and a.created_at <= a.starts_at - make_interval(mins => $2)
         and a.starts_at - make_interval(mins => $2) between $3::timestamptz and $4::timestamptz
         ${calFilter}
       order by a.starts_at asc`,
      params,
    );
    for (const r of rows) {
      items.push({
        name: r.lead_name || 'Customer',
        at: new Date(r.starts_at.getTime() - cfg.minutes * 60_000),
        because: `Booking at ${r.calendar_name} on ${formatWhen(r.starts_at, r.timezone)}`,
      });
    }
  } else if (cfg.trigger === 'after_booking') {
    const calFilter = cfg.calendar_ids.length > 0 ? `and a.calendar_id = any($5::uuid[])` : '';
    const params: unknown[] = [tenantId, cfg.minutes, now, end, ...(cfg.calendar_ids.length > 0 ? [cfg.calendar_ids] : [])];
    const rows = await db.query<{
      lead_name: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select l.name as lead_name, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'completed'
         and a.lead_id is not null
         and a.starts_at + make_interval(mins => $2) between $3::timestamptz and $4::timestamptz
         ${calFilter}
       order by a.starts_at asc`,
      params,
    );
    for (const r of rows) {
      items.push({
        name: r.lead_name || 'Customer',
        at: new Date(r.starts_at.getTime() + cfg.minutes * 60_000),
        because: `Completed booking at ${r.calendar_name} on ${formatWhen(r.starts_at, r.timezone)}`,
      });
    }
  } else if (cfg.trigger === 'booking_no_show') {
    const rows = await db.query<{
      lead_name: string;
      starts_at: Date;
      calendar_name: string;
      timezone: string;
    }>(
      `select l.name as lead_name, a.starts_at, c.name as calendar_name, c.timezone
       from public.appointments a
       join public.calendars c on c.id = a.calendar_id and c.tenant_id = a.tenant_id
       join public.leads l on l.id = a.lead_id and l.tenant_id = a.tenant_id and l.deleted_at is null
       where a.tenant_id = $1
         and a.status = 'no_show'
         and a.lead_id is not null
         and a.starts_at + make_interval(mins => $2) between $3::timestamptz and $4::timestamptz
       order by a.starts_at asc`,
      [tenantId, cfg.minutes, now, end],
    );
    for (const r of rows) {
      items.push({
        name: r.lead_name || 'Customer',
        at: new Date(r.starts_at.getTime() + cfg.minutes * 60_000),
        because: `Missed booking at ${r.calendar_name} on ${formatWhen(r.starts_at, r.timezone)}`,
      });
    }
  } else if (cfg.trigger === 'date_field') {
    const { due } = await collectDateFieldEvents(db, tenantId, cfg, { minAt: now, maxAt: end });
    for (const d of due) {
      items.push({ name: d.leadName, at: d.at, because: d.because });
    }
  } else {
    const rows = await db.query<{ name: string; stage: string; stage_at: Date }>(
      `select l.name, l.stage, l.stage_at
       from public.leads l
       where l.tenant_id = $1
         and l.deleted_at is null
         and l.stage = $2
         and l.stage_at + make_interval(mins => $3) between $4::timestamptz and $5::timestamptz
       order by l.stage_at asc`,
      [tenantId, cfg.stage, cfg.minutes, now, end],
    );
    for (const r of rows) {
      items.push({
        name: r.name || 'Customer',
        at: new Date(r.stage_at.getTime() + cfg.minutes * 60_000),
        because: `Reached stage ${r.stage}`,
      });
    }
  }

  items.sort((x, y) => x.at.getTime() - y.at.getTime());
  return {
    next_7_days: items.length,
    sample: items.slice(0, 5).map((x) => ({ name: x.name, at: x.at.toISOString(), because: x.because })),
  };
}
