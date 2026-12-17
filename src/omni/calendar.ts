import { randomUUID } from 'node:crypto';
import type { AgentSpec } from '../contracts/agent-spec.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { parseLocalDateTime, wallToUtc } from '../dialer/callbacks.ts';
import { AppError } from '../lib/errors.ts';
import { localParts } from '../lib/time.ts';

type CalendarConfigRow = {
  id: string;
  tenant_id: string;
  name: string;
  timezone: string;
  slot_minutes: number;
  capacity: number;
  weekly_hours: Record<string, Array<[string, string]>>;
  closed_dates: unknown[];
};

const STOPWORDS = new Set(['the', 'branch', 'clinic', 'room', 'office', 'center', 'centre', 'at', 'in', 'for', 'of']);

function formatDate(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function addDaysStr(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function isoDayOf(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay() || 7;
}

function tokenizeLabel(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function validateWeeklyHours(wh: Record<string, Array<[string, string]>>): boolean {
  for (const ranges of Object.values(wh)) {
    for (const [start, end] of ranges) {
      if (toMinutes(start) >= toMinutes(end)) return false;
    }
  }
  return true;
}

/** Formats a UTC instant as an ISO-8601 string in the given IANA timezone (e.g. `2026-12-16T17:00:00+05:30`). */
export function formatLocalIso(at: Date, tz: string): string {
  const p = localParts(at, tz);
  const utcSameWall = Date.UTC(
    Number(p.date.slice(0, 4)),
    Number(p.date.slice(5, 7)) - 1,
    Number(p.date.slice(8, 10)),
    Number(p.time.slice(0, 2)),
    Number(p.time.slice(3, 5)),
    0,
  );
  const offMin = Math.round((utcSameWall - at.getTime()) / 60_000);
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${p.date}T${p.time}:00${sign}${hh}:${mm}`;
}

/**
 * Resolves a calendar reference from `spec.calendars` by key or label (e.g. "Dr. Rao", "the Kukatpally branch").
 * With a single calendar, automatically fills it in.
 */
export function resolveCalendar(
  spec: AgentSpec | undefined,
  input: string,
): { ok: true; calendar: { key: string; label: string; calendar_id: string } } | { ok: false; message: string } {
  const cals = spec?.calendars ?? [];
  if (cals.length === 0) {
    return { ok: false, message: 'No calendars are configured for this agent.' };
  }
  if (cals.length === 1) {
    return { ok: true, calendar: cals[0]! };
  }

  const q = input.trim().toLowerCase();
  const exactKey = cals.find((c) => c.key.toLowerCase() === q);
  if (exactKey) return { ok: true, calendar: exactKey };

  const exactLabel = cals.find((c) => c.label.toLowerCase() === q);
  if (exactLabel) return { ok: true, calendar: exactLabel };

  const qTokens = tokenizeLabel(input);
  if (qTokens.length > 0) {
    const matches = cals.filter((c) => {
      const target = new Set([...tokenizeLabel(c.label), ...tokenizeLabel(c.key.replace(/_/g, ' '))]);
      return qTokens.every((t) => target.has(t));
    });
    if (matches.length === 1) {
      return { ok: true, calendar: matches[0]! };
    }
  }

  return {
    ok: false,
    message: `Which calendar would you like? Available options: ${cals.map((c) => c.label).join(', ')}.`,
  };
}

/**
 * Parses an ISO datetime or natural-language time phrase such as "Tomorrow at 5" in `tz`.
 * Bare hours 1–7 default to PM (13:00–19:00) for business hours unless AM is stated or only the AM hour is open.
 */
export function resolveTimePhrase(
  raw: string,
  now: Date,
  tz: string,
  weeklyHours?: Record<string, Array<[string, string]>>,
): Date | null {
  const trimmed = raw.trim();
  const iso = parseLocalDateTime(trimmed, tz);
  if (iso) return iso;

  const m = /^(today|tomorrow|\d{4}-\d{2}-\d{2})\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(trimmed);
  if (!m) return null;

  const baseDate = localParts(now, tz).date;
  const dateStr =
    m[1]!.toLowerCase() === 'today'
      ? baseDate
      : m[1]!.toLowerCase() === 'tomorrow'
        ? addDaysStr(baseDate, 1)
        : m[1]!;

  let hour = Number(m[2]);
  const minute = Number(m[3] ?? '0');
  const meridiem = m[4]?.toLowerCase();
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if (meridiem === 'pm' && hour < 12) hour += 12;
  else if (meridiem === 'am' && hour === 12) hour = 0;
  else if (!meridiem && hour >= 1 && hour <= 7) {
    const amHHMM = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const pmHHMM = `${String(hour + 12).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const ranges = weeklyHours?.[String(isoDayOf(dateStr))] ?? [];
    const inRanges = (hhmm: string) => ranges.some(([s, e]) => hhmm >= s && hhmm < e);
    if (ranges.length === 0 || inRanges(pmHHMM) || !inRanges(amHHMM)) {
      hour += 12;
    }
  }

  const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return wallToUtc(dateStr, hhmm, tz);
}

/**
 * Computes available slots and remaining free seats for a calendar within `[from, to)`.
 * Respects `weekly_hours`, `closed_dates`, the calendar's `timezone`, confirmed bookings, and active holds.
 */
export async function slots(
  db: Db,
  calendarId: string,
  from: Date,
  to: Date,
): Promise<Array<{ starts_at: Date; free: number }>> {
  const [cal] = await db.query<CalendarConfigRow>(
    `select id, tenant_id, name, timezone, slot_minutes, capacity, weekly_hours, closed_dates
     from public.calendars
     where id = $1`,
    [calendarId],
  );
  if (!cal) throw new AppError('not_found', 'Calendar not found');
  if (to <= from) return [];

  const closed = new Set((cal.closed_dates ?? []).map(formatDate));
  const weekly = cal.weekly_hours ?? {};
  const startDay = addDaysStr(localParts(from, cal.timezone).date, -1);
  const endDay = addDaysStr(localParts(to, cal.timezone).date, 1);

  const generated: Date[] = [];
  const seenMs = new Set<number>();
  for (let d = startDay; d <= endDay; d = addDaysStr(d, 1)) {
    if (closed.has(d)) continue;
    const ranges = weekly[String(isoDayOf(d))] ?? [];
    for (const [startStr, endStr] of ranges) {
      const startMin = toMinutes(startStr);
      const endMin = toMinutes(endStr);
      for (let m = startMin; m + cal.slot_minutes <= endMin; m += cal.slot_minutes) {
        const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const at = wallToUtc(d, hhmm, cal.timezone);
        const ms = at.getTime();
        if (ms >= from.getTime() && ms < to.getTime() && !seenMs.has(ms)) {
          seenMs.add(ms);
          generated.push(at);
        }
      }
    }
  }
  generated.sort((a, b) => a.getTime() - b.getTime());
  if (generated.length === 0) return [];

  const usedRows = await db.query<{ starts_at: Date; used: number }>(
    `select starts_at, coalesce(sum(party_size), 0)::int as used
     from public.appointments
     where calendar_id = $1
       and starts_at >= $2::timestamptz
       and starts_at < $3::timestamptz
       and (status = 'confirmed' or (status = 'held' and hold_expires_at >= now()))
     group by starts_at`,
    [calendarId, from.toISOString(), to.toISOString()],
  );
  const usedByMs = new Map<number, number>();
  for (const r of usedRows) {
    const ms = r.starts_at instanceof Date ? r.starts_at.getTime() : Date.parse(String(r.starts_at));
    usedByMs.set(ms, r.used);
  }

  return generated.map((starts_at) => ({
    starts_at,
    free: Math.max(0, cal.capacity - (usedByMs.get(starts_at.getTime()) ?? 0)),
  }));
}

/** Finds up to `limit` (default 2) nearest future slots with at least `party` free seats around `target`. */
export async function nearestSlots(
  db: Db,
  calendarId: string,
  target: Date,
  o: { party: number; limit?: number; now?: Date },
): Promise<Array<{ starts_at: Date; free: number }>> {
  const now = o.now ?? new Date();
  const limit = o.limit ?? 2;
  const fromMs = Math.max(now.getTime(), target.getTime() - 7 * 86_400_000);
  const toMs = target.getTime() + 7 * 86_400_000;
  const all = await slots(db, calendarId, new Date(fromMs), new Date(toMs));
  return all
    .filter((s) => s.free >= o.party && s.starts_at.getTime() > now.getTime() && s.starts_at.getTime() !== target.getTime())
    .sort((a, b) => Math.abs(a.starts_at.getTime() - target.getTime()) - Math.abs(b.starts_at.getTime() - target.getTime()) || a.starts_at.getTime() - b.starts_at.getTime())
    .slice(0, limit);
}

/** Releases any unconfirmed `held` appointments owned by `callId` when the call ends. */
export async function releaseCallHolds(db: Db, tenantId: string, callId: string): Promise<number> {
  const rows = await db.query<{ id: string }>(
    `update public.appointments
     set status = 'canceled', hold_expires_at = null
     where tenant_id = $1 and call_id = $2 and status = 'held'
     returning id`,
    [tenantId, callId],
  );
  return rows.length;
}

/** Enqueues `booking.created` CRM webhook deliveries for enabled endpoints on the tenant. */
export async function emitBookingCreatedWebhook(
  tx: Db,
  tenantId: string,
  now: Date,
  data: {
    appointment_id: string;
    calendar_id: string;
    starts_at: string;
    party_size: number;
    lead_id: string | null;
    call_id: string | null;
  },
): Promise<void> {
  const endpoints = await tx.query<{ id: string }>(
    `select we.id
     from public.webhook_endpoints we
     join public.tenant_limits tl on tl.tenant_id = we.tenant_id
     where we.tenant_id = $1
       and we.enabled = true
       and 'booking.created' = any(we.events)
       and 'webhooks' = any(tl.features)`,
    [tenantId],
  );
  for (const ep of endpoints) {
    const deliveryId = randomUUID();
    const payload = {
      id: deliveryId,
      type: 'booking.created',
      created_at: now.toISOString(),
      tenant_id: tenantId,
      data,
    };
    await tx.query(
      `insert into public.webhook_deliveries (id, tenant_id, endpoint_id, event, payload, status)
       values ($1, $2, $3, 'booking.created', $4::jsonb, 'pending')`,
      [deliveryId, tenantId, ep.id, JSON.stringify(payload)],
    );
    await enqueue(tx, 'webhook.deliver', { delivery_id: deliveryId }, { tenantId, dedupe: deliveryId });
  }
}
