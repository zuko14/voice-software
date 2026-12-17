import { LANGS, type Lang } from '../../contracts/common.ts';
import { openDeepgramSocket, type OpenStt } from './types.ts';

const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen';

const CODE_TO_LANG = new Map<string, Lang>(
  LANGS.flatMap((lang) => [
    [lang.toLowerCase(), lang],
    [lang.split('-')[0]!.toLowerCase(), lang],
  ]),
);

function toLang(code: unknown): Lang | null {
  if (typeof code !== 'string') return null;
  return CODE_TO_LANG.get(code.toLowerCase()) ?? null;
}

function novaUrl(o: Parameters<OpenStt>[0]): string {
  const u = new URL(o.url ?? DEFAULT_URL);
  const lang = o.lang === 'auto' ? 'multi' : o.lang.split('-')[0]!;
  const params: Record<string, string> = {
    model: o.model || 'nova-3',
    language: lang,
    encoding: 'linear16',
    sample_rate: '8000',
    channels: '1',
    interim_results: 'true',
    endpointing: '300',
    utterance_end_ms: '1200',
    vad_events: 'true',
    smart_format: 'true',
    punctuate: 'true',
  };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  for (const term of o.keyterms) u.searchParams.append('keyterm', term);
  return u.toString();
}

export const openNova: OpenStt = (o) => {
  let currentLang = o.lang;

  return openDeepgramSocket({
    url: novaUrl(o),
    apiKey: o.apiKey,
    keepAliveMode: 'json',
    onEvent: o.onEvent,
    onSetLanguage(l) {
      currentLang = l;
    },
    onMessage(msg) {
      if (msg.type === 'SpeechStarted') {
        o.onEvent({ type: 'speech_start' });
        return;
      }
      if (msg.type !== 'Results') return;

      const channel = msg.channel as { alternatives?: Array<{ transcript?: unknown; confidence?: unknown }>; detected_language?: unknown } | undefined;
      const alt = channel?.alternatives?.[0];
      const text = typeof alt?.transcript === 'string' ? alt.transcript.trim() : '';

      if (!msg.is_final) {
        if (text) o.onEvent({ type: 'partial', text });
        return;
      }

      const confidence = typeof alt?.confidence === 'number' ? alt.confidence : null;
      const language = toLang(channel?.detected_language ?? msg.language) ?? (currentLang === 'auto' ? null : currentLang);
      o.onEvent({ type: 'final', text, confidence, language });
      if (msg.speech_final) o.onEvent({ type: 'eager_end', text });
    },
  });
};
