import { TOOL_ARGS } from '../../contracts/turn.ts';
import type { ToolContext, ToolRunner } from '../session.ts';
import { bookSlotTool } from './book-slot.ts';
import { cancelBookingTool } from './cancel-booking.ts';
import { createTicketTool } from './create-ticket.ts';
import { findSlotsTool } from './find-slots.ts';
import { lookupRecordTool } from './lookup-record.ts';
import { runActionTool, type ActionResult } from './run-action.ts';
import { sendMessageTool } from './send-message.ts';
import { switchMissionTool } from './switch-mission.ts';
import { transferTool } from './transfer.ts';

export type HeldSlotState = {
  appointmentId: string;
  calendarId: string;
  startsAtMs: number;
  party: number;
  expiresAtMs: number;
  heldAtTurn: number;
};

export type ConfirmedSlotState = {
  appointmentId: string;
  calendarId: string;
  startsAtMs: number;
  party: number;
};

export type ToolCallState = {
  offeredSlots: Map<string, Set<number>>;
  activeHold: HeldSlotState | null;
  confirmedBookings: Map<string, ConfirmedSlotState>;
  mission: string | undefined;
  missionSwitches: number;
  pendingActions: Map<string, { turnCount: number }>;
  executedActions: Map<string, ActionResult>;
};

export function createToolState(mission?: string): ToolCallState {
  return {
    offeredSlots: new Map(),
    activeHold: null,
    confirmedBookings: new Map(),
    mission,
    missionSwitches: 0,
    pendingActions: new Map(),
    executedActions: new Map(),
  };
}

const callStates = new Map<string, ToolCallState>();

export function clearToolState(callId: string | null): void {
  if (callId) callStates.delete(callId);
}

function stateFor(c: ToolContext): ToolCallState {
  if (c.state) return c.state;
  if (!c.callId) return createToolState(c.mission);
  let s = callStates.get(c.callId);
  if (!s) {
    s = createToolState(c.mission);
    callStates.set(c.callId, s);
  }
  return s;
}

/** Validates `TOOL_ARGS` from `src/contracts/turn.ts` and dispatches the voice tool. */
export const runTool: ToolRunner = async (call, c) => {
  const schema = TOOL_ARGS[call.name];
  if (!schema) return { ok: false, text: `Unknown tool: ${call.name}` };
  const parsed = schema.safeParse(call.args);
  if (!parsed.success) {
    return { ok: false, text: 'Invalid tool arguments.' };
  }

  const state = stateFor(c);

  switch (call.name) {
    case 'find_slots':
      return findSlotsTool(parsed.data as never, c, state);
    case 'book_slot':
      return bookSlotTool(parsed.data as never, c, state);
    case 'cancel_booking':
      return cancelBookingTool(parsed.data as never, c);
    case 'lookup_record':
      return lookupRecordTool(parsed.data as never, c);
    case 'create_ticket':
      return createTicketTool(parsed.data as never, c);
    case 'switch_mission':
      return switchMissionTool(parsed.data as never, c, state);
    case 'send_message':
      return sendMessageTool(parsed.data as never, c);
    case 'run_action':
      return runActionTool(parsed.data as never, c, state);
    case 'transfer_to_human':
      return transferTool(parsed.data as never, c, state);
  }
};
