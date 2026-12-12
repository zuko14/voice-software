import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkPcm, CHUNK_BYTES } from '../src/audio.js';
import { normalizeIndianMobile } from '../src/phone.js';

test('chunkPcm splits into 3200-byte chunks and pads the tail with silence', () => {
  const chunks = chunkPcm(Buffer.alloc(7000, 1));
  assert.equal(chunks.length, 3);
  for (const c of chunks) assert.equal(c.length, CHUNK_BYTES);
  assert.equal(chunks[2][599], 1);
  assert.equal(chunks[2][600], 0);
  assert.deepEqual(chunkPcm(Buffer.alloc(0)), []);
});

test('normalizeIndianMobile', () => {
  for (const ok of ['9876543210', '09876543210', '919876543210', '+91 98765-43210'])
    assert.equal(normalizeIndianMobile(ok), '09876543210');
  for (const bad of ['', '12345', '5876543210', '98765432101', 'abc', null])
    assert.equal(normalizeIndianMobile(bad), null);
});
