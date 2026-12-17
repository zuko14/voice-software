import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decrypt, encrypt, hmacHex, safeEqual, sha256Hex } from '../../src/lib/crypto.ts';

const k1 = Buffer.alloc(32, 1).toString('base64');
const k2 = Buffer.alloc(32, 2).toString('base64');

test('encrypt then decrypt round-trips, with a fresh nonce each time', () => {
  const a = encrypt('plivo-token ✓', k1);
  assert.equal(decrypt(a, k1), 'plivo-token ✓');
  assert.notEqual(a, encrypt('plivo-token ✓', k1));
  assert.ok(!a.includes('plivo'));
});

test('decrypt throws on a wrong key, a changed byte, or junk', () => {
  const c = encrypt('secret', k1);
  assert.throws(() => decrypt(c, k2));
  const raw = Buffer.from(c, 'base64');
  for (const i of [0, 12, raw.length - 1]) {
    const bad = Buffer.from(raw);
    bad[i] = bad[i]! ^ 1;
    assert.throws(() => decrypt(bad.toString('base64'), k1), `byte ${i}`);
  }
  assert.throws(() => decrypt('abc', k1));
});

test('a key that is not 32 bytes is refused', () => {
  assert.throws(() => encrypt('x', Buffer.alloc(16).toString('base64')));
});

test('hmacHex, sha256Hex and safeEqual', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(hmacHex('key', 'The quick brown fox jumps over the lazy dog'), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});
