import type { RateCard } from '../../billing/cost.ts';
import type { AgentSpec } from '../../contracts/agent-spec.ts';
import type { Lang } from '../../contracts/common.ts';
import type { Brain } from '../../knowledge/brain.ts';
import { verbalize } from '../../knowledge/verbalize.ts';
import type { CostSink, CostTag, Storage } from '../../lib/deps.ts';
import type { Env } from '../../lib/env.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { Breaker } from '../../llm/breaker.ts';
import { createDeepgramTts } from './deepgram.ts';
import { createSarvamTts } from './sarvam.ts';
import { buildTtsCostEvent, cacheKey, ttsRoutesFor, type TtsCandidate } from './types.ts';

export { cacheKey };

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MB LRU
const BUCKET_GET_MS = 1000;
const BUCKET = 'tts-cache';
const PLACEHOLDER_ALL = /\{([a-z][a-z0-9_]*)\}/g;
const PLACEHOLDER = /\{[a-z][a-z0-9_]*\}/;
const PERSON_VAR = /name|lead|customer|person|patient|student|child|caller/i;

export class LineCache {
  #storage: Storage;
  #maxBytes: number;
  #mem = new Map<string, Buffer>();
  #bytes = 0;

  #getMs: number;

  constructor(storage: Storage, maxBytes = DEFAULT_MAX_BYTES, getMs = BUCKET_GET_MS) {
    this.#getMs = getMs;
    this.#storage = storage;
    this.#maxBytes = maxBytes;
  }

  hasMem(key: string): boolean {
    return this.#mem.has(key);
  }

  getMem(key: string): Buffer | null {
    const hit = this.#mem.get(key);
    if (!hit) return null;
    this.#mem.delete(key);
    this.#mem.set(key, hit);
    return hit;
  }

  setMem(key: string, pcm: Buffer): void {
    if (pcm.length === 0 || pcm.length > this.#maxBytes) return;
    const prev = this.#mem.get(key);
    if (prev) {
      this.#bytes -= prev.length;
      this.#mem.delete(key);
    }
    this.#mem.set(key, pcm);
    this.#bytes += pcm.length;
    while (this.#bytes > this.#maxBytes && this.#mem.size > 0) {
      const oldest = this.#mem.keys().next().value;
      if (oldest === undefined) break;
      const buf = this.#mem.get(oldest)!;
      this.#mem.delete(oldest);
      this.#bytes -= buf.length;
    }
  }

  async get(key: string, o: { bucket?: boolean } = {}): Promise<Buffer | null> {
    const memHit = this.getMem(key);
    if (memHit) return memHit;
    if (o.bucket === false) return null;
    // The bucket only saves money: when it fails or is slow, the line is made again.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stored = await Promise.race([
      this.#storage.get(BUCKET, key).catch((e) => { log.warn({ err: String(e) }, 'tts_cache_get_failed'); return null; }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.#getMs); }),
    ]).finally(() => clearTimeout(timer));
    if (!stored || stored.length === 0) return null;
    this.setMem(key, stored);
    return stored;
  }

  async put(key: string, pcm: Buffer, o: { bucket?: boolean } = {}): Promise<void> {
    if (pcm.length === 0) return;
    this.setMem(key, pcm);
    if (o.bucket !== false) await this.#storage.put(BUCKET, key, pcm, 'audio/pcm');
  }
}

export class Speaker {
  #d: {
    env: Env;
    cache: LineCache;
    breakers: Record<string, Breaker>;
    costs: CostSink;
    cost: CostTag;
    sessionId: string;
    card?: RateCard;
    now: () => Date;
    fetchFn?: typeof fetch;
    urls?: { sarvam?: string; deepgram?: string };
    stallMs?: number;
  };
  #chars = new Map<string, { provider: 'sarvam' | 'deepgram'; model: string; chars: number }>();
  #done = false;

  constructor(d: {
    env: Env;
    cache: LineCache;
    breakers: Record<string, Breaker>;
    costs: CostSink;
    cost: CostTag;
    sessionId: string;
    card?: RateCard;
    now?: () => Date;
    fetchFn?: typeof fetch;
    urls?: { sarvam?: string; deepgram?: string };
    stallMs?: number;
  }) {
    this.#d = { ...d, now: d.now ?? (() => new Date()) };
  }

  #breaker(provider: 'sarvam' | 'deepgram'): Breaker {
    return (this.#d.breakers[provider] ??= new Breaker(provider));
  }

  #countChars(provider: 'sarvam' | 'deepgram', model: string, chars: number): void {
    const cur = this.#chars.get(model);
    if (cur) cur.chars += chars;
    else this.#chars.set(model, { provider, model, chars });
  }

  async *#synth(o: {
    text: string;
    lang: Lang;
    candidates: TtsCandidate[];
    signal?: AbortSignal;
    cacheInMem: boolean;
    cacheInBucket: boolean;
  }): AsyncIterable<Buffer> {
    if (!o.text.trim()) return;
    const primary = o.candidates[0]!;
    if (o.cacheInMem) {
      const primaryKey = cacheKey({ text: o.text, lang: o.lang, model: primary.model, voice: primary.voice, pace: primary.pace });
      const cached = await this.#d.cache.get(primaryKey, { bucket: o.cacheInBucket });
      if (cached) {
        yield cached;
        return;
      }
    }

    const localAc = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, localAc.signal]) : localAc.signal;
    let completed = false;
    let lastErr: unknown;

    try {
      for (let i = 0; i < o.candidates.length; i++) {
        const c = o.candidates[i]!;
        if (signal.aborted) return;

        if (o.cacheInMem && i > 0) {
          const altKey = cacheKey({ text: o.text, lang: o.lang, model: c.model, voice: c.voice, pace: c.pace });
          const altHit = await this.#d.cache.get(altKey, { bucket: o.cacheInBucket });
          if (altHit) {
            yield altHit;
            completed = true;
            return;
          }
        }

        const brk = this.#breaker(c.provider);
        if (!brk.allow()) continue;

        const t0 = Date.now();
        let accepted = false;
        const onAccepted = (chars: number) => {
          accepted = true;
          this.#countChars(c.provider, c.model, chars);
        };
        const tts = c.provider === 'deepgram'
          ? createDeepgramTts(this.#d.env.DEEPGRAM_API_KEY, { url: this.#d.urls?.deepgram, fetchFn: this.#d.fetchFn, onAccepted, stallMs: this.#d.stallMs })
          : createSarvamTts(this.#d.env.SARVAM_API_KEY, { url: this.#d.urls?.sarvam, fetchFn: this.#d.fetchFn, onAccepted, stallMs: this.#d.stallMs });

        const chunks: Buffer[] = [];
        let okReported = false;
        try {
          for await (const buf of tts({ text: o.text, lang: o.lang, model: c.model, voice: c.voice, pace: c.pace, signal })) {
            if (!okReported) {
              okReported = true;
              brk.ok(Date.now() - t0);
            }
            chunks.push(buf);
            yield buf;
          }
          if (signal.aborted) return;
          if (!okReported && accepted) brk.ok(Date.now() - t0);
          const full = Buffer.concat(chunks);
          if (o.cacheInMem && full.length > 0) {
            const key = cacheKey({ text: o.text, lang: o.lang, model: c.model, voice: c.voice, pace: c.pace });
            this.#d.cache.put(key, full, { bucket: o.cacheInBucket }).catch((e) => log.warn({ err: String(e) }, 'tts_cache_put_failed')); // nobody waits for the upload
          }
          completed = true;
          return;
        } catch (err) {
          if (signal.aborted) return;
          lastErr = err;
          // Only penalize the provider breaker if no further candidate on the same provider remains.
          const hasSameProviderFallback = o.candidates.slice(i + 1).some((n) => n.provider === c.provider);
          if (!hasSameProviderFallback) brk.fail();
          // Once audio bytes were already yielded, switching voices mid-sentence would glitch; abort instead.
          if (chunks.length > 0) throw err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new AppError('provider_error', 'tts unavailable');
    } finally {
      if (!completed) localAc.abort();
    }
  }

  line(brain: Brain, key: string, lang: Lang, vars?: Record<string, string>, slow = false): AsyncIterable<Buffer> {
    const raw = brain.spec.lines[key]?.text[lang];
    if (!raw) throw new AppError('not_found', `Line "${key}" is missing for ${lang}`);
    const substituted = vars ? raw.replace(PLACEHOLDER_ALL, (_, k: string) => vars[k] ?? '') : raw;
    const text = verbalize(substituted, lang, brain.spec);
    const hasPersonName = Boolean(vars && Object.keys(vars).some((k) => PERSON_VAR.test(k)));
    const candidates = ttsRoutesFor(brain.spec, lang, slow ? 0.88 : 1);
    return this.#synth({ text, lang, candidates, cacheInMem: true, cacheInBucket: !hasPersonName });
  }

  fact(brain: Brain, id: string, lang: Lang, slow = false): AsyncIterable<Buffer> | null {
    const f = brain.facts.find((x) => x.id === id);
    if (!f || f.class === 'forbidden') return null;
    const raw = f.spoken[lang]?.trim() || f.content;
    const text = verbalize(raw, lang, brain.spec);
    const candidates = ttsRoutesFor(brain.spec, lang, slow ? 0.88 : 1);
    return this.#synth({ text, lang, candidates, cacheInMem: true, cacheInBucket: true });
  }

  text(spec: AgentSpec, text: string, lang: Lang, signal: AbortSignal, slow = false): AsyncIterable<Buffer> {
    const spoken = verbalize(text, lang, spec);
    const candidates = ttsRoutesFor(spec, lang, slow ? 0.88 : 1);
    return this.#synth({ text: spoken, lang, candidates, signal, cacheInMem: false, cacheInBucket: false });
  }

  ready(brain: Brain, lang: Lang): boolean {
    const primary = ttsRoutesFor(brain.spec, lang, 1)[0]!;
    for (const def of Object.values(brain.spec.lines)) {
      const raw = def.text[lang];
      if (!raw || PLACEHOLDER.test(raw)) continue;
      const text = verbalize(raw, lang, brain.spec);
      if (!this.#d.cache.hasMem(cacheKey({ text, lang, model: primary.model, voice: primary.voice, pace: primary.pace }))) return false;
    }
    for (const f of brain.facts) {
      if (f.class === 'forbidden') continue;
      const raw = f.spoken[lang]?.trim();
      if (!raw || PLACEHOLDER.test(raw)) continue;
      const text = verbalize(raw, lang, brain.spec);
      if (!this.#d.cache.hasMem(cacheKey({ text, lang, model: primary.model, voice: primary.voice, pace: primary.pace }))) return false;
    }
    return true;
  }

  done(): void {
    if (this.#done) return;
    this.#done = true;
    const tag: CostTag = { ...this.#d.cost, purpose: 'tts_live' };
    const at = this.#d.now();
    for (const entry of this.#chars.values()) {
      if (entry.chars <= 0) continue;
      this.#d.costs.add(buildTtsCostEvent(tag, {
        key: `tts:${this.#d.sessionId}:${entry.model}`,
        provider: entry.provider,
        model: entry.model,
        chars: entry.chars,
        at,
        card: this.#d.card,
      }));
    }
  }
}
