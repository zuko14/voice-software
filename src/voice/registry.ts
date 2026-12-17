import type { CallSession } from './session.ts';

/** Tracks active CallSessions on this voice process against its capacity and drain state. */
export class CallRegistry {
  #sessions = new Map<string, CallSession>();
  #capacity: number;
  draining = false;

  constructor(capacity = 40) {
    this.#capacity = Math.max(1, capacity);
  }

  add(callId: string, s: CallSession): void {
    this.#sessions.set(callId, s);
  }

  get(callId: string): CallSession | undefined {
    return this.#sessions.get(callId);
  }

  remove(callId: string): void {
    this.#sessions.delete(callId);
  }

  ids(): string[] {
    return [...this.#sessions.keys()];
  }

  get size(): number {
    return this.#sessions.size;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get full(): boolean {
    return this.#sessions.size >= this.#capacity;
  }
}
