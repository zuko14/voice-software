# Production Security Runbook

Related docs: `docs/03-SYSTEM-ARCHITECTURE.md` (§6, §9), `docs/06-API-AND-EVENT-CONTRACTS.md` (§2, §3, §5), `docs/runbooks/incidents.md`.

---

## 1. Security controls & verification

Automated verification lives in `test/security/matrix.test.ts` and `test/security/tenancy.test.ts` (`node --test "test/security/*.test.ts"`):

1. **Multi-tenant isolation (4 layers):**
   - API `requireTenant(minRole)` resolves active membership on every request (never cached); non-members get `404` so tenant existence is not leaked.
   - `withTenant(ctx, fn)` sets `role authenticated` and JWT claims so PostgreSQL RLS enforces `tenant_id` on every table.
   - Composite foreign keys `(tenant_id, id)` prevent cross-tenant references in SQL.
   - Runtime caches, storage prefixes (`${tenantId}/...`), and Realtime channels (`tenant:${tenantId}:*`) are scoped by `tenant_id`.
2. **RBAC, MFA, and Support sessions:**
   - Every `/api/v1/owner/*` route requires `platform_admins` membership and Supabase MFA `aal2`; non-platform callers receive `404`.
   - Owner-only cost, margin, rate, plan, and revenue routes return `404` (`hideFromSupport: true`) to `support` staff.
   - Support sessions (`support_sessions`) are explicit, 30-minute time-boxed, read-only (`GET` only; writes return `403`), audit-logged in the client's `audit_log`, and require `aal2`.
3. **Plan feature gating (`06 §2`):**
   - Write routes enforce `tenant_limits.features` (`campaigns`, `inbound`, `ocr`, `whatsapp`, `sms`, `webhooks`, `api_ingest`, `automations`, `custom_actions`, `whatsapp_chat`, `self_improvement`) with `403 forbidden`.
   - Background jobs (`claim_dials`, `resolveInbound`, `message.send`, `webhook.deliver`, `/hooks/leads/:token`, `automations.tick`, `loadBrain`, `chat.reply`, `improve.*`) re-check the feature before spending credits or calling external APIs.
4. **Cost & secret non-disclosure:**
   - Client responses, CSV exports, Realtime events (`LiveEvent`/`MonitorEvent`), and error payloads never expose provider costs, margins, USD rates, or token counts (`cost_paise`, `usd_micros`, `tokens_in`, `tokens_out`, `margin_pct`, etc.).
   - Secrets are encrypted at rest with AES-256-GCM (`ENCRYPTION_KEY`) in `public.secrets` (inaccessible to `authenticated` under RLS) and returned only as 4-character `hint`s (except one-time creation replies for `WebhookCreated.signing_secret` and `LeadSourceCreated.ingest_url`).
   - `pino` logs redact phone keys and mask phone numbers in free text (`maskPhone` / `maskIn`).
5. **Upload & SSRF hardening:**
   - PDFs require `%PDF-` magic bytes and `<= 25 MB` (`src/api/routes/documents.ts`, `src/knowledge/extract.ts`, 30 s parse limit).
   - Register photos require JPEG/PNG/WebP/HEIC magic bytes (`isAllowedPhotoMagic`), reject SVG/executables, and cap `sharp` decoding at `limitInputPixels: 40_000_000` at both `POST /api/v1/lead-batches` (`src/api/routes/batches.ts`) and OCR preparation (`src/leads/image.ts`, `src/leads/ocr-job.ts`).
   - Spreadsheets reject binary/executable/SVG payloads (`MZ`, ELF, Mach-O, gzip, UTF-8/UTF-16 `<svg>`), inspect `.xlsx` ZIP headers (`assertSafeXlsxZip` in `src/leads/csv.ts`), and stream-inflate via bounded `node:zlib.inflateRawSync(..., { maxOutputLength })` (64 MB budget, > 100× ratio > 10 MB blocked even with forged ZIP headers).
   - All outbound URLs (website import, webhooks, custom actions) go through `safeFetch` (`src/lib/http.ts`), blocking loopback, RFC1918, link-local/cloud-metadata (`169.254.169.254`), CGNAT, IPv6 ULA/link-local, `localhost`, DNS rebinding, and redirects to private IPs, while pinning the checked IP.
6. **Signed webhooks, Plivo, and replay protection:**
   - Plivo callbacks (`/plivo/:account/*`) verify `X-Plivo-Signature-V3` + `X-Plivo-Signature-V3-Nonce` in constant time (`safeEqual`) against `PUBLIC_VOICE_URL` before parsing bodies or reading DB state; unknown accounts also return `403`.
   - `/media/:token` tokens carry a 120 s HMAC (`STREAM_SIGNING_KEY`), and are single-use (`calls.stream_id` DB lock for phone calls; bounded `usedWebTokens` set for browser test calls in `src/voice/server.ts`).
   - `Idempotency-Key` enforces `(user_id, route, key)` + `body_hash` (`409 conflict` on body mismatch or concurrent in-flight request).

---

## 2. Key rotation procedures

### 2.1 `ENCRYPTION_KEY` (AES-256-GCM for `public.secrets`)

Never overwrite `ENCRYPTION_KEY` in Render before re-encrypting `public.secrets` — losing the active key makes stored Plivo, WhatsApp, webhook, and custom-action secrets unreadable.

1. Generate a new 32-byte base64 key:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
2. Run a maintenance re-encryption in one transaction using `rotateEncryptionKey(db, oldKeyB64, newKeyB64)` (`src/lib/crypto.ts`) against `DATABASE_DIRECT_URL` while temporarily pausing secret writes:
   ```bash
   node --input-type=module -e "
     import { connect } from './src/db/client.ts';
     import { rotateEncryptionKey } from './src/lib/crypto.ts';
     const db = connect(process.env.DATABASE_DIRECT_URL);
     const n = await rotateEncryptionKey(db, process.env.OLD_ENCRYPTION_KEY, process.env.NEW_ENCRYPTION_KEY);
     console.log('Re-encrypted secrets:', n);
     await db.close();
   "
   ```
   If any row fails decryption, the transaction rolls back atomically with zero partial state.
3. Update `ENCRYPTION_KEY` in the Render `app-shared` env group and redeploy `web`, `voice`, and `worker`.
4. Verify with `GET /api/v1/owner/telephony-accounts` and a test webhook/call.
5. If rotating due to suspected compromise of the old key, also rotate the underlying credentials stored inside `public.secrets` (Plivo `auth_token` via Owner → Numbers, WhatsApp `access_token`/`app_secret`, webhook signing secrets, and custom-action tokens).

### 2.2 `STREAM_SIGNING_KEY` (WebSocket `/media/:token` & WhatsApp verify token)

1. Generate a new high-entropy key (>= 32 bytes random):
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
2. Update `STREAM_SIGNING_KEY` in the Render `app-shared` env group and deploy `web` and `voice` together.
   - Any in-flight `/media/:token` tickets signed with the old key are rejected immediately by the new `voice` instances and expire naturally within their 120 s TTL.
   - Already-connected WebSockets stay active until call completion or graceful drain (270 s).
3. Update the Meta WhatsApp webhook verify token if derived via `whatsappVerifyToken(env)` (`hmacHex(STREAM_SIGNING_KEY, 'whatsapp-webhook-verify')`).

### 2.3 Other keys

See `docs/runbooks/incidents.md` §4 (leaked Plivo auth token) and §9 (`SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, `SARVAM_API_KEY`, `DEEPGRAM_API_KEY`, `ALERT_WEBHOOK_URL`).

---

## 3. Dependency audit (`npm audit --omit=dev`)

Run before every release:

```bash
npm audit --omit=dev
```

### Current audit status

- `npm audit --omit=dev` exits `0` with **0 vulnerabilities** (`0` high, `0` moderate, `0` low).
- `exceljs` (which pulled in `unzipper <=0.12.4` / `GHSA-2756-j7rr-9464`) was removed per `ADR-066` and replaced by a zero-dependency bounded `node:zlib` `.xlsx` reader in `src/leads/csv.ts`.
