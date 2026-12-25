import { z } from 'zod';
import { ISO } from '../api/routes/owner-tenants.ts';
import { encodeCursor } from '../billing/credits.ts';
import type { DncPage, DndImport } from '../contracts/api.ts';
import { Id, IsoTime, type PageQuery } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { normalizePhone } from '../lib/phone.ts';

export type DncReason = 'caller_request' | 'complaint' | 'admin' | 'import' | 'regulator';

const OPEN_STATES = ['pending', 'dialing', 'retry_wait', 'callback_wait'];
const CursorTuple = z.tuple([IsoTime, Id]);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through to validation error
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

function requirePhone(raw: string): string {
  const e164 = normalizePhone(raw);
  if (!e164) throw new AppError('validation_failed', 'Enter a valid Indian phone number');
  return e164;
}

/** Adds one number to dnc_registry and blocks every open campaign_leads row for it. Repeatable and tenant-safe. */
export async function blockPhone(
  db: Db,
  o: { tenantId: string | null; phone: string; reason: DncReason; callId?: string },
): Promise<void> {
  const phone = requirePhone(o.phone);
  await db.tx(async (tx) => {
    await tx.query(
      `insert into public.dnc_registry (tenant_id, phone_e164, reason, source_call_id)
       values ($1, $2, $3, $4)
       on conflict (tenant_id, phone_e164) do nothing`,
      [o.tenantId, phone, o.reason, o.callId ?? null],
    );
    if (o.tenantId !== null) {
      await tx.query(
        `update public.campaign_leads cl
         set state = 'blocked', block_reason = 'dnc'
         from public.leads l
         where cl.lead_id = l.id
           and cl.tenant_id = $1
           and l.tenant_id = $1
           and l.phone_e164 = $2
           and cl.state = any($3::text[])`,
        [o.tenantId, phone, OPEN_STATES],
      );
    } else {
      await tx.query(
        `update public.campaign_leads cl
         set state = 'blocked', block_reason = 'dnc'
         from public.leads l
         where cl.lead_id = l.id
           and l.phone_e164 = $1
           and cl.state = any($2::text[])`,
        [phone, OPEN_STATES],
      );
    }
  });
}

/** Bulk-adds up to 5,000 numbers to dnc_registry and blocks every open campaign_leads row in one transaction. */
export async function blockPhones(
  db: Db,
  o: { tenantId: string; phones: string[]; reason: Exclude<DncReason, 'regulator'> },
): Promise<{ added: number; total: number }> {
  const unique = new Set<string>();
  const invalid: string[] = [];
  for (const raw of o.phones) {
    const e164 = normalizePhone(raw);
    if (e164) unique.add(e164);
    else invalid.push(raw);
  }
  if (invalid.length > 0) {
    throw new AppError('validation_failed', 'Some phone numbers are not valid', { count: invalid.length });
  }
  const list = [...unique];
  if (list.length === 0) return { added: 0, total: 0 };

  const added = await db.tx(async (tx) => {
    const inserted = await tx.query<{ phone_e164: string }>(
      `insert into public.dnc_registry (tenant_id, phone_e164, reason)
       select $1, p, $3
       from unnest($2::text[]) as p
       on conflict (tenant_id, phone_e164) do nothing
       returning phone_e164`,
      [o.tenantId, list, o.reason],
    );
    await tx.query(
      `update public.campaign_leads cl
       set state = 'blocked', block_reason = 'dnc'
       from public.leads l
       where cl.lead_id = l.id
         and cl.tenant_id = $1
         and l.tenant_id = $1
         and l.phone_e164 = any($2::text[])
         and cl.state = any($3::text[])`,
      [o.tenantId, list, OPEN_STATES],
    );
    return inserted.length;
  });
  return { added, total: list.length };
}

/** Keyset-paginated DNC entries for one tenant. */
export async function listDnc(
  db: Db,
  tenantId: string,
  q: z.infer<typeof PageQuery>,
): Promise<z.infer<typeof DncPage>> {
  const cursor = q.cursor ? decodeCursor(q.cursor) : null;
  const rows = await db.query<{ id: string; phone_e164: string; reason: string; created_at: Date; cursor_at: string }>(
    `select id, phone_e164, reason, created_at, ${ISO('created_at')} as cursor_at
     from public.dnc_registry
     where tenant_id = $1
       and ($2::timestamptz is null or (created_at, id) < ($2::timestamptz, $3::uuid))
     order by created_at desc, id desc
     limit $4`,
    [tenantId, cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1],
  );
  const more = rows.length > q.limit;
  const slice = rows.slice(0, q.limit);
  const last = slice.at(-1);
  return {
    items: slice.map((r) => ({
      phone_e164: r.phone_e164,
      reason: r.reason,
      created_at: r.created_at.toISOString(),
    })),
    next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
  };
}

/** Bulk-updates leads.dnd_status and dnd_checked_at; unknown or invalid numbers are ignored and counted. */
export async function importDnd(
  db: Db,
  tenantId: string,
  body: z.infer<typeof DndImport>,
): Promise<{ updated: number; ignored: number }> {
  const phones: string[] = [];
  const statuses: string[] = [];
  for (const row of body.rows) {
    const e164 = normalizePhone(row.phone);
    if (!e164) continue;
    phones.push(e164);
    statuses.push(row.blocked ? 'blocked' : 'clear');
  }
  if (phones.length === 0) {
    return { updated: 0, ignored: body.rows.length };
  }
  const [res] = await db.query<{ updated: number }>(
    `with input as (
       select distinct on (p) p as phone_e164, s as dnd_status
       from unnest($2::text[], $3::text[]) with ordinality as t(p, s, ord)
       order by p, ord desc
     ),
     upd as (
       update public.leads l
       set dnd_status = i.dnd_status,
           dnd_checked_at = $4::timestamptz
       from input i
       where l.tenant_id = $1
         and l.deleted_at is null
         and l.phone_e164 = i.phone_e164
       returning l.id
     )
     select count(*)::int as updated from upd`,
    [tenantId, phones, statuses, body.checked_at],
  );
  const updated = res?.updated ?? 0;
  return { updated, ignored: body.rows.length - updated };
}
