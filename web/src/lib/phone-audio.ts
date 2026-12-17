export type WebCallTurn = {
  event: 'turn';
  seq: number;
  role: 'agent' | 'customer';
  text: string;
  language: string | null;
  node_id: string | null;
  interrupted: boolean;
  guardrail_hits: string[];
  facts: Array<{ chunk_id: string; topic: string; class: string }>;
};

export type WebCallEvent =
  | WebCallTurn
  | { event: 'state'; status: string; node_id: string | null }
  | { event: 'ended'; outcome: string; fields: Record<string, string>; language: string }
  | { event: 'error'; code: string; message: string }
  | { event: 'open' }
  | { event: 'close' };

const WORKLET_CODE = `
class PhoneAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capBuf = new Int16Array(160);
    this.capFill = 0;
    this.capRatio = sampleRate / 8000;
    this.capPos = 0;
    this.playQueue = [];
    this.playStep = 8000 / sampleRate;
    this.playPos = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === 'audio' && m.samples) {
        this.playQueue.push({ kind: 'samples', data: m.samples });
      } else if (m.type === 'checkpoint') {
        this.playQueue.push({ kind: 'checkpoint', name: m.name });
      } else if (m.type === 'clear') {
        this.playQueue = [];
        this.playPos = 0;
        this.port.postMessage({ type: 'clearedAudio' });
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    if (input && input.length > 0) {
      while (this.capPos < input.length) {
        const idx = Math.floor(this.capPos);
        const frac = this.capPos - idx;
        const s0 = input[idx] || 0;
        const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
        const v = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
        this.capBuf[this.capFill++] = v < 0 ? v * 32768 : v * 32767;
        if (this.capFill === 160) {
          const out = new Int16Array(this.capBuf);
          this.port.postMessage({ type: 'media', buffer: out.buffer }, [out.buffer]);
          this.capFill = 0;
        }
        this.capPos += this.capRatio;
      }
      this.capPos -= input.length;
    }

    const output = outputs[0] && outputs[0][0];
    if (output) {
      for (let i = 0; i < output.length; i++) {
        while (this.playQueue.length > 0 && this.playQueue[0].kind === 'checkpoint') {
          const ck = this.playQueue.shift();
          this.port.postMessage({ type: 'playedStream', name: ck.name });
        }
        const head = this.playQueue[0];
        if (!head) {
          output[i] = 0;
          continue;
        }
        const idx = Math.floor(this.playPos);
        if (idx >= head.data.length) {
          this.playQueue.shift();
          this.playPos -= head.data.length;
          i--;
          continue;
        }
        const frac = this.playPos - idx;
        const s0 = head.data[idx] || 0;
        const s1 = idx + 1 < head.data.length ? head.data[idx + 1] : s0;
        output[i] = s0 + (s1 - s0) * frac;
        this.playPos += this.playStep;
      }
      while (this.playQueue.length > 0 && this.playQueue[0].kind === 'checkpoint') {
        const ck = this.playQueue.shift();
        this.port.postMessage({ type: 'playedStream', name: ck.name });
      }
    }
    return true;
  }
}
registerProcessor('phone-audio-processor', PhoneAudioProcessor);
`;

const MAX_CALL_MS = 300_000;

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function fromBase64ToFloat32(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

export function describeMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Microphone access was denied. Allow the microphone in your browser address bar and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device. Connect a microphone and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is in use by another app. Close that app and try again.';
  }
  return 'Could not access your microphone. Check your browser audio settings and try again.';
}

/** Requests microphone permission first so a denial is caught before opening a web-call ticket. */
export async function requestMic(): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Your browser cannot use a microphone on this page. Open it over HTTPS and try again.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (err) {
    throw new Error(describeMicError(err));
  }
}

export async function connectPhoneAudio(o: {
  stream: MediaStream;
  ticketUrl: string;
  onEvent: (e: WebCallEvent) => void;
  onError: (message: string) => void;
}): Promise<{ stop: () => void }> {
  let ctx: AudioContext;
  try {
    ctx = new AudioContext({ sampleRate: 8000 });
  } catch {
    ctx = new AudioContext();
  }
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  const workletUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
  let node: AudioWorkletNode;
  try {
    await ctx.audioWorklet.addModule(workletUrl);
    node = new AudioWorkletNode(ctx, 'phone-audio-processor');
  } catch (err) {
    URL.revokeObjectURL(workletUrl);
    for (const tr of o.stream.getTracks()) tr.stop();
    await ctx.close().catch(() => {});
    throw err;
  }

  const source = ctx.createMediaStreamSource(o.stream);
  source.connect(node);
  node.connect(ctx.destination);

  const streamId = `web-${crypto.randomUUID()}`;
  const ws = new WebSocket(o.ticketUrl);
  let stopped = false;
  const maxTimer = window.setTimeout(() => stop(), MAX_CALL_MS);

  const send = (payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  const cleanup = () => {
    window.clearTimeout(maxTimer);
    URL.revokeObjectURL(workletUrl);
    try {
      source.disconnect();
      node.disconnect();
    } catch {
      // ignore disconnect errors on teardown
    }
    for (const tr of o.stream.getTracks()) tr.stop();
    void ctx.close().catch(() => {});
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    send({ event: 'stop', streamId });
    if (ws.readyState <= WebSocket.OPEN) ws.close();
    cleanup();
  };

  node.port.onmessage = (e) => {
    const m = e.data as { type?: string; buffer?: ArrayBuffer; name?: string } | undefined;
    if (!m || stopped) return;
    if (m.type === 'media' && m.buffer) {
      send({ event: 'media', media: { payload: toBase64(new Uint8Array(m.buffer)) } });
    } else if (m.type === 'playedStream' && m.name) {
      send({ event: 'playedStream', streamId, name: m.name });
    } else if (m.type === 'clearedAudio') {
      send({ event: 'clearedAudio', streamId });
    }
  };

  ws.addEventListener('open', () => {
    send({ event: 'start', start: { callId: 'web', streamId } });
    o.onEvent({ event: 'open' });
  });

  ws.addEventListener('message', (ev) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.event === 'playAudio') {
      const media = msg.media as { payload?: string } | undefined;
      if (media?.payload) {
        const samples = fromBase64ToFloat32(media.payload);
        node.port.postMessage({ type: 'audio', samples }, [samples.buffer]);
      }
    } else if (msg.event === 'checkpoint' && typeof msg.name === 'string') {
      node.port.postMessage({ type: 'checkpoint', name: msg.name });
    } else if (msg.event === 'clearAudio') {
      node.port.postMessage({ type: 'clear' });
    } else if (msg.event === 'turn' || msg.event === 'state' || msg.event === 'ended' || msg.event === 'error') {
      o.onEvent(msg as WebCallEvent);
      if (msg.event === 'error') o.onError(String(msg.message ?? 'Voice call error'));
    }
  });

  ws.addEventListener('error', () => {
    if (!stopped) o.onError('Could not connect the voice call. Please try again.');
  });

  ws.addEventListener('close', () => {
    if (!stopped) {
      stopped = true;
      cleanup();
    }
    o.onEvent({ event: 'close' });
  });

  return { stop };
}
