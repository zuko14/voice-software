import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { queueMessage } from '../../omni/messages.ts';
import type { ToolContext } from '../session.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queues a WhatsApp or SMS template message requested by the caller during a call (one per call + template). */
export async function sendMessageTool(
  args: z.infer<typeof TOOL_ARGS.send_message>,
  c: ToolContext,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };
  if (!c.leadId) return { ok: false, text: 'No caller lead record found for messaging.' };

  const ref = args.template.trim();
  const [tpl] = await c.deps.db.query<{ id: string; channel: string; name: string }>(
    `select id, channel, name
     from public.message_templates
     where tenant_id = $1 and enabled = true
       and ($2::boolean and id = $3::uuid or not $2::boolean and name = $4)
     order by (channel = 'whatsapp') desc, created_at asc
     limit 1`,
    [c.tenantId, UUID_RE.test(ref), UUID_RE.test(ref) ? ref : '00000000-0000-0000-0000-000000000000', ref],
  );
  if (!tpl) {
    return { ok: false, text: 'Message template not found.' };
  }

  const [lead] = await c.deps.db.query<{ name: string; attributes: Record<string, unknown> }>(
    `select name, attributes from public.leads where id = $1 and tenant_id = $2 and deleted_at is null`,
    [c.leadId, c.tenantId],
  );
  if (!lead) return { ok: false, text: 'Caller lead record not found.' };

  const values: Record<string, string> = {};
  if (lead.name) values.name = lead.name;
  for (const [k, v] of Object.entries(lead.attributes ?? {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') values[k] = String(v);
  }
  for (const [k, v] of Object.entries(c.fields ?? {})) {
    if (v && v.trim()) values[k] = v;
  }

  const key = c.callId ? `call:${c.callId}:${tpl.id}` : `msg:${randomUUID()}`;
  const msgId = await queueMessage(c.deps.db, {
    tenantId: c.tenantId,
    templateId: tpl.id,
    leadId: c.leadId,
    callId: c.callId ?? undefined,
    values,
    key,
  });

  return {
    ok: true,
    text: JSON.stringify({ ok: true, queued: msgId !== null, message_id: msgId, template: tpl.name }),
  };
}
