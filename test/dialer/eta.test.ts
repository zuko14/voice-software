import assert from 'node:assert/strict';
import test from 'node:test';
import { estimate } from '../../src/dialer/eta.ts';
import type { CallWindow } from '../../src/lib/time.ts';

const DEFAULT_WINDOW: CallWindow = {
  timezone: 'Asia/Kolkata',
  start: '10:00',
  end: '21:00',
  days: [1, 2, 3, 4, 5, 6],
  blackout: [],
};

function approx(actual: number, expected: number, tol = 0.02): void {
  const err = Math.abs(actual - expected) / expected;
  assert.ok(err <= tol, `expected ${actual} to be within ${tol * 100}% of ${expected} (got ${(err * 100).toFixed(2)}%)`);
}

test('estimate matches the three rows of 05 §6.2 (±2%)', () => {
  const from = new Date('2026-12-15T04:30:00Z'); // Tue 10:00 IST
  const base = {
    leads: 1000,
    refillPerSec: 1.8,
    connectRate: 0.45,
    ringSec: 12,
    talkSec: 90,
    timeoutSec: 30,
    credits: { available: 10_000, perCall: 3.5 },
    window: DEFAULT_WINDOW,
    from,
  };

  const r5 = estimate({ ...base, lines: 5 });
  approx(r5.throughput_per_min, 4.8);
  approx(r5.first_pass_minutes, 208);
  assert.equal(r5.limited_by, 'concurrency');
  assert.ok(r5.finishes_at);

  const r10 = estimate({ ...base, lines: 10 });
  approx(r10.throughput_per_min, 9.6);
  approx(r10.first_pass_minutes, 104);
  assert.equal(r10.limited_by, 'concurrency');

  const r30 = estimate({ ...base, lines: 30 });
  approx(r30.throughput_per_min, 28.8);
  approx(r30.first_pass_minutes, 35);
  assert.equal(r30.limited_by, 'concurrency');
});

test('estimate reports rate limit above 108 calls/min (refillPerSec = 1.8)', () => {
  const r = estimate({
    leads: 1000,
    lines: 150,
    refillPerSec: 1.8,
    connectRate: 0.45,
    ringSec: 12,
    talkSec: 90,
    timeoutSec: 30,
    credits: { available: 10_000, perCall: 3.5 },
    window: DEFAULT_WINDOW,
    from: new Date('2026-12-15T04:30:00Z'), // Tue 10:00 IST
  });
  approx(r.throughput_per_min, 108);
  assert.equal(r.limited_by, 'rate');
});

test('launch at 8:55 pm carries over across closed hours, weekends, and blackout dates', () => {
  // Sat 2026-12-19 20:55 IST = 15:25 UTC. Window closes at 21:00 IST (5 min left).
  // Sun 2026-12-20 is closed (days: 1..6). Mon 2026-12-21 is a blackout date.
  // So remaining 30 min must run Tue 2026-12-22 10:00 -> 10:30 IST (04:30 -> 05:00 UTC).
  const r = estimate({
    leads: 1000,
    lines: 30,
    refillPerSec: 1.8,
    connectRate: 0.45,
    ringSec: 12,
    talkSec: 90,
    timeoutSec: 30,
    credits: { available: 10_000, perCall: 3.5 },
    window: { ...DEFAULT_WINDOW, blackout: ['2026-12-21'] },
    from: new Date('2026-12-19T15:25:00Z'), // Sat 20:55 IST
  });
  assert.equal(r.limited_by, 'window');
  assert.ok(r.finishes_at);
  // 5 min on Sat, 29.67 min on Tue 10:00 IST -> Tue ~10:29:40 IST (~04:59:40 UTC)
  const expectedUtc = Date.parse('2026-12-22T04:59:40Z');
  assert.ok(Math.abs(r.finishes_at.getTime() - expectedUtc) < 60_000, `got ${r.finishes_at.toISOString()}`);
});

test('estimate flags limited_by credits when available credits fall short, and handles 0 leads', () => {
  const low = estimate({
    leads: 1000,
    lines: 10,
    refillPerSec: 1.8,
    connectRate: 0.45,
    ringSec: 12,
    talkSec: 90,
    timeoutSec: 30,
    credits: { available: 410, perCall: 3.5 },
    window: DEFAULT_WINDOW,
    from: new Date('2026-12-15T04:30:00Z'),
  });
  assert.equal(low.limited_by, 'credits');

  const zero = estimate({
    leads: 0,
    lines: 10,
    refillPerSec: 1.8,
    connectRate: 0.45,
    ringSec: 12,
    talkSec: 90,
    timeoutSec: 30,
    credits: { available: 410, perCall: 3.5 },
    window: DEFAULT_WINDOW,
    from: new Date('2026-12-15T04:30:00Z'),
  });
  assert.equal(zero.first_pass_minutes, 0);
  assert.equal(zero.finishes_at, null);
});
