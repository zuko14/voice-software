import type { Realtime } from '../lib/deps.ts';

const FRAME_BYTES = 3200; // 200 ms of 8 kHz 16-bit mono PCM (16 bytes/ms * 200 ms)
const DEFAULT_LEASE_MS = 30_000;

/**
 * Streams 200 ms mixed-down mono PCM frames to `call:<tenant_id>:<call_id>:audio`
 * only while a supervisor holds an active 30 s lease renewed by `monitor_start`.
 */
export class Monitor {
  #rt: Realtime;
  #tenantId: string;
  #callId: string;
  #leaseMs: number;
  #now: () => number;

  #active = false;
  #expiresAt = 0;
  #seq = 0;
  #custBuf: Buffer = Buffer.alloc(0);
  #agentBuf: Buffer = Buffer.alloc(0);

  constructor(
    rt: Realtime,
    tenantId: string,
    callId: string,
    opts: { leaseMs?: number; now?: () => number } = {},
  ) {
    this.#rt = rt;
    this.#tenantId = tenantId;
    this.#callId = callId;
    this.#leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
    this.#now = opts.now ?? (() => Date.now());
  }

  get active(): boolean {
    if (!this.#active) return false;
    if (this.#now() >= this.#expiresAt) {
      this.stop();
      return false;
    }
    return true;
  }

  start(): void {
    this.#active = true;
    this.#expiresAt = this.#now() + this.#leaseMs;
  }

  stop(): void {
    this.#active = false;
    this.#expiresAt = 0;
    this.#custBuf = Buffer.alloc(0);
    this.#agentBuf = Buffer.alloc(0);
  }

  frame(customer: Buffer, agent: Buffer): void {
    if (!this.active) return;

    if (customer.length > 0) {
      this.#custBuf = this.#custBuf.length === 0 ? Buffer.from(customer) : Buffer.concat([this.#custBuf, customer]);
    }
    if (agent.length > 0) {
      this.#agentBuf = this.#agentBuf.length === 0 ? Buffer.from(agent) : Buffer.concat([this.#agentBuf, agent]);
    }

    while (this.#custBuf.length >= FRAME_BYTES || this.#agentBuf.length >= FRAME_BYTES) {
      const custSlice = this.#takeSlice('customer');
      const agentSlice = this.#takeSlice('agent');
      const mixed = Buffer.allocUnsafe(FRAME_BYTES);

      for (let i = 0; i < FRAME_BYTES; i += 2) {
        const c = i + 1 < custSlice.length ? custSlice.readInt16LE(i) : 0;
        const a = i + 1 < agentSlice.length ? agentSlice.readInt16LE(i) : 0;
        mixed.writeInt16LE(Math.max(-32768, Math.min(32767, c + a)), i);
      }

      this.#seq++;
      try {
        this.#rt.broadcast(`call:${this.#tenantId}:${this.#callId}:audio`, 'audio', {
          seq: this.#seq,
          pcm8k_b64: mixed.toString('base64'),
        });
      } catch {
        // Realtime failures must never disrupt a live call.
      }
    }
  }

  #takeSlice(who: 'customer' | 'agent'): Buffer {
    const src = who === 'customer' ? this.#custBuf : this.#agentBuf;
    const len = Math.min(FRAME_BYTES, src.length);
    const slice = src.subarray(0, len);
    const rest = len < src.length ? Buffer.from(src.subarray(len)) : Buffer.alloc(0);
    if (who === 'customer') this.#custBuf = rest;
    else this.#agentBuf = rest;
    return slice;
  }
}
