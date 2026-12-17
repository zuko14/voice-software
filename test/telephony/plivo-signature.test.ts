import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plivoSignature, verifyPlivo } from '../../src/telephony/plivo-signature.ts';

// Both vectors are the ones in 06 §5.1, checked there against Plivo's own Node SDK.
const token = 'test_token';
const nonce = '12345';
const postUrl = 'https://voice.example.com/plivo/0b6f/answer';
const form = { CallUUID: 'u-1', From: '919876543210', CallStatus: 'in-progress' };
const POST_SIG = '166ONHPGx8FaFTkiVC+vgLCucc1B77756Pdtxk4A1e8=';
const GET_SIG = 'Eug1e/hoA/o0+Rpu6oUAJ9Ph+eRPVeCxzjtyEfQSQy8=';
const getUrl = `${postUrl}?b=2&a=1`;

const post = (o: Partial<Parameters<typeof verifyPlivo>[0]> = {}) => verifyPlivo({ token, method: 'POST', url: postUrl, params: form, signature: POST_SIG, nonce, ...o });

test('plivoSignature gives the two documented test vectors', () => {
  assert.equal(plivoSignature({ token, method: 'POST', url: postUrl, params: form, nonce }), POST_SIG);
  assert.equal(plivoSignature({ token, method: 'GET', url: getUrl, nonce }), GET_SIG);
});

test('the form is sorted, repeated fields are all used, and a GET ignores any form', () => {
  const a = plivoSignature({ token, method: 'POST', url: postUrl, params: { b: ['2', '1'], a: 'x' }, nonce });
  assert.equal(a, plivoSignature({ token, method: 'POST', url: postUrl, params: { a: 'x', b: ['1', '2'] }, nonce }));
  assert.equal(plivoSignature({ token, method: 'GET', url: getUrl, params: { z: '1' }, nonce }), GET_SIG);
});

test('verifyPlivo accepts the right signature for a POST and for a GET', () => {
  assert.equal(post(), true);
  assert.equal(verifyPlivo({ token, method: 'GET', url: getUrl, signature: GET_SIG, nonce }), true);
});

test('two signatures in one header (a token being rotated): one match is enough, in either place', () => {
  assert.equal(post({ signature: `AAAA, ${POST_SIG}` }), true);
  assert.equal(post({ signature: `${POST_SIG},AAAA` }), true);
  assert.equal(post({ signature: 'AAAA, BBBB' }), false);
});

test('a wrong token, a changed field, a changed url, a changed nonce, a changed method are all refused', () => {
  assert.equal(post({ token: 'other_token' }), false);
  assert.equal(post({ params: { ...form, From: '919876543211' } }), false);
  assert.equal(post({ params: { ...form, Extra: '1' } }), false);
  assert.equal(post({ url: 'https://voice.example.com/plivo/0b6f/hangup' }), false);
  assert.equal(post({ nonce: '12346' }), false);
  assert.equal(post({ method: 'GET' }), false);
});

test('a missing header or nonce is false, and nothing ever throws', () => {
  assert.equal(post({ signature: undefined }), false);
  assert.equal(post({ nonce: undefined }), false);
  assert.equal(post({ signature: '' }), false);
  assert.equal(post({ nonce: '' }), false);
  assert.equal(post({ signature: ' , ,' }), false);
  assert.equal(post({ signature: 'x'.repeat(10_000) }), false); // not the length of a real signature: compared safely, not thrown on
  assert.equal(post({ url: 'not a url' }), false);
  assert.equal(post({ token: '' }), false);
});

test('the comparison is the constant-time one', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../../src/telephony/plivo-signature.ts', import.meta.url), 'utf8');
  assert.match(src, /safeEqual\(/);
});
