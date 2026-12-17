import { z } from 'zod';
import { SYSTEM_OUTCOMES, type FlowNode, type Mission } from '../contracts/agent-spec.ts';
import { TOOL_ARGS, TurnIntent, type Turn } from '../contracts/turn.ts';
import type { Brain } from '../knowledge/brain.ts';

const oneOf = (list: string[]) => z.enum(list as [string, ...string[]]);

/**
 * The one shape the model may answer in during this turn (06 §1.3 narrowed): only the lines of the agent, the fields of the agent, the tools of the active node,
 * plus `switch_mission` when there is another job, and the outcomes of this mission plus the system ones. `json` is the same shape for strict structured output.
 */
export function turnSchemaFor(
  brain: Brain,
  mission: Mission,
  node: FlowNode | null,
  o: { hasCallerPhone?: boolean } = {},
): { zod: z.ZodType<Turn>; json: object } {
  const { spec } = brain;
  // the engine's own lines (silence, hold, errors) are played by code; the model may use the others and the answer to "are you a robot"
  const lines = Object.entries(spec.lines).filter(([k, l]) => l.who === 'model' || k === 'i_am_ai').map(([k]) => k);

  const tools: z.ZodType[] = [];
  for (const name of new Set(node?.tools ?? [])) {
    if (name === 'switch_mission') continue; // below, when there is a mission to switch to
    if (name === 'run_action') {
      // one variant per enabled action, each with the parameters the customer supplies; the engine fills the rest.
      // Actions that need the caller's phone are hidden when the caller number is anonymous/missing (05 §2.6).
      const hasPhone = o.hasCallerPhone !== false;
      for (const a of brain.actions) {
        if (!hasPhone && a.params.some((p) => p.from === 'caller_phone')) continue;
        tools.push(z.object({
          name: z.literal('run_action'),
          args: z.strictObject({
            action: z.literal(a.key),
            ...Object.fromEntries(
              a.params
                .filter((p) => p.from === 'customer')
                .map((p) => [p.key, p.required ? z.string().max(200) : z.string().max(200).optional()]),
            ),
          }),
        }));
      }
    } else tools.push(z.object({ name: z.literal(name), args: TOOL_ARGS[name] }));
  }
  const others = spec.missions.filter((m) => m.id !== mission.id).map((m) => m.id);
  if (others.length) tools.push(z.object({ name: z.literal('switch_mission'), args: z.object({ mission: oneOf(others) }) }));

  const zod = z.strictObject({
    language: oneOf(spec.languages),
    parts: z.array(z.union([z.object({ line: oneOf(lines) }), z.object({ fact: z.string().regex(/^f\d{1,4}$/) }), z.object({ text: z.string().min(1).max(400) })])).min(1).max(4),
    fields: z.strictObject(Object.fromEntries(spec.fields.map((f) => [f.key, z.string().nullable()]))),
    intent: TurnIntent,
    tool: tools.length ? z.union(tools as [z.ZodType, ...z.ZodType[]]).nullable() : z.null(),
    outcome: oneOf([...new Set([...mission.outcomes, ...SYSTEM_OUTCOMES])]).nullable(),
    end_call: z.boolean(),
  });
  const { $schema, ...json } = z.toJSONSchema(zod, { target: 'draft-7' });
  void $schema;
  return { zod: zod as unknown as z.ZodType<Turn>, json };
}
