import type { CallMetrics, TurnLatency } from '../contracts/turn.ts';

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** Collects per-turn latency and call-level quality/usage counters for one CallSession. */
export class CallMetricsTracker {
  #turns = 0;
  #firstAudio: number[] = [];
  #content: number[] = [];
  #bargeIns = 0;
  #falseBargeIns = 0;
  #specAttempts = 0;
  #specHits = 0;
  #hedges = 0;
  #guardrailHits = 0;
  #sttRestarts = 0;
  #providerFailovers = 0;
  #agentTalkMs = 0;
  #customerTalkMs = 0;
  #ttsChars = 0;
  #ttsCachedChars = 0;
  #llmIn = 0;
  #llmCachedIn = 0;
  #llmOut = 0;

  recordTurn(latency: TurnLatency): void {
    this.#turns++;
    if (latency.first_audio_sent !== null) this.#firstAudio.push(latency.first_audio_sent);
    if (latency.first_content_sent !== null) this.#content.push(latency.first_content_sent);
  }

  recordBargeIn(): void {
    this.#bargeIns++;
  }

  recordFalseBargeIn(): void {
    this.#falseBargeIns++;
  }

  recordSpeculative(hit: boolean): void {
    this.#specAttempts++;
    if (hit) this.#specHits++;
  }

  recordHedge(): void {
    this.#hedges++;
  }

  recordGuardrailHit(count = 1): void {
    this.#guardrailHits += count;
  }

  recordSttRestart(): void {
    this.#sttRestarts++;
  }

  recordFailover(): void {
    this.#providerFailovers++;
  }

  addAgentTalkMs(ms: number): void {
    if (ms > 0) this.#agentTalkMs += ms;
  }

  addCustomerTalkMs(ms: number): void {
    if (ms > 0) this.#customerTalkMs += ms;
  }

  addTtsChars(chars: number, cached = 0): void {
    if (chars > 0) this.#ttsChars += chars;
    if (cached > 0) this.#ttsCachedChars += cached;
  }

  addLlmUsage(u: { in: number; cached_in: number; out: number }): void {
    this.#llmIn += u.in;
    this.#llmCachedIn += u.cached_in;
    this.#llmOut += u.out;
  }

  /** Moving average of the last `n` turns' content latency in ms, or null before any completed turn. */
  movingAvgContentMs(n = 5): number | null {
    if (this.#content.length === 0) return null;
    const slice = this.#content.slice(-n);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  }

  snapshot(): CallMetrics {
    return {
      turns: this.#turns,
      first_audio_p50: percentile(this.#firstAudio, 50),
      first_audio_p95: percentile(this.#firstAudio, 95),
      content_p50: percentile(this.#content, 50),
      content_p95: percentile(this.#content, 95),
      barge_ins: this.#bargeIns,
      false_barge_ins: this.#falseBargeIns,
      speculative_hit_rate: this.#specAttempts === 0 ? 0 : this.#specHits / this.#specAttempts,
      hedges: this.#hedges,
      guardrail_hits: this.#guardrailHits,
      stt_restarts: this.#sttRestarts,
      provider_failovers: this.#providerFailovers,
      agent_talk_ms: this.#agentTalkMs,
      customer_talk_ms: this.#customerTalkMs,
      tts_chars: this.#ttsChars,
      tts_cached_chars: this.#ttsCachedChars,
      llm_in: this.#llmIn,
      llm_cached_in: this.#llmCachedIn,
      llm_out: this.#llmOut,
    };
  }
}
