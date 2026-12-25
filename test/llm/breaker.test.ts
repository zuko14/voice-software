import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Breaker } from '../../src/llm/breaker.ts';

const clock = () => { let t = 1_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

test('3 failures within 30 s open it; failures spread over more than 30 s do not', () => {
  const c = clock();
  const b = new Breaker('x', c.now);
  b.fail(); c.advance(20_000); b.fail(); c.advance(20_000); b.fail(); // first one is 40 s old
  assert.equal(b.state(), 'closed');
  c.advance(1000); b.fail(); // 3 inside the last 30 s again
  assert.equal(b.state(), 'open');
  assert.equal(b.allow(), false);
});

test('half-opens after 30 s with exactly one probe; a good probe closes, a bad one reopens', () => {
  const c = clock();
  const b = new Breaker('x', c.now);
  b.fail(); b.fail(); b.fail();
  c.advance(29_999);
  assert.equal(b.allow(), false);
  c.advance(1);
  assert.equal(b.state(), 'half_open');
  assert.equal(b.allow(), true);
  assert.equal(b.allow(), false); // the probe is out
  b.fail();
  assert.equal(b.state(), 'open');
  c.advance(30_000);
  assert.equal(b.allow(), true);
  b.ok(100);
  assert.equal(b.state(), 'closed');
  assert.equal(b.allow(), true);
});

test('p95 first-byte above 2500 ms over 20 calls opens it; at 2500 or with 19 calls it stays closed', () => {
  const c = clock();
  const slow = new Breaker('x', c.now);
  for (let i = 0; i < 19; i++) slow.ok(5000);
  assert.equal(slow.state(), 'closed'); // not 20 calls yet
  slow.ok(5000);
  assert.equal(slow.state(), 'open');

  const edge = new Breaker('x', c.now);
  for (let i = 0; i < 20; i++) edge.ok(2500);
  assert.equal(edge.state(), 'closed');

  const one = new Breaker('x', c.now); // 1 slow call in 20 is under the 95th percentile
  for (let i = 0; i < 19; i++) one.ok(100);
  one.ok(9000);
  assert.equal(one.state(), 'closed');

  const two = new Breaker('x', c.now); // 2 slow calls in 20 push p95 over the limit
  for (let i = 0; i < 18; i++) two.ok(100);
  two.ok(9000); two.ok(9000);
  assert.equal(two.state(), 'open');
});

test('a success does not erase recent failures', () => {
  const c = clock();
  const b = new Breaker('x', c.now);
  b.fail(); b.fail(); b.ok(50); b.fail();
  assert.equal(b.state(), 'open');
});

test('a probe that never reports back does not keep the breaker shut for ever', () => {
  const c = clock();
  const b = new Breaker('x', c.now);
  b.fail(); b.fail(); b.fail();
  c.advance(30_000);
  assert.equal(b.allow(), true);
  c.advance(29_999);
  assert.equal(b.allow(), false);
  c.advance(1);
  assert.equal(b.allow(), true); // the lost probe is written off after 30 s
});

test('ok(null) proves the provider is up without a first-byte sample', () => {
  const c = clock();
  const b = new Breaker('x', c.now);
  for (let i = 0; i < 40; i++) b.ok(null);
  for (let i = 0; i < 19; i++) b.ok(5000);
  assert.equal(b.state(), 'closed'); // only 19 samples
  b.ok(5000);
  assert.equal(b.state(), 'open');
  c.advance(30_000);
  b.allow();
  b.ok(null);
  assert.equal(b.state(), 'closed');
});
