import { openDeepgramSocket, type OpenStt } from './types.ts';

const DEFAULT_URL = 'wss://api.deepgram.com/v2/listen';

function fluxUrl(o: Parameters<OpenStt>[0]): string {
  const u = new URL(o.url ?? DEFAULT_URL);
  u.searchParams.set('model', o.model || 'flux-general-en');
  u.searchParams.set('encoding', 'linear16');
  u.searchParams.set('sample_rate', '8000');
  u.searchParams.set('eager_eot_threshold', '0.4');
  // V-08: omit keyterm on Flux until Deepgram support on /v2/listen is verified.
  return u.toString();
}

export const openFlux: OpenStt = (o) => {
  return openDeepgramSocket({
    url: fluxUrl(o),
    apiKey: o.apiKey,
    // /v2/listen rejects JSON KeepAlive with UNPARSABLE_CLIENT_MESSAGE; use WebSocket ping frames.
    keepAliveMode: 'ping',
    onEvent: o.onEvent,
    onSetLanguage() {
      // Flux is English turn-based STT; language stays fixed for the stream.
    },
    onMessage(msg) {
      if (msg.type !== 'TurnInfo') return;
      const text = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
      switch (msg.event) {
        case 'StartOfTurn':
          o.onEvent({ type: 'speech_start' });
          break;
        case 'Update':
          o.onEvent({ type: 'partial', text });
          break;
        case 'EagerEndOfTurn':
          o.onEvent({ type: 'eager_end', text });
          break;
        case 'TurnResumed':
          o.onEvent({ type: 'resumed' });
          break;
        case 'EndOfTurn':
          o.onEvent({ type: 'end_of_turn', text });
          break;
      }
    },
  });
};
