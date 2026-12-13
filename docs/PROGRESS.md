# Progress

**Current next task:** P0-01 Toolchain beside the prototype

> Change a status only with `node docs/tools/docs.mjs set <task id> <NOT_STARTED | IN_PROGRESS | DONE | BLOCKED>`.
> It updates this table, the checkbox in doc 07 and the line above together. Type into **Notes** and **Log** by hand.

## 1. What exists today

| Part | State on 12 Dec 2026 |
|---|---|
| Prototype (`src/*.js`, `public/`, `scripts/simulate.js`) | Works. One client (Pace Creators), English and Telugu, outbound through Exotel, one call at a time from a password page. 19 tests pass |
| Documents 00–08 | Written and checked by `docs.mjs check`. Third version: Plivo, plans with credits, real costs |
| SQL in doc 04 | Executed on PGlite, behaviour proven by `docs/tools/schema-check.mjs`. **Not yet run on a real Supabase project** |
| Types in doc 06 | Compile under strict TypeScript |
| New platform code | None |

### What the prototype already proved, and where it goes

| Prototype piece | Phase that takes it over |
|---|---|
| `src/audio.js`, `src/stt.js`, `src/tts.js`, `src/session.js`, `src/server.js`, `src/exotel.js` | Phase 2 |
| `src/brain.js`, `src/script.js` | Phase 1 (rules become data) and Phase 2 (streaming) |
| `src/phone.js`, `src/db.js` | Phase 0 |
| `scripts/simulate.js` | Phase 2 (P2-10), then Phase 6 as the replay engine |
| `public/index.html` | Phase 0 (shell), Phase 5 (screens) |

File-by-file detail: [03-SYSTEM-ARCHITECTURE.md](03-SYSTEM-ARCHITECTURE.md), section 3.1.

## 2. Waiting for a human

Start these now. They take days or weeks and no code can replace them.

| # | What | Needed for | Status |
|---|---|---|---|
| H1 | **Plivo, start first.** Open an account in the India region in the name of an Indian company and send the company papers. Ask in writing: may our audio server (WebSocket) stand in Singapore or must it be in India (V-21); lines and calls per second we get, for normal and 140/160 numbers (V-03); monthly price of 140/160 numbers (V-26); can a 140 number be called back (V-17); is the company name shown (V-18); does Plivo check the do-not-disturb register or calling hours (V-28) | P0-20, P2-11, P4-01 | open |
| H2 | DLT: register the platform as a telemarketer (Plivo's 140 series works with Tata, registered in Mumbai or Karnataka); the first client as Principal Entity; apply for a 140-series number with the no-objection letter; file the automated-calling declaration | first paid campaign | open |
| H3 | A telecom lawyer reads doc 01 section 5 and answers V-19: may we call a DND-registered person about an enquiry made this week? | first paid campaign | open |
| H4 | New Supabase project in Singapore, paid Render workspace, SMTP account, domain name, and a chat channel with an incoming webhook for owner alerts (`ALERT_WEBHOOK_URL`) | P0-14 | open |
| H5 | Choose the product name | P0-08 | open. Docs say "the platform" |
| H6 | Ten photos of real registers, with the owners' permission | P3-05 | open |
| H7 | Two native speakers each for Telugu, Hindi and Tamil | P0-12, P7-08 | open |
| H8 | Sarvam plan for the expected call volume (doc 03 section 7) | 30+ simultaneous calls | open |
| H9 | Decide the plans: prices, monthly credits, packs, GST, and what callers hear at zero credits. The suggested ones are in doc 01 section 6 and already in the database seed | P0-15 | open. The suggestion works until you change it |
| H10 | Dollar rate of your bank or card, and the monthly Render and Supabase invoices, typed into Owner > Costs | correct profit figures (P5-11) | open |

## 3. Tasks

### Phase 0: Foundation and owner panel

| Task | What | Status | Notes |
|---|---|---|---|
| P0-01 | Toolchain beside the prototype | NOT_STARTED | |
| P0-02 | Extract contracts and migrations | NOT_STARTED | |
| P0-03 | Database layer, migrations, tenant isolation tests | NOT_STARTED | |
| P0-04 | Small shared libraries | NOT_STARTED | |
| P0-05 | Job queue and worker process | NOT_STARTED | |
| P0-17 | Real cost recorder | NOT_STARTED | |
| P0-06 | Web service skeleton and route helper | NOT_STARTED | |
| P0-07 | Sign-in, session, team | NOT_STARTED | |
| P0-08 | Web app shell and design system | NOT_STARTED | |
| P0-09 | LLM client | NOT_STARTED | |
| P0-10 | Owner API: clients, allocation, admin logins | NOT_STARTED | |
| P0-11 | Owner API: numbers, telephony, compliance, support, audit, overview | NOT_STARTED | |
| P0-15 | Plans, subscriptions, monthly credits | NOT_STARTED | |
| P0-16 | Credits: balance, requests, grants, alerts | NOT_STARTED | |
| P0-12 | Measure the providers before building on them | NOT_STARTED | |
| P0-20 | Prove Plivo with one real call | NOT_STARTED | |
| P0-13 | Owner panel screens | NOT_STARTED | |
| P0-18 | Owner screens: plans, requests, client credits | NOT_STARTED | |
| P0-19 | Client screens: credits bar, request, credits page | NOT_STARTED | |
| P0-14 | First deployment | NOT_STARTED | |

### Phase 1: Business Brain and agents

| Task | What | Status | Notes |
|---|---|---|---|
| P1-01 | Flow engine, field acceptance, lexicons | NOT_STARTED | |
| P1-02 | Agent validation | NOT_STARTED | |
| P1-03 | Template format and the first three industries | NOT_STARTED | |
| P1-04 | Agents, drafts, publishing, rollback | NOT_STARTED | |
| P1-05 | Draft an agent from plain words | NOT_STARTED | |
| P1-06 | Uploads and text extraction | NOT_STARTED | |
| P1-07 | Facts: propose, approve, enrich | NOT_STARTED | |
| P1-08 | In-memory brain, retrieval, unlocking | NOT_STARTED | |
| P1-09 | Guardrail and spoken form | NOT_STARTED | |
| P1-10 | Prompt, turn schema, typed conversation | NOT_STARTED | |
| P1-11 | Agent studio and first run | NOT_STARTED | |
| P1-12 | Business Brain screen | NOT_STARTED | |
| P1-13 | The other industries | NOT_STARTED | |
| P1-14 | Six more languages | NOT_STARTED | |

### Phase 2: Voice engine

| Task | What | Status | Notes |
|---|---|---|---|
| P2-01 | Phone audio and local voice detection | NOT_STARTED | |
| P2-02 | Speech-to-text: Deepgram | NOT_STARTED | |
| P2-03 | Speech-to-text: Sarvam, routing and failover | NOT_STARTED | |
| P2-04 | Text-to-speech, line cache, voice preview | NOT_STARTED | |
| P2-05 | Streaming turn parser | NOT_STARTED | |
| P2-06 | Turn-taking: when to speak, when to stop | NOT_STARTED | |
| P2-07 | The call session | NOT_STARTED | |
| P2-08 | Voice service and Plivo | NOT_STARTED | |
| P2-09 | Inbound calls and talking from the browser | NOT_STARTED | |
| P2-10 | Call simulator | NOT_STARTED | |
| P2-14 | Faster answers | NOT_STARTED | |
| P2-15 | Speaking like a person | NOT_STARTED | |
| P2-11 | Latency gate | NOT_STARTED | |
| P2-13 | Call recording | NOT_STARTED | |
| P2-12 | Replace the prototype | NOT_STARTED | |

### Phase 3: Leads

| Task | What | Status | Notes |
|---|---|---|---|
| P3-01 | Do-not-call and DND | NOT_STARTED | |
| P3-02 | Leads, batches, CSV and Excel | NOT_STARTED | |
| P3-03 | Photo preparation and two readers | NOT_STARTED | |
| P3-04 | Align, score, decide | NOT_STARTED | |
| P3-05 | OCR job and accuracy test | NOT_STARTED | |
| P3-06 | Review queue API | NOT_STARTED | |
| P3-07 | Leads from ad forms and websites | NOT_STARTED | |
| P3-08 | Leads screens | NOT_STARTED | |

### Phase 4: Campaigns and follow-up

| Task | What | Status | Notes |
|---|---|---|---|
| P4-01 | Dispatcher | NOT_STARTED | |
| P4-02 | Call one person now | NOT_STARTED | |
| P4-03 | Campaigns | NOT_STARTED | |
| P4-04 | Retries, callbacks, repair | NOT_STARTED | |
| P4-05 | Machines, IVRs and call screening | NOT_STARTED | |
| P4-13 | Follow-up list | NOT_STARTED | |
| P4-06 | After the call: summary, credits, real cost | NOT_STARTED | |
| P4-07 | Calendars and booking during a call | NOT_STARTED | |
| P4-08 | WhatsApp and SMS | NOT_STARTED | |
| P4-09 | Webhooks to the client's CRM | NOT_STARTED | |
| P4-10 | Campaign screens | NOT_STARTED | |
| P4-11 | Bookings and settings screens | NOT_STARTED | |
| P4-12 | One thousand leads, end to end | NOT_STARTED | |
| P4-14 | Automations | NOT_STARTED | |
| P4-15 | Connect the client's own system | NOT_STARTED | |
| P4-16 | The same agent on WhatsApp | NOT_STARTED | |
| P4-17 | Follow-up, chat, automation and connection screens | NOT_STARTED | |

### Phase 5: Live control and reports

| Task | What | Status | Notes |
|---|---|---|---|
| P5-01 | Calls API and export | NOT_STARTED | |
| P5-02 | Live events | NOT_STARTED | |
| P5-03 | Listen, whisper, say, hang up | NOT_STARTED | |
| P5-04 | Hand the call to a person | NOT_STARTED | |
| P5-05 | Reports API | NOT_STARTED | |
| P5-06 | Live monitor screen | NOT_STARTED | |
| P5-07 | Calls and transcript screens | NOT_STARTED | |
| P5-08 | Home and reports screens | NOT_STARTED | |
| P5-09 | Healthy numbers | NOT_STARTED | |
| P5-10 | Real costs API: profit, bills, leaks | NOT_STARTED | |
| P5-11 | Real costs screens | NOT_STARTED | |

### Phase 6: Self-improvement

| Task | What | Status | Notes |
|---|---|---|---|
| P6-01 | Deterministic checks on every call | NOT_STARTED | |
| P6-02 | The judge, and judging the judge | NOT_STARTED | |
| P6-03 | Group failures | NOT_STARTED | |
| P6-04 | Saved test calls and replay | NOT_STARTED | |
| P6-05 | Write one fix | NOT_STARTED | |
| P6-06 | Replay with sound | NOT_STARTED | |
| P6-07 | The gate | NOT_STARTED | |
| P6-08 | Decisions | NOT_STARTED | |
| P6-09 | Roll out, watch, roll back | NOT_STARTED | |
| P6-10 | Improve screen | NOT_STARTED | |

### Phase 7: Production hardening

| Task | What | Status | Notes |
|---|---|---|---|
| P7-01 | Load test | NOT_STARTED | |
| P7-02 | Alerts | NOT_STARTED | |
| P7-03 | Security review | NOT_STARTED | |
| P7-04 | Retention and erasure | NOT_STARTED | |
| P7-05 | Money audit | NOT_STARTED | |
| P7-06 | Web speed and accessibility budgets | NOT_STARTED | |
| P7-07 | Backup, restore, incidents | NOT_STARTED | |
| P7-08 | Native speakers and launch checklist | NOT_STARTED | |

## 4. Log

Newest first. One entry per session, at most five lines: task, what changed, test result, anything surprising, what the next session must know.

- **2026-12-13** Line-by-line re-read of all documents. Fixed: plan features were not enforced by the server (ADR-038); a waiting model request would have held a database connection (ADR-039); working hours, the retry breakdown of a campaign, and "draft this job" or "draft this translation" had no table, reply or route; three tasks could start too early, now checked by `docs.mjs`. All 103 tasks were completed in order on a copy. No application code.
- **2026-12-12** Plivo replaces Exotel; rupee wallet replaced by plans, monthly and extra credits; real provider costs, profit and bill check for the owner only (ADR-029 to 037, V-21 to V-31). New tasks P0-15 to P0-20, P5-10, P5-11. SQL proof extended to 57 tables. Biggest open risk: V-21, whether Plivo India accepts an audio server outside India. No application code.
- **2026-12-12** Second audit of all documents. Fixed: a second campaign could be starved of lines, party bookings took one seat, people could be redialled without limit after crashes, telecallers could receive live transcripts, and others (ADR-022, 028). Added missions, batches, follow-ups, automations, custom actions, WhatsApp chat, speed and manners tasks. SQL proof extended to 47 tables. No application code.
- **2026-12-12** Blueprint written. SQL and contracts verified as described in section 1. No application code.
