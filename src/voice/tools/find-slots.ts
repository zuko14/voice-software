import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { wallToUtc } from '../../dialer/callbacks.ts';
import { localParts } from '../../lib/time.ts';
import { formatLocalIso, nearestSlots, resolveCalendar, slots } from '../../omni/calendar.ts';
import type { ToolContext } from '../session.ts';
import type { ToolCallState } from './index.ts';

function matchesDayPart(timeHHMM: string, part: z.infer<typeof TOOL_ARGS.find_slots>['part']): boolean {
  if (part === 'morning') return timeHHMM < '12:00';
  if (part === 'afternoon') return timeHHMM >= '12:00' && timeHHMM < '17:00';
  if (part === 'evening') return timeHHMM >= '17:00';
  return true;
}

function addDay(dateStr: string): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Finds up to 3 open slots for a calendar on the requested day and day-part, recording offered times on the call state. */
export async function findSlotsTool(
  args: z.infer<typeof TOOL_ARGS.find_slots>,
  c: ToolContext,
  state: ToolCallState,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };
  const resolved = resolveCalendar(c.spec, args.calendar);
  if (!resolved.ok) return { ok: false, text: resolved.message };

  const party = Number(args.party);
  if (!Number.isInteger(party) || party < 1 || party > 500) {
    return { ok: false, text: 'Party size must be between 1 and 500.' };
  }

  const [cal] = await c.deps.db.query<{ id: string; timezone: string; name: string }>(
    `select id, timezone, name from public.calendars where id = $1 and tenant_id = $2`,
    [resolved.calendar.calendar_id, c.tenantId],
  );
  if (!cal) return { ok: false, text: 'Calendar not found.' };

  const now = c.deps.now();
  const dayStart = wallToUtc(args.day, '00:00', cal.timezone);
  const dayEnd = wallToUtc(addDay(args.day), '00:00', cal.timezone);
  const all = await slots(c.deps.db, cal.id, dayStart, dayEnd);

  const offered = all
    .filter((s) => s.starts_at.getTime() > now.getTime() && s.free >= party)
    .filter((s) => matchesDayPart(localParts(s.starts_at, cal.timezone).time, args.part))
    .slice(0, 3);

  let set = state.offeredSlots.get(cal.id);
  if (!set) state.offeredSlots.set(cal.id, (set = new Set<number>()));
  for (const s of offered) set.add(s.starts_at.getTime());

  if (offered.length === 0) {
    const near = await nearestSlots(c.deps.db, cal.id, dayStart, { party, limit: 2, now });
    for (const s of near) set.add(s.starts_at.getTime());
    return {
      ok: true,
      text: JSON.stringify({
        calendar: resolved.calendar.key,
        label: resolved.calendar.label,
        timezone: cal.timezone,
        slots: [],
        nearest: near.map((s) => ({ starts_at: formatLocalIso(s.starts_at, cal.timezone), free: s.free })),
      }),
    };
  }

  return {
    ok: true,
    text: JSON.stringify({
      calendar: resolved.calendar.key,
      label: resolved.calendar.label,
      timezone: cal.timezone,
      slots: offered.map((s) => ({ starts_at: formatLocalIso(s.starts_at, cal.timezone), free: s.free })),
    }),
  };
}
