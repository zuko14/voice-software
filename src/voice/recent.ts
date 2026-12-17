const DEFAULT_WINDOW = 200;

/**
 * Tracks rolling per-agent speculative hit rates (no conversation content) for the 05 §2.5 kill switch.
 * Once at least `windowSize` speculative turns are recorded, speculation disables below 50% hit rate.
 */
export class RecentStats {
  #windowSize: number;
  #speculative = new Map<string, boolean[]>();

  constructor(windowSize = DEFAULT_WINDOW) {
    this.#windowSize = windowSize;
  }

  recordSpeculative(agentId: string, hit: boolean): void {
    let arr = this.#speculative.get(agentId);
    if (!arr) {
      arr = [];
      this.#speculative.set(agentId, arr);
    }
    arr.push(hit);
    if (arr.length > this.#windowSize) arr.shift();
  }

  hitRate(agentId: string): number | null {
    const arr = this.#speculative.get(agentId);
    if (!arr || arr.length === 0) return null;
    let hits = 0;
    for (const h of arr) if (h) hits++;
    return hits / arr.length;
  }

  speculationAllowed(agentId: string): boolean {
    const arr = this.#speculative.get(agentId);
    if (!arr || arr.length < this.#windowSize) return true;
    return (this.hitRate(agentId) ?? 1) >= 0.5;
  }

  clear(agentId?: string): void {
    if (agentId) this.#speculative.delete(agentId);
    else this.#speculative.clear();
  }
}

export const recentStats = new RecentStats(DEFAULT_WINDOW);
