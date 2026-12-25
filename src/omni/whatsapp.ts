import { createHmac } from 'node:crypto';
import { safeEqual } from '../lib/crypto.ts';
import { gatewayGaveUp, neverSent } from '../lib/http.ts';

/**
 * Meta WhatsApp Cloud API adapter (V-13, verified against live Meta Graph API docs on 2026-12-14).
 * Endpoint: POST https://graph.facebook.com/{GRAPH_API_VERSION}/{phone_number_id}/messages
 * Template messages use `type: "template"` with `template: { name, language: { code }, components: [{ type: "body", parameters }] }`.
 * Async delivery failures (including 131026 "Message Undeliverable" / recipient not on WhatsApp) arrive in webhook `statuses[]`.
 */
export const GRAPH_API_VERSION = 'v22.0';
const DEFAULT_TIMEOUT_MS = 8000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type WhatsAppSendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; notOnWhatsApp: boolean; retryable: boolean; maybeSent: boolean; error: string }; // maybeSent: no clear answer, so a second try could reach the customer twice

export type WhatsAppStatusUpdate = {
  ref: string | null; // our own message id, when we sent one along
  providerMessageId: string;
  phoneNumberId: string | null;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  notOnWhatsApp: boolean;
  error: string | null;
};

export type WhatsAppIncomingMessage = {
  providerMessageId: string;
  phoneNumberId: string | null;
  from: string;
  text: string | null;
};

function toMetaLangCode(lang: string): string {
  return lang.trim().replace(/-/g, '_') || 'en';
}

export function isNotOnWhatsAppCode(code: number | undefined, message: string): boolean {
  if (code === 131026) return true;
  return /not on whatsapp|not a whatsapp|recipient.*not.*whatsapp|undeliverable/i.test(message);
}

async function postWhatsAppMessage(
  phoneNumberId: string,
  accessToken: string,
  body: Record<string, unknown>,
  opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<WhatsAppSendResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      notOnWhatsApp: false,
      retryable: neverSent(err),
      maybeSent: !neverSent(err),
      error: err instanceof Error ? err.message : 'whatsapp_network_error',
    };
  }

  const rawText = await res.text().catch(() => '');
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (res.ok) {
    const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const id = typeof (msgs[0] as { id?: unknown } | undefined)?.id === 'string'
      ? ((msgs[0] as { id: string }).id)
      : '';
    if (!id) {
      return { ok: false, notOnWhatsApp: false, retryable: false, maybeSent: true, error: 'Meta returned no message id' };
    }
    return { ok: true, providerMessageId: id };
  }

  const errObj = (parsed?.error ?? {}) as { code?: number; message?: string };
  const code = typeof errObj.code === 'number' ? errObj.code : undefined;
  const message = typeof errObj.message === 'string' && errObj.message ? errObj.message : `WhatsApp HTTP ${res.status}`;
  const notOnWhatsApp = isNotOnWhatsAppCode(code, message);
  const maybeSent = !parsed?.error && gatewayGaveUp(res.status);
  const retryable = !notOnWhatsApp && !maybeSent && (res.status === 429 || res.status >= 500 || code === 130429 || code === 80007);
  return { ok: false, notOnWhatsApp, retryable, maybeSent, error: message.slice(0, 500) };
}

export async function sendWhatsAppTemplate(
  o: {
    phoneNumberId: string;
    accessToken: string;
    toE164: string;
    templateName: string;
    language: string;
    variables: string[];
    ref?: string;
  },
  opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<WhatsAppSendResult> {
  const body = {
    messaging_product: 'whatsapp',
    to: o.toE164.replace(/^\+/, ''),
    type: 'template',
    ...(o.ref && { biz_opaque_callback_data: o.ref }), // comes back in every status event
    template: {
      name: o.templateName,
      language: { code: toMetaLangCode(o.language) },
      ...(o.variables.length > 0
        ? {
            components: [
              {
                type: 'body',
                parameters: o.variables.map((text) => ({ type: 'text', text })),
              },
            ],
          }
        : {}),
    },
  };
  return postWhatsAppMessage(o.phoneNumberId, o.accessToken, body, opts);
}

/** Sends a free-form WhatsApp text reply (valid only within 24 hours of the customer's last message). */
export async function sendWhatsAppText(
  o: {
    phoneNumberId: string;
    accessToken: string;
    toE164: string;
    text: string;
  },
  opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<WhatsAppSendResult> {
  return postWhatsAppMessage(
    o.phoneNumberId,
    o.accessToken,
    {
      messaging_product: 'whatsapp',
      to: o.toE164.replace(/^\+/, ''),
      type: 'text',
      text: { body: o.text },
    },
    opts,
  );
}

/** Verifies Meta's `X-Hub-Signature-256: sha256=<hex>` header against the exact raw request body. */
export function verifyWhatsAppSignature(rawBody: Buffer | string, sigHeader: string | undefined, appSecret: string): boolean {
  if (!sigHeader || !appSecret) return false;
  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  return safeEqual(sigHeader.trim().toLowerCase(), expected.toLowerCase());
}

/** Extracts message delivery status updates from a Meta WhatsApp webhook payload. */
export function parseWhatsAppStatuses(payload: unknown): WhatsAppStatusUpdate[] {
  if (!payload || typeof payload !== 'object') return [];
  const entries = (payload as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return [];

  const out: WhatsAppStatusUpdate[] = [];
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const val = (change as { value?: unknown })?.value as
        | { metadata?: { phone_number_id?: unknown }; statuses?: unknown[] }
        | undefined;
      if (!val || !Array.isArray(val.statuses)) continue;
      const phoneNumberId = typeof val.metadata?.phone_number_id === 'string' ? val.metadata.phone_number_id : null;
      for (const st of val.statuses) {
        if (!st || typeof st !== 'object') continue;
        const rec = st as { id?: unknown; status?: unknown; errors?: unknown[]; biz_opaque_callback_data?: unknown };
        if (typeof rec.id !== 'string' || typeof rec.status !== 'string') continue;
        if (rec.status !== 'sent' && rec.status !== 'delivered' && rec.status !== 'read' && rec.status !== 'failed') continue;
        const firstErr = Array.isArray(rec.errors) ? (rec.errors[0] as { code?: number; message?: string; title?: string } | undefined) : undefined;
        const errCode = typeof firstErr?.code === 'number' ? firstErr.code : undefined;
        const errMsg = [firstErr?.title, firstErr?.message].filter((x): x is string => typeof x === 'string' && x.length > 0).join(': ');
        out.push({
          ref: typeof rec.biz_opaque_callback_data === 'string' && UUID.test(rec.biz_opaque_callback_data) ? rec.biz_opaque_callback_data : null,
          providerMessageId: rec.id,
          phoneNumberId,
          status: rec.status,
          notOnWhatsApp: rec.status === 'failed' && isNotOnWhatsAppCode(errCode, errMsg),
          error: errMsg ? errMsg.slice(0, 500) : rec.status === 'failed' ? 'Delivery failed' : null,
        });
      }
    }
  }
  return out;
}

/** Extracts incoming customer messages from a Meta WhatsApp webhook payload. Non-text/media messages yield `text: null`. */
export function parseWhatsAppMessages(payload: unknown): WhatsAppIncomingMessage[] {
  if (!payload || typeof payload !== 'object') return [];
  const entries = (payload as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return [];

  const out: WhatsAppIncomingMessage[] = [];
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const val = (change as { value?: unknown })?.value as
        | { metadata?: { phone_number_id?: unknown }; messages?: unknown[] }
        | undefined;
      if (!val || !Array.isArray(val.messages)) continue;
      const phoneNumberId = typeof val.metadata?.phone_number_id === 'string' ? val.metadata.phone_number_id : null;
      for (const m of val.messages) {
        if (!m || typeof m !== 'object') continue;
        const rec = m as {
          id?: unknown;
          from?: unknown;
          type?: unknown;
          text?: { body?: unknown };
          button?: { text?: unknown };
          interactive?: { button_reply?: { title?: unknown }; list_reply?: { title?: unknown } };
        };
        if (typeof rec.id !== 'string' || !rec.id || typeof rec.from !== 'string' || !rec.from) continue;

        let text: string | null = null;
        if (rec.type === 'text' && typeof rec.text?.body === 'string') {
          text = rec.text.body;
        } else if (rec.type === 'button' && typeof rec.button?.text === 'string') {
          text = rec.button.text;
        } else if (rec.type === 'interactive') {
          const replyTitle = rec.interactive?.button_reply?.title ?? rec.interactive?.list_reply?.title;
          if (typeof replyTitle === 'string') text = replyTitle;
        }

        out.push({
          providerMessageId: rec.id,
          phoneNumberId,
          from: rec.from,
          text,
        });
      }
    }
  }
  return out;
}
