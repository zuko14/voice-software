import WebSocket from 'ws';
import type { Lang } from '../../contracts/common.ts';

export type SttEvent =
  | { type: 'speech_start' }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string; confidence: number | null; language: Lang | null }
  | { type: 'eager_end'; text: string }
  | { type: 'resumed' }
  | { type: 'end_of_turn'; text: string }
  | { type: 'closed'; expected: boolean }
  | { type: 'error'; error: Error };

export interface SttStream {
  write(pcm: Buffer): void;
  setLanguage(l: Lang | 'auto'): void;
  close(): void;
  seconds(): number; // audio sent so far, for the cost
}

export type OpenStt = (o: {
  model: string;
  lang: Lang | 'auto';
  keyterms: string[];
  apiKey: string;
  onEvent(e: SttEvent): void;
  url?: string;
}) => SttStream;

export const HANDSHAKE_MS = 3000; // a caller is talking to nobody until the socket opens
const BYTES_PER_SECOND = 16_000; // 8 kHz * 16-bit mono
const MAX_PENDING_BYTES = BYTES_PER_SECOND * 2; // 2 s pre-open cap
const KEEP_ALIVE_MS = 4000; // matches prototype src/stt.js

export function sanitizeError(err: unknown, apiKey: string): Error {
  let msg = err instanceof Error ? err.message : String(err);
  if (apiKey) {
    msg = msg.split(apiKey).join('[REDACTED]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) msg = msg.split(encoded).join('[REDACTED]');
  }
  return new Error(msg);
}

/** Shared WebSocket transport for Deepgram Nova (/v1/listen) and Flux (/v2/listen). */
export function openDeepgramSocket(o: {
  url: string;
  apiKey: string;
  keepAliveMode: 'json' | 'ping';
  onEvent(e: SttEvent): void;
  onMessage(msg: Record<string, unknown>): void;
  onSetLanguage(l: Lang | 'auto'): void;
}): SttStream {
  const ws = new WebSocket(o.url, { headers: { Authorization: `Token ${o.apiKey}` }, handshakeTimeout: HANDSHAKE_MS });
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let bytesSent = 0;
  let closing = false;
  let closedEmitted = false;
  let terminateTimer: ReturnType<typeof setTimeout> | undefined;

  const keepAlive = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (o.keepAliveMode === 'json') ws.send('{"type":"KeepAlive"}');
    else ws.ping();
  }, KEEP_ALIVE_MS);
  keepAlive.unref();

  const emitClosed = () => {
    if (closedEmitted) return;
    closedEmitted = true;
    clearInterval(keepAlive);
    if (terminateTimer) clearTimeout(terminateTimer);
    pending.length = 0;
    pendingBytes = 0;
    o.onEvent({ type: 'closed', expected: closing });
  };

  ws.on('open', () => {
    if (closing) return;
    for (const chunk of pending.splice(0)) {
      ws.send(chunk);
      bytesSent += chunk.length;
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
    if (msg.type === 'Error') {
      const text = typeof msg.message === 'string' ? msg.message : typeof msg.description === 'string' ? msg.description : 'deepgram error';
      o.onEvent({ type: 'error', error: sanitizeError(text, o.apiKey) });
      return;
    }
    o.onMessage(msg);
  });

  ws.on('error', (err) => {
    // Terminating a CONNECTING socket on intentional close() emits an abort error in ws; suppress only that.
    if (closing && ws.readyState !== WebSocket.OPEN) return;
    o.onEvent({ type: 'error', error: sanitizeError(err, o.apiKey) });
  });

  ws.on('close', emitClosed);

  return {
    write(pcm: Buffer) {
      if (closing || closedEmitted || pcm.length === 0) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pcm);
        bytesSent += pcm.length;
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
      o.onSetLanguage(l);
    },
    close() {
      if (closing || closedEmitted) {
        closing = true;
        return;
      }
      closing = true;
      clearInterval(keepAlive);
      pending.length = 0;
      pendingBytes = 0;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send('{"type":"CloseStream"}');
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
}
