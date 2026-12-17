import type { AgentSpec } from '../../contracts/agent-spec.ts';
import { Phone } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import { normalizePhone } from '../../lib/phone.ts';
import type { ToolContext } from '../session.ts';
import type { ToolCallState } from './index.ts';

export type TransferTarget = { to: string; userId: string | null };

function normalizeRequestedPhone(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const e164 = Phone.safeParse(trimmed);
  if (e164.success) return e164.data;
  return normalizePhone(trimmed);
}

/**
 * Picks who to hand the call to, in order (P5-04):
 * 1. Requested number
 * 2. Available telecaller idle the longest
 * 3. Phone number's fallback (`phone_numbers.transfer_to_e164`)
 * 4. Agent's fallback (`spec.transfer.to`)
 * 5. `null` (nobody available)
 */
export async function chooseTarget(
  db: Db,
  o: { tenantId: string; spec: AgentSpec; phoneNumberId: string; requested?: string },
): Promise<TransferTarget | null> {
  const reqPhone = normalizeRequestedPhone(o.requested);
  if (reqPhone) {
    return { to: reqPhone, userId: null };
  }

  const [telecaller] = await db.query<{ user_id: string; phone_e164: string }>(
    `select m.user_id, p.phone_e164
     from public.memberships m
     join public.user_profiles p on p.user_id = m.user_id
     where m.tenant_id = $1
       and m.role = 'telecaller'
       and m.disabled_at is null
       and m.available_for_transfer = true
       and p.phone_e164 is not null
       and not exists (
         select 1 from public.calls act
         where act.tenant_id = m.tenant_id
           and act.transfer_to_e164 = p.phone_e164
           and act.status = 'transferring'
       )
     order by (
       select max(coalesce(c.ended_at, c.created_at))
       from public.calls c
       where c.tenant_id = m.tenant_id
         and c.transfer_to_e164 = p.phone_e164
     ) asc nulls first,
     m.created_at asc,
     m.user_id asc
     limit 1`,
    [o.tenantId],
  );
  if (telecaller?.phone_e164) {
    return { to: telecaller.phone_e164, userId: telecaller.user_id };
  }

  const [num] = await db.query<{ transfer_to_e164: string | null }>(
    `select transfer_to_e164
     from public.phone_numbers
     where tenant_id = $1 and id = $2 and status <> 'released'`,
    [o.tenantId, o.phoneNumberId],
  );
  if (num?.transfer_to_e164) {
    return { to: num.transfer_to_e164, userId: null };
  }

  if (o.spec.transfer.to) {
    return { to: o.spec.transfer.to, userId: null };
  }

  return null;
}

/** Concise phone-free hand-over summary displayed on the Live screen before the person answers. */
export function buildTransferSummary(o: {
  leadName?: string | null;
  mission: string;
  reason: string;
  fields: Record<string, string>;
  customerTurns: string[];
}): string {
  const parts: string[] = [];
  const who = o.leadName?.trim();
  parts.push(who ? `${who} (${o.mission})` : o.mission);
  if (o.reason.trim()) parts.push(o.reason.trim());
  const fieldEntries = Object.entries(o.fields)
    .filter(([k, v]) => k !== 'phone' && v.trim())
    .slice(0, 4)
    .map(([k, v]) => `${k}=${v.trim()}`);
  if (fieldEntries.length) parts.push(fieldEntries.join(', '));
  const lastTurn = o.customerTurns[o.customerTurns.length - 1]?.trim();
  if (lastTurn) parts.push(`Last said: "${lastTurn.slice(0, 80)}"`);
  return parts.join(' — ').slice(0, 280);
}

export async function transferTool(
  _args: { reason: string },
  c: ToolContext,
  _state?: ToolCallState,
): Promise<{ ok: boolean; text: string }> {
  if (!c.spec?.transfer.enabled) {
    return { ok: false, text: 'Transfer is not enabled; offer a callback.' };
  }
  let phoneNumberId = c.phoneNumberId ?? null;
  if (!phoneNumberId && c.callId && c.deps?.db) {
    const [row] = await c.deps.db.query<{ phone_number_id: string }>(
      `select phone_number_id from public.calls where id = $1 and tenant_id = $2`,
      [c.callId, c.tenantId],
    );
    phoneNumberId = row?.phone_number_id ?? null;
  }
  if (c.deps?.db && phoneNumberId) {
    const target = await chooseTarget(c.deps.db, {
      tenantId: c.tenantId,
      spec: c.spec,
      phoneNumberId,
    });
    if (!target) {
      return {
        ok: false,
        text: 'No person is available right now. Tell the customer honestly and offer to book a callback with a preferred time.',
      };
    }
    return { ok: true, text: 'Transferring call to a person.' };
  }
  if (!c.spec.transfer.to) {
    return {
      ok: false,
      text: 'No person is available right now. Tell the customer honestly and offer to book a callback with a preferred time.',
    };
  }
  return { ok: true, text: 'Transferring call to a person.' };
}
