import WebSocket from 'ws';
import { LANGS, type Lang } from '../../contracts/common.ts';
import { HANDSHAKE_MS, sanitizeError, type OpenStt, type SttEvent, type SttStream } from './types.ts';

const DEFAULT_URL = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const BYTES_PER_SECOND = 16_000; // 8 kHz * 16-bit mono
const MAX_CHUNK_BYTES = 8_000; // 500 ms max per audio_input message
const MAX_PENDING_BYTES = BYTES_PER_SECOND * 2; // 2 s pre-open cap
const PING_INTERVAL_MS = 30_000; // Sarvam closes idle sockets after 60 s
const MAX_KEYTERMS = 50;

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

function sarvamUrl(o: Parameters<OpenStt>[0]): string {
  const u = new URL(o.url ?? DEFAULT_URL);
  u.searchParams.set('model', o.model || 'saaras:v4');
  u.searchParams.set('mode', 'codemix');
  u.searchParams.set('encoding', 'linear16');
  u.searchParams.set('sample_rate', '8000');
  u.searchParams.set('language_code', o.lang);
  if (o.keyterms.length > 0) {
    u.searchParams.set('keyterms', JSON.stringify(o.keyterms.slice(0, MAX_KEYTERMS)));
  }
  return u.toString();
}

function sendAudioFrames(ws: WebSocket, pcm: Buffer): number {
  for (let off = 0; off < pcm.length; off += MAX_CHUNK_BYTES) {
    const slice = pcm.subarray(off, off + MAX_CHUNK_BYTES);
    ws.send(JSON.stringify({ event: 'audio_input', audio: slice.toString('base64') }));
  }
  return pcm.length;
}

export const openSarvam: OpenStt = (o): SttStream => {
  const ws = new WebSocket(sarvamUrl(o), { headers: { 'api-subscription-key': o.apiKey }, handshakeTimeout: HANDSHAKE_MS });
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let bytesSent = 0;
  let currentLang: Lang | 'auto' = o.lang;
  let pendingLangUpdate = false;
  let closing = false;
  let closedEmitted = false;
  let terminateTimer: ReturnType<typeof setTimeout> | undefined;

  const pingTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, PING_INTERVAL_MS);
  pingTimer.unref();

  const emitClosed = () => {
    if (closedEmitted) return;
    closedEmitted = true;
    clearInterval(pingTimer);
    if (terminateTimer) clearTimeout(terminateTimer);
    pending.length = 0;
    pendingBytes = 0;
    o.onEvent({ type: 'closed', expected: closing });
  };

  ws.on('open', () => {
    if (closing) return;
    if (pendingLangUpdate) {
      pendingLangUpdate = false;
      ws.send(JSON.stringify({ event: 'config.update', language_code: currentLang }));
    }
    for (const chunk of pending.splice(0)) {
      bytesSent += sendAudioFrames(ws, chunk);
    }
    pendingBytes = 0;
  });

  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw.toString()) as unknown;
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const event = typeof msg.event === 'string' ? msg.event : typeof msg.type === 'string' ? msg.type : '';
    const data = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, unknown>) : undefined;
    const rawText = typeof msg.text === 'string'
      ? msg.text
      : typeof msg.transcript === 'string'
        ? msg.transcript
        : typeof data?.transcript === 'string'
          ? data.transcript
          : typeof data?.text === 'string'
            ? data.text
            : '';
    const text = rawText.trim();

    if (event === 'error') {
      const errMsg = typeof msg.message === 'string' ? msg.message : text || 'sarvam error';
      o.onEvent({ type: 'error', error: sanitizeError(errMsg, o.apiKey) });
      return;
    }
    if (event === 'vad.speech_start' || event === 'speech_start') {
      o.onEvent({ type: 'speech_start' });
      return;
    }
    if (event === 'transcript.partial') {
      if (text) o.onEvent({ type: 'partial', text });
      return;
    }
    if (event === 'transcript.final') {
      const conf = typeof msg.confidence === 'number'
        ? msg.confidence
        : typeof data?.confidence === 'number'
          ? data.confidence
          : null;
      const language = toLang(msg.language_code ?? msg.language ?? data?.language_code) ?? (currentLang === 'auto' ? null : currentLang);
      o.onEvent({ type: 'final', text, confidence: conf, language });
      o.onEvent({ type: 'eager_end', text });
    }
  });

  ws.on('error', (err) => {
    if (closing && ws.readyState !== WebSocket.OPEN) return;
    o.onEvent({ type: 'error', error: sanitizeError(err, o.apiKey) });
  });

  ws.on('close', emitClosed);

  return {
    write(pcm: Buffer) {
      if (closing || closedEmitted || pcm.length === 0) return;
      if (ws.readyState === WebSocket.OPEN) {
        bytesSent += sendAudioFrames(ws, pcm);
      } else if (ws.readyState === WebSocket.CONNECTING) {
        pending.push(pcm);
        pendingBytes += pcm.length;
        while (pendingBytes > MAX_PENDING_BYTES && pending.length > 0) {
          const excess = pendingBytes - MAX_PENDING_BYTES;
          const head = pending[0]!;
          if (head.length <= excess) {
            pending.shift();
            pendingBytes -= head.length;
          } else {
            pending[0] = head.subarray(excess);
            pendingBytes = MAX_PENDING_BYTES;
          }
        }
      }
    },
    setLanguage(l) {
      currentLang = l;
      if (closing || closedEmitted) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ event: 'config.update', language_code: l }));
      } else if (ws.readyState === WebSocket.CONNECTING) {
        pendingLangUpdate = true;
      }
    },
    close() {
      if (closing || closedEmitted) {
        closing = true;
        return;
      }
      closing = true;
      clearInterval(pingTimer);
      pending.length = 0;
      pendingBytes = 0;
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000);
        terminateTimer = setTimeout(() => ws.terminate(), 1000);
        terminateTimer.unref();
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    },
    seconds() {
      return bytesSent / BYTES_PER_SECOND;
    },
  };
};
