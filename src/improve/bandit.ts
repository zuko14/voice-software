// Beta-Bernoulli bandit math and sequential stopping rules (05 §7.6).

const GAUSS_N = 32;
const GAUSS_X: number[] = [];
const GAUSS_W: number[] = [];

// Precompute 32-point Gauss-Legendre nodes and weights on [-1, 1].
for (let i = 0; i < (GAUSS_N + 1) >> 1; i++) {
  let z = Math.cos((Math.PI * (i + 0.75)) / (GAUSS_N + 0.5));
  let pp = 0;
  for (let it = 0; it < 20; it++) {
    let p1 = 1;
    let p2 = 0;
    for (let j = 1; j <= GAUSS_N; j++) {
      const p3 = p2;
      p2 = p1;
      p1 = ((2 * j - 1) * z * p2 - (j - 1) * p3) / j;
    }
    pp = (GAUSS_N * (z * p1 - p2)) / (z * z - 1);
    const z1 = z;
    z = z1 - p1 / pp;
    if (Math.abs(z - z1) < 1e-15) break;
  }
  GAUSS_X[i] = -z;
  GAUSS_X[GAUSS_N - 1 - i] = z;
  const w = 2 / ((1 - z * z) * pp * pp);
  GAUSS_W[i] = w;
  GAUSS_W[GAUSS_N - 1 - i] = w;
}

const LGAMMA_P = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function lgamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  let x = LGAMMA_P[0]!;
  const zm1 = z - 1;
  for (let i = 1; i < LGAMMA_P.length; i++) {
    x += LGAMMA_P[i]! / (zm1 + i);
  }
  const t = zm1 + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a: number, b: number, x: number): number {
  const maxIt = 200;
  const eps = 3e-14;
  const fpMin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIt; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function betainc(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function clampArm(arm: { n: number; wins: number }): { alpha: number; beta: number } {
  const n = Math.max(0, Math.floor(arm.n));
  const w = Math.max(0, Math.min(n, Math.floor(arm.wins)));
  return { alpha: 1 + w, beta: 1 + (n - w) };
}

/**
 * Computes exact P(B > A + margin) under independent Beta(1, 1) priors.
 */
export function probBetter(
  a: { n: number; wins: number },
  b: { n: number; wins: number },
  margin = 0,
): number {
  if (margin >= 1) return 0;
  if (margin <= -1) return 1;

  const pa = clampArm(a);
  const pb = clampArm(b);
  const sumA = pa.alpha + pa.beta;
  const sumB = pb.alpha + pb.beta;
  const muA = pa.alpha / sumA;
  const muB = pb.alpha / sumB;
  const sdA = Math.sqrt((pa.alpha * pa.beta) / (sumA * sumA * (sumA + 1)));
  const sdB = Math.sqrt((pb.alpha * pb.beta) / (sumB * sumB * (sumB + 1)));

  // Always integrate against the narrower posterior so survivalB is smooth across the panel.
  if (sdB < sdA) {
    return 1 - probBetterExact(pb, pa, muB, sdB, -margin);
  }
  return probBetterExact(pa, pb, muA, sdA, margin);
}

function probBetterExact(
  pa: { alpha: number; beta: number },
  pb: { alpha: number; beta: number },
  muA: number,
  sdA: number,
  margin: number,
): number {
  const sumA = pa.alpha + pa.beta;
  const loA = Math.max(0, muA - 12 * sdA);
  const hiA = Math.min(1, muA + 12 * sdA);

  let total = 0;

  // Region where x + margin <= 0 => P(B > x + margin) = 1
  const flatHi = Math.min(hiA, -margin);
  if (flatHi > loA) {
    total += betainc(flatHi, pa.alpha, pa.beta) - betainc(loA, pa.alpha, pa.beta);
  }

  // Smooth interior region where 0 < x + margin < 1
  const intLo = Math.max(loA, -margin);
  const intHi = Math.min(hiA, 1 - margin);
  if (intHi > intLo) {
    const logNormA = lgamma(sumA) - lgamma(pa.alpha) - lgamma(pa.beta);
    const half = (intHi - intLo) / 2;
    const mid = (intHi + intLo) / 2;
    let sum = 0;
    for (let i = 0; i < GAUSS_N; i++) {
      const x = mid + half * GAUSS_X[i]!;
      const pdfA =
        pa.alpha === 1 && pa.beta === 1
          ? 1
          : Math.exp(logNormA + (pa.alpha - 1) * Math.log(x) + (pa.beta - 1) * Math.log(1 - x));
      const survivalB = 1 - betainc(x + margin, pb.alpha, pb.beta);
      sum += GAUSS_W[i]! * pdfA * survivalB;
    }
    total += half * sum;
  }

  return Math.max(0, Math.min(1, total));
}

function pct(arm: { n: number; wins: number }): string {
  if (arm.n <= 0) return '0%';
  return `${Math.round((arm.wins / arm.n) * 100)}%`;
}

export type CanaryInput = {
  control: { n: number; wins: number };
  candidate: { n: number; wins: number };
  criticalViolations: number;
  contentP95: { control: number; candidate: number };
};

export type CanaryDecision = {
  action: 'continue' | 'promote' | 'rollback';
  share: number;
  why: string;
};

/**
 * Sequential Beta-Bernoulli canary decision rule (05 §7.6).
 */
export function decide(e: CanaryInput): CanaryDecision {
  if (e.criticalViolations >= 1) {
    return {
      action: 'rollback',
      share: 0,
      why: 'A call broke a safety rule, so we put the old version back.',
    };
  }

  if (e.contentP95.control > 0 && e.contentP95.candidate * 100 >= e.contentP95.control * 125) {
    return {
      action: 'rollback',
      share: 0,
      why: 'Replies became noticeably slower with the new version, so we put the old version back.',
    };
  }

  const candN = Math.max(0, e.candidate.n);
  const share = candN < 50 ? 0.1 : candN < 150 ? 0.25 : 0.5;

  if (candN >= 50) {
    if (probBetter(e.candidate, e.control) >= 0.975) {
      return {
        action: 'rollback',
        share: 0,
        why: `Success rate fell behind (${pct(e.candidate)} vs ${pct(e.control)}), so we put the old version back.`,
      };
    }

    if (candN >= 200 && probBetter(e.control, e.candidate) >= 0.95) {
      return {
        action: 'promote',
        share: 1,
        why: `Success rate improved (${pct(e.control)} to ${pct(e.candidate)}). Now used for everyone.`,
      };
    }

    if (candN >= 600) {
      if (probBetter(e.control, e.candidate, -0.02) >= 0.9) {
        return {
          action: 'promote',
          share: 1,
          why: `After 600 conversations the new version held up (${pct(e.candidate)} vs ${pct(e.control)}). Now used for everyone.`,
        };
      }
      return {
        action: 'rollback',
        share: 0,
        why: 'After 600 conversations the new version did not clearly beat the old one, so we put the old version back.',
      };
    }
  }

  const fraction = share === 0.1 ? '1 in 10' : share === 0.25 ? '1 in 4' : 'half of';
  return {
    action: 'continue',
    share,
    why: `Trying the new version with ${fraction} callers.`,
  };
}
