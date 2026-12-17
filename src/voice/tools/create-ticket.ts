import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { createTask } from '../../omni/tasks.ts';
import type { ToolContext } from '../session.ts';

/** Creates a follow-up task in `tasks` with the caller's words via `createTask`. */
export async function createTicketTool(
  args: z.infer<typeof TOOL_ARGS.create_ticket>,
  c: ToolContext,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };

  let who = 'Caller';
  if (c.leadId) {
    const [lead] = await c.deps.db.query<{ name: string; phone_e164: string }>(
      `select name, phone_e164 from public.leads where tenant_id = $1 and id = $2 and deleted_at is null`,
      [c.tenantId, c.leadId],
    );
    if (lead) who = lead.name.trim() || lead.phone_e164;
  }

  const prefix =
    args.kind === 'complaint'
      ? `Complaint from ${who}`
      : args.kind === 'question'
        ? `Question from ${who}`
        : `Follow-up ticket for ${who}`;

  const taskId = await createTask(c.deps, {
    tenantId: c.tenantId,
    kind: args.kind,
    title: prefix.slice(0, 200),
    detail: args.detail,
    leadId: c.leadId,
    callId: c.callId,
  });

  return {
    ok: true,
    text: JSON.stringify({ ok: true, task_id: taskId, kind: args.kind }),
  };
}
