# IRA: AI Telecaller Demo (Pace Creators Dance Academy)

IRA phones a parent, follows the academy script in [`intent.md`](intent.md), books an academy visit or a callback, and saves every call (transcript and extracted details) to Supabase. A password-protected dashboard places calls and shows the results live.

```
Dashboard ──POST /api/calls──▶ Exotel ──rings──▶ Parent's phone
                                  │ (Voicebot applet, 8 kHz audio over WebSocket)
                                  ▼
                     Render: /media  ── Deepgram STT (nova-3) ──▶ OpenRouter: Claude Haiku 5.5 (fallback GPT-6 Luna)
                                     ◀─ Deepgram TTS (Aura-2) ◀──┘
                                  │
                                  ▼
                              Supabase (calls, do_not_call)
```

## Why it's reliable

| Risk | What the code does |
|---|---|
| IRA talks over the parent | Two or more spoken words while IRA is talking → Exotel `clear`, IRA stops and listens. "okay" or "hmm" is ignored. |
| Parent adds more while IRA is thinking | The in-flight reply is cancelled and both parts are answered together (no double answers). |
| Invented facts or fees | Fixed script lines come word for word from intent.md. Code drops the fee line unless the parent asked, and replaces any discount or offer talk with "our team will call you back". |
| Re-asking answered questions | "Known so far" fields are sent to the model every turn. |
| LLM provider outage | OpenRouter switches to the fallback model (a different vendor at the same price) automatically, plus one retry on network or 5xx errors. |
| Malformed model output | Strict JSON schema, then validated again in code. Anything invalid goes to the failsafe. |
| AI service error or timeout | IRA says "our academy team will call you back", the call is saved as `error_callback`, and the line hangs up cleanly. Never dead air. |
| Dead air while IRA thinks | If the reply takes over 0.7 s, IRA says a short "Okay." (cached, instant) and the reply follows straight after. Parents end a sentence → IRA reacts after 0.3 s of silence. |
| Silence | After 8 s, "Hello, are you still there?". After another 8 s, a polite goodbye. |
| Runaway calls | 5-minute app limit plus Exotel `TimeLimit=330s`. |
| Lost Exotel `mark` events | A timer based on the audio length moves on anyway. |
| Deepgram socket drop | Reconnects up to 3 times mid-call. |
| "Don't call me again" | The number goes on `do_not_call`, and the dashboard refuses to dial it. |
| Render redeploy during a call | SIGTERM waits up to 25 s for live calls to finish. |

## Cost per call minute (approx.)

- Deepgram STT nova-3 streaming: ~$0.008
- Deepgram TTS: only for IRA's own short sentences. The ~20 fixed script lines are synthesised once at boot and replayed for free.
- LLM via OpenRouter (Claude Haiku 5.5, $0.10 / $0.50 per million tokens): ~6 turns × ~2.5K input + ~120 output tokens, about $0.002 per call. Reasoning is off for speed, and the system prompt is prompt-cached.
- Exotel: your plan's per-minute rate.

Deepgram's $200 free credit covers thousands of demo minutes.

## Setup (about 30 minutes)

### 1. Supabase
1. Create a project, open **SQL Editor**, paste [`supabase/schema.sql`](supabase/schema.sql) and run it.
2. Copy the **Project URL** and the **service_role** key (Settings → API). The service-role key stays on the server only. RLS is on with no public policies.

### 2. API keys
- **Deepgram**: console.deepgram.com → API Keys (free $200 credit).
- **OpenRouter**: openrouter.ai → Keys. Add a few dollars of credit; a demo call costs a fraction of a cent.

### 3. Render
1. Push this folder to a GitHub repo.
2. In Render, go to **New → Blueprint**, pick the repo, and it reads [`render.yaml`](render.yaml).
3. Fill in the env vars (table below). `DASHBOARD_PASSWORD` and `STREAM_TOKEN` are generated for you; copy them from the Environment tab.
4. Use the **Starter** plan or higher. Free instances sleep, and a sleeping server can't answer a call.
5. Open `https://<your-service>.onrender.com/healthz`. It should say `"db":"supabase"` and `"lines_ready":true`.

### 4. Exotel
1. **App Bazaar → Create a new flow**:
   - **Voicebot** applet. URL: `wss://<your-service>.onrender.com/media?token=<STREAM_TOKEN>`
   - **Hangup** applet after it.
   - If you don't see the Voicebot applet, ask Exotel support to enable it for your account.
2. Save, then copy the flow's **App ID** (App Bazaar → My Apps) into `EXOTEL_APP_ID`.
3. Copy the **API key**, **API token**, **Account SID** and your **ExoPhone** (caller ID) from Settings → API.
4. Trial or unverified accounts can only call numbers you've verified in Exotel. Outbound to any number needs KYC.

### 5. Call
Open the dashboard (any username, your `DASHBOARD_PASSWORD`), enter a mobile number and press **Call now**.

## Environment variables

| Name | Example / note |
|---|---|
| `PUBLIC_URL` | `https://ira-voice-demo.onrender.com` (used for Exotel's status callback) |
| `DASHBOARD_PASSWORD` | dashboard login |
| `STREAM_TOKEN` | shared secret in the Exotel Voicebot URL and the status callback |
| `OPENROUTER_API_KEY` | |
| `LLM_MODELS` | `anthropic/claude-haiku-5.5,openai/gpt-6-luna` (primary first, then fallbacks) |
| `DEEPGRAM_API_KEY` | |
| `DEEPGRAM_STT_MODEL` | `nova-3` |
| `DEEPGRAM_TTS_VOICE` | `aura-2-thalia-en` (any Aura-2 English voice) |
| `DEEPGRAM_TTS_SPEED` | `0.9` (speaking pace; 1 = Deepgram default, lower = slower) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | from Supabase → Settings → API |
| `EXOTEL_SID`, `EXOTEL_API_KEY`, `EXOTEL_API_TOKEN` | Exotel → Settings → API |
| `EXOTEL_CALLER_ID` | your ExoPhone, e.g. `0XXXXXXXXXX` |
| `EXOTEL_APP_ID` | the flow with the Voicebot applet |
| `EXOTEL_SUBDOMAIN` | `api.exotel.com` (Singapore) or `api.in.exotel.com` (Mumbai cluster) |

For local runs, put these in a `.env` file in this folder (it's git-ignored). `npm start` loads it.

> **Local + tunnel:** a quick `cloudflared tunnel --url http://localhost:3000` gets a new random address every time it restarts. When that happens, update `PUBLIC_URL` and the Exotel Voicebot URL to the new address and restart `npm start`. Otherwise calls connect but stay silent. The server checks this: it warns at boot, and the dashboard refuses to dial while `PUBLIC_URL` doesn't reach it. A call that never gets an audio stream is marked `failed` after 90 s instead of staying on "ringing".

## Test without a phone

```bash
npm test
```

```bash
npm start
```

In a second terminal (needs `DEEPGRAM_API_KEY`, `OPENROUTER_API_KEY` and `STREAM_TOKEN` in `.env`):

```bash
npm run simulate visit
```

Scenarios are `visit`, `callback`, `fees`, `dnc` and `silent`. The simulator acts as Exotel: it speaks the parent's lines with a second Deepgram voice in real time and saves IRA's side to `sim-<scenario>.wav`. Watch the server log for per-turn latency, and the dashboard for the transcript. Without Supabase env vars, data is kept in memory only.

## Files

| File | Role |
|---|---|
| `src/server.js` | HTTP routes, dashboard auth, Exotel WebSocket, graceful shutdown |
| `src/session.js` | one live call: turn-taking, barge-in, silence, failsafe, saving |
| `src/brain.js` | OpenRouter call (strict JSON, model fallback) plus hard guards on what IRA may say |
| `src/script.js` | fixed script lines and system prompt (from intent.md) |
| `src/stt.js`, `src/tts.js` | Deepgram live STT and Aura TTS (native 8 kHz, no resampling) |
| `src/exotel.js` | outbound call API |
| `src/db.js`, `supabase/schema.sql` | Supabase storage |
| `public/index.html` | dashboard |
| `scripts/simulate.js` | fake Exotel for end-to-end tests |

## Not in the demo (on purpose)
Telugu or multi-language, bulk campaigns, scheduling the callbacks automatically, CRM integration and user accounts. These are planned for the full product.
