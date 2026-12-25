import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import { ChatDetail, ChatPage, ChatPatch, ChatSend } from '../../contracts/api.ts';
import { Id, IsoTime, Ok, PageQuery } from '../../contracts/common.ts';
import { decrypt } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { sendWhatsAppText } from '../../omni/whatsapp.ts';
import { route } from '../route.ts';

const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;
const CursorTuple = z.tuple([IsoTime, Id]);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

type WhatsAppSecret = {
  phone_number_id: string;
  access_token: string;
  app_secret: string;
};

type ChatDbRow = {
  id: string;
  status: 'agent' | 'human' | 'closed';
  last_customer_at: Date;
  created_at: Date;
  lead_id: string;
  lead_name: string;
  lead_phone: string;
  assigned_to: string | null;
  last_text: string | null;
  last_at: Date;
  cursor_at?: string;
};

function toChatRow(r: ChatDbRow) {
  return {
    id: r.id,
    lead: { id: r.lead_id, name: r.lead_name ?? '', phone_e164: r.lead_phone },
    status: r.status,
    last_text: r.last_text ?? '',
    last_at: r.last_at.toISOString(),
    can_reply_until: new Date(r.last_customer_at.getTime() + TWENTY_FOUR_HOURS_MS).toISOString(),
  };
}

export function chatRoutes(app: FastifyInstance, o: { fetchFn?: typeof fetch } = {}): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/chats',
    auth: 'telecaller',
    query: PageQuery,
    reply: ChatPage,
    handler: async (c) => {
      const q = c.query;
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const onlyAssignedTo = c.role === 'telecaller' ? c.userId : null;

      const rows = await c.db.query<ChatDbRow>(
        `with chat_list as (
           select ch.id, ch.status, ch.last_customer_at, ch.created_at,
                  l.id as lead_id, l.name as lead_name, l.phone_e164 as lead_phone, l.assigned_to,
                  coalesce(lm.text, '') as last_text,
                  coalesce(lm.created_at, ch.created_at) as last_at
           from public.chats ch
           join public.leads l on l.tenant_id = ch.tenant_id and l.id = ch.lead_id and l.deleted_at is null
           left join lateral (
             select cm.text, cm.created_at
             from public.chat_messages cm
             where cm.tenant_id = ch.tenant_id and cm.chat_id = ch.id
             order by cm.id desc
             limit 1
           ) lm on true
           where ch.tenant_id = $1
             and ($2::uuid is null or l.assigned_to = $2)
         )
         select *,
                to_char(last_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
         from chat_list
         where ($3::timestamptz is null or (last_at, id) < ($3::timestamptz, $4::uuid))
         order by last_at desc, id desc
         limit $5`,
        [c.tenantId, onlyAssignedTo, cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1],
      );

      const more = rows.length > q.limit;
      const slice = rows.slice(0, q.limit);
      const last = slice.at(-1);

      return {
        items: slice.map(toChatRow),
        next_cursor: more && last ? encodeCursor([last.cursor_at ?? last.last_at.toISOString(), last.id]) : null,
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/chats/:id',
    auth: 'telecaller',
    params: z.object({ id: Id }),
    reply: ChatDetail,
    handler: async (c) => {
      const [row] = await c.db.query<ChatDbRow>(
        `select ch.id, ch.status, ch.last_customer_at, ch.created_at,
                l.id as lead_id, l.name as lead_name, l.phone_e164 as lead_phone, l.assigned_to,
                coalesce(lm.text, '') as last_text,
                coalesce(lm.created_at, ch.created_at) as last_at
         from public.chats ch
         join public.leads l on l.tenant_id = ch.tenant_id and l.id = ch.lead_id and l.deleted_at is null
         left join lateral (
           select cm.text, cm.created_at
           from public.chat_messages cm
           where cm.tenant_id = ch.tenant_id and cm.chat_id = ch.id
           order by cm.id desc
           limit 1
         ) lm on true
         where ch.tenant_id = $1 and ch.id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      if (c.role === 'telecaller' && row.assigned_to !== c.userId) {
        throw new AppError('forbidden', 'You can only open chats for leads assigned to you');
      }

      const msgs = await c.db.query<{ id: number; role: 'agent' | 'customer' | 'person'; text: string; created_at: Date }>(
        `select id, role, text, created_at
         from public.chat_messages
         where tenant_id = $1 and chat_id = $2
         order by id asc`,
        [c.tenantId, c.params.id],
      );

      return {
        chat: toChatRow(row),
        messages: msgs.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          at: m.created_at.toISOString(),
        })),
      };
    },
  });

  // chats and chat_messages are read-only to `authenticated` under RLS (04 §1), so mutations run on c.deps.db after role + ownership checks.
  route(app, {
    method: 'PATCH',
    url: '/api/v1/chats/:id',
    auth: 'telecaller',
    feature: 'whatsapp_chat',
    slow: true,
    params: z.object({ id: Id }),
    body: ChatPatch,
    reply: Ok,
    handler: async (c) => {
      const [row] = await c.deps.db.query<{ id: string; status: string; assigned_to: string | null }>(
        `select ch.id, ch.status, l.assigned_to
         from public.chats ch
         join public.leads l on l.tenant_id = ch.tenant_id and l.id = ch.lead_id and l.deleted_at is null
         where ch.tenant_id = $1 and ch.id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      if (c.role === 'telecaller' && row.assigned_to !== c.userId) {
        throw new AppError('forbidden', 'You can only update chats for leads assigned to you');
      }

      try {
        await c.deps.db.query(
          `update public.chats set status = $3 where id = $1 and tenant_id = $2`,
          [c.params.id, c.tenantId, c.body.status],
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError('conflict', 'Another open conversation already exists for this lead');
        }
        throw err;
      }
      await c.audit('chat.status', `chats:${c.params.id}`, { old: row.status, new: c.body.status });
      c.deps.realtime.broadcast(`tenant:${c.tenantId}:live`, 'chat.updated', {
        type: 'chat.updated',
        chat_id: c.params.id,
      });

      return { ok: true as const };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/chats/:id/messages',
    auth: 'telecaller',
    feature: 'whatsapp_chat',
    idempotent: true,
    slow: true,
    params: z.object({ id: Id }),
    body: ChatSend,
    reply: Ok,
    handler: async (c) => {
      const [row] = await c.deps.db.query<{
        id: string;
        status: 'agent' | 'human' | 'closed';
        last_customer_at: Date;
        phone_e164: string;
        assigned_to: string | null;
      }>(
        `select ch.id, ch.status, ch.last_customer_at, l.phone_e164, l.assigned_to
         from public.chats ch
         join public.leads l on l.tenant_id = ch.tenant_id and l.id = ch.lead_id and l.deleted_at is null
         where ch.tenant_id = $1 and ch.id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      if (c.role === 'telecaller' && row.assigned_to !== c.userId) {
        throw new AppError('forbidden', 'You can only reply to chats for leads assigned to you');
      }
      if (row.status === 'closed') {
        throw new AppError('conflict', 'This conversation is closed');
      }

      const now = c.deps.now();
      if (now.getTime() - row.last_customer_at.getTime() > TWENTY_FOUR_HOURS_MS) {
        throw new AppError('validation_failed', 'The 24-hour reply window has closed. Send an approved template instead.');
      }

      const [secRow] = await c.deps.db.query<{ ciphertext: string }>(
        `select ciphertext from public.secrets where tenant_id = $1 and kind = 'whatsapp_cloud' order by created_at desc limit 1`,
        [c.tenantId],
      );
      if (!secRow) {
        throw new AppError('validation_failed', 'WhatsApp integration is not configured');
      }
      const waCreds = JSON.parse(decrypt(secRow.ciphertext, c.deps.env.ENCRYPTION_KEY)) as WhatsAppSecret;

      const res = await sendWhatsAppText(
        {
          phoneNumberId: waCreds.phone_number_id,
          accessToken: waCreds.access_token,
          toE164: row.phone_e164,
          text: c.body.text,
        },
        { fetchFn: o.fetchFn },
      );
      if (!res.ok) {
        throw new AppError('provider_error', res.maybeSent ? 'WhatsApp did not answer in time, so your message may have arrived. Check with the customer before you send it again.' : res.error);
      }

      await c.deps.db.tx(async (tx) => {
        await tx.query(
          `insert into public.chat_messages (tenant_id, chat_id, role, text, provider_message_id, sent_by, created_at)
           values ($1, $2, 'person', $3, $4, $5, $6)`,
          [c.tenantId, c.params.id, c.body.text, res.providerMessageId, c.userId, c.deps.now()],
        );
        if (row.status === 'agent') {
          await tx.query(
            `update public.chats set status = 'human' where id = $1 and tenant_id = $2`,
            [c.params.id, c.tenantId],
          );
        }
      });

      await c.audit('chat.send', `chats:${c.params.id}`, { length: c.body.text.length });
      c.deps.realtime.broadcast(`tenant:${c.tenantId}:live`, 'chat.updated', {
        type: 'chat.updated',
        chat_id: c.params.id,
      });

      return { ok: true as const };
    },
  });
}
