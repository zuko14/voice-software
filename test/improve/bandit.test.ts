import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, probBetter } from '../../src/improve/bandit.ts';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('probBetter computes Beta(1,1) posterior comparison accurately with optional margin', () => {
  assert.ok(Math.abs(probBetter({ n: 0, wins: 0 }, { n: 0, wins: 0 }) - 0.5) < 1e-6);
  assert.ok(Math.abs(probBetter({ n: 100, wins: 20 }, { n: 100, wins: 20 }) - 0.5) < 1e-6);

  // Complementary symmetry when margin = 0
  const p1 = probBetter({ n: 40, wins: 8 }, { n: 40, wins: 14 });
  const p2 = probBetter({ n: 40, wins: 14 }, { n: 40, wins: 8 });
  assert.ok(Math.abs(p1 + p2 - 1) < 1e-6);
  assert.ok(p1 > 0.9);

  // Negative margin (-2 percentage points) increases P(b > a + margin)
  const exact = probBetter({ n: 300, wins: 60 }, { n: 300, wins: 60 }, 0);
  const relaxed = probBetter({ n: 300, wins: 60 }, { n: 300, wins: 60 }, -0.02);
  assert.ok(relaxed > exact);
  assert.ok(relaxed > 0.7 && relaxed < 0.85);

  // Extreme margins & clamped wins
  assert.equal(probBetter({ n: 10, wins: 5 }, { n: 10, wins: 5 }, 1), 0);
  assert.equal(probBetter({ n: 10, wins: 5 }, { n: 10, wins: 5 }, -1), 1);
  assert.ok(probBetter({ n: 10, wins: -2 }, { n: 10, wins: 15 }) > 0.999);

  // Asymmetric sample sizes (e.g. day-1 watch vs 30-day baseline) stay exact and symmetric
  const asym1 = probBetter({ n: 0, wins: 0 }, { n: 5000, wins: 1000 });
  const asym2 = probBetter({ n: 5000, wins: 1000 }, { n: 0, wins: 0 });
  assert.ok(Math.abs(asym1 - 1001 / 5002) < 1e-5, `expected ~0.20012, got ${asym1}`);
  assert.ok(Math.abs(asym1 + asym2 - 1) < 1e-6);

  const asymMargin1 = probBetter({ n: 1, wins: 0 }, { n: 2000, wins: 400 }, -0.02);
  const asymMargin2 = probBetter({ n: 2000, wins: 400 }, { n: 1, wins: 0 }, 0.02);
  assert.ok(Math.abs(asymMargin1 + asymMargin2 - 1) < 1e-6);
});

test('decide enforces share schedule, early stopping rules, critical violations, and latency spikes', () => {
  const base = {
    control: { n: 100, wins: 20 },
    candidate: { n: 20, wins: 4 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 820 },
  };

  // Share ramp: 10% < 50, 25% [50, 150), 50% >= 150
  const d10 = decide(base);
  assert.equal(d10.action, 'continue');
  assert.equal(d10.share, 0.1);

  const d25 = decide({ ...base, candidate: { n: 50, wins: 10 } });
  assert.equal(d25.action, 'continue');
  assert.equal(d25.share, 0.25);

  const d50 = decide({ ...base, candidate: { n: 150, wins: 35 } });
  assert.equal(d50.action, 'continue');
  assert.equal(d50.share, 0.5);

  // Even a huge lead at n=150 continues until n >= 200
  const dWait200 = decide({
    control: { n: 200, wins: 40 },
    candidate: { n: 150, wins: 75 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 800 },
  });
  assert.equal(dWait200.action, 'continue');
  assert.equal(dWait200.share, 0.5);

  // Critical violation rolls back immediately even at n=1
  const dCrit = decide({
    control: { n: 100, wins: 20 },
    candidate: { n: 1, wins: 1 },
    criticalViolations: 1,
    contentP95: { control: 800, candidate: 700 },
  });
  assert.equal(dCrit.action, 'rollback');
  assert.ok(dCrit.why.length > 10);

  // Content p95 +25% rolls back at once; +24% does not
  const dSlow = decide({
    ...base,
    contentP95: { control: 800, candidate: 1000 },
  });
  assert.equal(dSlow.action, 'rollback');
  const dOkLat = decide({
    ...base,
    contentP95: { control: 800, candidate: 990 },
  });
  assert.equal(dOkLat.action, 'continue');

  // Early rollback from n=50 when P(control > candidate) >= 0.975
  const dEarlyRb = decide({
    control: { n: 450, wins: 90 },
    candidate: { n: 50, wins: 2 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 800 },
  });
  assert.equal(dEarlyRb.action, 'rollback');

  // Promote at n >= 200 when P(candidate > control) >= 0.95
  const dProm = decide({
    control: { n: 600, wins: 120 },
    candidate: { n: 200, wins: 60 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 800 },
  });
  assert.equal(dProm.action, 'promote');

  // At n=600: promote if P(candidate > control - 2 pts) >= 0.90, else rollback
  const d600Prom = decide({
    control: { n: 1200, wins: 240 },
    candidate: { n: 600, wins: 126 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 800 },
  });
  assert.equal(d600Prom.action, 'promote');

  const d600Rb = decide({
    control: { n: 1200, wins: 240 },
    candidate: { n: 600, wins: 110 },
    criticalViolations: 0,
    contentP95: { control: 800, candidate: 800 },
  });
  assert.equal(d600Rb.action, 'rollback');
});

test('seeded simulation reproduces the 05 §7.6 table within +-3 percentage points (3,000 runs per row)', () => {
  const rand = rng(20261216);
  const rows = [
    { label: '+10 points', effect: 0.10, expectedPromoted: 99.9, expectedRolledBack: 0.1 },
    { label: '+5 points', effect: 0.05, expectedPromoted: 97.3, expectedRolledBack: 2.7 },
    { label: 'none', effect: 0, expectedPromoted: 39.0, expectedRolledBack: 61.0 },
    { label: '-2 points', effect: -0.02, expectedPromoted: 10.0, expectedRolledBack: 90.0 },
    { label: '-5 points', effect: -0.05, expectedPromoted: 0.3, expectedRolledBack: 99.7 },
  ];

  const RUNS = 3000;
  for (const row of rows) {
    let promoted = 0;
    let rolledBack = 0;
    const totals: number[] = [];

    for (let i = 0; i < RUNS; i++) {
      const control = { n: 0, wins: 0 };
      const candidate = { n: 0, wins: 0 };
      let total = 0;
      let share = 0.1;
      let outcome: 'promote' | 'rollback' | null = null;

      while (!outcome) {
        total++;
        if (rand() < share) {
          candidate.n++;
          if (rand() < 0.20 + row.effect) candidate.wins++;
          share = candidate.n < 50 ? 0.1 : candidate.n < 150 ? 0.25 : 0.5;
          if (candidate.n >= 50 && candidate.n % 25 === 0) {
            const d = decide({
              control,
              candidate,
              criticalViolations: 0,
              contentP95: { control: 800, candidate: 800 },
            });
            if (d.action === 'promote' || d.action === 'rollback') {
              outcome = d.action;
            } else {
              share = d.share;
            }
          }
        } else {
          control.n++;
          if (rand() < 0.20) control.wins++;
        }
      }

      if (outcome === 'promote') promoted++;
      else rolledBack++;
      totals.push(total);
    }

    const promPct = (promoted / RUNS) * 100;
    const rbPct = (rolledBack / RUNS) * 100;
    totals.sort((a, b) => a - b);
    const median = totals[Math.floor(totals.length / 2)]!;

    assert.ok(
      Math.abs(promPct - row.expectedPromoted) <= 3,
      `${row.label}: promoted ${promPct.toFixed(1)}% vs expected ${row.expectedPromoted}%`,
    );
    assert.ok(
      Math.abs(rbPct - row.expectedRolledBack) <= 3,
      `${row.label}: rolled back ${rbPct.toFixed(1)}% vs expected ${row.expectedRolledBack}%`,
    );
    assert.ok(median >= 900 && median <= 2000, `${row.label}: unexpected median ${median}`);
  }
});
