import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';

export type HedgeClock = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

const DEFAULT_CLOCK: HedgeClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const MIN_DELAY_MS = 500;
const MAX_DELAY_MS = 1200;
const SAMPLE_WINDOW = 200;
const MIN_P90_SAMPLES = 10;
const RATE_WINDOW_MS = 5 * 60_000;
const MAX_HEDGE_RATE = 0.10;
const DEFAULT_MIN_RATE_TURNS = 10;
const DISABLE_COOLDOWN_MS = 30 * 60_000;

/**
 * Tracks primary first-part latency (p90 of last 200 turns, clamped 500–1200 ms) and disables hedging
 * with a single owner alert if >10% of turns in the last 5 minutes were hedged.
 */
export class HedgeTracker {
  #samples: number[] = [];
  #turns: Array<{ at: number; hedged: boolean }> = [];
  #disabledUntil = 0;
  #alerted = false;
  #minRateTurns: number;

  constructor(opts?: { minRateTurns?: number }) {
    this.#minRateTurns = opts?.minRateTurns ?? DEFAULT_MIN_RATE_TURNS;
  }

  recordSample(firstPartMs: number): void {
    if (!Number.isFinite(firstPartMs) || firstPartMs < 0) return;
    this.#samples.push(firstPartMs);
    if (this.#samples.length > SAMPLE_WINDOW) this.#samples.shift();
  }

  delayMs(): number {
    if (this.#samples.length < MIN_P90_SAMPLES) return MAX_DELAY_MS;
    const sorted = [...this.#samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.9 * sorted.length) - 1));
    const p90 = sorted[idx]!;
    return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.round(p90)));
  }

  allowed(nowMs: number): boolean {
    if (nowMs < this.#disabledUntil) return false;
    if (this.#disabledUntil > 0 && nowMs >= this.#disabledUntil) {
      this.#disabledUntil = 0;
      this.#alerted = false;
    }
    return true;
  }

  recordTurn(hedged: boolean, deps: Deps): void {
    const now = deps.now().getTime();
    this.#turns.push({ at: now, hedged });
    while (this.#turns.length > 0 && now - this.#turns[0]!.at > RATE_WINDOW_MS) {
      this.#turns.shift();
    }
    if (this.#turns.length < this.#minRateTurns) return;
    let hedgedCount = 0;
    for (const t of this.#turns) if (t.hedged) hedgedCount++;
    if (hedgedCount / this.#turns.length > MAX_HEDGE_RATE) {
      this.#disabledUntil = now + DISABLE_COOLDOWN_MS;
      if (!this.#alerted) {
        this.#alerted = true;
        const pct = Math.round((hedgedCount / this.#turns.length) * 100);
        void notifyOwner(deps, {
          key: 'voice_hedge_off',
          severity: 'warn',
          text: `LLM hedging switched off: ${pct}% of turns hedged in the last 5 minutes (${hedgedCount}/${this.#turns.length}).`,
        });
      }
    }
  }

  reset(): void {
    this.#samples.length = 0;
    this.#turns.length = 0;
    this.#disabledUntil = 0;
    this.#alerted = false;
  }
}

export const hedgeTracker = new HedgeTracker();

type Attempt<T> = {
  idx: number;
  ac: AbortController;
  buffer: T[];
  started: boolean;
  done: boolean;
  hasError: boolean;
  error: unknown;
  sawFirstPart: boolean;
  promise: Promise<void>;
};

/**
 * Races `models[0]` against `models[1]` after `delayMs` if no complete part arrived yet.
 * Aborts the loser immediately and never yields any loser items; throws one error if all fail.
 */
export async function* hedged<T>(o: {
  run(model: string, signal: AbortSignal): AsyncIterable<T>;
  models: string[];
  delayMs: number;
  isFirstPart(x: NoInfer<T>): boolean;
  signal: AbortSignal;
  clock?: HedgeClock;
  onHedge?(): void;
  onWin?(winnerIndex: number, model: string): void;
}): AsyncIterable<T> {
  if (o.models.length === 0) throw new Error('hedged requires at least one model');
  if (o.signal.aborted) return;

  const clock = o.clock ?? DEFAULT_CLOCK;
  const maxAttempts = Math.min(2, o.models.length);
  let winner: number | null = null;
  let hedgeTimer: unknown = null;
  let wakeFn: (() => void) | null = null;

  const wake = () => {
    const fn = wakeFn;
    if (fn) {
      wakeFn = null;
      fn();
    }
  };
  const waitWake = () => new Promise<void>((resolve) => {
    wakeFn = resolve;
  });
  const clearHedgeTimer = () => {
    if (hedgeTimer !== null) {
      clock.clearTimeout(hedgeTimer);
      hedgeTimer = null;
    }
  };

  const makeAttempt = (idx: number): Attempt<T> => ({
    idx,
    ac: new AbortController(),
    buffer: [],
    started: false,
    done: false,
    hasError: false,
    error: null,
    sawFirstPart: false,
    promise: Promise.resolve(),
  });

  const attempts: [Attempt<T>, Attempt<T>] = [makeAttempt(0), makeAttempt(1)];

  const onParentAbort = () => {
    clearHedgeTimer();
    attempts[0].ac.abort();
    attempts[1].ac.abort();
    wake();
  };
  o.signal.addEventListener('abort', onParentAbort, { once: true });

  const pickWinner = (idx: number) => {
    if (winner !== null || o.signal.aborted) return;
    winner = idx;
    clearHedgeTimer();
    const other = idx === 0 ? 1 : 0;
    if (attempts[other].started) attempts[other].ac.abort();
    o.onWin?.(idx, o.models[idx]!);
  };

  const startAttempt = (idx: number) => {
    const a = attempts[idx]!;
    if (a.started || o.signal.aborted) return;
    a.started = true;
    a.promise = (async () => {
      let it: AsyncIterator<T> | null = null;
      try {
        it = o.run(o.models[idx]!, a.ac.signal)[Symbol.asyncIterator]();
        while (!a.ac.signal.aborted && !o.signal.aborted) {
          const step = await it.next();
          if (a.ac.signal.aborted || o.signal.aborted) break;
          if (step.done) {
            a.done = true;
            if (winner === null && a.buffer.length > 0) {
              pickWinner(idx);
            }
            wake();
            return;
          }
          if (winner !== null && winner !== idx) {
            // Loser cannot emit once another model won.
            break;
          }
          a.buffer.push(step.value);
          if (!a.sawFirstPart && o.isFirstPart(step.value)) {
            a.sawFirstPart = true;
            pickWinner(idx);
          }
          wake();
        }
        a.done = true;
        wake();
      } catch (err) {
        if (!a.ac.signal.aborted && !o.signal.aborted) {
          a.hasError = true;
          a.error = err;
        }
        a.done = true;
        wake();
      } finally {
        if (it?.return && (a.ac.signal.aborted || o.signal.aborted || (winner !== null && winner !== idx))) {
          await it.return().catch(() => {});
        }
      }
    })();
  };

  try {
    startAttempt(0);
    if (maxAttempts > 1) {
      hedgeTimer = clock.setTimeout(() => {
        hedgeTimer = null;
        if (winner === null && !o.signal.aborted && !attempts[1].started && !attempts[0].done) {
          o.onHedge?.();
          startAttempt(1);
          wake();
        }
      }, Math.max(0, o.delayMs));
    }

    while (!o.signal.aborted) {
      if (winner !== null) {
        const w = attempts[winner]!;
        while (w.buffer.length > 0) {
          yield w.buffer.shift()!;
          if (o.signal.aborted) return;
        }
        if (w.done) {
          if (w.hasError) throw w.error;
          return;
        }
        await waitWake();
        continue;
      }

      // Primary failed before producing a first part -> start secondary immediately if available.
      if (attempts[0].done && attempts[0].hasError && maxAttempts > 1 && !attempts[1].started) {
        clearHedgeTimer();
        startAttempt(1);
      }

      const allDone = attempts[0].done && (maxAttempts === 1 || (attempts[1].started && attempts[1].done));
      if (allDone && winner === null) {
        if (!attempts[0].hasError && attempts[0].buffer.length > 0) {
          pickWinner(0);
          continue;
        }
        if (attempts[1].started && !attempts[1].hasError && attempts[1].buffer.length > 0) {
          pickWinner(1);
          continue;
        }
        if (attempts[0].hasError && (!attempts[1].started || attempts[1].hasError)) {
          throw attempts[1].started ? (attempts[1].error ?? attempts[0].error) : attempts[0].error;
        }
        if (attempts[0].hasError) throw attempts[0].error;
        if (attempts[1].started && attempts[1].hasError) throw attempts[1].error;
        // Clean empty stream.
        return;
      }

      await waitWake();
    }
  } finally {
    o.signal.removeEventListener('abort', onParentAbort);
    clearHedgeTimer();
    if (!attempts[0].done) attempts[0].ac.abort();
    if (!attempts[1].done) attempts[1].ac.abort();
    await Promise.allSettled([attempts[0].promise, attempts[1].promise]);
  }
}
