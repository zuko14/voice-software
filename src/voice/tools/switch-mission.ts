import type { z } from 'zod';
import type { AgentSpec, Mission } from '../../contracts/agent-spec.ts';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import type { ToolContext } from '../session.ts';
import type { ToolCallState } from './index.ts';

export const MAX_MISSION_SWITCHES = 2;

/**
 * Validates whether a call may switch to `targetMissionId` under 05 §3.1:
 * - max 2 switches per call
 * - outbound service/transactional/collections calls may never switch to a promotional mission
 * - only when the customer has raised the subject
 */
export function checkMissionSwitch(o: {
  spec: AgentSpec;
  currentMissionId: string;
  targetMissionId: string;
  direction: 'inbound' | 'outbound';
  switches: number;
  customerSpoke?: boolean;
}): { ok: true; target: Mission } | { ok: false; text: string } {
  const current = o.spec.missions.find((m) => m.id === o.currentMissionId) ?? o.spec.missions[0];
  const target = o.spec.missions.find((m) => m.id === o.targetMissionId);
  if (!current || !target) return { ok: false, text: 'Unknown mission.' };
  if (o.customerSpoke === false) {
    return { ok: false, text: 'Cannot switch mission before the customer raises the subject.' };
  }
  if (target.id === current.id) {
    return { ok: false, text: 'Already running that mission.' };
  }
  if (o.switches >= MAX_MISSION_SWITCHES) {
    return { ok: false, text: 'Maximum mission switches reached.' };
  }
  if (o.direction === 'outbound' && current.purpose !== 'promotional' && target.purpose === 'promotional') {
    return {
      ok: false,
      text: 'Cannot switch outbound non-promotional call to promotional mission. Offer a separate callback instead.',
    };
  }
  return { ok: true, target };
}

/** Switches the active mission on the call state when 05 §3.1 permits. */
export async function switchMissionTool(
  args: z.infer<typeof TOOL_ARGS.switch_mission>,
  c: ToolContext,
  state: ToolCallState,
): Promise<{ ok: boolean; text: string }> {
  if (!c.spec) return { ok: false, text: 'Agent specification unavailable.' };
  const currentId = state.mission ?? c.mission ?? c.spec.missions[0]?.id;
  if (!currentId) return { ok: false, text: 'Unknown mission.' };

  const check = checkMissionSwitch({
    spec: c.spec,
    currentMissionId: currentId,
    targetMissionId: args.mission,
    direction: c.direction ?? 'outbound',
    switches: c.missionSwitches ?? state.missionSwitches,
    customerSpoke: c.customerTurns !== undefined ? c.customerTurns.length > 0 : undefined,
  });
  if (!check.ok) return check;

  state.mission = check.target.id;
  state.missionSwitches += 1;
  return {
    ok: true,
    text: JSON.stringify({ ok: true, mission: check.target.id, label: check.target.label }),
  };
}
