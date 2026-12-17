// 8 kHz 16-bit mono PCM helpers for Plivo streaming and WAV recording (no resampling, no byte-swapping; ADR-030).
export const FIRST_CHUNK = 1600;
export const CHUNK_BYTES = 3200;

const SAMPLE_RATE = 8000;
const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

/** Duration in ms of 8 kHz 16-bit mono PCM. */
export function pcmMs(pcm: Buffer | number): number {
  const bytes = typeof pcm === 'number' ? pcm : pcm.length;
  return Math.round(bytes / 16);
}

/** Splits PCM into a 1,600-byte first chunk then 3,200-byte chunks, keeping odd bytes across pushes. */
export function createChunker(): { push(b: Buffer): Buffer[]; flush(): Buffer[] } {
  let buf = Buffer.alloc(0);
  let firstSent = false;

  const target = () => (firstSent ? CHUNK_BYTES : FIRST_CHUNK);

  return {
    push(b: Buffer): Buffer[] {
      if (b.length === 0) return [];
      buf = buf.length === 0 ? Buffer.from(b) : Buffer.concat([buf, b]);
      const out: Buffer[] = [];
      while (buf.length >= target()) {
        const size = target();
        out.push(Buffer.from(buf.subarray(0, size)));
        buf = buf.subarray(size);
        firstSent = true;
      }
      return out;
    },
    flush(): Buffer[] {
      if (buf.length === 0) return [];
      const size = target();
      const padded = Buffer.alloc(size); // silence-padded so no short packet causes a gap
      buf.copy(padded);
      buf = Buffer.alloc(0);
      firstSent = true;
      return [padded];
    },
  };
}

/** Splits a complete PCM buffer into a 1,600-byte first chunk then 3,200-byte chunks, silence-padded. */
export function chunkPcm(pcm: Buffer): Buffer[] {
  if (pcm.length === 0) return [];
  const chunker = createChunker();
  return [...chunker.push(pcm), ...chunker.flush()];
}

/** Builds a 44-byte RIFF/WAVE header at 8 kHz for pcm16 or G.711 mu-law. */
export function wavHeader(o: { bytes: number; format: 'pcm16' | 'mulaw'; channels: 1 | 2 }): Buffer {
  const bits = o.format === 'mulaw' ? 8 : 16;
  const blockAlign = o.channels * (bits / 8);
  const byteRate = SAMPLE_RATE * blockAlign;
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'ascii');
  hdr.writeUInt32LE(36 + o.bytes, 4);
  hdr.write('WAVE', 8, 'ascii');
  hdr.write('fmt ', 12, 'ascii');
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(o.format === 'mulaw' ? 7 : 1, 20);
  hdr.writeUInt16LE(o.channels, 22);
  hdr.writeUInt32LE(SAMPLE_RATE, 24);
  hdr.writeUInt32LE(byteRate, 28);
  hdr.writeUInt16LE(blockAlign, 32);
  hdr.writeUInt16LE(bits, 34);
  hdr.write('data', 36, 'ascii');
  hdr.writeUInt32LE(o.bytes, 40);
  return hdr;
}

function encodeMulawSample(sample: number): number {
  const sign = (sample >> 8) & 0x80;
  let mag = sign !== 0 ? -sample : sample;
  if (mag > MULAW_CLIP) mag = MULAW_CLIP;
  mag += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (mag & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {
    // scan down to highest set bit
  }
  const mantissa = (mag >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/** Encodes 16-bit little-endian PCM to 8-bit G.711 mu-law without mutating the input. */
export function toMulaw(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / 2);
  const out = Buffer.allocUnsafe(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = encodeMulawSample(pcm.readInt16LE(i * 2));
  }
  return out;
}
