# IRA Voice Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Outbound AI telecaller demo (Exotel → Deepgram STT → Claude Haiku → Deepgram TTS) with a dashboard and Supabase logging.
**Architecture:** One Node 24 ESM service (node:http + ws). Each call gets one `CallSession` that owns the Exotel socket, a Deepgram live socket, the turn logic and the DB row.
**Tech Stack:** Node 24, `ws`, `@anthropic-ai/sdk` (claude-haiku-5-5, structured outputs via zod), `@supabase/supabase-js`, Deepgram REST/WS via fetch/ws, `node:test`.
**Spec:** docs/superpowers/specs/2026-11-26-ira-voice-demo-design.md

## Global Constraints
- Audio: 16-bit LE mono PCM 8000 Hz both ways; outgoing chunks exactly 3200 bytes (last chunk zero-padded to a multiple of 320).
- No Claude sampling params; thinking disabled, effort low; no prefill; cached system prompt.
- Fees are spoken only through the `fees` fixed line, and only when the parent asks.
- Service-role key is used only on the server; RLS on, no policies.

## Review Focus
- Parent speaks while IRA is mid-sentence → `clear` sent, IRA stops, new turn handled (test: session barge-in).
- Parent speaks again while Claude is still thinking → the old reply is discarded and the merged text is answered (test: stale turn dropped).
- Claude/Deepgram error or timeout → the error line plays, outcome `error_callback`, socket closed (test: brain failure path).
- Silence after IRA speaks → nudge once, then polite end (test: fake timers).
- Number on the do-not-call list → `/api/calls` refuses with 409 (test: phone + dnc check).

## Tasks
1. `src/audio.js` `chunkPcm(buf) -> Buffer[]` + test.
2. `src/phone.js` `normalizeIndianMobile(s) -> string|null` + test.
3. `src/script.js` fixed lines, `greetingKey(date)`, `SYSTEM_PROMPT`; `src/brain.js` `nextTurn({history, fields, userText, signal}) -> {parts, fields, outcome, end_call}` with zod schema and `sanitizeTurn` + test.
4. `src/tts.js` `synth(text) -> Buffer`, `warmLines()`, `lineAudio(key)`; `src/stt.js` `openStt({onInterim,onFinal,onUtteranceEnd}) -> {send, close}`.
5. `src/db.js` call row helpers; `supabase/schema.sql`.
6. `src/session.js` `CallSession` (turn-taking, barge-in, silence, guards, persistence) + test with fakes.
7. `src/exotel.js` `placeCall(phone)`; `src/server.js` routes + ws; `public/index.html`.
8. `scripts/simulate.js` fake Exotel; `render.yaml`; README with Exotel setup.
