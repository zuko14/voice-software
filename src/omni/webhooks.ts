import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { ActionTestResult } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { notifyOwner } from '../lib/alerts.ts';
import { decrypt, hmacHex } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { safeFetch } from '../lib/http.ts';

const MAX_RESPONSE_BYTES = 1024;
const MAX_DELIVERY_ATTEMPTS = 8;
const MAX_CONSECUTIVE_FAILURES = 50;
const REQUEST_TIMEOUT_MS = 10_000;

/** Signs a raw webhook payload body for `X-Signature: t=<unix>,v1=<hex>`. */
export function signBody(secret: string, rawBody: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = hmacHex(secret, `${t}.${rawBody}`);
  return `t=${t},v1=${v1}`;
}

/** Keeps at most 1 KB of valid UTF-8 response text so the admin sees what the CRM answered. */
export function truncate1Kb(buf: Buffer): string {
  if (buf.length <= MAX_RESPONSE_BYTES) return buf.toString('utf8');
  let end = MAX_RESPONSE_BYTES;
  // Back up if byte 1024 fell inside a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  if (end > 0 && end < MAX_RESPONSE_BYTES) {
    const lead = buf[end]!;
    const seqLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (end + seqLen <= MAX_RESPONSE_BYTES) end += seqLen;
  }
  return buf.subarray(0, end).toString('utf8');
}

function truncateText(text: string): string {
  return truncate1Kb(Buffer.from(text, 'utf8'));
}

/** Inserts delivery rows and queues `webhook.deliver` jobs for every matching enabled endpoint. */
export async function emit(
  db: Db,
  tenantId: string,
  event: string,
  data: unknown,
  now: Date = new Date(),
): Promise<void> {
  const endpoints = await db.query<{ id: string }>(
    `select we.id
     from public.webhook_endpoints we
     join public.tenant_limits tl on tl.tenant_id = we.tenant_id
     where we.tenant_id = $1
       and we.enabled = true
       and $2 = any(we.events)
       and 'webhooks' = any(tl.features)`,
    [tenantId, event],
  );
  if (!endpoints.length) return;

  for (const ep of endpoints) {
    const deliveryId = randomUUID();
    const payload = {
      id: deliveryId,
      type: event,
      created_at: now.toISOString(),
      tenant_id: tenantId,
      data: data ?? {},
    };
    await db.query(
      `insert into public.webhook_deliveries (id, tenant_id, endpoint_id, event, payload, status)
       values ($1, $2, $3, $4, $5::jsonb, 'pending')`,
      [deliveryId, tenantId, ep.id, event, JSON.stringify(payload)],
    );
    await enqueue(db, 'webhook.deliver', { delivery_id: deliveryId }, { tenantId, dedupe: deliveryId });
  }
}

type DeliveryRow = {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  payload: unknown;
  status: string;
  url: string;
  enabled: boolean;
  secret_ciphertext: string;
  has_feature: boolean;
};

/** Delivers one queued webhook attempt. Throws on retryable failure so `job_queue` backs off up to 8 tries. */
export async function deliverWebhook(
  deps: Deps,
  deliveryId: string,
  o: { attempt?: number; maxAttempts?: number; fetchFn?: typeof safeFetch } = {},
): Promise<void> {
  const attempt = o.attempt ?? 1;
  const maxAttempts = o.maxAttempts ?? MAX_DELIVERY_ATTEMPTS;
  const fetchFn = o.fetchFn ?? safeFetch;

  const [row] = await deps.db.query<DeliveryRow>(
    `select d.id, d.tenant_id, d.endpoint_id, d.payload, d.status,
            we.url, we.enabled, s.ciphertext as secret_ciphertext,
            ('webhooks' = any(tl.features)) as has_feature
     from public.webhook_deliveries d
     join public.webhook_endpoints we on we.id = d.endpoint_id and we.tenant_id = d.tenant_id
     join public.secrets s on s.id = we.secret_id
     join public.tenant_limits tl on tl.tenant_id = d.tenant_id
     where d.id = $1`,
    [deliveryId],
  );
  if (!row || row.status === 'delivered') return;
  const erased =
    row.payload &&
    typeof row.payload === 'object' &&
    'data' in row.payload &&
    row.payload.data &&
    typeof row.payload.data === 'object' &&
    (row.payload.data as { erased?: unknown }).erased === true;
  if (erased) return;

  if (!row.has_feature) {
    await deps.db.query(
      `update public.webhook_deliveries
       set status = 'failed', response_body = 'Your plan does not include webhooks'
       where id = $1`,
      [deliveryId],
    );
    return;
  }

  if (!row.enabled) {
    await deps.db.query(
      `update public.webhook_deliveries
       set status = 'failed', response_body = 'Webhook endpoint is disabled'
       where id = $1`,
      [deliveryId],
    );
    return;
  }

  const secret = decrypt(row.secret_ciphertext, deps.env.ENCRYPTION_KEY);
  const rawBody = JSON.stringify(row.payload);
  const sig = signBody(secret, rawBody, deps.now());

  let responseCode: number | null = null;
  let responseBody = '';
  let failureReason: string | null = null;

  try {
    const res = await fetchFn(row.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      body: rawBody,
      timeoutMs: REQUEST_TIMEOUT_MS,
      followRedirects: false,
    });
    responseCode = res.status;
    responseBody = truncate1Kb(res.body);
    if (res.status >= 200 && res.status < 300) {
      await deps.db.tx(async (tx) => {
        await tx.query(
          `update public.webhook_deliveries
           set status = 'delivered', attempts = attempts + 1, response_code = $2, response_body = $3
           where id = $1`,
          [deliveryId, responseCode, responseBody],
        );
        await tx.query(
          `update public.webhook_endpoints set consecutive_failures = 0 where id = $1`,
          [row.endpoint_id],
        );
      });
      return;
    }
    if (res.status >= 300 && res.status < 400) {
      if (!responseBody) responseBody = `Redirect (${res.status}) not followed`;
      failureReason = `Webhook endpoint redirected (${res.status})`;
    } else {
      failureReason = `Webhook endpoint returned HTTP ${res.status}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    responseBody = truncateText(msg);
    failureReason = msg;
    const nextStatus = attempt >= maxAttempts ? 'failed' : 'pending';
    await recordFailure(deps, row, deliveryId, nextStatus, null, responseBody);
    throw err;
  }

  const nextStatus = attempt >= maxAttempts ? 'failed' : 'pending';
  await recordFailure(deps, row, deliveryId, nextStatus, responseCode, responseBody);
  throw new Error(failureReason);
}

async function recordFailure(
  deps: Deps,
  row: DeliveryRow,
  deliveryId: string,
  nextStatus: 'pending' | 'failed',
  responseCode: number | null,
  responseBody: string,
): Promise<void> {
  const disabledNow = await deps.db.tx(async (tx) => {
    await tx.query(
      `update public.webhook_deliveries
       set status = $2, attempts = attempts + 1, response_code = $3, response_body = $4
       where id = $1`,
      [deliveryId, nextStatus, responseCode, responseBody],
    );
    const [ep] = await tx.query<{ was_enabled: boolean; is_enabled: boolean }>(
      `with prev as (
         select enabled from public.webhook_endpoints where id = $1 for update
       )
       update public.webhook_endpoints we
       set consecutive_failures = we.consecutive_failures + 1,
           enabled = case when we.consecutive_failures + 1 >= $2 then false else we.enabled end
       from prev
       where we.id = $1
       returning prev.enabled as was_enabled, we.enabled as is_enabled`,
      [row.endpoint_id, MAX_CONSECUTIVE_FAILURES],
    );
    const justDisabled = Boolean(ep?.was_enabled && !ep?.is_enabled);
    if (justDisabled) {
      await tx.query(
        `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
         values ($1, 'system', 'webhook.disabled', $2, $3::jsonb)`,
        [
          row.tenant_id,
          `webhook_endpoint:${row.endpoint_id}`,
          JSON.stringify({ reason: '50 consecutive failures', url: row.url }),
        ],
      );
    }
    return justDisabled;
  });

  if (disabledNow) {
    void notifyOwner(deps, {
      key: `webhook:disabled:${row.endpoint_id}`,
      severity: 'warn',
      text: `Webhook endpoint ${row.endpoint_id} for tenant ${row.tenant_id} was disabled after 50 consecutive failures`,
    });
  }
}

/** Sends a synchronous test event (`webhook.test`) to an endpoint and returns the real response for Settings. */
export async function testWebhookEndpoint(
  deps: Deps,
  tenantId: string,
  endpointId: string,
  fetchFn: typeof safeFetch = safeFetch,
): Promise<z.infer<typeof ActionTestResult>> {
  const [ep] = await deps.db.query<{ id: string; url: string; secret_ciphertext: string }>(
    `select we.id, we.url, s.ciphertext as secret_ciphertext
     from public.webhook_endpoints we
     join public.secrets s on s.id = we.secret_id
     where we.id = $1 and we.tenant_id = $2`,
    [endpointId, tenantId],
  );
  if (!ep) throw new AppError('not_found', 'Not found');

  const secret = decrypt(ep.secret_ciphertext, deps.env.ENCRYPTION_KEY);
  const now = deps.now();
  const payload = {
    id: randomUUID(),
    type: 'webhook.test',
    created_at: now.toISOString(),
    tenant_id: tenantId,
    data: { test: true },
  };
  const rawBody = JSON.stringify(payload);
  const sig = signBody(secret, rawBody, now);
  const t0 = Date.now();

  try {
    const res = await fetchFn(ep.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      body: rawBody,
      timeoutMs: REQUEST_TIMEOUT_MS,
      followRedirects: false,
    });
    const took_ms = Math.max(0, Date.now() - t0);
    const body = truncate1Kb(res.body);
    const seen_by_agent: Record<string, string> = body ? { response: body } : {};
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, took_ms, http_status: res.status, seen_by_agent, error: null };
    }
    const error = res.status >= 300 && res.status < 400
      ? 'Redirects are not allowed'
      : `HTTP ${res.status}`;
    return { ok: false, took_ms, http_status: res.status, seen_by_agent, error };
  } catch (err) {
    return {
      ok: false,
      took_ms: Math.max(0, Date.now() - t0),
      http_status: null,
      seen_by_agent: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
