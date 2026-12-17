import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_BYTES, FIRST_CHUNK, chunkPcm, createChunker, pcmMs, toMulaw, wavHeader } from '../../src/voice/audio.ts';

test('chunkPcm ports prototype padding with 1600-byte first chunk then 3200-byte chunks', () => {
  assert.deepEqual(chunkPcm(Buffer.alloc(0)), []);

  const chunks = chunkPcm(Buffer.alloc(7000, 1));
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0]?.length, FIRST_CHUNK);
  assert.equal(chunks[1]?.length, CHUNK_BYTES);
  assert.equal(chunks[2]?.length, CHUNK_BYTES);
  assert.equal(chunks[2]?.[2199], 1);
  assert.equal(chunks[2]?.[2200], 0);

  for (const c of chunks) {
    assert.equal(c.length % 320, 0);
    assert.ok(c.length <= 12_000);
  }
});

test('chunkPcm pads short buffers to FIRST_CHUNK and never exceeds 12,000 bytes', () => {
  const short = chunkPcm(Buffer.alloc(500, 7));
  assert.equal(short.length, 1);
  assert.equal(short[0]?.length, FIRST_CHUNK);
  assert.equal(short[0]?.[499], 7);
  assert.equal(short[0]?.[500], 0);

  const large = chunkPcm(Buffer.alloc(50_000, 3));
  assert.equal(large[0]?.length, FIRST_CHUNK);
  for (let i = 1; i < large.length; i++) assert.equal(large[i]?.length, CHUNK_BYTES);
  for (const c of large) {
    assert.equal(c.length % 320, 0);
    assert.ok(c.length <= 12_000);
  }
});

test('chunkPcm preserves little-endian L16 byte order without swapping', () => {
  const pcm = Buffer.alloc(1600);
  pcm.writeInt16LE(0x1234, 0);
  pcm.writeInt16LE(-0x1234, 2);
  const [chunk] = chunkPcm(pcm);
  assert.equal(chunk?.[0], 0x34);
  assert.equal(chunk?.[1], 0x12);
  assert.equal(chunk?.readInt16LE(0), 0x1234);
  assert.equal(chunk?.readInt16LE(2), -0x1234);
});

test('pcmMs calculates 8 kHz 16-bit mono duration from bytes or Buffer', () => {
  assert.equal(pcmMs(0), 0);
  assert.equal(pcmMs(320), 20);
  assert.equal(pcmMs(1600), 100);
  assert.equal(pcmMs(Buffer.alloc(3200)), 200);
});

test('createChunker keeps odd bytes across pushes and matches chunkPcm on flush', () => {
  const source = Buffer.alloc(5333);
  for (let i = 0; i < source.length; i++) source[i] = (i * 17 + 3) & 0xff;

  const chunker = createChunker();
  const streamed: Buffer[] = [];
  const stepSizes = [1, 3, 7, 1590, 2, 17, 999];
  let offset = 0;
  let stepIdx = 0;
  while (offset < source.length) {
    const size = stepSizes[stepIdx % stepSizes.length]!;
    stepIdx++;
    streamed.push(...chunker.push(source.subarray(offset, offset + size)));
    offset += size;
  }
  streamed.push(...chunker.flush());
  assert.deepEqual(chunker.flush(), []);

  const expected = chunkPcm(source);
  assert.equal(streamed.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(streamed[i]?.length, expected[i]?.length);
    assert.equal(streamed[i]?.equals(expected[i]!), true);
    assert.ok(streamed[i]!.length <= 12_000);
    assert.equal(streamed[i]!.length % 320, 0);
  }
});

test('wavHeader builds valid 44-byte RIFF headers for pcm16 mono and mulaw stereo', () => {
  const pcmHdr = wavHeader({ bytes: 1600, format: 'pcm16', channels: 1 });
  assert.equal(pcmHdr.length, 44);
  assert.equal(pcmHdr.toString('ascii', 0, 4), 'RIFF');
  assert.equal(pcmHdr.readUInt32LE(4), 36 + 1600);
  assert.equal(pcmHdr.toString('ascii', 8, 12), 'WAVE');
  assert.equal(pcmHdr.toString('ascii', 12, 16), 'fmt ');
  assert.equal(pcmHdr.readUInt32LE(16), 16);
  assert.equal(pcmHdr.readUInt16LE(20), 1);
  assert.equal(pcmHdr.readUInt16LE(22), 1);
  assert.equal(pcmHdr.readUInt32LE(24), 8000);
  assert.equal(pcmHdr.readUInt32LE(28), 16000);
  assert.equal(pcmHdr.readUInt16LE(32), 2);
  assert.equal(pcmHdr.readUInt16LE(34), 16);
  assert.equal(pcmHdr.toString('ascii', 36, 40), 'data');
  assert.equal(pcmHdr.readUInt32LE(40), 1600);

  const mulawHdr = wavHeader({ bytes: 800, format: 'mulaw', channels: 2 });
  assert.equal(mulawHdr.length, 44);
  assert.equal(mulawHdr.readUInt32LE(4), 36 + 800);
  assert.equal(mulawHdr.readUInt16LE(20), 7);
  assert.equal(mulawHdr.readUInt16LE(22), 2);
  assert.equal(mulawHdr.readUInt32LE(24), 8000);
  assert.equal(mulawHdr.readUInt32LE(28), 16000);
  assert.equal(mulawHdr.readUInt16LE(32), 2);
  assert.equal(mulawHdr.readUInt16LE(34), 8);
  assert.equal(mulawHdr.readUInt32LE(40), 800);
});

test('toMulaw encodes s16le samples to G.711 mu-law without mutating input', () => {
  const pcm = Buffer.alloc(8);
  pcm.writeInt16LE(0, 0);
  pcm.writeInt16LE(-1, 2);
  pcm.writeInt16LE(32767, 4);
  pcm.writeInt16LE(-32768, 6);
  const snapshot = Buffer.from(pcm);

  const ulaw = toMulaw(pcm);
  assert.equal(ulaw.length, 4);
  assert.equal(ulaw[0], 0xff);
  assert.equal(ulaw[1], 0x7f);
  assert.equal(ulaw[2], 0x80);
  assert.equal(ulaw[3], 0x00);
  assert.equal(pcm.equals(snapshot), true);
});
