// Exotel wants outgoing media in chunks that are multiples of 320 bytes, min 3200 (= 200 ms @ 8 kHz 16-bit).
export const CHUNK_BYTES = 3200;

export function chunkPcm(buf) {
  const chunks = [];
  for (let i = 0; i < buf.length; i += CHUNK_BYTES) {
    let c = buf.subarray(i, i + CHUNK_BYTES);
    if (c.length < CHUNK_BYTES) {
      const padded = Buffer.alloc(CHUNK_BYTES); // pad with silence so no short packet causes a gap
      c.copy(padded);
      c = padded;
    }
    chunks.push(c);
  }
  return chunks;
}

// Duration in ms of 8 kHz 16-bit mono PCM.
export const pcmMs = (bytes) => Math.round(bytes / 16);
