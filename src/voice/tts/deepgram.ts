import { streamTtsHttp, type Tts } from './types.ts';

const DEFAULT_URL = 'https://api.deepgram.com/v1/speak';

export function createDeepgramTts(
  apiKey: string,
  o: { url?: string; fetchFn?: typeof fetch; onAccepted?: (chars: number) => void; stallMs?: number } = {},
): Tts {
  const baseUrl = o.url ?? DEFAULT_URL;
  const fetchFn = o.fetchFn ?? fetch;

  return (r) => {
    const u = new URL(baseUrl);
    u.searchParams.set('model', r.voice.includes('-') ? r.voice : r.model);
    u.searchParams.set('encoding', 'linear16');
    u.searchParams.set('sample_rate', '8000');
    u.searchParams.set('container', 'none');
    if (r.pace !== 1) u.searchParams.set('speed', String(Math.min(1.5, Math.max(0.7, r.pace)))); // the range Aura-2 accepts; it refuses anything else

    return streamTtsHttp({
      provider: 'deepgram',
      url: u.toString(),
      headers: {
        Authorization: `Token ${apiKey}`,
        'content-type': 'application/json',
      },
      body: { text: r.text },
      signal: r.signal,
      fetchFn,
      onAccepted: () => o.onAccepted?.(r.text.length),
      stallMs: o.stallMs,
    });
  };
}
