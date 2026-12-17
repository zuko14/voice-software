import type { z } from 'zod';
import type { FieldDef } from '../contracts/agent-spec.ts';
import { normalizePhone } from '../lib/phone.ts';

export type KeypadClock = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

const DEFAULT_CLOCK: KeypadClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const INACTIVITY_MS = 5000;
const PHONE_LENGTH = 10;
const MAX_ENUM_OPTIONS = 4;

type Field = z.infer<typeof FieldDef>;

/**
 * Collects DTMF keypad input for a `phone`, `number`, or `enum` field (05 §3.1).
 * Ends on `#`, full expected length (10 for phone, 1 for enum), or 5 s without a key; `*` restarts.
 */
export class Keypad {
  #clock: KeypadClock;
  #onComplete?: (value: string | null, field: Field) => void;
  #field: Field | null = null;
  #buf = '';
  #done = false;
  #timer: unknown = null;

  constructor(opts?: { clock?: KeypadClock; onComplete?: (value: string | null, field: Field) => void }) {
    this.#clock = opts?.clock ?? DEFAULT_CLOCK;
    this.#onComplete = opts?.onComplete;
  }

  get active(): boolean {
    return this.#field !== null && !this.#done;
  }

  get field(): Field | null {
    return this.#field;
  }

  begin(f: Field): void {
    this.#clearTimer();
    this.#buf = '';
    if (f.type !== 'phone' && f.type !== 'number' && f.type !== 'enum') {
      this.#field = null;
      this.#done = false;
      return;
    }
    this.#field = f;
    this.#done = false;
  }

  digit(d: string): void {
    if (!this.#field || this.#done) return;
    const key = d.trim();
    if (!/^[0-9*#]$/.test(key)) return;

    if (key === '*') {
      this.#buf = '';
      this.#armTimer();
      return;
    }

    if (key === '#') {
      this.#finish();
      return;
    }

    if (this.#field.type === 'enum') {
      const maxOpts = Math.min(MAX_ENUM_OPTIONS, this.#field.options?.length ?? 0);
      const n = Number(key);
      if (n >= 1 && n <= maxOpts) {
        this.#buf = key;
        this.#finish();
      }
      return;
    }

    this.#buf += key;
    if (this.#field.type === 'phone' && this.#buf.length >= PHONE_LENGTH) {
      this.#finish();
      return;
    }

    this.#armTimer();
  }

  value(): string | null {
    if (!this.#field || !this.#done || !this.#buf) return null;
    if (this.#field.type === 'phone') {
      return normalizePhone(this.#buf);
    }
    if (this.#field.type === 'number') {
      return /^\d+$/.test(this.#buf) ? this.#buf : null;
    }
    if (this.#field.type === 'enum') {
      const idx = Number(this.#buf) - 1;
      const opts = (this.#field.options ?? []).slice(0, MAX_ENUM_OPTIONS);
      return idx >= 0 && idx < opts.length ? opts[idx]! : null;
    }
    return null;
  }

  cancel(): void {
    this.#clearTimer();
    this.#field = null;
    this.#buf = '';
    this.#done = false;
  }

  #armTimer(): void {
    this.#clearTimer();
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      this.#finish();
    }, INACTIVITY_MS);
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #finish(): void {
    if (!this.#field || this.#done) return;
    this.#clearTimer();
    this.#done = true;
    const f = this.#field;
    const val = this.value();
    this.#onComplete?.(val, f);
  }
}
