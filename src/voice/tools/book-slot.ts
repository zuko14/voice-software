import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import {
  emitBookingCreatedWebhook,
  formatLocalIso,
  nearestSlots,
  resolveCalendar,
  resolveTimePhrase,
} from '../../omni/calendar.ts';
import { hasPhrase, lexicon } from '../lexicon/index.ts';
import type { ToolContext } from '../session.ts';
import type { ToolCallState } from './index.ts';

function customerSaidNo(turns: string[], spec: ToolContext['spec']): boolean {
  const langs = spec?.languages ?? (['en-IN'] as const);
  const lex = langs.map((lang) => lexicon(lang));
  for (const t of [...turns].reverse()) {
    const y = lex.some((l) => hasPhrase(t, l.yes));
    const n = lex.some((l) => hasPhrase(t, l.no));
    if (y || n) return n && !y;
  }
  return false;
}

/**
 * Two-step booking during a call (05 §2.6):
 * 1) `app.hold_slot` holds the full party for 3 minutes (only for times returned by `find_slots` in this call).
 * 2) `app.confirm_slot` confirms the hold after the customer agrees, refusing expired holds and deduping repeats.
 */
export async function bookSlotTool(
  args: z.infer<typeof TOOL_ARGS.book_slot>,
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

  const [cal] = await c.deps.db.query<{
    id: string;
    timezone: string;
    weekly_hours: Record<string, Array<[string, string]>>;
  }>(
    `select id, timezone, weekly_hours from public.calendars where id = $1 and tenant_id = $2`,
    [resolved.calendar.calendar_id, c.tenantId],
  );
  if (!cal) return { ok: false, text: 'Calendar not found.' };

  const now = c.deps.now();
  const target = resolveTimePhrase(args.starts_at, now, cal.timezone, cal.weekly_hours);
  if (!target) return { ok: false, text: 'Invalid starts_at date or time.' };

  const targetMs = target.getTime();
  const offered = state.offeredSlots.get(cal.id);
  if (!offered?.has(targetMs)) {
    return {
      ok: false,
      text: 'That start time was not returned by find_slots in this call. Call find_slots first.',
    };
  }

  const bookingKey = `${cal.id}:${targetMs}:${party}`;
  const existing = state.confirmedBookings.get(bookingKey);
  if (existing) {
    return {
      ok: true,
      text: JSON.stringify({
        status: 'confirmed',
        already_confirmed: true,
        appointment_id: existing.appointmentId,
        starts_at: formatLocalIso(target, cal.timezone),
        party,
      }),
    };
  }

  if (c.callId) {
    const [dbConfirmed] = await c.deps.db.query<{ id: string }>(
      `select id from public.appointments
       where tenant_id = $1 and call_id = $2 and calendar_id = $3 and starts_at = $4::timestamptz
         and party_size = $5 and status = 'confirmed'
       limit 1`,
      [c.tenantId, c.callId, cal.id, target.toISOString(), party],
    );
    if (dbConfirmed) {
      const info = { appointmentId: dbConfirmed.id, calendarId: cal.id, startsAtMs: targetMs, party };
      state.confirmedBookings.set(bookingKey, info);
      return {
        ok: true,
        text: JSON.stringify({
          status: 'confirmed',
          already_confirmed: true,
          appointment_id: dbConfirmed.id,
          starts_at: formatLocalIso(target, cal.timezone),
          party,
        }),
      };
    }
  }

  const formatNearest = async () => {
    const near = await nearestSlots(c.deps!.db, cal.id, target, { party, limit: 2, now });
    for (const s of near) offered.add(s.starts_at.getTime());
    return near.map((s) => ({ starts_at: formatLocalIso(s.starts_at, cal.timezone), free: s.free }));
  };

  if (state.activeHold) {
    const h = state.activeHold;
    if (h.calendarId === cal.id && h.startsAtMs === targetMs && h.party === party) {
      if (now.getTime() > h.expiresAtMs) {
        await c.deps.db.query(
          `update public.appointments set status = 'canceled', hold_expires_at = null
           where id = $1 and tenant_id = $2 and status = 'held'`,
          [h.appointmentId, c.tenantId],
        );
        state.activeHold = null;
        return {
          ok: false,
          text: JSON.stringify({
            reason: 'hold_expired',
            message: 'The hold expired after 3 minutes. Offer these times again and never say booked.',
            nearest: await formatNearest(),
          }),
        };
      }

      if (c.customerTurns !== undefined) {
        if (c.customerTurns.length <= h.heldAtTurn) {
          return {
            ok: true,
            text: JSON.stringify({
              status: 'held',
              appointment_id: h.appointmentId,
              starts_at: formatLocalIso(target, cal.timezone),
              party,
              message: 'Slot is held. Ask the customer to confirm before finalizing.',
            }),
          };
        }
        if (customerSaidNo(c.customerTurns.slice(h.heldAtTurn), c.spec)) {
          await c.deps.db.query(
            `update public.appointments set status = 'canceled', hold_expires_at = null
             where id = $1 and tenant_id = $2 and status = 'held'`,
            [h.appointmentId, c.tenantId],
          );
          state.activeHold = null;
          return {
            ok: false,
            text: JSON.stringify({
              reason: 'declined',
              message: 'Customer declined this slot. Offer other available times.',
              nearest: await formatNearest(),
            }),
          };
        }
      }

      const confirmed = await c.deps.db.tx(async (tx) => {
        const [res] = await tx.query<{ ok: boolean }>(
          `select app.confirm_slot($1, $2) as ok`,
          [c.tenantId, h.appointmentId],
        );
        if (!res?.ok) return false;
        if (c.leadId) {
          await tx.query(
            `update public.leads
             set stage = 'booked'
             where tenant_id = $1 and id = $2 and deleted_at is null and stage not in ('converted', 'invalid')`,
            [c.tenantId, c.leadId],
          );
        }
        await emitBookingCreatedWebhook(tx, c.tenantId, now, {
          appointment_id: h.appointmentId,
          calendar_id: cal.id,
          starts_at: target.toISOString(),
          party_size: party,
          lead_id: c.leadId,
          call_id: c.callId,
        });
        return true;
      });

      state.activeHold = null;
      if (!confirmed) {
        await c.deps.db.query(
          `update public.appointments set status = 'canceled', hold_expires_at = null
           where id = $1 and tenant_id = $2 and status = 'held'`,
          [h.appointmentId, c.tenantId],
        );
        return {
          ok: false,
          text: JSON.stringify({
            reason: 'hold_expired',
            message: 'The hold expired before confirmation. Offer these times again and never say booked.',
            nearest: await formatNearest(),
          }),
        };
      }

      state.confirmedBookings.set(bookingKey, {
        appointmentId: h.appointmentId,
        calendarId: cal.id,
        startsAtMs: targetMs,
        party,
      });
      return {
        ok: true,
        text: JSON.stringify({
          status: 'confirmed',
          appointment_id: h.appointmentId,
          starts_at: formatLocalIso(target, cal.timezone),
          party,
        }),
      };
    }

    // Switching hold to a different slot/party: release the previous unconfirmed hold.
    await c.deps.db.query(
      `update public.appointments set status = 'canceled', hold_expires_at = null
       where id = $1 and tenant_id = $2 and status = 'held'`,
      [h.appointmentId, c.tenantId],
    );
    state.activeHold = null;
  }

  const [holdRow] = await c.deps.db.query<{ id: string | null }>(
    `select app.hold_slot($1, $2, $3::timestamptz, $4, $5, $6, 180) as id`,
    [c.tenantId, cal.id, target.toISOString(), c.leadId, c.callId, party],
  );
  if (!holdRow?.id) {
    return {
      ok: false,
      text: JSON.stringify({
        reason: 'slot_full',
        message: 'That slot does not have enough free seats. Offer the nearest available times.',
        nearest: await formatNearest(),
      }),
    };
  }

  state.activeHold = {
    appointmentId: holdRow.id,
    calendarId: cal.id,
    startsAtMs: targetMs,
    party,
    expiresAtMs: now.getTime() + 180_000,
    heldAtTurn: c.customerTurns?.length ?? 0,
  };

  return {
    ok: true,
    text: JSON.stringify({
      status: 'held',
      appointment_id: holdRow.id,
      starts_at: formatLocalIso(target, cal.timezone),
      party,
      expires_in_sec: 180,
      message: 'Slot held for 3 minutes. Read back the date, time, and party size and ask the customer to confirm.',
    }),
  };
}
