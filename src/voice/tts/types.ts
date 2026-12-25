import { costEvent, type RateCard } from '../../billing/cost.ts';
import type { AgentSpec } from '../../contracts/agent-spec.ts';
import type { CostEventIn } from '../../contracts/billing.ts';
import type { Lang } from '../../contracts/common.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import type { CostTag } from '../../lib/deps.ts';

const TTS_STALL_MS = 3000;

export type TtsReq = { text: string; lang: Lang; model: string; voice: string; pace: number; signal: AbortSignal };
export type Tts = (r: TtsReq) => AsyncIterable<Buffer>; // s16le 8 kHz

export type TtsCandidate = { provider: 'sarvam' | 'deepgram'; model: string; voice: string; pace: number };

export class TtsHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function cacheKey(r: Omit<TtsReq, 'signal'>): string {
  return sha256Hex(JSON.stringify({ text: r.text, lang: r.lang, model: r.model, voice: r.voice, pace: r.pace }));
}

export function slowPace(pace: number): number {
  return Math.max(0.7, Math.round(pace * 0.88 * 100) / 100);
}

const DEFAULT_SARVAM: Partial<Record<Lang, { model: string; voice: string }>> = {
  'en-IN': { model: 'bulbul:v4-flash', voice: 'simran_en_customer' },
  'te-IN': { model: 'bulbul:v4-flash', voice: 'kavitha_te_conversation' },
  'hi-IN': { model: 'bulbul:v4-flash', voice: 'simran_hi_assistant' },
  'ta-IN': { model: 'bulbul:v3', voice: 'ishita' },
};

/** Ordered TTS routes per 05 §2.2: English-only starts on Deepgram Aura-2 -> Sarvam; anything else tries primary Bulbul -> the other Bulbul. */
export function ttsRoutesFor(spec: AgentSpec, lang: Lang, paceScale = 1): TtsCandidate[] {
  const configured = spec.voices[lang]?.tts;
  const basePace = configured?.pace ?? 1;
  const pace = paceScale === 1 ? basePace : slowPace(basePace);

  const englishOnly = spec.languages.length === 1 && spec.languages[0] === 'en-IN' && lang === 'en-IN';
  if (englishOnly) {
    const dgModel = configured?.provider === 'deepgram' ? configured.model : 'aura-2';
    const dgVoice = configured?.provider === 'deepgram' ? configured.voice : 'aura-2-thalia-en';
    const svVoice = configured?.provider === 'sarvam' ? configured.voice : 'simran_en_customer';
    return [
      { provider: 'deepgram', model: dgModel, voice: dgVoice, pace },
      { provider: 'sarvam', model: 'bulbul:v4-flash', voice: svVoice, pace },
    ];
  }

  const def = DEFAULT_SARVAM[lang] ?? { model: 'bulbul:v4-flash', voice: 'simran_hi_assistant' };
  const primaryModel = configured?.provider === 'sarvam' ? configured.model : def.model;
  const primaryVoice = configured?.provider === 'sarvam' ? configured.voice : def.voice;
  const altModel = primaryModel === 'bulbul:v3' ? 'bulbul:v4-flash' : 'bulbul:v3';
  const altVoice = altModel === 'bulbul:v3' ? 'ishita' : (DEFAULT_SARVAM[lang]?.model === 'bulbul:v4-flash' ? DEFAULT_SARVAM[lang]!.voice : 'simran_hi_assistant');

  return [
    { provider: 'sarvam', model: primaryModel, voice: primaryVoice, pace },
    { provider: 'sarvam', model: altModel, voice: altVoice, pace },
  ];
}

export function rateItemForTts(provider: 'sarvam' | 'deepgram', model: string): { provider: string; service: string; item: string; unit: string } {
  const item = provider === 'deepgram' && model.startsWith('aura-2') ? 'aura-2' : model;
  return { provider, service: 'tts', item, unit: '1k_chars' };
}

export function buildTtsCostEvent(
  tag: CostTag,
  o: { key: string; provider: 'sarvam' | 'deepgram'; model: string; chars: number; at: Date; card?: RateCard },
): CostEventIn {
  const rate = rateItemForTts(o.provider, o.model);
  if (o.card) {
    return costEvent(tag, {
      key: o.key,
      provider: o.provider,
      service: 'tts',
      model: o.model,
      quantity: o.chars,
      at: o.at,
      card: o.card,
      rate,
    });
  }
  return {
    idempotency_key: o.key,
    tenant_id: tag.tenantId,
    call_id: tag.callId ?? null,
    campaign_id: tag.campaignId ?? null,
    agent_id: tag.agentId ?? null,
    provider: o.provider,
    service: 'tts',
    purpose: tag.purpose,
    model: o.model,
    quantity: o.chars,
    cost_paise: 0,
    usd_micros: null,
    source: 'estimated',
    raw_amount: 'no rate card',
    occurred_at: o.at.toISOString(),
  };
}

export async function* streamTtsHttp(o: {
  provider: 'sarvam' | 'deepgram';
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  onAccepted?: () => void;
  stallMs?: number;
}): AsyncIterable<Buffer> {
  // No byte for this long: give the voice up, so that the next one can speak instead of leaving the caller in silence.
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new Error(`${o.provider} tts stalled`)), o.stallMs ?? TTS_STALL_MS); };
  const signal = AbortSignal.any([o.signal, stalled.signal]);
  let res: Response;
  wait();
  try {
    res = await o.fetchFn(o.url, {
      method: 'POST',
      headers: o.headers,
      body: JSON.stringify(o.body),
      signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (o.signal.aborted) return;
    throw err;
  }

  if (!res.ok) {
    clearTimeout(timer);
    await res.body?.cancel().catch(() => {});
    throw new TtsHttpError(res.status, `${o.provider} tts ${res.status}`);
  }

  o.onAccepted?.();
  if (!res.body) { clearTimeout(timer); return; }
  const reader = res.body.getReader();
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        wait();
        chunk = await reader.read();
        clearTimeout(timer); // the time the listener takes is not the provider's
      } catch (err) {
        if (o.signal.aborted) return;
        throw err;
      }
      if (chunk.done) break;
      if (chunk.value.length > 0) yield Buffer.from(chunk.value);
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}
