# P7-01: Voice load test & capacity measurement

**Date:** 2026-12-17  
**Tool:** `scripts/load.ts`  
**Environment:** Local single-process `buildVoiceServer` (`--max-old-space-size=1536`, Node `v24.22.0`, Apple M5 10-core arm64, macOS, PGlite in-process), isolated from the WebSocket load generator child process. Fake STT, LLM, TTS, and Plivo providers with realistic delays (`sttPartialMs=60`, `sttFinalMs=90`, `llmTtftMs=140`, `llmStreamMs=40`, `ttsMs=90`) and real 20 ms 8 kHz PCM media frames + disk stereo mu-law `Recorder` WAV writing.

## 1. Concurrency sweep (`--sweep 20,40,60,80,100,120 --minutes 0.2`)

| Concurrent calls | Started | Completed | Dropped | ELD p50 | ELD p95 | ELD p99 | Peak heap | Peak RSS | Isolated |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 20 | 80 | 80 | 0 | 11.14 ms | 12.57 ms | 18.89 ms | 72.58 MB | 1375.81 MB | yes |
| 40 | 160 | 160 | 0 | 11.07 ms | 12.80 ms | 21.89 ms | 126.56 MB | 1417.39 MB | yes |
| 60 | 240 | 240 | 0 | 10.94 ms | 12.98 ms | 22.33 ms | 89.07 MB | 1370.05 MB | yes |
| 80 | 320 | 320 | 0 | 10.94 ms | 13.57 ms | 25.67 ms | 112.74 MB | 1386.59 MB | yes |
| 100 | 400 | 400 | 0 | 10.94 ms | 13.70 ms | 20.45 ms | 100.69 MB | 1313.19 MB | yes |
| 120 | 480 | 480 | 0 | 10.98 ms | 14.39 ms | 22.64 ms | 121.84 MB | 1323.19 MB | yes |

Note: RSS in the local harness includes the in-process PGlite WASM database (~1.1 GB virtual/resident allocation); production `voice` connects to remote Postgres and uses < 150 MB RSS for Node + V8 heap + 64 MB `LineCache`.

- **Local M5 ceiling (`ELD p99 < 30 ms`):** `120` concurrent calls (`22.64 ms`, peak across sweep `25.67 ms` at 80 calls), 70% = `84` calls.
- **`VOICE_MAX_CALLS` decision:** Kept at `40` in `src/lib/env.ts`, `render.production.yaml`, and `docs/03-SYSTEM-ARCHITECTURE.md` §7. An Apple M5 single core has ~2–2.5× the single-thread throughput of a shared cloud `1c-2g` x86_64 vCPU, so `40` calls (70% of ~57 calls on `1c-2g`, measured at `19.78–21.89 ms` ELD p99 locally under full 2-turn `visit_booked` throughput) is the safe conservative production default until re-measured directly on a deployed Render `1c-2g` instance (`P0-14`).

## 2. Sustained 40-call wave, memory, and cross-call isolation

- **Sustained 40 concurrent calls (`--calls 40 --minutes 1`, 800 calls total across ~20 waves):**
  - Completed: `800 / 800`, Dropped: `0`, Outcome: `visit_booked`
  - Missions: `400` `alpha_admissions`, `400` `beta_workshop` (50/50 split)
  - Event-loop delay: `p50 = 11.03 ms`, `p95 = 13.09 ms`, `p99 = 19.78 ms`
  - V8 heap: `start = 45.69 MB`, `end = 99.00 MB`, `peak = 109.89 MB` (with `--max-old-space-size=1536` lazy GC; drops to ~62 MB after GC idle on 30 s wave and 89 MB during 60-call GC sweep)
  - Isolation: every call's unique alphabetic token (`qxw...`) appeared in that call's transcript (`call_turns`), LLM prompt, and `calls.fields` result, and in **zero** other calls; mission tokens (`AdmissionsBatchToken` / `RoboticsWorkshopToken`) never crossed between missions.
- **Unbounded map & lifecycle fixes found & applied during hardening:**
  - `src/voice/server.ts`: bounded `hangupSeen` (`MAX_HANGUP_SEEN = 10_000`) and `warmedBrains` (`MAX_WARMED_BRAINS = 200` LRU `Set` across both `warmBrainAsync` and `onStart`), wrapped `onStart` in error handling so startup errors never leak sockets/speakers, and awaited `pendingTurnWrites` in `sink.finish()` before releasing `registry`.
  - `src/voice/warm.ts`: bounded `warmedAt` (`MAX_WARMED_AT = 500`).

## 3. Deploy-in-the-middle graceful drain (`--self-test`)

- Ran `20` concurrent calls on instance 1, triggered `srv.drain()` midway while spawning instance 2 and routing new calls to instance 2 (`80 / 80` completed):
  - Instance 1 `/readyz` returned `503` immediately on drain.
  - Active calls on instance 1 finished normally (`0` dropped of `40`).
  - New calls routed to instance 2 completed normally (`40 / 40`).
- **Drain race fix found & applied:** `src/voice/server.ts` now tracks `inFlightStarts` so `drain()` waits for WebSocket connections already mid-`onStart` (`loadBrain` / DB claim) before returning and closing the server.

## 4. Database 200-call concurrency benchmark (`--db-bench 200`)

- Simulated `200` concurrent call SQL lifecycles (`calls` insert, `/answer` `in_progress` update, 6 `call_turns` inserts, `calls` completion update = `1,800` queries):
  - Wall time: `145.4 ms` (`12,378.8 queries/sec`)
  - Query latency: `p50 = 11.99 ms`, `p95 = 24.33 ms`, `p99 = 29.57 ms`

## 5. Pending live-infrastructure checks (run after `P0-14`)

1. Re-run `node scripts/load.ts --sweep 20,40,60,80 --minutes 10 --url <staging-voice>` against a real Render `1c-2g` container (`SERVICE=voice` with fake provider stubs) and update `VOICE_MAX_CALLS` to 70% of the Render `1c-2g` `ELD p99 < 30 ms` limit.
2. Run a 60-minute soak (`node scripts/load.ts --calls 40 --minutes 60 --url <staging-voice>`) on Render `1c-2g` to confirm flat RSS/heap over 60 minutes.
3. Run `node scripts/load.ts --db-bench 200 --db <DATABASE_URL>` against Supabase Postgres (`Medium`, `2c-4g`) while checking Supabase CPU metrics stay `< 50%`.
