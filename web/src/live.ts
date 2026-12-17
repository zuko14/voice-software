import type { z } from 'zod';
import type { LiveCalls } from '../../src/contracts/api.ts';
import type { LiveEvent, MonitorEvent } from '../../src/contracts/events.ts';

type LiveCallsData = z.infer<typeof LiveCalls>;
type CallStateEvent = Extract<z.infer<typeof LiveEvent>, { type: 'call.state' }>;
type CallTurnEvent = z.infer<typeof MonitorEvent>;

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);

export type LiveSnapshot = LiveCallsData & {
  connected: boolean;
  turns: Record<string, CallTurnEvent[]>;
};

export type LiveSubscribeHandlers = {
  onState(payload: unknown): void;
  onTurn(payload: unknown): void;
  onSubscribed(): void;
  onDisconnected(): void;
};

export type LiveConnectionOpts = {
  tenantId: string;
  canMonitor: boolean;
  onSnapshot(data: LiveCallsData): void;
  onStateEvent?(ev: CallStateEvent): void;
  onTurnEvent?(ev: CallTurnEvent): void;
  onStatus?(connected: boolean): void;
  onError?(err: unknown): void;
  getAccessToken?: () => Promise<string | null>;
  fetchLive?: () => Promise<LiveCallsData>;
  subscribe?: (handlers: LiveSubscribeHandlers) => () => void;
};

/** Keeps in-memory active calls and live turns updated across snapshots and Realtime events. */
export function createLiveStore() {
  let data: LiveCallsData = { items: [], capacity: 0, active: 0 };
  let connected = false;
  const turns: Record<string, CallTurnEvent[]> = {};

  return {
    setSnapshot(next: LiveCallsData): void {
      data = next;
      const activeIds = new Set(next.items.map((c) => c.id));
      for (const id of Object.keys(turns)) {
        if (!activeIds.has(id)) delete turns[id];
      }
    },
    setConnected(ok: boolean): void {
      connected = ok;
    },
    applyState(ev: CallStateEvent): boolean {
      const idx = data.items.findIndex((c) => c.id === ev.call_id);
      if (TERMINAL_STATUSES.has(ev.status)) {
        if (idx === -1) return false;
        const items = data.items.filter((c) => c.id !== ev.call_id);
        delete turns[ev.call_id];
        data = { ...data, items, active: items.length };
        return false;
      }
      if (idx === -1) {
        return true; // New call started elsewhere: caller should reload GET /live.
      }
      const prev = data.items[idx]!;
      const items = [...data.items];
      items[idx] = { ...prev, status: ev.status, outcome: ev.outcome };
      data = { ...data, items };
      return (ev.status === 'transferring') !== (prev.status === 'transferring');
    },
    applyTurn(ev: CallTurnEvent): void {
      const list = turns[ev.call_id] ?? [];
      if (!list.some((t) => t.seq === ev.seq)) {
        turns[ev.call_id] = [...list, ev].sort((a, b) => a.seq - b.seq);
      }
      const idx = data.items.findIndex((c) => c.id === ev.call_id);
      if (idx !== -1) {
        const items = [...data.items];
        items[idx] = {
          ...items[idx]!,
          node_id: ev.node_id ?? items[idx]!.node_id,
          last_text: ev.text,
          last_turn_at: ev.at,
        };
        data = { ...data, items };
      }
    },
    seedTurns(callId: string, loaded: Array<{ seq: number; role: string; text: string; node_id: string | null }>, fallbackAt: string): void {
      const existing = turns[callId] ?? [];
      const seen = new Set(existing.map((t) => t.seq));
      const added: CallTurnEvent[] = loaded
        .filter((t) => !seen.has(t.seq))
        .map((t) => ({
          type: 'call.turn',
          call_id: callId,
          seq: t.seq,
          role: t.role,
          text: t.text,
          node_id: t.node_id,
          at: fallbackAt,
        }));
      if (added.length > 0) {
        turns[callId] = [...existing, ...added].sort((a, b) => a.seq - b.seq);
      }
    },
    snapshot(): LiveSnapshot {
      return { ...data, connected, turns };
    },
  };
}

async function defaultFetchLive(tenantId: string, getAccessToken?: () => Promise<string | null>): Promise<LiveCallsData> {
  const [{ LiveCalls: LiveCallsSchema }, token] = await Promise.all([
    import('../../src/contracts/api.ts'),
    getAccessToken ? getAccessToken() : Promise.resolve(null),
  ]);
  const res = await fetch('/api/v1/live', {
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      'x-tenant-id': tenantId,
    },
  });
  if (!res.ok) throw new Error(`GET /api/v1/live failed: ${res.status}`);
  return LiveCallsSchema.parse(await res.json());
}

function defaultSubscribe(
  tenantId: string,
  canMonitor: boolean,
  getAccessToken: (() => Promise<string | null>) | undefined,
  handlers: LiveSubscribeHandlers,
): () => void {
  let stopped = false;
  let cleanup = () => {};

  void (async () => {
    const [{ createClient }, { PublicConfig }, cfgRaw] = await Promise.all([
      import('@supabase/supabase-js'),
      import('../../src/contracts/api.ts'),
      fetch('/config.json').then((r) => r.json() as Promise<unknown>),
    ]);
    if (stopped) return;
    const cfg = PublicConfig.parse(cfgRaw);
    const sb = createClient(cfg.supabase_url, cfg.supabase_anon_key, {
      accessToken: async () => (await getAccessToken?.()) ?? '',
    });

    const liveCh = sb
      .channel(`tenant:${tenantId}:live`, { config: { private: true } })
      .on('broadcast', { event: 'call.state' }, (msg) => handlers.onState(msg.payload))
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') handlers.onSubscribed();
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') handlers.onDisconnected();
      });

    const monitorCh = canMonitor
      ? sb
          .channel(`tenant:${tenantId}:monitor`, { config: { private: true } })
          .on('broadcast', { event: 'call.turn' }, (msg) => handlers.onTurn(msg.payload))
          .subscribe()
      : null;

    cleanup = () => {
      void sb.removeChannel(liveCh);
      if (monitorCh) void sb.removeChannel(monitorCh);
      void sb.realtime.disconnect();
    };
  })().catch(() => {
    handlers.onDisconnected();
  });

  return () => {
    stopped = true;
    cleanup();
  };
}

/**
 * Connects to live call state (and monitor transcripts for supervisors/admins).
 * Always reloads GET /api/v1/live on initial start and after any Realtime reconnect.
 */
export function createLiveConnection(opts: LiveConnectionOpts): { stop(): void; reload(): Promise<void> } {
  let stopped = false;
  let firstSubscribe = true;
  let inFlight: Promise<void> | null = null;
  let reloadQueued = false;
  let reloadSeq = 0;
  const fetchFn = opts.fetchLive ?? (() => defaultFetchLive(opts.tenantId, opts.getAccessToken));

  const runReload = async (): Promise<void> => {
    if (stopped) return;
    const seq = ++reloadSeq;
    try {
      const snap = await fetchFn();
      if (!stopped && seq === reloadSeq) opts.onSnapshot(snap);
    } catch (err) {
      if (!stopped && seq === reloadSeq) opts.onError?.(err);
    }
  };

  const reload = async (): Promise<void> => {
    if (stopped) return;
    if (inFlight) {
      reloadQueued = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        await runReload();
        while (reloadQueued && !stopped) {
          reloadQueued = false;
          await runReload();
        }
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  void reload();

  const handlers: LiveSubscribeHandlers = {
    onState(payload: unknown) {
      if (stopped || !payload || typeof payload !== 'object') return;
      const p = payload as Partial<CallStateEvent>;
      if (p.type !== 'call.state' || typeof p.call_id !== 'string' || typeof p.status !== 'string' || typeof p.at !== 'string') return;
      opts.onStateEvent?.({
        type: 'call.state',
        call_id: p.call_id,
        status: p.status,
        outcome: typeof p.outcome === 'string' ? p.outcome : null,
        at: p.at,
      });
    },
    onTurn(payload: unknown) {
      if (stopped || !opts.canMonitor || !payload || typeof payload !== 'object') return;
      const p = payload as Partial<CallTurnEvent>;
      if (
        p.type !== 'call.turn'
        || typeof p.call_id !== 'string'
        || typeof p.seq !== 'number'
        || typeof p.role !== 'string'
        || typeof p.text !== 'string'
        || typeof p.at !== 'string'
      ) {
        return;
      }
      opts.onTurnEvent?.({
        type: 'call.turn',
        call_id: p.call_id,
        seq: p.seq,
        role: p.role,
        text: p.text,
        node_id: typeof p.node_id === 'string' ? p.node_id : null,
        at: p.at,
      });
    },
    onSubscribed() {
      if (stopped) return;
      opts.onStatus?.(true);
      if (firstSubscribe) {
        firstSubscribe = false;
        return;
      }
      void reload();
    },
    onDisconnected() {
      if (stopped) return;
      opts.onStatus?.(false);
    },
  };

  const unsubscribe = (opts.subscribe ?? ((h) => defaultSubscribe(opts.tenantId, opts.canMonitor, opts.getAccessToken, h)))(handlers);

  return {
    reload,
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}
