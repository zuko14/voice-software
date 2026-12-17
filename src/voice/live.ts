import type { Realtime } from '../lib/deps.ts';

const MAX_PER_SECOND = 4;
const WINDOW_MS = 1000;

/**
 * Broadcasts call state and live turns for one call over Supabase Realtime.
 * Non-blocking, failure-safe, phone-free, and capped at 4 messages/s per call.
 */
export class LiveFeed {
  #rt: Realtime;
  #tenantId: string;
  #callId: string;
  #now: () => number;
  #sentAt: number[] = [];

  constructor(rt: Realtime, tenantId: string, callId: string, now: () => number = () => Date.now()) {
    this.#rt = rt;
    this.#tenantId = tenantId;
    this.#callId = callId;
    this.#now = now;
  }

  state(s: string, outcome: string | null): void {
    const ts = this.#takeSlot();
    if (ts === null) return;
    this.#emit(`tenant:${this.#tenantId}:live`, 'call.state', {
      type: 'call.state',
      call_id: this.#callId,
      status: s,
      outcome,
      at: new Date(ts).toISOString(),
    });
  }

  turn(t: { seq: number; role: string; text: string; node_id: string | null }): void {
    const ts = this.#takeSlot();
    if (ts === null) return;
    this.#emit(`tenant:${this.#tenantId}:monitor`, 'call.turn', {
      type: 'call.turn',
      call_id: this.#callId,
      seq: t.seq,
      role: t.role,
      text: t.text,
      node_id: t.node_id,
      at: new Date(ts).toISOString(),
    });
  }

  #takeSlot(): number | null {
    const ts = this.#now();
    const cutoff = ts - WINDOW_MS;
    while (this.#sentAt.length > 0 && this.#sentAt[0]! <= cutoff) {
      this.#sentAt.shift();
    }
    if (this.#sentAt.length >= MAX_PER_SECOND) return null;
    this.#sentAt.push(ts);
    return ts;
  }

  #emit(topic: string, event: string, payload: unknown): void {
    try {
      this.#rt.broadcast(topic, event, payload);
    } catch {
      // Realtime failure must never delay speech or disturb a live call.
    }
  }
}
