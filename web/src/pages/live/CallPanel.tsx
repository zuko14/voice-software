import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AgentDetail,
  AgentList,
  CallCommandList,
  CallCommandReply,
  CallDetail,
} from '@contracts/api.ts';
import { Lang as LangSchema, Phone as PhoneSchema, type Lang } from '@contracts/common.ts';
import { call, UiError } from '../../api.ts';
import { liveText } from '../../i18n/live-en.ts';
import { startListening, type ListenState } from '../../lib/listen.ts';
import { Button, Field, SelectField, Status } from '../../ui/controls.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { LangText } from '../../ui/LangText.tsx';
import { VoiceLine, turnsToVoiceSegments } from '../../ui/VoiceLine.tsx';
import { ACTIVE_CALL_STATUSES, formatSeconds, reasonLabel, type LiveItem, type LiveTurn } from './Lane.tsx';

type CommandEntry = {
  id: string;
  command: string;
  handled_at: string | null;
  result: string | null;
  errorText?: string;
};

type CallPanelProps = {
  tenantId: string;
  item: LiveItem;
  liveTurns: LiveTurn[];
  needsKey: string | null;
  nowMs: number;
  telecallerView: boolean;
  readOnly: boolean;
  onSeedTurns(callId: string, loaded: Array<{ seq: number; role: string; text: string; node_id: string | null }>): void;
  onClose(): void;
};

function normalizeTransferPhone(raw: string): string {
  const cleaned = raw.replace(/[\s-]/g, '').trim();
  return /^[6-9]\d{9}$/.test(cleaned) ? `+91${cleaned}` : cleaned;
}

function describeCommandResult(entry: CommandEntry): { tone: 'wait' | 'ok' | 'bad'; text: string } {
  if (entry.errorText) {
    return { tone: 'bad', text: `${liveText.panel.commandStates.failedPrefix}: ${entry.errorText}` };
  }
  if (!entry.handled_at) {
    return { tone: 'wait', text: liveText.panel.commandStates.sent };
  }
  if (entry.result === 'ok') {
    return { tone: 'ok', text: liveText.panel.commandStates.done };
  }
  const reason = (entry.result && liveText.panel.commandReasons[entry.result]) || entry.result || 'Could not finish.';
  return { tone: 'bad', text: `${liveText.panel.commandStates.failedPrefix}: ${reason}` };
}

export function CallPanel({
  tenantId,
  item,
  liveTurns,
  needsKey,
  nowMs,
  telecallerView,
  readOnly,
  onSeedTurns,
  onClose,
}: CallPanelProps) {
  const [listenState, setListenState] = useState<ListenState>('idle');
  const [listenError, setListenError] = useState<string | null>(null);
  const [livePeaks, setLivePeaks] = useState<number[]>([]);
  const [whisperText, setWhisperText] = useState('');
  const [lineKey, setLineKey] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [transferError, setTransferError] = useState<string | undefined>(undefined);
  const [commands, setCommands] = useState<CommandEntry[]>([]);
  const [busyCmd, setBusyCmd] = useState<string | null>(null);
  const [seekPosMs, setSeekPosMs] = useState<number | undefined>(undefined);

  const listenerRef = useRef<{ stop(): Promise<void> } | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const callId = item.id;
  const callIdRef = useRef(callId);
  callIdRef.current = callId;

  const stopAudio = useCallback(() => {
    const active = listenerRef.current;
    listenerRef.current = null;
    if (active) {
      void active.stop();
    }
  }, []);

  // Stop listening whenever call changes or panel unmounts/closes.
  useEffect(() => {
    setCommands([]);
    setLivePeaks([]);
    setListenError(null);
    setListenState('idle');
    setSeekPosMs(undefined);
    setTransferError(undefined);
    return () => {
      stopAudio();
    };
  }, [callId, stopAudio]);

  // Move keyboard focus into the panel when opened, and support Escape to close.
  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        stopAudio();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, stopAudio]);

  const detailQ = useQuery({
    queryKey: ['live-call-detail', tenantId, callId],
    queryFn: () => call('GET', `/api/v1/calls/${callId}`, CallDetail),
    enabled: !telecallerView,
    staleTime: 10_000,
  });

  useEffect(() => {
    if (detailQ.data?.turns.length) {
      onSeedTurns(callId, detailQ.data.turns);
    }
  }, [callId, detailQ.data, onSeedTurns]);

  const agentsQ = useQuery({
    queryKey: ['agents', tenantId],
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
    enabled: !telecallerView && !item.agent_id,
    staleTime: 60_000,
  });

  const resolvedAgentId =
    item.agent_id
    ?? agentsQ.data?.items.find((a) => a.name === item.agent_name)?.id
    ?? null;

  const agentDetailQ = useQuery({
    queryKey: ['agent-detail', tenantId, resolvedAgentId],
    queryFn: () => call('GET', `/api/v1/agents/${resolvedAgentId}`, AgentDetail),
    enabled: !telecallerView && Boolean(resolvedAgentId),
    staleTime: 60_000,
  });

  const preparedLines = useMemo(() => {
    const spec = agentDetailQ.data?.live?.spec ?? agentDetailQ.data?.draft?.spec;
    if (!spec) return [] as Array<{ key: string; preview: string }>;
    const lang = item.language ?? spec.languages[0] ?? 'en-IN';
    return Object.entries(spec.lines).map(([key, def]) => ({
      key,
      preview: def.text[lang] ?? Object.values(def.text)[0] ?? key,
    }));
  }, [agentDetailQ.data, item.language]);

  // Hydrate recent non-monitor commands on open so re-opening keeps command state.
  useEffect(() => {
    if (telecallerView) return;
    let active = true;
    void call('GET', `/api/v1/calls/${callId}/commands`, CallCommandList)
      .then((res) => {
        if (!active || callIdRef.current !== callId) return;
        const hydrated = res.items
          .filter((r) => r.command !== 'monitor_start' && r.command !== 'monitor_stop')
          .slice(0, 10)
          .map((r) => ({
            id: r.id,
            command: r.command,
            handled_at: r.handled_at,
            result: r.result,
          }));
        if (hydrated.length === 0) return;
        setCommands((prev) => {
          if (prev.length === 0) return hydrated;
          const seen = new Set(prev.map((p) => p.id));
          return [...prev, ...hydrated.filter((h) => !seen.has(h.id))].slice(0, 10);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [callId, telecallerView]);

  const hasPendingCommand = commands.some((c) => !c.handled_at && !c.errorText);

  useEffect(() => {
    if (telecallerView || !hasPendingCommand) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await call('GET', `/api/v1/calls/${callId}/commands`, CallCommandList);
        if (!active || callIdRef.current !== callId) return;
        const byId = new Map(res.items.map((r) => [r.id, r]));
        setCommands((prev) =>
          prev.map((entry) => {
            const row = byId.get(entry.id);
            if (!row) return entry;
            return {
              ...entry,
              handled_at: row.handled_at,
              result: row.result,
            };
          }),
        );
      } catch {
        // Keep current command state if transient poll fails.
      }
    };
    const timer = window.setInterval(() => void poll(), 400);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [callId, hasPendingCommand, telecallerView]);

  const sendCmd = async (
    body:
      | { command: 'whisper'; text: string }
      | { command: 'say_line'; line: string }
      | { command: 'transfer'; to?: string }
      | { command: 'hangup' },
  ) => {
    if (readOnly || busyCmd) return;
    const targetCallId = callId;
    setBusyCmd(body.command);
    const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setCommands((prev) => [{ id: tempId, command: body.command, handled_at: null, result: null }, ...prev.slice(0, 9)]);
    try {
      const reply = await call('POST', `/api/v1/calls/${targetCallId}/commands`, CallCommandReply, body);
      if (callIdRef.current !== targetCallId) return;
      setCommands((prev) =>
        prev.map((c) =>
          c.id === tempId
            ? { id: reply.id || tempId, command: body.command, handled_at: reply.handled_at, result: reply.result }
            : c,
        ),
      );
      if (body.command === 'whisper') setWhisperText('');
      if (body.command === 'transfer') setTransferTo('');
    } catch (err) {
      if (callIdRef.current !== targetCallId) return;
      const msg = err instanceof UiError ? err.message : 'Could not send command.';
      setCommands((prev) =>
        prev.map((c) =>
          c.id === tempId
            ? { ...c, handled_at: new Date().toISOString(), result: 'error', errorText: msg }
            : c,
        ),
      );
    } finally {
      setBusyCmd(null);
    }
  };

  const toggleListen = () => {
    if (listenState === 'listening' || listenState === 'connecting') {
      stopAudio();
      return;
    }
    setListenError(null);
    listenerRef.current = startListening({
      tenantId,
      callId,
      onState: setListenState,
      onAudioLevel: (peak) => {
        setLivePeaks((prev) => [...prev.slice(-29), Number(Math.max(0.08, Math.min(1, peak)).toFixed(2))]);
      },
      onError: (msg) => setListenError(msg || liveText.panel.listenFailed),
    });
  };

  const handleClose = () => {
    stopAudio();
    onClose();
  };

  const who = item.lead_name?.trim() || formatPhone(item.customer_phone) || liveText.unknownCaller;
  const startMs = Date.parse(item.answered_at ?? item.created_at);
  const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : (item.duration_sec ?? 0);
  const durationMs = Math.max(10_000, elapsedSec * 1000);
  const reason = reasonLabel(needsKey);
  const statusTone = item.status === 'transferring'
    ? 'person'
    : ACTIVE_CALL_STATUSES.has(item.status)
      ? 'ok'
      : 'wait';

  const mergedTurns = useMemo(() => {
    const bySeq = new Map<number, { seq: number; role: string; text: string; node_id: string | null; started_ms: number; language: Lang | null }>();
    for (const t of detailQ.data?.turns ?? []) {
      const parsedLang = t.language ? LangSchema.safeParse(t.language) : null;
      bySeq.set(t.seq, {
        seq: t.seq,
        role: t.role,
        text: t.text,
        node_id: t.node_id,
        started_ms: t.started_ms,
        language: parsedLang?.success ? parsedLang.data : null,
      });
    }
    const baseMs = Number.isFinite(startMs)
      ? startMs
      : (liveTurns[0] ? Date.parse(liveTurns[0].at) : 0);
    for (const t of liveTurns) {
      if (!bySeq.has(t.seq)) {
        bySeq.set(t.seq, {
          seq: t.seq,
          role: t.role,
          text: t.text,
          node_id: t.node_id,
          started_ms: Math.max(0, Date.parse(t.at) - baseMs),
          language: item.language,
        });
      }
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }, [detailQ.data?.turns, liveTurns, startMs, item.language]);

  const segments = useMemo(
    () => turnsToVoiceSegments(mergedTurns, durationMs, livePeaks),
    [mergedTurns, durationMs, livePeaks],
  );

  const handleWhisperSubmit = (e: FormEvent) => {
    e.preventDefault();
    const txt = whisperText.trim();
    if (!txt) return;
    void sendCmd({ command: 'whisper', text: txt });
  };

  const handleTransferClick = () => {
    const raw = transferTo.trim();
    if (!raw) {
      setTransferError(undefined);
      void sendCmd({ command: 'transfer' });
      return;
    }
    const normalized = normalizeTransferPhone(raw);
    const parsed = PhoneSchema.safeParse(normalized);
    if (!parsed.success) {
      setTransferError(liveText.panel.transferInvalidPhone);
      return;
    }
    setTransferError(undefined);
    void sendCmd({ command: 'transfer', to: parsed.data });
  };

  return (
    <section
      className="pane live-panel stack"
      role="region"
      aria-label={liveText.panel.regionLabel}
    >
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h2>{who}</h2>
          <div className="row small quiet">
            <span className="nums">{formatPhone(item.customer_phone)}</span>
            <span>·</span>
            <span>{item.agent_name}</span>
            <span>·</span>
            <span>{item.mission}</span>
            <span>·</span>
            <span className="nums">{formatSeconds(elapsedSec)}</span>
          </div>
          <div className="row">
            {reason ? (
              <Status tone="person">{reason}</Status>
            ) : (
              <Status tone={statusTone}>{liveText.statuses[item.status] ?? item.status}</Status>
            )}
            {item.node_id && !telecallerView && (
              <span className="small quiet">{liveText.stepLabel}: {item.node_id}</span>
            )}
          </div>
        </div>
        <button type="button" className="btn" ref={closeBtnRef} onClick={handleClose}>
          {liveText.panel.close}
        </button>
      </div>

      {telecallerView ? (
        <div className="group stack" style={{ gap: 8 }}>
          <strong>{liveText.telecaller.handoverSummary}</strong>
          <p style={{ margin: 0 }}>{item.summary || item.transfer_reason || liveText.telecaller.handoverSummary}</p>
        </div>
      ) : (
        <>
          <VoiceLine
            segments={segments}
            duration_ms={durationMs}
            live
            position_ms={seekPosMs}
            onSeek={(ms) => setSeekPosMs(ms)}
            label={who}
          />

          <div className="row">
            <Button
              kind="primary"
              disabled={readOnly}
              onClick={toggleListen}
            >
              {listenState === 'listening' || listenState === 'connecting'
                ? liveText.panel.stopListening
                : liveText.panel.listen}
            </Button>
            {listenState === 'connecting' && <Status tone="wait">{liveText.panel.connectingAudio}</Status>}
            {listenState === 'listening' && <Status tone="ok">{liveText.panel.listening}</Status>}
            {listenError && <span className="error small" role="alert">{listenError}</span>}
          </div>

          <div className="group stack" style={{ gap: 8 }}>
            <strong>{liveText.panel.transcriptTitle}</strong>
            {detailQ.isPending && mergedTurns.length === 0 ? (
              <p className="quiet small" role="status" style={{ margin: 0 }}>{liveText.panel.loadingTurns}</p>
            ) : detailQ.isError && mergedTurns.length === 0 ? (
              <p className="error small" style={{ margin: 0 }}>{liveText.panel.turnsError}</p>
            ) : mergedTurns.length === 0 ? (
              <p className="quiet small" style={{ margin: 0 }}>{liveText.panel.noTurns}</p>
            ) : (
              <ul className="chat" style={{ maxHeight: 260 }}>
                {mergedTurns.map((t) => (
                  <li key={t.seq} className={`bubble${t.role === 'customer' ? ' me' : ''}`}>
                    <div className="small quiet">
                      {liveText.panel.roles[t.role] ?? t.role}
                      {t.node_id ? ` · ${t.node_id}` : ''}
                    </div>
                    <LangText lang={t.language ?? item.language ?? 'en-IN'}>{t.text}</LangText>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="group stack" style={{ gap: 12 }}>
            <form onSubmit={handleWhisperSubmit} className="stack" style={{ gap: 8 }}>
              <Field
                label={liveText.panel.whisperLabel}
                help={liveText.panel.whisperHelp}
                placeholder={liveText.panel.whisperPlaceholder}
                maxLength={300}
                value={whisperText}
                disabled={readOnly}
                onChange={(e) => setWhisperText(e.target.value)}
              />
              <div className="row">
                <Button type="submit" disabled={readOnly || !whisperText.trim()} busy={busyCmd === 'whisper'}>
                  {liveText.panel.sendWhisper}
                </Button>
              </div>
            </form>

            <div className="row" style={{ alignItems: 'flex-end' }}>
              <div style={{ flex: '1 1 200px' }}>
                <SelectField
                  label={liveText.panel.lineLabel}
                  value={lineKey}
                  disabled={readOnly}
                  onChange={(e) => setLineKey(e.target.value)}
                >
                  <option value="">{liveText.panel.chooseLine}</option>
                  {preparedLines.map((l) => (
                    <option key={l.key} value={l.key}>
                      {l.key} — {l.preview.slice(0, 60)}
                    </option>
                  ))}
                </SelectField>
              </div>
              <Button
                disabled={readOnly || !lineKey}
                busy={busyCmd === 'say_line'}
                onClick={() => lineKey && void sendCmd({ command: 'say_line', line: lineKey })}
              >
                {liveText.panel.sayLine}
              </Button>
            </div>

            <div className="row" style={{ alignItems: 'flex-end' }}>
              <div style={{ flex: '1 1 200px' }}>
                <Field
                  label={liveText.panel.transferLabel}
                  type="tel"
                  placeholder={liveText.panel.transferPlaceholder}
                  value={transferTo}
                  error={transferError}
                  disabled={readOnly}
                  onChange={(e) => {
                    setTransferTo(e.target.value);
                    if (transferError) setTransferError(undefined);
                  }}
                />
              </div>
              <Button
                disabled={readOnly}
                busy={busyCmd === 'transfer'}
                onClick={handleTransferClick}
              >
                {liveText.panel.transfer}
              </Button>
              <Button
                kind="danger"
                disabled={readOnly}
                busy={busyCmd === 'hangup'}
                onClick={() => void sendCmd({ command: 'hangup' })}
              >
                {liveText.panel.endCall}
              </Button>
            </div>
          </div>

          {commands.length > 0 && (
            <div className="group stack" data-testid="command-feed" style={{ gap: 8 }}>
              <strong className="small">{liveText.panel.commandsTitle}</strong>
              <ul className="list" style={{ gap: 6 }}>
                {commands.map((cmd) => {
                  const view = describeCommandResult(cmd);
                  return (
                    <li key={cmd.id} className="row" style={{ justifyContent: 'space-between', padding: '8px 12px' }}>
                      <span className="small">{liveText.panel.commandNames[cmd.command] ?? cmd.command}</span>
                      <Status tone={view.tone}>{view.text}</Status>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
