import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { normalizePhone } from '../../src/lib/phone.ts';
import { createLog, maskPhone } from '../../src/lib/log.ts';

test('normalizePhone accepts every prototype format and returns E.164', () => {
  for (const ok of ['9876543210', '09876543210', '919876543210', '+91 98765-43210', '091 9876543210', '+91 (98765) 43210', ' 98765.43210 '])
    assert.equal(normalizePhone(ok), '+919876543210', ok);
});

test('normalizePhone reads Telugu, Devanagari and mixed digits', () => {
  assert.equal(normalizePhone('౯౮౭౬౫౪౩౨౧౦'), '+919876543210');
  assert.equal(normalizePhone('+९१ ९८७६५ ४३२१०'), '+919876543210');
  assert.equal(normalizePhone('98765 ౪౩౨౧౦'), '+919876543210');
});

test('normalizePhone rejects landlines, short, long, junk and non-strings', () => {
  for (const bad of ['', '12345', '5876543210', '98765432101', 'abc', '1234567890', '987654321', '011 2345 6789', '044 2345 6789', '+1 415 555 0100', '98765x43210'])
    assert.equal(normalizePhone(bad), null, bad);
  assert.equal(normalizePhone(null as never), null);
  assert.equal(normalizePhone(undefined as never), null);
});

test('maskPhone keeps the country code and last four digits', () => {
  assert.equal(maskPhone('+919876543210'), '+91******3210');
  assert.equal(maskPhone('9876543210'), '******3210');
  assert.equal(maskPhone('123'), '***');
});

function capture() {
  const lines: string[] = [];
  const dest = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
  return { log: createLog(dest), out: () => lines.join('') };
}

test('logs never contain a full phone number', () => {
  const { log, out } = capture();
  log.info({ phone: '+919876543210', lead: { phone: '09876543211', name: 'Asha' }, note: 'call +91 98765 43212 now', list: ['9876543213'] },
    'dialing +919876543214 for 9876543215');
  const text = out();
  for (const n of ['9876543210', '9876543211', '9876543212', '9876543213', '9876543214', '9876543215'])
    assert.ok(!text.replace(/\s/g, '').includes(n), `leaked ${n}: ${text}`);
  assert.match(text, /\+91\*{6}3210/);
  assert.match(text, /Asha/);
});

test('logs keep ids, uuids and timestamps untouched', () => {
  const { log, out } = capture();
  const id = '550e8400-e29b-41d4-a716-446655440000';
  log.info({ call_id: id, started: 1765600000000 }, 'ok');
  assert.ok(out().includes(id));
  assert.ok(out().includes('1765600000000'));
});
