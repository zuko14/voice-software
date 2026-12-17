# Outbound Webhooks Guide

We send signed `POST` JSON requests to your HTTPS webhook endpoints when events happen in your workspace.

## Events

You can subscribe an endpoint to one or more of:

- `call.completed`
- `booking.created`
- `lead.updated`
- `campaign.completed`
- `call.transferred`
- `task.created`

## Request Format

Every delivery sends a JSON body matching `WebhookEnvelope`:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "type": "call.completed",
  "created_at": "2026-12-15T07:00:00.000Z",
  "tenant_id": "11111111-1111-4111-8111-111111111111",
  "data": {}
}
```

Headers:

- `Content-Type: application/json`
- `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`

The signature is computed over `${t}.${rawBody}` using your endpoint's `signing_secret` (shown once when the endpoint is created).

## Delivery, Retries & Replay Protection

- **Timeouts & Status:** Each attempt times out after 10 seconds. Any `2xx` status code counts as delivered; `3xx` redirects are not followed and count as failures.
- **Retries:** Failed deliveries are retried up to **8 attempts** over about **20 minutes** (`10s`, `20s`, `40s`, ... backoff). The `id` field in the JSON body stays the same across all attempts and manual resends.
- **Auto-disable:** **50 consecutive failures** automatically switch the endpoint off. Fix your endpoint and re-enable it in Settings to reset the counter.
- **Replay Protection:** Always reject requests whose `t` timestamp is more than **5 minutes (300 seconds)** old, and deduplicate processed events using `payload.id`.

## Verifying Signatures

Verify against the **raw request body string** before parsing JSON.

### Node.js

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyWebhookSignature(rawBody, signatureHeader, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const parts = Object.fromEntries(signatureHeader.split(',').map((p) => p.split('=')));
  if (!parts.t || !/^\d+$/.test(parts.t) || !parts.v1) return false;
  const t = Number(parts.t);
  if (Math.abs(nowSec - t) > 300) return false;

  const expected = createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
```

### Python

```python
import hashlib
import hmac
import time
from typing import Optional


def verify_webhook_signature(
    raw_body: str,
    signature_header: Optional[str],
    secret: str,
    now_sec: Optional[int] = None,
) -> bool:
    if not signature_header:
        return False
    parts = dict(item.split("=", 1) for item in signature_header.split(",") if "=" in item)
    t_str = parts.get("t")
    v1 = parts.get("v1")
    if not t_str or not v1 or not t_str.isdigit():
        return False
    t = int(t_str)
    current = int(time.time()) if now_sec is None else now_sec
    if abs(current - t) > 300:
        return False

    expected = hmac.new(secret.encode("utf-8"), f"{t}.{raw_body}".encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, v1.lower())
```
