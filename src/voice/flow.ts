import type { AgentSpec, FlowNode, Mission } from '../contracts/agent-spec.ts';

export type FlowState = { fields: Record<string, string>; asks: Record<string, number>; visited: Set<string>; direction: 'inbound' | 'outbound' };

export function missionOf(spec: AgentSpec, id: string): Mission {
  const m = spec.missions.find((x) => x.id === id);
  if (!m) throw new Error(`unknown mission "${id}"`); // never guess a job: a wrong mission changes which law applies
  return m;
}

const known = (s: FlowState, field: string) => Object.hasOwn(s.fields, field);

function holds(c: FlowNode['when'][number], s: FlowState): boolean {
  switch (c.op) {
    case 'known': return known(s, c.field);
    case 'unknown': return !known(s, c.field);
    case 'equals': return known(s, c.field) && s.fields[c.field] === c.value;
    case 'not_equals': return !known(s, c.field) || s.fields[c.field] !== c.value;
    case 'direction': return s.direction === c.value;
  }
}

function complete(n: FlowNode, s: FlowState): boolean {
  if (n.collects.length === 0) return s.visited.has(n.id);
  return n.collects.every((f) => known(s, f) || (s.asks[f] ?? 0) >= n.max_asks);
}

// The first node whose conditions hold and which is not complete. Pure: no clock, no state change (docs/05 §3).
export function resolveNode(mission: Mission, s: FlowState): FlowNode | null {
  return mission.flow.find((n) => n.when.every((c) => holds(c, s)) && !complete(n, s)) ?? null;
}
