import type { FastifyInstance } from 'fastify';
import { giveBack } from '../../billing/credits.ts';
import { decrypt, hmacHex, safeEqual } from '../../lib/crypto.ts';
import type { Env } from '../../lib/env.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { fallbackToSms, UNCONFIRMED } from '../../omni/messages.ts';
import { onWhatsAppMessage } from '../../omni/chat.ts';
import { parseWhatsAppMessages, parseWhatsAppStatuses, verifyWhatsAppSignature } from '../../omni/whatsapp.ts';

type ParsedEnvelope = { raw: Buffer; parsed: unknown };
type WhatsAppSecret = { phone_number_id: string; access_token: string; app_secret: string };

const STATUS_RANK: Record<'queued' | 'sent' | 'delivered' | 'read', number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

/** Derives a non-secret verify token for Meta Webhook setup from `STREAM_SIGNING_KEY`. */
export function whatsappVerifyToken(env: Env): string {
  return hmacHex(env.STREAM_SIGNING_KEY, 'whatsapp-webhook-verify');
}

function firstPhoneNumberId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const entries = (payload as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return null;
  for (const e of entries) {
    const changes = (e as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const c of changes) {
      const pn = (c as { value?: { metadata?: { phone_number_id?: unknown } } })?.value?.metadata?.phone_number_id;
      if (typeof pn === 'string' && pn) return pn;
    }
  }
  return null;
}

export function whatsappHookRoutes(
  app: FastifyInstance,
  o: { verifyToken?: string; msgFetch?: typeof fetch } = {},
): void {
  void app.register(async (hooks) => {
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      try {
        const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        done(null, { raw, parsed } satisfies ParsedEnvelope);
      } catch {
        done(new AppError('validation_failed', 'The request body could not be read'));
      }
    });

    hooks.get('/hooks/whatsapp', async (req, reply) => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const mode = typeof q['hub.mode'] === 'string' ? q['hub.mode'] : '';
      const verifyToken = typeof q['hub.verify_token'] === 'string' ? q['hub.verify_token'] : '';
      const challenge = typeof q['hub.challenge'] === 'string' ? q['hub.challenge'] : '';
      const expected = o.verifyToken ?? whatsappVerifyToken(hooks.api.deps.env);

      if (mode !== 'subscribe' || !challenge || !safeEqual(verifyToken, expected)) {
        throw new AppError('forbidden', 'Invalid verification request');
      }
      return reply.type('text/plain; charset=utf-8').send(challenge);
    });

    hooks.post('/hooks/whatsapp', async (req) => {
      const { deps } = hooks.api;
      const envelope =
        req.body && typeof req.body === 'object' && 'raw' in req.body && 'parsed' in req.body
          ? (req.body as ParsedEnvelope)
          : { raw: Buffer.from(JSON.stringify(req.body ?? {})), parsed: req.body ?? {} };

      const sigHeader = typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : '';
      if (!sigHeader) throw new AppError('signature_invalid', 'Invalid signature');

      const statuses = parseWhatsAppStatuses(envelope.parsed);
      const incoming = parseWhatsAppMessages(envelope.parsed);
      const secretCache = new Map<string, WhatsAppSecret>();
      let allWaSecrets: Array<{ tenant_id: string; secret: WhatsAppSecret }> | null = null;

      async function findTenantByPhoneNumberId(phoneNumberId: string): Promise<string | null> {
        if (!allWaSecrets) {
          const rows = await deps.db.query<{ tenant_id: string; ciphertext: string }>(
            `select tenant_id, ciphertext from public.secrets where kind = 'whatsapp_cloud'`,
          );
          allWaSecrets = rows.flatMap((r) => {
            try {
              return [{ tenant_id: r.tenant_id, secret: JSON.parse(decrypt(r.ciphertext, deps.env.ENCRYPTION_KEY)) as WhatsAppSecret }];
            } catch (err) { // one client's broken secret must not stop the messages of all the others
              log.error({ tenantId: r.tenant_id, err: String(err) }, 'whatsapp_secret_unreadable');
              return [];
            }
          });
        }
        // Any client can type any phone_number_id: the one whose app secret signed this request is the owner.
        const claims = allWaSecrets.filter((x) => x.secret.phone_number_id === phoneNumberId);
        const match = claims.find((x) => verifyWhatsAppSignature(envelope.raw, sigHeader, x.secret.app_secret)) ?? claims[0];
        if (match) secretCache.set(match.tenant_id, match.secret);
        return match?.tenant_id ?? null;
      }

      async function verifyTenantSig(tenantId: string): Promise<void> {
        let sec = secretCache.get(tenantId);
        if (!sec) {
          const [row] = await deps.db.query<{ ciphertext: string }>(
            `select ciphertext from public.secrets where tenant_id = $1 and kind = 'whatsapp_cloud' order by created_at desc limit 1`,
            [tenantId],
          );
          if (!row) throw new AppError('signature_invalid', 'Invalid signature');
          sec = JSON.parse(decrypt(row.ciphertext, deps.env.ENCRYPTION_KEY)) as WhatsAppSecret;
          secretCache.set(tenantId, sec);
        }
        if (!verifyWhatsAppSignature(envelope.raw, sigHeader, sec.app_secret)) {
          throw new AppError('signature_invalid', 'Invalid signature');
        }
      }

      if (statuses.length > 0) {
        for (const st of statuses) {
          const [msg] = await deps.db.query<{
            id: string;
            tenant_id: string;
            template_id: string | null;
            call_id: string | null;
            lead_id: string | null;
            to_e164: string;
            variables: string[];
            status: 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
          }>(
            `select id, tenant_id, template_id, call_id, lead_id, to_e164, variables, status
             from public.messages
             where provider_message_id = $1 or (id = $2::uuid and provider_message_id is null and channel = 'whatsapp')
             order by (provider_message_id is not null) desc limit 1`,
            [st.providerMessageId, st.ref],
          );
          if (!msg) continue;

          await verifyTenantSig(msg.tenant_id);

          if (st.status === 'failed') {
            const failed = await deps.db.query( // Meta sends the same event more than once, also at the same moment
              `update public.messages set status = 'failed', error = $2 where id = $1 and status not in ('failed', 'read') returning id`,
              [msg.id, st.error ?? 'Delivery failed'],
            );
            if (failed.length > 0) {
              await giveBack(deps.db, { tenantId: msg.tenant_id, kind: 'whatsapp', ref: msg.id });
              if (st.notOnWhatsApp) {
                await fallbackToSms(
                  deps,
                  {
                    id: msg.id,
                    tenant_id: msg.tenant_id,
                    template_id: msg.template_id,
                    call_id: msg.call_id,
                    lead_id: msg.lead_id,
                    to_e164: msg.to_e164,
                    variables: Array.isArray(msg.variables) ? msg.variables.map(String) : [],
                  },
                  { fetchFn: o.msgFetch },
                );
              }
            }
            continue;
          }

          // The answer to our request got lost, but the message did go out: the receipt says so.
          await deps.db.query(
            `update public.messages set provider_message_id = $2, status = $3, error = null
             where id = $1 and provider_message_id is null and (status = 'queued' or (status = 'failed' and error = $4))`,
            [msg.id, st.providerMessageId, st.status, UNCONFIRMED],
          );
          if (msg.status === 'failed') continue;
          const curRank = STATUS_RANK[msg.status];
          const nextRank = STATUS_RANK[st.status];
          if (nextRank > curRank) {
            await deps.db.query(`update public.messages set status = $2 where id = $1 and status = $3`, [msg.id, st.status, msg.status]);
          }
        }
      }

      if (incoming.length > 0) {
        const verifiedTenants = new Set<string>();
        for (const msg of incoming) {
          if (!msg.phoneNumberId) continue;
          const tenantId = await findTenantByPhoneNumberId(msg.phoneNumberId);
          if (!tenantId) continue;
          if (!verifiedTenants.has(tenantId)) {
            await verifyTenantSig(tenantId);
            verifiedTenants.add(tenantId);
          }
          await onWhatsAppMessage(deps, {
            tenantId,
            from: msg.from,
            text: msg.text,
            providerMessageId: msg.providerMessageId,
            at: deps.now(),
          });
        }
        return { ok: true as const };
      }

      // If payload had no recognized status or incoming message matching a stored record, still verify by phone_number_id when present.
      if (statuses.length === 0) {
        const pnId = firstPhoneNumberId(envelope.parsed);
        if (pnId) {
          const tenantId = await findTenantByPhoneNumberId(pnId);
          if (tenantId) {
            await verifyTenantSig(tenantId);
          }
        }
      }

      return { ok: true as const };
    });
  });
}
