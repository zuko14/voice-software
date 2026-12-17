import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localParts, nextAllowed, type CallWindow } from '../../src/lib/time.ts';

const IST: CallWindow = { timezone: 'Asia/Kolkata', start: '09:00', end: '19:00', days: [1, 2, 3, 4, 5], blackout: [] };
const iso = (d: Date) => d.toISOString();

test('localParts gives local date, time and ISO weekday', () => {
  assert.deepEqual(localParts(new Date('2026-12-12T16:30:00Z'), 'Asia/Kolkata'), { date: '2026-12-12', time: '22:00', isoDay: 6 });
  assert.deepEqual(localParts(new Date('2026-12-13T20:00:00Z'), 'Asia/Kolkata'), { date: '2026-12-14', time: '01:30', isoDay: 1 });
  assert.equal(localParts(new Date('2026-12-13T12:00:00Z'), 'UTC').isoDay, 7);
});

test('inside the window returns the same instant', () => {
  const at = new Date('2026-12-14T05:00:00Z'); // Monday 10:30 IST
  assert.equal(iso(nextAllowed(at, IST)), iso(at));
});

test('Saturday night waits for Monday morning', () => {
  assert.equal(iso(nextAllowed(new Date('2026-12-12T16:30:00Z'), IST)), '2026-12-14T03:30:00.000Z');
});

test('before opening waits for today; after closing waits for tomorrow', () => {
  assert.equal(iso(nextAllowed(new Date('2026-12-13T21:30:00Z'), IST)), '2026-12-14T03:30:00.000Z'); // Mon 03:00 IST
  assert.equal(iso(nextAllowed(new Date('2026-12-14T13:30:00Z'), IST)), '2026-12-15T03:30:00.000Z'); // Mon 19:00 IST (end is exclusive)
});

test('a blackout date is skipped', () => {
  const w = { ...IST, blackout: ['2026-12-14'] };
  assert.equal(iso(nextAllowed(new Date('2026-12-12T16:30:00Z'), w)), '2026-12-15T03:30:00.000Z');
  assert.equal(iso(nextAllowed(new Date('2026-12-14T05:00:00Z'), w)), '2026-12-15T03:30:00.000Z'); // inside hours but blacked out
});

test('another time zone, including daylight saving', () => {
  const ny: CallWindow = { timezone: 'America/New_York', start: '09:00', end: '17:00', days: [1, 2, 3, 4, 5, 6, 7], blackout: [] };
  assert.equal(iso(nextAllowed(new Date('2026-12-13T10:00:00Z'), ny)), '2026-12-13T14:00:00.000Z'); // EST, UTC-5
  assert.equal(iso(nextAllowed(new Date('2026-07-01T10:00:00Z'), ny)), '2026-07-01T13:00:00.000Z'); // EDT, UTC-4
  assert.equal(iso(nextAllowed(new Date('2026-03-07T23:00:00Z'), ny)), '2026-03-08T13:00:00.000Z'); // opening after the spring-forward night
});

test('a window that can never open throws instead of looping', () => {
  assert.throws(() => nextAllowed(new Date('2026-12-12T16:30:00Z'), { ...IST, days: [] }));
});
