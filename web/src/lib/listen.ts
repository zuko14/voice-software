import type { z } from 'zod';
import { AudioEvent } from '@contracts/events.ts';
import { CallCommandReply } from '@contracts/api.ts';
import { call } from '../api.ts';
import { getAccessToken } from '../auth.ts';

export type ListenState = 'idle' | 'connecting' | 'listening' | 'stopped' | 'error';

export type ListenOpts = {
  tenantId: string;
  callId: string;
  onState(state: ListenState): void;
  onAudioLevel?(peak: number, seq: number): void;
  onError?(message: string): void;
  sendCommand?: (callId: string, command: 'monitor_start' | 'monitor_stop') => Promise<unknown>;
  subscribeAudio?: (handlers: {
    onFrame(payload: unknown): void;
    onSubscribed(): void;
    onError(err?: unknown): void;
  }) => () => void;
};

const LEASE_RENEW_MS = 20_000;
const PCM_SAMPLE_RATE = 8000;

function decodePcm16Le(b64: string): { samples: Float32Array; peak: number } {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = Math.floor(bytes.byteLength / 2);
  const samples = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(i * 2, true) / 32768;
    samples[i] = v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
  }
  return { samples, peak };
}

function defaultSendCommand(callId: string, command: 'monitor_start' | 'monitor_stop'): Promise<z.infer<typeof CallCommandReply>> {
  return call('POST', `/api/v1/calls/${callId}/commands`, CallCommandReply, { command });
}

function defaultSubscribeAudio(
  tenantId: string,
  callId: string,
  handlers: { onFrame(payload: unknown): void; onSubscribed(): void; onError(err?: unknown): void },
): () => void {
  let stopped = false;
  let cleanup = () => {};

  void (async () => {
    const [{ createClient }, { PublicConfig }, cfgRaw] = await Promise.all([
      import('@supabase/supabase-js'),
      import('@contracts/api.ts'),
      fetch('/config.json').then((r) => r.json() as Promise<unknown>),
    ]);
    if (stopped) return;
    const cfg = PublicConfig.parse(cfgRaw);
    const sb = createClient(cfg.supabase_url, cfg.supabase_anon_key, {
      accessToken: async () => (await getAccessToken()) ?? '',
    });

    const ch = sb
      .channel(`call:${tenantId}:${callId}:audio`, { config: { private: true } })
      .on('broadcast', { event: 'audio' }, (msg) => handlers.onFrame(msg.payload))
      .subscribe((status) => {
        if (stopped) return;
        if (status === 'SUBSCRIBED') handlers.onSubscribed();
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') handlers.onError();
      });

    cleanup = () => {
      void sb.removeChannel(ch);
      void sb.realtime.disconnect();
    };
  })().catch((err) => {
    if (!stopped) handlers.onError(err);
  });

  return () => {
    stopped = true;
    cleanup();
  };
}

/**
 * Streams live 8 kHz mono PCM from `call:<tenant>:<call>:audio` and renews the 30 s monitor lease.
 * Stopping closes AudioContext, unsubscribes, and sends `monitor_stop` immediately.
 */
export function startListening(opts: ListenOpts): { stop(): Promise<void> } {
  let stopped = false;
  let renewTimer: number | null = null;
  let unsub: (() => void) | null = null;
  let ctx: AudioContext | null = null;
  let nextPlayAt = 0;
  let leaseReady = false;
  let channelReady = false;

  const sendCmd = opts.sendCommand ?? defaultSendCommand;

  if (typeof AudioContext !== 'undefined') {
    try {
      ctx = new AudioContext({ sampleRate: PCM_SAMPLE_RATE });
    } catch {
      try {
        ctx = new AudioContext();
      } catch {
        ctx = null;
      }
    }
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  }

  const maybeMarkListening = () => {
    if (!stopped && leaseReady && channelReady) {
      opts.onState('listening');
    }
  };

  opts.onState('connecting');

  const subFn = opts.subscribeAudio ?? ((h) => defaultSubscribeAudio(opts.tenantId, opts.callId, h));
  unsub = subFn({
    onSubscribed() {
      if (stopped) return;
      channelReady = true;
      maybeMarkListening();
    },
    onFrame(payload) {
      if (stopped) return;
      const parsed = AudioEvent.safeParse(payload);
      if (!parsed.success) return;
      const { samples, peak } = decodePcm16Le(parsed.data.pcm8k_b64);
      channelReady = true;
      leaseReady = true;
      opts.onState('listening');
      opts.onAudioLevel?.(peak, parsed.data.seq);

      if (ctx && samples.length > 0) {
        try {
          if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
          const buf = ctx.createBuffer(1, samples.length, PCM_SAMPLE_RATE);
          buf.getChannelData(0).set(samples);
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.connect(ctx.destination);
          const now = ctx.currentTime;
          if (nextPlayAt < now || nextPlayAt - now > 0.5) {
            nextPlayAt = now + 0.02;
          }
          src.start(nextPlayAt);
          nextPlayAt += buf.duration;
        } catch {
          // Ignore transient WebAudio scheduling errors while keeping stream alive.
        }
      }
    },
    onError() {
      if (stopped) return;
      opts.onState('error');
      opts.onError?.('Could not connect live audio.');
    },
  });

  void sendCmd(opts.callId, 'monitor_start')
    .then((reply) => {
      if (stopped) return;
      const res =
        reply && typeof reply === 'object' && 'result' in reply
          ? (reply as { result?: unknown }).result
          : null;
      if (typeof res === 'string' && res !== 'ok') {
        if (renewTimer !== null && typeof window !== 'undefined') {
          window.clearInterval(renewTimer);
          renewTimer = null;
        }
        if (unsub) {
          unsub();
          unsub = null;
        }
        if (ctx) {
          const closing = ctx;
          ctx = null;
          void closing.close().catch(() => {});
        }
        opts.onState('error');
        opts.onError?.(res === 'call_ended' ? 'The call already ended.' : 'Could not start listening.');
        return;
      }
      leaseReady = true;
      maybeMarkListening();
    })
    .catch((err: unknown) => {
      if (stopped) return;
      opts.onState('error');
      opts.onError?.(err instanceof Error ? err.message : 'Could not start listening.');
    });

  if (typeof window !== 'undefined') {
    renewTimer = window.setInterval(() => {
      if (!stopped) {
        void sendCmd(opts.callId, 'monitor_start').catch(() => {});
      }
    }, LEASE_RENEW_MS);
  }

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      if (renewTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(renewTimer);
        renewTimer = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      opts.onState('stopped');
      const stopCmd = sendCmd(opts.callId, 'monitor_stop').catch(() => {});
      const closeCtx = ctx
        ? (() => {
            const closing = ctx;
            ctx = null;
            return closing.close().catch(() => {});
          })()
        : Promise.resolve();
      await Promise.all([stopCmd, closeCtx]);
    },
  };
}
