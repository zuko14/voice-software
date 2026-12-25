import { streamTtsHttp, type Tts } from './types.ts';

const DEFAULT_URL = 'https://api.sarvam.ai/text-to-speech/stream';

export function createSarvamTts(
  apiKey: string,
  o: { url?: string; fetchFn?: typeof fetch; onAccepted?: (chars: number) => void; stallMs?: number } = {},
): Tts {
  const url = o.url ?? DEFAULT_URL;
  const fetchFn = o.fetchFn ?? fetch;

  return (r) =>
    streamTtsHttp({
      provider: 'sarvam',
      url,
      headers: {
        'api-subscription-key': apiKey,
        'content-type': 'application/json',
      },
      body: {
        text: r.text,
        target_language_code: r.lang,
        model: r.model,
        speaker: r.voice,
        pace: r.pace,
        output_audio_codec: 'linear16',
        speech_sample_rate: 8000,
      },
      signal: r.signal,
      fetchFn,
      onAccepted: () => o.onAccepted?.(r.text.length),
      stallMs: o.stallMs,
    });
}
