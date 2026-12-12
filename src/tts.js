import { LINES } from './script.js';

const VOICE = process.env.DEEPGRAM_TTS_VOICE || 'aura-2-thalia-en';
// Slightly slower than default so parents on a phone line catch every word.
const SPEED = process.env.DEEPGRAM_TTS_SPEED || '0.9';
const lineCache = new Map();
const textCache = new Map(); // repeated short phrases ("Sorry, could you say that again?") synth once

// Deepgram Aura → raw 16-bit 8 kHz mono PCM, exactly what Exotel plays. No resampling.
export async function synth(text, { signal } = {}) {
  const url = `https://api.deepgram.com/v1/speak?model=${VOICE}&encoding=linear16&sample_rate=8000&container=none&speed=${SPEED}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`deepgram tts ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1600) throw new Error('deepgram tts: empty audio');
  return buf;
}

async function withRetry(fn) {
  try { return await fn(); } catch { await new Promise((r) => setTimeout(r, 500)); return fn(); }
}

export async function warmLines() {
  const keys = Object.keys(LINES);
  for (let i = 0; i < keys.length; i += 4) {
    await Promise.all(keys.slice(i, i + 4).map(async (k) => lineCache.set(k, await withRetry(() => synth(LINES[k])))));
  }
  return keys.length;
}

export const linesReady = () => lineCache.size === Object.keys(LINES).length;

export async function lineAudio(key) {
  if (!lineCache.has(key)) lineCache.set(key, await withRetry(() => synth(LINES[key])));
  return lineCache.get(key);
}

export async function textAudio(text, opts) {
  if (textCache.has(text)) return textCache.get(text);
  const buf = await withRetry(() => synth(text, opts));
  if (textCache.size > 300) textCache.delete(textCache.keys().next().value);
  textCache.set(text, buf);
  return buf;
}
