# 03: System architecture

> Decisions and their reasons: [DECISIONS.md](DECISIONS.md). Algorithms: [05-CORE-ALGORITHMS-AND-PIPELINES.md](05-CORE-ALGORITHMS-AND-PIPELINES.md).

## 1. Shape of the system

Three processes from one repository, one Postgres, no Redis.

```mermaid
flowchart TB
  subgraph Browser
    UI[Owner panel and client app]
  end
  subgraph Render Singapore
    WEB[web: API, hooks, static app]
    VOICE[voice: calls over WebSocket]
    WORK[worker: dialer and jobs]
  end
  subgraph Supabase Singapore
    PG[(Postgres and queue)]
    AUTH[Auth]
    ST[Storage]
    RT[Realtime]
  end
  EX[Plivo India] <-->|audio| VOICE
  UI --> WEB
  UI <--> RT
  UI --> AUTH
  WEB --> PG
  WORK --> PG
  VOICE --> PG
  VOICE --> RT
  WORK -->|start call| EX
  VOICE <--> STT[Sarvam, Deepgram]
  VOICE --> LLM[OpenRouter]
  WORK --> LLM
  EX -->|signed callbacks| VOICE
  WORK -->|call record, price| EX
```

| | **Hot path** (a person is waiting on the phone) | **Cold path** (everything else) |
|---|---|---|
| Where | `voice` process memory | `worker`, Postgres |
| Budget | milliseconds | seconds to minutes |
| Allowed | in-memory brain, STT/TTS/LLM streams, cached audio | database, files, OCR, judge, webhooks |
| Forbidden | a database read or embedding call that a reply waits for; synchronous CPU work > 10 ms | touching a live call except through `call_commands` |
| On failure | say something sensible, end politely, save | retry with backoff, then a dead-letter row |

**Two books.** Credits (what a client spends) and real cost (what providers charge us) are separate tables, separate API schemas and separate access rules. Every provider call reports its cost through `deps.costs` (05 §8.3); clients never see it.

Database writes during a call are fire-and-forget, batched per turn, and retried from memory. A database outage must not end a live call.

## 2. Life of a call

```mermaid
sequenceDiagram
  participant W as worker
  participant P as Postgres
  participant E as Plivo
  participant V as voice
  W->>P: claim_dials
  P-->>W: allowed leads, credits held, calls rows
  W->>E: POST Call, answer_url with call id
  E->>V: ring, signed
  V->>P: load call and brain
  E->>V: answer, signed
  V-->>E: XML Stream, wss with one-time token
  E->>V: start, media frames
  V-->>E: opening from cache
  loop each turn
    E->>V: customer audio
    V-->>E: reply audio, checkpoint
  end
  V->>E: close socket, or move call to a person
  E->>V: hangup, signed
  V->>P: save, queue finalize, evaluate
  Note over P: trigger frees held credits, queues calls.bill
  W->>E: GET call record
  W->>P: settle credits, store real cost
```

Inbound starts at `answer`: the dialled number (`To`) selects `phone_numbers.inbound_agent_id`, the caller is matched to a lead, the `calls` row is created and credits are held there. If the client is suspended, has no line free or no credits left, `answer` still opens a short session that plays one cached line (`lines_busy`) and creates a callback (05 §8.2). **An inbound caller never hears dead air.**

Every Plivo request is checked by signature before anything is read (06 §5.1). The WebSocket has a one-time token as well.

## 3. Repository layout

TypeScript run directly by Node 24 (type stripping, no build step for the server). Only erasable syntax: no `enum`, `namespace` or parameter properties. Imports use the `.ts` extension.

```text
src/
  contracts/        generated from docs/06. Never edit by hand
  lib/              env, log, errors, phone, time, crypto, http, supabase, deps, alerts
  db/               client (Db interface), tenant (withTenant), queue
  llm/              openrouter (stream, json, embed, vision), breaker
  api/              server, route helper, auth, routes/*.ts
  agents/           templates/*.ts, compile, validate, versions, prewarm
  knowledge/        extract, ingest, enrich, brain, unlock, guard, verbalize
  voice/            main, session, flow, fields, turn-parser, turn-detector, prompt, audio, recorder, manners, keypad, warm
    stt/  tts/      provider adapters behind one interface
    tools/          find_slots, book_slot, run_action, switch_mission, ...
    lexicon/        en, te, hi, ta first; kn, ml, mr, bn, gu, pa in P1-14
  telephony/        plivo (place call, hang up, transfer, call record), plivo-signature, plivo-xml, stream-token, accounts
  billing/          plans, credits, cost (what providers charge us), pnl, reconcile, leaks
  leads/            csv, ocr, align, dedupe, sources
  dialer/           dispatcher, campaigns, retry, eta, automations, number-health
  omni/             whatsapp, chat, sms, webhooks, calendar, tasks
  improve/          checks, judge, cluster, propose, apply, replay, gate, experiment
  worker/           main, handlers, schedule
web/                Vite + React app (own package.json, npm workspace)
supabase/migrations/  generated from docs/04
test/               mirrors src/; helpers/; golden/
scripts/            simulate.ts, seed.ts, spike/*.ts, load.ts
src/*.js, public/   the prototype. Untouched and deployable until P2-12 retires it
```

### 3.1 What happens to each prototype module

| Prototype | Becomes | Kept | Changed |
|---|---|---|---|
| `src/audio.js` | `src/voice/audio.ts` (P2-01) | `chunkPcm`, `pcmMs`, 3200-byte rule, tests | adds 20 ms windowing, WAV writer |
| `src/phone.js` | `src/lib/phone.ts` (P0-04) | accepted input formats, tests | returns E.164, which is what Plivo takes; the prototype's `0XXXXXXXXXX` form is gone |
| `src/session.js` | `src/voice/session.ts` (P2-07) | `turnSeq`, merged mid-thought turns, held quick "yes", mark grace timer, silence strikes, failsafe, idempotent finish, all 11 test scenarios | streaming, speculation, flow engine, tools, multi-language, heard-prefix |
| `src/brain.js` | `src/llm/openrouter.ts` (P0-09), `src/voice/turn-schema.ts` (P1-10), `src/knowledge/guard.ts` (P1-09) | strict JSON, model fallback, prompt cache, one retry, `sanitizeTurn` behaviour and tests | streamed; rules come from data instead of regexes about fees |
| `src/script.js` | `src/agents/templates/education.ts` + `test/golden/pace-creators.json` (P1-03) | every line of `intent.md`, word for word | becomes a template any academy can use |
| `src/stt.js` | `src/voice/stt/deepgram-nova.ts` (P2-02) | pending buffer, keep-alive, keyterms | one of three adapters |
| `src/tts.js` | `src/voice/tts/*.ts` (P2-04) | line cache, retry, 8 kHz native | streaming, two providers, persistent cache |
| `src/exotel.js` | `src/telephony/plivo.ts` (P2-08) | nothing but the idea of a status map | another operator: Plivo, per-account credentials, signed callbacks, AMD, hang-up, transfer, real price |
| `src/db.js` | `src/db/*.ts` (P0-03) | nothing | multi-tenant |
| `src/server.js` | `src/voice/main.ts` (P2-08), `src/api/server.ts` (P0-06) | constant-time token check, SIGTERM drain, "does PUBLIC_URL reach me" check, no-stream watchdog | split into services |
| `scripts/simulate.js` | `scripts/simulate.ts` (P2-10) | real-time playing, WAV output, 5 scenarios | speaks Plivo frames; languages, barge-in timing, latency report, assertions |
| `public/index.html` | `web/` (P0-08) | nothing | replaced |

## 4. Render topology

```yaml
# file: render.production.yaml
services:
  - type: web
    name: app-web
    runtime: node
    region: singapore
    plan: 0.5c-512mb
    buildCommand: npm ci && npm run build:web
    startCommand: npm run start:web
    preDeployCommand: npm run db:migrate
    healthCheckPath: /healthz
    envVars:
      - fromGroup: app-shared
      - { key: SERVICE, value: web }
  - type: web
    name: app-voice
    runtime: node
    region: singapore
    plan: 1c-2g
    numInstances: 2
    buildCommand: npm ci
    startCommand: npm run start:voice
    healthCheckPath: /healthz
    maxShutdownDelaySeconds: 300
    envVars:
      - fromGroup: app-shared
      - { key: SERVICE, value: voice }
      - { key: VOICE_MAX_CALLS, value: "40" }
  - type: worker
    name: app-worker
    runtime: node
    region: singapore
    plan: 0.5c-512mb
    buildCommand: npm ci
    startCommand: npm run start:worker
    maxShutdownDelaySeconds: 60
    envVars:
      - fromGroup: app-shared
      - { key: SERVICE, value: worker }
envVarGroups:
  - name: app-shared
    envVars:
      - { key: NODE_VERSION, value: "24" }
      - { key: LOG_LEVEL, value: info }
      - { key: STREAM_SIGNING_KEY, generateValue: true }
```

The file is named `render.production.yaml` so it cannot replace the live demo's `render.yaml` before P2-12. Secrets are entered in the Render dashboard group, never in the file. Plan ids are the ones on Render's pricing page on 12 Dec 2026 (V-09).

> [!WARNING]
> **Will Plivo India talk to a server in Singapore?** Plivo says both ends of a phone call must stay in India and tells customers whose audio leaves the country to host in India (hang-up code 2070). Its pages do not say whether this covers the WebSocket audio stream (V-21). Until Plivo answers in writing **and** a real test call works, treat the `voice` service as movable: it is a plain Node process with no Render-only feature, so the same code runs in a Mumbai container (AWS Lightsail or ECS `ap-south-1`) by changing `PUBLIC_VOICE_URL`. `web`, `worker` and the database stay. P0-20 makes this test call before the voice engine is built.

**Render facts that shaped this:** no India region, so Singapore; new WebSockets go to a *random* instance with no sticky sessions, so a call's state must be loadable by any instance and control goes through the database. Two voice instances run from the first day: when one dies, its callers go on with the other (05 §2.8); on deploy the old instance gets SIGTERM and at most 300 s before SIGKILL, so the default maximum call is 300 s and longer limits carry a deploy risk; autoscaling needs the Pro workspace.

## 5. Environment variables

Validated once at boot by `src/lib/env.ts`. A missing required variable stops the process with a message naming it. No other file reads `process.env`.

| Variable | Services | Required | Meaning |
|---|---|---|---|
| `SERVICE` | all | yes | `web`, `voice` or `worker` |
| `PORT` | web, voice | Render sets it | HTTP port |
| `LOG_LEVEL` | all | no, `info` | pino level |
| `PUBLIC_WEB_URL` | all | yes | `https://app.example.com` |
| `PUBLIC_VOICE_URL` | all | yes | `https://voice.example.com`; the wss URL is derived from it |
| `DATABASE_URL` | all | yes | Supabase transaction pooler (6543), `prepare: false` |
| `DATABASE_DIRECT_URL` | web | yes | session pooler or direct (5432), migrations only |
| `SUPABASE_URL` | all | yes | project URL |
| `SUPABASE_ANON_KEY` | web | yes | given to the browser through `/config.json` |
| `SUPABASE_SERVICE_ROLE_KEY` | all | yes | admin user creation, Storage, Realtime send. Server only |
| `ENCRYPTION_KEY` | all | yes | 32 bytes, base64. Encrypts `secrets`. Losing it loses the stored credentials |
| `STREAM_SIGNING_KEY` | all | yes | HMAC for one-time stream tokens |
| `OPENROUTER_API_KEY` | all | yes | LLM, vision and embeddings |
| `LLM_TURN_MODELS` | web, voice, worker | no | `anthropic/claude-haiku-5.5,openai/gpt-6-luna` |
| `LLM_JUDGE_MODEL` | worker | no | `anthropic/claude-haiku-5.5` |
| `LLM_BUILDER_MODEL` | web, worker | no | `anthropic/claude-sonnet-5.5` (facts, agent drafts, proposals) |
| `LLM_VISION_MODELS` | worker | no | `anthropic/claude-haiku-5.5,google/gemini-3.5-flash-lite,anthropic/claude-sonnet-5.5` (reader 1, reader 2, arbiter) |
| `EMBED_MODEL` | all | no | `baai/bge-m3` (1024 dimensions; changing it means re-embedding everything) |
| `SARVAM_API_KEY` | web, voice, worker | yes | STT and TTS |
| `DEEPGRAM_API_KEY` | web, voice, worker | yes | STT and TTS |
| `VOICE_MAX_CALLS` | voice | no, 40 | calls per instance before `/readyz` returns 503 |
| `SENTRY_DSN` | all | no | error reporting |
| `ALERT_WEBHOOK_URL` | all | no | an incoming webhook (Slack, Google Chat, Discord). Credit requests and alerts are sent there as `{"text": "…"}`, so the owner hears about them with the panel closed |

**There is no `PLIVO_*` variable.** Plivo Auth IDs are in `telephony_accounts` and auth tokens encrypted in `secrets`, because one client can have its own account and a token can be replaced without a deploy. WhatsApp and SMS credentials live there too. The USD rate, provider prices, plans and credit packs are data as well (`fx_rates`, `provider_rates`, `plans`, `platform_settings`), edited in the owner panel.

## 6. Multi-tenant isolation

Four layers, each enough on its own for most mistakes:

1. **API:** `requireTenant(minRole)` resolves membership before the handler runs.
2. **Database session:** `withTenant(ctx, fn)` opens a transaction and sets `role authenticated` + JWT claims, so RLS applies even if the handler forgets a filter.
3. **Schema:** composite foreign keys `(tenant_id, id)`.
4. **Runtime:** the in-memory brain, caches and Realtime channels are keyed by tenant; TTS cache keys include only the text, voice and model, never personal data, and lines containing a lead's name are not cached.

Noisy neighbours: per-tenant concurrency and daily caps in `claim_dials`; each free line goes to the client using the smallest share of its allocation (05 §6.2); per-user API limits; per-tenant LLM spend alert at 3× the 7-day average.

## 7. Scaling plan

Binding limits, from provider documentation fetched on 12 Dec 2026:

| Resource | Documented limit | What it allows |
|---|---|---|
| [Plivo India, calls started](https://www.plivo.com/docs/voice/concepts/account-limits) | 2 per second outbound, 10 per second inbound | we use 1.8 a second: 108 new calls/min, ~112 busy lines at W = 62 s |
| Plivo India, simultaneous calls | 50 per account; 140 and 160 numbers are counted separately | 50 lines until Plivo raises it (V-03) |
| Plivo REST API | 300 requests in 5 s | fine |
| Sarvam, per account | 150 / 200 / 1,000 / 4,000 requests per minute by plan, for STT connections and for TTS each | a call needs ~1 STT connection and ~5 uncached TTS requests per minute: about 30 / 40 / 200 / 800 simultaneous calls |
| Deepgram streaming STT | 150 connections, 225 on Growth | English-only agents |
| Supabase Realtime (Pro) | 2,500 messages/s, 500 connections included | fine to 1,000 calls |
| Render instance count | 100 per service | fine |

| Stage | Simultaneous calls | voice | worker | Database | Action needed first |
|---|---|---|---|---|---|
| Pilot | 10 | 2 × `1c-2g` (the second one is for crashes, not for load) | 1 × `0.5c-512mb` | Supabase Pro, Micro | none |
| Early clients | 50 | 2 × `1c-2g` | 1 × `1c-2g` | Small | Sarvam Growth |
| Growth | 200 | 6 × `1c-2g` | 2 × `1c-2g` | Medium | Plivo Enterprise: 200+ lines and 4 calls a second in writing; Sarvam Growth |
| Scale | 1,000 | 26 × `1c-2g` | 4 × `1c-2g` | Large | 17 calls a second and 1,000 lines from Plivo, or several accounts; Sarvam Enterprise |

40 calls per `1c-2g` instance is kept as the conservative production default after P7-01 (`docs/spikes/P7-01-load.md`): local single-process measurements with fake delayed providers and disk recording stayed under 30 ms event-loop delay p99 up to 120 concurrent calls on Apple M5 (`22.64 ms`, peak `25.67 ms` at 80 calls; 70% = 84; 40 calls = `19.78–21.89 ms`), which corresponds to ~40–55 calls on a shared cloud `1c-2g` vCPU; re-verify directly on Render `1c-2g` and Supabase `Medium` after `P0-14`. The CPU cost is JSON, base64 and recording, not AI.

`claim_dials` serialises claimers with one advisory lock. At 20 rows per second that is far above the Plivo limit; more worker processes add availability, not speed.

## 8. Failure modes

| Failure | Detection | What the caller hears | What the system does |
|---|---|---|---|
| LLM slow or down | no first part in 2.5 s | `ack`, then the fallback model's answer | OpenRouter model fallback, then `error` line + callback |
| STT socket drops | close event | nothing | reconnect ≤ 3 times, 2 s of audio buffered and replayed; then failover provider |
| TTS fails | non-200 or no byte in 1.5 s | a cached line | other model or provider, then `error` line |
| Sarvam fully down | breaker open | English callers: normal. Others: cached opening, then a callback promise | outbound campaigns in affected languages pause (`provider`) |
| Plivo API down, 429 or "Concurrency" | status | | account paused 60 s, attempts not counted |
| Plivo callback never arrives | `calls.reap`, `calls.reconcile` | | true status fetched from the call record |
| Plivo callback with a wrong signature | 403 | | counted; more than 5 in 10 min alerts the owner: wrong token or an attack |
| Our Plivo account has no money | hang-up code 1010 | | account paused, owner alerted at once |
| Call refused because audio left India | hang-up code 2070 or 4590 | | account paused, owner alerted: see the warning in §4 |
| Postgres down | write fails | nothing | live calls continue from memory; turns and end-of-call records are tried again for half a minute, then kept on disk and in the private `recordings` bucket (`kept-calls/`); every voice process saves them, once a minute, as soon as the database is back |
| Voice process crashes | the socket closes and Plivo asks `/plivo/:account/resume` | under two seconds of silence, then `reconnect_opening` | another instance goes on with the transcript and the fields so far, at most 3 times a call (05 §2.8). No instance left: heartbeat older than 30 s, `calls.reap` marks the call `failed` and the person is called back in 2 min (P4-04) |
| Voice instance is full | no room at `start` | nothing | the call stays unclaimed and goes to an instance with room; `lines_busy` only when none has any |
| A message provider does not answer | timeout, 502, 504, or our process died in the middle | | not sent again and not charged: `messages.send_started_at` is set before the request. A WhatsApp receipt that arrives later corrects the row |
| Deploy | SIGTERM | nothing | drain up to 270 s; heartbeats and supervisor commands go on until the last call ends, or `calls.reap` would take the draining process for a dead one |
| Client's own system is slow or down (custom action) | 2500 ms, non-2xx, not JSON | "I can't see that right now, I'll have someone confirm it" | follow-up for a person; `last_error` shown in settings |
| First LLM slow, not down | its own p90 passed | nothing, or a short "okay" | second model asked, first answer wins (05 §2.3) |
| Worker was down when an automation was due | `automations.tick` finds it late | | under 6 h late: called in the next window. Later: skipped and listed |
| WhatsApp down or number not on WhatsApp | API error | | SMS when a template exists, else a follow-up |
| Credits run out during calls | holds (05 §8.1) | nothing | live calls finish; campaigns pause (`credits`); callers are still answered |
| Cost events cannot be stored | write fails | nothing | kept in memory and tried again; keys prevent doubles |
| `PUBLIC_VOICE_URL` points to a dead host | hang-up codes 7011–8014, or no stream in 90 s | silence, then hang-up | call marked `failed`, owner alerted; campaign pauses after 5 in a row |

## 9. Security

- TLS everywhere; HSTS; CSP without `unsafe-inline` scripts; `X-Frame-Options: DENY`.
- Secrets: AES-256-GCM, shown only as the last four characters, never logged.
- Logs: phone numbers masked to the last 4 digits; transcripts are never logged above `debug`.
- Uploads: signed URLs, 25 MB, magic-byte check, images re-encoded by `sharp`, PDF text extraction with a 30 s limit.
- Outbound fetches (website import, webhooks): `safeFetch` resolves DNS, refuses private ranges, pins the IP, limits size and time.
- Owner accounts: TOTP is mandatory (Supabase MFA `aal2` is checked on `/owner/*`).
- Support sessions: reason, 30 minutes, read-only, visible to the client's admin in their audit log.
- Personal data: India's DPDP rules are phasing in (§5 of doc 01). Consent basis per lead, erasure job, retention limits and an access log are built in from Phase 0.

## 10. Observability and cost

Structured logs (pino JSON) with `request_id`, `tenant_id`, `call_id`, `turn_seq`. Every call stores `CallMetrics`; every provider request stores a row in `provider_cost_events`.

| Signal | Alert |
|---|---|
| content latency p95, per language, 15 min | > 2000 ms |
| `error_callback` share, 15 min | > 3% |
| guardrail `locked_fact` or `denied_being_ai` | any |
| job queue oldest ready job | > 60 s |
| dead jobs | any |
| `voice` capacity used | > 80% |
| calls without a stream | 3 in 10 min |
| client credits low or used up | notify client and owner, once each (job `credits.alert`) |
| credit request open for more than 2 hours, counted from 10:00 to 19:00 India time | remind the owner |
| our own Plivo, Sarvam, Deepgram or OpenRouter account refuses for lack of money (Plivo 1010, HTTP 402) | page the owner |
| a leak with severity `act` (05 §8.4) | owner, once a day |

**Cost model per connected minute** (₹92 per US dollar, Sarvam pay-as-you-go, prices fetched 12 Dec 2026):

| Item | Basis | ₹ per min |
|---|---|---|
| STT | Sarvam ₹0.49/min | 0.49 |
| TTS | ~420 characters of agent speech, half from cache, v4-flash ₹2 per 1,000 | 0.42 |
| LLM turns | ~5 turns, ~3.5K input tokens mostly cached, 120 output, +50% for speculation | 0.11 |
| Judge and summary | Haiku 5.5, per call | 0.05 |
| Telephony | [Plivo India](https://www.plivo.com/voice/pricing/in/) ₹0.38/min, both directions, 30 s pulse; streaming and machine detection are free | 0.38 |
| Hosting | ~$114/month (web, worker, two voice instances, Supabase Pro, Render Pro) at 50,000 min | 0.21 |
| **Total** | | **≈ 1.66** |

Plus the numbers: [₹200 a month each](https://www.plivo.com/virtual-phone-numbers/pricing/in/) (140 and 160 series: ask Plivo, V-26). Plivo bills us in 30 s pulses, and so do we, so a 61 s call costs us 90 s and the client 3 credits. Prices are without GST. Asking a second model on at most 10% of turns adds about ₹0.01; ready answers take some of the TTS row away. From the first real call on, `provider_cost_events` holds the true figures; this table is only for planning.
