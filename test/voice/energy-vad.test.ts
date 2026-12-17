import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EnergyVad } from '../../src/voice/energy-vad.ts';

function tone(ms: number, amp: number, freq = 300): Buffer {
  const samples = Math.round(ms * 8);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / 8000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  return buf;
}

function steadyNoise(ms: number, amp: number): Buffer {
  const samples = Math.round(ms * 8);
  const buf = Buffer.alloc(samples * 2);
  let state = 0x12345678;
  for (let i = 0; i < samples; i++) {
    // Deterministic LCG so tests are reproducible and constant-RMS over 20 ms windows.
    state = (state * 1664525 + 1013904223) >>> 0;
    const norm = (state / 0xffffffff) * 2 - 1;
    buf.writeInt16LE(Math.round(amp * norm), i * 2);
  }
  return buf;
}

test('EnergyVad derives time strictly from samples received, never from the wall clock', (t) => {
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => 1_700_000_000_000;

  const vad = new EnergyVad();
  vad.push(Buffer.alloc(16 * 1000)); // 1000 ms of silence pushed synchronously
  assert.equal(vad.speaking, false);
  assert.equal(vad.silenceMs, 1000);
  assert.equal(vad.speechMs, 0);
});

test('EnergyVad detects speech and tracks speechMs and silenceMs transitions', () => {
  const vad = new EnergyVad();
  vad.push(steadyNoise(400, 40)); // ~-58 dBFS noise floor
  assert.equal(vad.speaking, false);
  assert.equal(vad.silenceMs, 400);

  vad.push(tone(200, 8000)); // loud speech
  assert.equal(vad.speaking, true);
  assert.equal(vad.speechMs, 200);
  assert.equal(vad.silenceMs, 0);

  vad.push(steadyNoise(300, 40)); // back to baseline noise
  assert.equal(vad.speaking, false);
  assert.equal(vad.silenceMs, 300);
  assert.equal(vad.speechMs, 0);
});

test('A 60 ms click is not speech, while 100 ms speech is detected', () => {
  const vad = new EnergyVad();
  vad.push(steadyNoise(400, 40));
  const silenceBefore = vad.silenceMs;

  vad.push(tone(60, 20_000)); // 60 ms click = 3 windows
  assert.equal(vad.speaking, false);
  assert.equal(vad.speechMs, 0);
  assert.equal(vad.silenceMs, silenceBefore + 60);

  vad.push(steadyNoise(200, 40));
  assert.equal(vad.speaking, false);

  vad.push(tone(100, 8000)); // > 60 ms speech
  assert.equal(vad.speaking, true);
  assert.ok(vad.speechMs >= 80);
});

test('A steady fan stops counting as speech within 2 s, and louder speech still triggers over it', () => {
  const vad = new EnergyVad();
  vad.push(steadyNoise(300, 30)); // quiet room first
  vad.push(steadyNoise(2000, 2500)); // steady fan turns on (~20 dB louder, constant level)
  assert.equal(vad.speaking, false);
  assert.ok(vad.silenceMs > 0);

  // Real louder speech over the adapted fan noise floor still counts as speech
  vad.push(tone(200, 20_000));
  assert.equal(vad.speaking, true);
});

test('Frames of any size, including one byte, give the exact same result', () => {
  const clip = Buffer.concat([
    steadyNoise(300, 40),
    tone(60, 20_000),
    steadyNoise(120, 40),
    tone(240, 8000),
    steadyNoise(160, 40),
  ]);

  const runChunked = (sizes: number[]) => {
    const vad = new EnergyVad();
    let offset = 0;
    let idx = 0;
    while (offset < clip.length) {
      const n = sizes[idx % sizes.length]!;
      idx++;
      vad.push(clip.subarray(offset, offset + n));
      offset += n;
    }
    return { speaking: vad.speaking, silenceMs: vad.silenceMs, speechMs: vad.speechMs };
  };

  const baseline = runChunked([320]);
  assert.deepEqual(runChunked([1]), baseline);
  assert.deepEqual(runChunked([7, 13, 501, 2]), baseline);
  assert.deepEqual(runChunked([clip.length]), baseline);
});
