# Platform Alerts Runbook

Every alert in `docs/03-SYSTEM-ARCHITECTURE.md` §10 is evaluated by `evaluateAlerts` (`src/worker/health.ts`) and synced every minute by `syncAlerts` via `notifyOwner` (sent once when it starts, and once with `Resolved:` when it clears).

---

## 1. Content latency p95 > 2000 ms (`latency:content_p95:<lang>`)

- **Severity:** `warn`
- **What it means:** For the named language, the 95th-percentile time from end-of-customer-speech to the first real spoken content (`first_content_sent` / `content_p95`) exceeded 2,000 ms over the last 15 minutes.
- **What to check:**
  - Owner → Overview provider strip and recent call `latency` breakdown in `/app/calls/:id`.
  - Voice service logs (`pino`) for `llm_first_token`, `tts_first_byte`, `retrieval_ms`, and `hedged: true` turns.
  - OpenRouter, Sarvam, and Deepgram status pages and `PUBLIC_VOICE_URL` region (Singapore vs Mumbai).
- **What to do:**
  - Check if a single LLM model or TTS voice is slow; verify `LLM_TURN_MODELS` and hedge thresholds.
  - Confirm voice containers are not CPU-throttled (`worker_heartbeats` vs `VOICE_MAX_CALLS`).

## 2. Error callback share > 3% (`calls:error_callback_share`)

- **Severity:** `page`
- **What it means:** More than 3% of finished/errored calls in the last 15 minutes ended with `outcome = 'error_callback'`.
- **What to check:**
  - Query recent failed calls:
    `select id, tenant_id, status, error, created_at from public.calls where outcome = 'error_callback' and coalesce(ended_at, created_at) > now() - interval '15 minutes' order by created_at desc limit 30;`
  - Check `voice` and `worker` logs for uncaught provider errors, Plivo webhook rejections, or DB timeouts.
- **What to do:**
  - Follow the matching provider incident runbook in `docs/runbooks/incidents.md` (Plivo, Sarvam, or OpenRouter).
  - If a bad deploy just rolled out, roll back the `voice` or `worker` service in Render immediately.

## 3. Guardrail `locked_fact` or `denied_being_ai` (`guardrail:locked_fact`, `guardrail:denied_being_ai`)

- **Severity:** `page`
- **What it means:** The live guardrail intercepted at least one agent reply in the last 15 minutes that attempted to speak a locked/forbidden fact or deny being an AI.
- **What to check:**
  - Inspect the triggering turns:
    `select call_id, tenant_id, seq, text, guardrail_hits, created_at from public.call_turns where guardrail_hits && array['locked_fact','denied_being_ai'] and created_at > now() - interval '15 minutes' order by created_at desc;`
  - Review the prompt/version and `knowledge_chunks` for the affected agent.
- **What to do:**
  - Confirm the guardrail dropped or replaced the sentence before TTS (no unapproved promise reached the caller).
  - If an agent's published prompt or custom lines caused repeated triggers, roll back the agent version or pause the affected campaign while fixing the prompt/facts.

## 4. Job queue oldest ready job > 60 s (`queue:oldest_ready`)

- **Severity:** `warn`
- **What it means:** At least one `queued` job with `run_at <= now()` has been waiting more than 60 seconds to be claimed.
- **What to check:**
  - Check `worker_heartbeats` for live `worker` instances (`select * from public.worker_heartbeats where service = 'worker';`).
  - Group waiting jobs by kind:
    `select kind, count(*), min(run_at) from public.job_queue where status = 'queued' and run_at <= now() group by kind order by min(run_at);`
- **What to do:**
  - Verify the `worker` service is running in Render and not crash-looping or out of memory.
  - If a burst of `leads.ocr` or `knowledge.ingest` jobs is hogging concurrency, temporarily increase `worker` instance count or concurrency.

## 5. Dead jobs (`queue:dead_jobs`)

- **Severity:** `page`
- **What it means:** One or more jobs reached `status = 'dead'` after exhausting retries (`max_attempts`) or hitting an invalid payload/unknown kind.
- **What to check:**
  - `select id, kind, tenant_id, attempts, last_error, created_at from public.job_queue where status = 'dead' order by finished_at desc limit 50;`
- **What to do:**
  - Fix the underlying bug or provider outage (e.g., bad credential, missing rate card, transient outage).
  - For recoverable jobs (like `calls.bill`, `calls.finalize`, `webhook.deliver`), requeue them cleanly (`update public.job_queue set status = 'queued', attempts = 0, run_at = now(), last_error = null where id = ...;`); delete or archive permanently invalid payloads after resolving with the client.

## 6. Voice capacity used > 80% (`voice:capacity`)

- **Severity:** `warn`
- **What it means:** Active calls across live, non-draining `voice` workers exceeded 80% of total reported `capacity`.
- **What to check:**
  - Check `worker_heartbeats` (`service = 'voice'`) and Owner → Overview active calls vs capacity.
  - Check if a deploy left containers `draining = true` or if one large campaign is saturating shared capacity.
- **What to do:**
  - Scale `voice` instances in Render (each `1c-2g` defaults to `VOICE_MAX_CALLS=40`) before capacity hits 100% and inbound callers receive busy/overflow handling.

## 7. Calls without a stream: 3 in 10 min (`voice:no_stream`)

- **Severity:** `page`
- **What it means:** At least 3 answered calls in the last 10 minutes never opened a WebSocket media stream (`stream_id is null`). Callers heard silence and hung up.
- **What to check:**
  - Check `PUBLIC_VOICE_URL` reachability and TLS certificate from outside Render.
  - Check `calls` for Plivo hang-up codes `7011–8014` and `voice` logs for `media_start_failed` or invalid stream tokens (`STREAM_SIGNING_KEY` mismatch between web/voice).
- **What to do:**
  - Verify `PUBLIC_VOICE_URL` resolves to the live `voice` service and `STREAM_SIGNING_KEY` matches across services.
  - Check Plivo India region / IP connectivity (`docs/runbooks/incidents.md` §1).

## 8. Client credits low or used up (`credits:client:<tenant_id>`)

- **Severity:** `warn` (plus real-time `credits.alert` job)
- **What it means:** An active client's `subscriptions.credit_alert` is `'low'` or `'zero'`. The client was notified via `credits.updated` and the owner via `notifyOwner`.
- **What to check:**
  - Owner → Overview → "Needs attention" and "Credit requests".
  - Check whether the client has running campaigns that paused (`pause_reason = 'credits'`).
- **What to do:**
  - If the client already sent a credit request or payment, approve it in Owner → Overview; otherwise reach out if they are a high-value pilot.

## 9. Credit request open > 2 hours in 10:00–19:00 IST (`credits:request_overdue:<request_id>`)

- **Severity:** `warn`
- **What it means:** A client's credit request has remained `open` for more than 2 business hours (counted between 10:00 and 19:00 Asia/Kolkata).
- **What to check:**
  - Owner → Overview → "Credit requests" for the pending request, note, and payment status.
- **What to do:**
  - Contact the client or approve/decline the request immediately so paused campaigns can resume.

## 10. Provider refused for lack of money (`provider:no_money:<provider>`)

- **Severity:** `page`
- **What it means:** Plivo returned hang-up code `1010` or Sarvam / Deepgram / OpenRouter returned HTTP `402` (account balance exhausted).
- **What to check:**
  - Check which provider fired (`plivo`, `sarvam`, `deepgram`, or `openrouter`) and inspect `telephony_accounts.paused_until`, `calls.error`, and `job_queue.last_error`.
- **What to do:**
  - Top up the named provider's wallet immediately (`docs/runbooks/incidents.md` §3).
  - For Plivo `1010`, clear `telephony_accounts.paused_until` once balance is restored so campaigns resume.

## 11. Cost leak with severity `act` (`leak:<key>:<scope>`)

- **Severity:** `warn`
- **What it means:** `findLeaks` (`05 §8.4`) detected an actionable cost leak (`silent_calls`, `negative_margin`, or `provider_jump`).
- **What to check:**
  - Open Owner → Costs (`GET /api/v1/owner/costs/leaks`) to inspect the affected calls, client margin, or provider per-minute jump.
- **What to do:**
  - For `silent_calls`: listen to the flagged calls for VAD/silence-hangup bugs or carrier ring-back loops.
  - For `negative_margin`: review the client's plan pricing, overrides, or high-TTS/speculation usage.
  - For `provider_jump`: verify rate cards (`provider_rates`), `fx_rates`, and check whether a provider changed pricing or a model fallback looped.

---

## Weekly Invoice Verification (05 §8.4 vs Provider Dashboards)

Before declaring live billing complete (and weekly thereafter during `P0-14` operations), compare 7 full IST days of `provider_cost_events` against each provider's dashboard/invoice:

1. Export or query `select provider, round(sum(cost_paise) / 100.0, 2) as inr, round(sum(coalesce(usd_micros, 0)) / 1000000.0, 4) as usd, count(*) filter (where source = 'estimated') as still_estimated from public.provider_cost_events where occurred_at >= '<from>'::date::timestamp at time zone 'Asia/Kolkata' and occurred_at < ('<to>'::date + 1)::timestamp at time zone 'Asia/Kolkata' group by provider order by provider;`
2. Compare against **Plivo**, **OpenRouter**, and **Sarvam** dashboards/invoices (pre-GST) for the exact same IST window:
   - Each provider total must match within **1%** (`|ours - theirs| / theirs <= 0.01`).
   - If any provider differs by more than 1%, enter the bill in **Owner → Costs → Check a bill** (`POST /api/v1/owner/provider-bills`), inspect the differing days, and document the root cause (e.g., FX rate lag, rounding per pulse/request, or missing rate card) in `docs/DECISIONS.md` (`V-25`, `V-27`, `V-30`, `V-31`).
