import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import { MemberList, type LiveCalls } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { call, meQuery, UiError } from '../api.ts';
import { getTenantId, getViewing } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { liveText } from '../i18n/live-en.ts';
import { createLiveConnection, createLiveStore, type LiveSnapshot } from '../live.ts';
import { Check, Empty, Pane, QueryState } from '../ui/controls.tsx';
import { reserveSrAnnouncementWindow } from '../ui/VoiceLine.tsx';
import { CallPanel } from './live/CallPanel.tsx';
import { Lane, needsPersonKey, reasonLabel } from './live/Lane.tsx';

type LiveCallsData = z.infer<typeof LiveCalls>;

export function LivePage() {
  const qc = useQueryClient();
  const meQ = useQuery(meQuery);
  const viewing = Boolean(getViewing());
  const storedTenant = getTenantId();
  const me = meQ.data;
  const current = me?.memberships.find((m) => m.tenant_id === storedTenant) ?? me?.memberships[0];
  const tenantId = current?.tenant_id ?? storedTenant ?? '';
  const role = current?.role ?? 'viewer';
  const isViewerOnly = !viewing && role === 'viewer';
  const isTelecaller = !viewing && role === 'telecaller';
  const canMonitor = viewing || role === 'admin' || role === 'supervisor';

  const storeRef = useRef<ReturnType<typeof createLiveStore> | null>(null);
  if (!storeRef.current) storeRef.current = createLiveStore();

  const [snap, setSnap] = useState<LiveSnapshot>(() => storeRef.current!.snapshot());
  const [loaded, setLoaded] = useState(false);
  const [wasConnected, setWasConnected] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedCallId, setSelectedCallId] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [availabilityMsg, setAvailabilityMsg] = useState<string | null>(null);

  // One shared 1 s clock for call timers & silence detection.
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const connRef = useRef<{ stop(): void; reload(): Promise<void> } | null>(null);

  useEffect(() => {
    if (!tenantId || isViewerOnly) return;
    const store = storeRef.current!;
    let active = true;

    const conn = createLiveConnection({
      tenantId,
      canMonitor,
      onSnapshot: (d: LiveCallsData) => {
        if (!active) return;
        store.setSnapshot(d);
        setSnap(store.snapshot());
        setLoaded(true);
        setLoadError(null);
      },
      onStateEvent: (ev) => {
        if (!active) return;
        const shouldReload = store.applyState(ev);
        setSnap(store.snapshot());
        if (shouldReload) void conn.reload();
      },
      onTurnEvent: (ev) => {
        if (!active) return;
        store.applyTurn(ev);
        setSnap(store.snapshot());
      },
      onStatus: (ok) => {
        if (!active) return;
        if (ok) setWasConnected(true);
        store.setConnected(ok);
        setSnap(store.snapshot());
      },
      onError: (err) => {
        if (!active) return;
        setLoaded(true);
        setLoadError(err instanceof Error ? err.message : t.errors.generic);
      },
    });
    connRef.current = conn;
    return () => {
      active = false;
      conn.stop();
      connRef.current = null;
    };
  }, [tenantId, canMonitor, isViewerOnly]);

  const membersQ = useQuery({
    queryKey: ['members', tenantId],
    queryFn: () => call('GET', '/api/v1/members', MemberList),
    enabled: Boolean(tenantId) && isTelecaller,
  });

  const myMember = membersQ.data?.items.find((m) => m.user_id === me?.user_id);

  const availMut = useMutation({
    mutationFn: async (next: boolean) => {
      if (!me) return;
      await call('PATCH', `/api/v1/members/${me.user_id}`, Ok, { available_for_transfer: next });
    },
    onSuccess: () => {
      setAvailabilityMsg(liveText.telecaller.saved);
      void qc.invalidateQueries({ queryKey: ['members', tenantId] });
    },
    onError: (err) => {
      setAvailabilityMsg(err instanceof UiError ? err.message : t.errors.generic);
    },
  });

  const visibleItems = useMemo(() => {
    if (isTelecaller) {
      return snap.items.filter((it) => it.status === 'transferring' && it.transfer_user_id === me?.user_id);
    }
    return snap.items;
  }, [isTelecaller, me?.user_id, snap.items]);

  const sortedLanes = useMemo(() => {
    const decorated = visibleItems.map((item) => {
      const turns = snap.turns[item.id];
      const key = isTelecaller ? null : needsPersonKey(item, turns, nowMs);
      return { item, turns, key };
    });
    decorated.sort((a, b) => {
      if (Boolean(a.key) !== Boolean(b.key)) return a.key ? -1 : 1;
      return Date.parse(b.item.created_at) - Date.parse(a.item.created_at);
    });
    return decorated;
  }, [visibleItems, snap.turns, isTelecaller, nowMs]);

  const needsPersonCount = useMemo(
    () => sortedLanes.filter((x) => x.key !== null).length,
    [sortedLanes],
  );

  // Screen-reader announcements throttled to at most one update every 5 s.
  const srCandidate = useMemo(() => {
    if (!loaded || isViewerOnly) return '';
    if (isTelecaller) {
      return liveText.telecaller.summary(sortedLanes.length, myMember?.available_for_transfer ?? false);
    }
    const flagged = sortedLanes
      .filter((x) => x.key !== null)
      .slice(0, 2)
      .map((x) => `${x.item.lead_name || x.item.customer_phone}: ${reasonLabel(x.key)}`)
      .join('. ');
    const base = liveText.summary(sortedLanes.length, snap.capacity, needsPersonCount);
    return flagged ? `${base} ${flagged}` : base;
  }, [loaded, isViewerOnly, isTelecaller, sortedLanes, myMember?.available_for_transfer, snap.capacity, needsPersonCount]);

  const [srAnnouncement, setSrAnnouncement] = useState('');
  const srTimerRef = useRef<number | null>(null);
  const srLatestRef = useRef(srCandidate);
  srLatestRef.current = srCandidate;

  useEffect(() => {
    if (!srCandidate || srCandidate === srAnnouncement) return;
    const gate = reserveSrAnnouncementWindow();
    if (gate.allowed) {
      if (srTimerRef.current !== null) {
        window.clearTimeout(srTimerRef.current);
        srTimerRef.current = null;
      }
      setSrAnnouncement(srCandidate);
      return;
    }
    if (srTimerRef.current !== null) return;
    srTimerRef.current = window.setTimeout(() => {
      srTimerRef.current = null;
      const recheck = reserveSrAnnouncementWindow();
      if (recheck.allowed) {
        setSrAnnouncement(srLatestRef.current);
      }
    }, gate.waitMs);
  }, [srCandidate, srAnnouncement]);

  useEffect(() => {
    return () => {
      if (srTimerRef.current !== null) window.clearTimeout(srTimerRef.current);
    };
  }, []);

  const selected = useMemo(
    () => sortedLanes.find((x) => x.item.id === selectedCallId) ?? null,
    [sortedLanes, selectedCallId],
  );

  useEffect(() => {
    if (selectedCallId && !selected) {
      setSelectedCallId(null);
      if (openerRef.current?.isConnected) {
        openerRef.current.focus();
      } else {
        document.getElementById('content')?.focus();
      }
    }
  }, [selectedCallId, selected]);

  const handleSelect = useCallback((callId: string, opener: HTMLElement) => {
    openerRef.current = opener;
    setSelectedCallId(callId);
  }, []);

  const handleClosePanel = useCallback(() => {
    setSelectedCallId(null);
    const opener = openerRef.current;
    if (opener) {
      queueMicrotask(() => opener.focus());
    }
  }, []);

  const handleSeedTurns = useCallback(
    (callId: string, loadedTurns: Array<{ seq: number; role: string; text: string; node_id: string | null }>) => {
      const store = storeRef.current;
      if (!store) return;
      store.seedTurns(callId, loadedTurns, new Date().toISOString());
      setSnap(store.snapshot());
    },
    [],
  );

  if (meQ.isPending) return <p role="status" className="quiet">{t.errors.loading}</p>;
  if (isViewerOnly) return <p className="quiet">{t.errors.noAccess}</p>;

  const renderTelecaller = () => (
    <div className="stack">
      <div className="stack" style={{ gap: 8 }}>
        <h1>{liveText.title}</h1>
        <QueryState q={membersQ}>
          {() => (
            <p className="quiet" style={{ margin: 0 }}>
              {liveText.telecaller.summary(sortedLanes.length, myMember?.available_for_transfer ?? false)}
            </p>
          )}
        </QueryState>
        {loaded && wasConnected && !snap.connected && (
          <p className="small quiet" role="status" style={{ margin: 0 }}>
            {liveText.reconnecting}
          </p>
        )}
        {loadError && (
          <p className="error small" role="alert" style={{ margin: 0 }}>
            {loadError}
          </p>
        )}
      </div>

      <Pane className="live-avail-pane stack">
        {membersQ.isSuccess && myMember ? (
          <>
            <Check
              type="checkbox"
              label={liveText.telecaller.availableLabel}
              note={liveText.telecaller.availableHelp}
              checked={myMember.available_for_transfer}
              disabled={availMut.isPending}
              onChange={(e) => availMut.mutate(e.target.checked)}
            />
            {availabilityMsg && (
              <p className="small quiet" role="status" style={{ margin: 0 }}>
                {availabilityMsg}
              </p>
            )}
          </>
        ) : (
          <QueryState q={membersQ}>{() => null}</QueryState>
        )}
      </Pane>

      <div className={`live-layout${selected ? ' live-layout-open' : ''}`}>
        <Pane className={`live-lanes-pane${selected ? ' live-hide-mobile' : ''}`}>
          {!loaded ? (
            <p className="quiet" role="status" style={{ padding: 'var(--pad)', margin: 0 }}>{t.errors.loading}</p>
          ) : sortedLanes.length === 0 ? (
            <div style={{ padding: 'var(--pad)' }}>
              <Empty>{liveText.telecaller.noTransfers}</Empty>
            </div>
          ) : (
            <ul className="live-lanes">
              {sortedLanes.map(({ item, turns, key }) => (
                <Lane
                  key={item.id}
                  item={item}
                  turns={turns}
                  needsKey={key}
                  nowMs={nowMs}
                  selected={item.id === selectedCallId}
                  telecallerView
                  onSelect={handleSelect}
                />
              ))}
            </ul>
          )}
        </Pane>

        {selected && (
          <CallPanel
            tenantId={tenantId}
            item={selected.item}
            liveTurns={selected.turns ?? []}
            needsKey={selected.key}
            nowMs={nowMs}
            telecallerView
            readOnly={viewing}
            onSeedTurns={handleSeedTurns}
            onClose={handleClosePanel}
          />
        )}
      </div>
    </div>
  );

  if (isTelecaller) {
    return (
      <>
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {srAnnouncement}
        </div>
        {renderTelecaller()}
      </>
    );
  }

  return (
    <div className="stack">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {srAnnouncement}
      </div>

      <div className="stack" style={{ gap: 8 }}>
        <h1>{liveText.title}</h1>
        <p className="quiet" style={{ margin: 0 }}>
          {liveText.summary(sortedLanes.length, snap.capacity, needsPersonCount)}
        </p>
        {loaded && wasConnected && !snap.connected && (
          <p className="small quiet" role="status" style={{ margin: 0 }}>
            {liveText.reconnecting}
          </p>
        )}
        {loadError && (
          <p className="error small" role="alert" style={{ margin: 0 }}>
            {loadError}
          </p>
        )}
      </div>

      <div className={`live-layout${selected ? ' live-layout-open' : ''}`}>
        <Pane className={`live-lanes-pane${selected ? ' live-hide-mobile' : ''}`}>
          {!loaded ? (
            <p className="quiet" role="status" style={{ padding: 'var(--pad)', margin: 0 }}>{t.errors.loading}</p>
          ) : sortedLanes.length === 0 ? (
            <div style={{ padding: 'var(--pad)' }}>
              <Empty>{liveText.empty}</Empty>
            </div>
          ) : (
            <ul className="live-lanes">
              {sortedLanes.map(({ item, turns, key }) => (
                <Lane
                  key={item.id}
                  item={item}
                  turns={turns}
                  needsKey={key}
                  nowMs={nowMs}
                  selected={item.id === selectedCallId}
                  onSelect={handleSelect}
                />
              ))}
            </ul>
          )}
        </Pane>

        {selected && (
          <CallPanel
            tenantId={tenantId}
            item={selected.item}
            liveTurns={selected.turns ?? []}
            needsKey={selected.key}
            nowMs={nowMs}
            telecallerView={false}
            readOnly={viewing}
            onSeedTurns={handleSeedTurns}
            onClose={handleClosePanel}
          />
        )}
      </div>
    </div>
  );
}
