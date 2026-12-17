# Golden Simulator Audio

This directory is the golden audio fixture location for `scripts/simulate.ts` (P2-10) and audio replay tests (P6-06).

- **Format:** 8 kHz, mono (`1` channel), signed 16-bit little-endian (`s16le`) PCM or RIFF/WAVE matching Plivo's `audio/x-l16;rate=8000` stream.
- **Caching:** When `scripts/simulate.ts` runs, customer speech is synthesised once per `(text, lang)` hash into the simulator cache directory and reused across runs (`--runs N`) without repeating TTS calls.
- **Offline mode:** `scripts/simulate.ts --offline` (used by `test/voice/simulate.test.ts`) synthesises deterministic 8 kHz test tones locally and never calls paid APIs or commits large binary fixtures to git.
