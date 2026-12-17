# Production Incident Runbooks

Related docs: `docs/03-SYSTEM-ARCHITECTURE.md` §8 (Failure modes) and `docs/runbooks/alerts.md`.

---

## 1. Plivo down

- **Symptoms:** `error_callback` share > 3%, `PlaceCall` returning 5xx/timeouts (`ProviderBusy`), Plivo status page degraded.
- **Immediate action:**
  1. Confirm `dispatcher.ts` automatically pauses affected `telephony_accounts` (`paused_until` 60 s) without counting lead attempts.
  2. Check Plivo status and recent `calls` errors (`select status, error, count(*) from public.calls where created_at > now() - interval '30 minutes' group by 1, 2;`).
  3. If Plivo is fully unreachable, pause active outbound campaigns temporarily so retries do not pile up; leave inbound routing untouched until Plivo recovers.
- **Recovery:** Re-enable paused campaigns once Plivo API returns 2xx and one test call connects with audio.

## 2. Plivo suspended a number or the account

- **Symptoms:** Hang-up codes `2070` / `4590` (audio left India / region restriction), spam/refusal codes pausing a number (`number.paused` in `audit_log`), or Plivo account suspension notice.
- **Immediate action:**
  1. Inspect `audit_log` (`action = 'number.paused'`) and `phone_numbers.health` to identify the suspended number and cause code.
  2. If `2070` or `4590` occurred: verify `PUBLIC_VOICE_URL` runs in the approved India/Singapore region (`V-21`) and do not clear `paused_until` until confirmed with Plivo support.
  3. If a single `140` / `1600` number was flagged for spam/missing A2P declaration: keep it `paused`, assign a healthy pool number to the client in Owner → Numbers (respecting `140` for promotional, `1600` for service), and contact Plivo with DLT PE ID + A2P declaration proof.
- **Recovery:** Re-test the number with an internal test call before setting `status = 'active'`.

## 3. Our Plivo balance empty

- **Symptoms:** Alert `provider:no_money:plivo` (hang-up code `1010`), `telephony_accounts.paused_until` pushed forward 1 hour.
- **Immediate action:**
  1. Top up the Plivo account immediately in the Plivo console.
  2. Verify available balance covers at least 7 days of projected call volume.
- **Recovery:** Clear the pause so dialing resumes immediately:
  `update public.telephony_accounts set paused_until = null where paused_until > now();`

## 4. A Plivo auth token leaked

- **Symptoms:** Suspected or confirmed exposure of a Plivo `auth_token` or unauthorized calls on `telephony_accounts`.
- **Immediate action:**
  1. Rotate the Auth Token immediately inside the Plivo console (revoking the old token).
  2. Update the account in **Owner → Numbers → Plivo accounts** (or `PATCH /api/v1/owner/telephony-accounts/:id` with the new `auth_token`), which encrypts it with `ENCRYPTION_KEY` into a new `secrets` row and preserves `account_id` and `application_urls`.
  3. Audit recent Plivo CDRs against `public.calls` (`provider_call_uuid`) for any calls not initiated by our platform; report unauthorized usage to Plivo support.

## 5. Sarvam down

- **Symptoms:** Circuit breaker opens for `sarvam` (`breaker_open` in `voice` logs), STT/TTS errors on non-English languages.
- **Immediate action:**
  1. Verify automatic failover: `en-IN` traffic continues on Deepgram Flux / Aura-2; regional languages (`te-IN`, `hi-IN`, `ta-IN`, etc.) play cached openings / callback promises and pause outbound campaigns (`pause_reason = 'provider'`) rather than playing dead air.
  2. Check Sarvam status / API dashboard and confirm HTTP status codes (429/5xx vs 402).
- **Recovery:** Once Sarvam recovers, resume campaigns paused with `pause_reason = 'provider'` and verify latency p95 returns below 2,000 ms.

## 6. OpenRouter down

- **Symptoms:** `openrouter` breaker opens, `hedged` turns spike, fallback `LLM_TURN_MODELS` failing, calls playing `error` line (`error_callback`).
- **Immediate action:**
  1. Check `voice` and `worker` logs for `openrouter 5xx`, `429`, or `402`.
  2. Verify fallback models in `LLM_TURN_MODELS` (in `src/lib/env.ts`) are healthy on OpenRouter status page; if one upstream provider inside OpenRouter is down, temporarily reorder `LLM_TURN_MODELS` in Render env and redeploy `voice` + `worker`.
  3. Pause high-volume outbound campaigns if `error_callback` share exceeds 3% until OpenRouter recovers.

## 7. Wrong fact spoken on many calls

- **Symptoms:** Client reports wrong price, address, or promise spoken; or `guardrail:locked_fact` / quality audit flags bad `knowledge_chunks`.
- **Immediate action:**
  1. **Find the bad chunk(s)** in `knowledge_chunks` and immediately unapprove/disable or fix them (which bumps `agents.knowledge_revision` so all new calls pick up the fix without waiting for a republish).
  2. **Find every affected call through `call_turns.chunk_ids`:**
     ```sql
     select c.tenant_id,
            c.id as call_id,
            c.lead_id,
            c.customer_phone,
            c.created_at as call_at,
            ct.seq as turn_seq,
            ct.started_ms,
            ct.text as agent_said,
            ct.chunk_ids
       from public.call_turns ct
       join public.calls c on c.id = ct.call_id
      where ct.role = 'agent'
        and ct.chunk_ids @> array['<BAD_CHUNK_UUID>'::uuid]
        and c.created_at >= '<INCIDENT_START_ISO>'::timestamptz
      order by c.created_at desc, ct.seq;
     ```
  3. Group affected leads (`distinct lead_id`) and export for the client's admin / telecaller follow-up (`tasks` or manual callback / WhatsApp correction).
  4. Review why the wrong fact was approved (`audit_log` on `knowledge_chunks`) and add a golden test call (`/app/improve`) to prevent regression.

## 8. A TRAI complaint

- **Symptoms:** Regulatory notice, DND complaint, or carrier inquiry regarding an outbound call to a specific number or from a `140` / `1600` caller ID.
- **Immediate action:**
  1. **Add the complainant to `dnc_registry` immediately** (if not already present) so no future call can pass `app.dial_block_reason`.
  2. **Export the complete compliance evidence bundle** (run via `psql` / owner script; never share internal cost/margin fields):
     - **Call & transcript:** `calls` row (`id`, `direction`, `customer_phone`, `phone_number_id`, `status`, `outcome`, `answered_at`, `ended_at`, `duration_sec`), `call_turns`, and signed WAV recording from `recordings` bucket.
     - **Lead consent & origin:** `leads` row (`consent_basis`, `consent_at`, `source`, `batch_id`, `dnd_status`, `dnd_checked_at`) and `lead_batches` / `lead_sources` origin proof.
     - **DND & DNC check state:** `dnc_registry` entry (if any) and `compliance_rules` snapshot (`earliest`, `latest`, `allowed_series`, `inquiry_valid_days`, `dnd_valid_days`, `source_note`).
     - **Caller ID & DLT registration:** `phone_numbers` (`e164`, `series`, `purpose`, `a2p_declared_at`, `carrier_dnd_scrub`), `tenants.dlt_entity_id`, and `campaigns` (`purpose`, `window_start`, `window_end`).
     - **Audit trail:** `audit_log` entries touching that `lead_id`, `campaign_id`, or `phone_number_id`.
  3. Verify `app.dial_block_reason` logs/inputs for the call timestamp; if a bug allowed a blocked call, halt outbound dialing for the affected purpose/series immediately.

## 9. Leaked key

Covers `ENCRYPTION_KEY`, `STREAM_SIGNING_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, `SARVAM_API_KEY`, `DEEPGRAM_API_KEY`, and `ALERT_WEBHOOK_URL`:

1. **Provider keys (`OPENROUTER_API_KEY`, `SARVAM_API_KEY`, `DEEPGRAM_API_KEY`, `ALERT_WEBHOOK_URL`):**
   - Revoke/regenerate the key at the provider dashboard, update the env var in Render (`web`, `voice`, `worker`), and redeploy (rolling deploy drains `voice` up to 270 s).
2. **`STREAM_SIGNING_KEY`:**
   - Generate a new 32-byte random key, update in Render (`web`, `voice`), and redeploy; old stream tokens expire automatically within their 120 s TTL.
3. **`SUPABASE_SERVICE_ROLE_KEY`:**
   - Rotate in Supabase Project Settings → API, update Render env vars immediately, and audit `audit_log` + `auth.audit_log_entries` for suspicious queries.
4. **`ENCRYPTION_KEY` (AES-256-GCM key protecting `public.secrets`):**
   - Never overwrite `ENCRYPTION_KEY` before re-encrypting `public.secrets`!
   - Run an offline/maintenance re-encryption script (decrypt every `public.secrets.ciphertext` with `OLD_ENCRYPTION_KEY` and re-encrypt with `NEW_ENCRYPTION_KEY` inside a transaction), then atomically update `ENCRYPTION_KEY` across `web`, `voice`, and `worker` and redeploy.
   - Afterwards rotate the underlying credentials stored inside `public.secrets` (Plivo `auth_token`, WhatsApp `access_token`, webhook signing secrets, custom action secrets) since the old key could have decrypted a DB snapshot.

## 10. Credits do not add up

- **Symptoms:** Owner alert or client dispute that `subscriptions.monthly_left` / `extra_left` / `reserved` does not match `credit_ledger`.
- **Immediate action:**
  1. Run `auditMoney(deps, new Date())` (`src/billing/audit.ts` / job `money.audit`) or inspect directly:
     ```sql
     with sums as (
       select tenant_id,
              coalesce(sum(credits) filter (where bucket = 'monthly'), 0) as monthly_sum,
              coalesce(sum(credits) filter (where bucket = 'extra'), 0) as extra_sum
         from public.credit_ledger
        group by tenant_id
     )
     select s.tenant_id, s.monthly_left, l.monthly_sum, s.extra_left, l.extra_sum, s.reserved
       from public.subscriptions s
       left join sums l on l.tenant_id = s.tenant_id
      where s.monthly_left <> coalesce(l.monthly_sum, 0)
         or s.extra_left <> coalesce(l.extra_sum, 0);
     ```
  2. Check unsettled calls (`credits_settled_at is null`) whose `reserved_credits` should equal `subscriptions.reserved`:
     `select tenant_id, coalesce(sum(reserved_credits), 0) as expected_reserved from public.calls where credits_settled_at is null group by tenant_id;`
  3. **Never** edit `credit_ledger` (it is append-only) or `monthly_left`/`extra_left` directly:
     - `reserved` can be recomputed from unsettled calls under the `app.reserve_call` lock (`money.audit`).
     - If a real over/under-charge occurred, grant or adjust credits via `app.grant_credits` (or Owner → Client → Credits) so `credit_ledger` records the reason cleanly.
     - Enqueue `calls.bill` for any call ended > 2 hours ago with `credits_settled_at is null`.

## 11. A provider bill does not match

- **Symptoms:** `POST /api/v1/owner/provider-bills` (`costs.reconcile`) reports `status = 'mismatch'` (difference > max(1%, ₹50)).
- **What to check:**
  1. Read the mismatch detail in `provider_bills` (which lists the IST days that differ most).
  2. Check `provider_cost_events` for that provider and period:
     - `source = 'estimated'` rows that never reconciled (`estimates_old` leak)
     - Missing `provider_rates` (`raw_amount like 'no price for %'`)
     - Stale `fx_rates` (`usd_micros` converted at an outdated INR/USD rate vs bank/card statement)
     - Unowned costs (`tenant_id is null`, e.g., test spikes) or `number_rental` charges
  3. For Plivo: verify whether `amount_currency` (`INR` vs `USD`, `V-25`) or minimum pulse rounding (`30 s` vs `60 s`, `V-04`) changed.
- **What to do:**
  - Update `fx_rates` or `provider_rates` for future events; re-run `costs.reconcile` (`reconcile(deps, now)`).
  - If the provider's rounding/fee policy differs permanently (e.g., GST treatment or per-request rounding), record the explanation in `docs/DECISIONS.md` (`V-25`, `V-27`, `V-30`, `V-31`).
