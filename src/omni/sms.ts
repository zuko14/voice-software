/**
 * Plivo SMS API v1 adapter (V-13, verified against live Plivo Messaging API docs on 2026-12-14).
 * Endpoint: POST https://api.plivo.com/v1/Account/{auth_id}/Message/
 * Standard v1 JSON payload: { src, dst, text }.
 * Note (V-13): Plivo's public v1 API marks `dlt_entity_id`, `dlt_template_id`, and `dlt_template_category`
 * deprecated for international/ILDO India routing, while domestic Indian gateways still accept optional
 * `dlt_entity_id` / `dlt_template_id`; include them when configured on the integration/template.
 */
import { gatewayGaveUp, neverSent } from '../lib/http.ts';

const PLIVO_BASE = 'https://api.plivo.com/v1/Account';
const DEFAULT_TIMEOUT_MS = 8000;

export type SmsSendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; retryable: boolean; maybeSent: boolean; error: string }; // maybeSent: no clear answer, so a second try could reach the customer twice

export async function sendPlivoSms(
  o: {
    authId: string;
    authToken: string;
    src: string;
    dstE164: string;
    text: string;
    dltEntityId?: string | null;
    dltTemplateId?: string | null;
  },
  opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<SmsSendResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${PLIVO_BASE}/${encodeURIComponent(o.authId)}/Message/`;
  const auth = Buffer.from(`${o.authId}:${o.authToken}`).toString('base64');

  const body: Record<string, string> = {
    src: o.src,
    dst: o.dstE164,
    text: o.text,
  };
  if (o.dltEntityId) body.dlt_entity_id = o.dltEntityId;
  if (o.dltTemplateId) body.dlt_template_id = o.dltTemplateId;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      retryable: neverSent(err),
      maybeSent: !neverSent(err),
      error: err instanceof Error ? err.message : 'plivo_sms_network_error',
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
    const uuids = Array.isArray(parsed?.message_uuid) ? parsed.message_uuid : [];
    const id = typeof uuids[0] === 'string' ? uuids[0] : '';
    if (!id) {
      return { ok: false, retryable: false, maybeSent: true, error: 'Plivo SMS returned no message_uuid' };
    }
    return { ok: true, providerMessageId: id };
  }

  const errMsg = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `Plivo SMS HTTP ${res.status}`;
  return {
    ok: false,
    retryable: !gatewayGaveUp(res.status) && (res.status === 429 || res.status >= 500),
    maybeSent: gatewayGaveUp(res.status),
    error: errMsg.slice(0, 500),
  };
}
