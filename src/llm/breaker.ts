import { log } from '../lib/log.ts';

// 05 §2.2: opens after 3 failures in 30 s or p95 first-byte > 2500 ms over 20 calls; half-opens after 30 s with one probe.
const WINDOW_MS = 30_000;
const MAX_FAILS = 3;
const SAMPLES = 20;
const SLOW_MS = 2500;

export class Breaker {
  #name: string;
  #now: () => number;
  #fails: number[] = [];
  #ms: number[] = [];
  #openedAt: number | null = null;
  #probeAt: number | null = null;

  constructor(name: string, now: () => number = Date.now) { this.#name = name; this.#now = now; }

  state(): 'closed' | 'open' | 'half_open' {
    if (this.#openedAt === null) return 'closed';
    return this.#now() - this.#openedAt >= WINDOW_MS ? 'half_open' : 'open';
  }

  allow(): boolean {
    const s = this.state();
    if (s === 'closed') return true;
    if (s === 'open' || (this.#probeAt !== null && this.#now() - this.#probeAt < WINDOW_MS)) return false; // a probe that never reported back is written off
    this.#probeAt = this.#now();
    return true;
  }

  /** `ms` is the time to the first byte; null when that time says nothing about the provider (a whole reply, a caller's own silence). */
  ok(ms: number | null): void {
    if (this.#openedAt !== null) { if (this.state() === 'half_open') this.#close(); return; } // a late answer while open means nothing
    if (ms === null) return;
    this.#ms.push(ms);
    if (this.#ms.length > SAMPLES) this.#ms.shift();
    if (this.#ms.length === SAMPLES && [...this.#ms].sort((a, b) => a - b)[Math.ceil(SAMPLES * 0.95) - 1]! > SLOW_MS) this.#open('slow');
  }

  fail(): void {
    const t = this.#now();
    if (this.#openedAt !== null) { if (this.state() === 'half_open') this.#open('probe failed'); return; }
    this.#fails = [...this.#fails.filter((x) => t - x < WINDOW_MS), t];
    if (this.#fails.length >= MAX_FAILS) this.#open('failures');
  }

  #open(why: string): void {
    this.#openedAt = this.#now();
    this.#probeAt = null;
    this.#fails = [];
    this.#ms = [];
    log.warn({ breaker: this.#name, why }, 'breaker_open');
  }

  #close(): void {
    this.#openedAt = null;
    this.#probeAt = null;
    log.info({ breaker: this.#name }, 'breaker_closed');
  }
}
