import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { z } from 'zod';
import { CallDetail, CallFieldsFix } from '@contracts/api.ts';
import { Lang as LangSchema, Ok, type Lang } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../api.ts';
import { getViewing } from '../auth.ts';
import { callsText, formatGuardrailHit, formatKeyLabel } from '../i18n/calls-en.ts';
import { Button, Field, QueryState, Status } from '../ui/controls.tsx';
import { useRole } from '../ui/CreditsBar.tsx';
import { Credits, Phone, When } from '../ui/format.tsx';
import { LangText } from '../ui/LangText.tsx';
import { VoiceLine, turnsToVoiceSegments, type VoiceSegment } from '../ui/VoiceLine.tsx';

type Detail = z.infer<typeof CallDetail>;

const CallCost = lazy(() => import('./owner/CallCost.tsx').then((m) => ({ default: m.CallCost })));

const RECORDING_TTL_SAFE_MS = 9 * 60 * 1000;

function formatMsClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseVoicePeaks(raw: unknown): VoiceSegment[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: VoiceSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const o = item as Record<string, unknown>;
    if ((o.who !== 'customer' && o.who !== 'agent') || typeof o.start_ms !== 'number' || typeof o.end_ms !== 'number' || !Array.isArray(o.peaks)) {
      return null;
    }
    out.push({
      who: o.who,
      start_ms: o.start_ms,
      end_ms: o.end_ms,
      peaks: o.peaks.map((p) => (typeof p === 'number' ? p : 0)),
    });
  }
  return out;
}

function asLang(raw: string | null, fallback: Lang | null): Lang {
  const p = raw ? LangSchema.safeParse(raw) : null;
  if (p?.success) return p.data;
  return fallback ?? 'en-IN';
}

function findUnsureTurnSeqs(detail: Detail): Map<number, string[]> {
  const result = new Map<number, string[]>();
  for (const key of detail.unsure_fields) {
    const rawVal = detail.fields[key];
    const valStr = typeof rawVal === 'string' ? rawVal.trim().toLowerCase() : '';
    let matched = false;
    if (valStr) {
      for (const turn of detail.turns) {
        if (turn.text.toLowerCase().includes(valStr)) {
          const list = result.get(turn.seq) ?? [];
          list.push(key);
          result.set(turn.seq, list);
          matched = true;
        }
      }
    }
    if (!matched) {
      const words = key.toLowerCase().split('_').filter((w) => w.length >= 3);
      for (const turn of detail.turns) {
        const hay = `${turn.node_id ?? ''} ${turn.text}`.toLowerCase();
        if (turn.role === 'customer' && words.some((w) => hay.includes(w))) {
          const list = result.get(turn.seq) ?? [];
          list.push(key);
          result.set(turn.seq, list);
          matched = true;
        }
      }
    }
    if (!matched) {
      const firstCustomer = detail.turns.find((t) => t.role === 'customer') ?? detail.turns[0];
      if (firstCustomer) {
        const list = result.get(firstCustomer.seq) ?? [];
        list.push(key);
        result.set(firstCustomer.seq, list);
      }
    }
  }
  return result;
}

export function CallPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const meQ = useQuery(meQuery);
  const isOwner = meQ.data?.platform_role === 'owner';
  const role = useRole();
  const viewing = Boolean(getViewing());
  const canCorrect = (role === 'admin' || role === 'supervisor') && !viewing;
  const isViewer = role === 'viewer';

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fetchedAtRef = useRef<number>(Date.now());
  const pendingActionRef = useRef<{ ms: number; play: boolean } | null>(null);
  const retriedUrlRef = useRef(false);

  const [posMs, setPosMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [renewingAudio, setRenewingAudio] = useState(false);
  const [audioErr, setAudioErr] = useState('');
  const [expandedFacts, setExpandedFacts] = useState<Record<number, boolean>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editVal, setEditVal] = useState('');
  const [fieldMsg, setFieldMsg] = useState('');
  const [fieldErr, setFieldErr] = useState('');

  const detailQ = useQuery({
    queryKey: ['call', id],
    queryFn: async () => {
      const data = await call('GET', `/api/v1/calls/${id}`, CallDetail);
      fetchedAtRef.current = Date.now();
      retriedUrlRef.current = false;
      return data;
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    setPosMs(0);
    setPlaying(false);
    setAudioErr('');
    setExpandedFacts({});
    setEditingKey(null);
    setFieldMsg('');
    setFieldErr('');
  }, [id]);

  const applyPendingAction = useCallback(() => {
    const audio = audioRef.current;
    const pending = pendingActionRef.current;
    if (!audio || !pending) return;
    pendingActionRef.current = null;
    const sec = Math.max(0, pending.ms / 1000);
    const maxSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : sec;
    audio.currentTime = Math.min(sec, maxSec);
    setPosMs(Math.round(audio.currentTime * 1000));
    if (pending.play) {
      void audio.play().catch(() => {});
    }
  }, []);

  const seekAndMaybePlay = useCallback(
    async (targetMs: number, shouldPlay: boolean) => {
      const detail = detailQ.data;
      if (!detail?.recording_url) return;
      setAudioErr('');

      const expired = Date.now() - fetchedAtRef.current >= RECORDING_TTL_SAFE_MS;
      if (expired) {
        pendingActionRef.current = { ms: targetMs, play: shouldPlay };
        setRenewingAudio(true);
        try {
          const fresh = await detailQ.refetch();
          if (!fresh.data?.recording_url) {
            pendingActionRef.current = null;
            setAudioErr(callsText.detail.audioError);
            return;
          }
          const audio = audioRef.current;
          if (audio && fresh.data.recording_url === detail.recording_url && audio.readyState >= 1) {
            applyPendingAction();
          }
        } finally {
          setRenewingAudio(false);
        }
        return;
      }

      const audio = audioRef.current;
      if (!audio) return;
      if (audio.readyState >= 1) {
        const sec = Math.max(0, targetMs / 1000);
        const maxSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : sec;
        audio.currentTime = Math.min(sec, maxSec);
        setPosMs(Math.round(audio.currentTime * 1000));
        if (shouldPlay) {
          void audio.play().catch(() => {});
        }
      } else {
        pendingActionRef.current = { ms: targetMs, play: shouldPlay };
        if (shouldPlay) {
          void audio.play().catch(() => {});
        }
      }
    },
    [applyPendingAction, detailQ],
  );

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      return;
    }
    void seekAndMaybePlay(posMs, true);
  };

  const fixFieldMut = useMutation({
    mutationFn: (body: z.infer<typeof CallFieldsFix>) =>
      call('PATCH', `/api/v1/calls/${id}/fields`, Ok, body),
    onSuccess: () => {
      setEditingKey(null);
      setFieldErr('');
      setFieldMsg(callsText.detail.fieldSaved);
      void qc.invalidateQueries({ queryKey: ['call', id] });
      void qc.invalidateQueries({ queryKey: ['calls'] });
    },
    onError: (e) => {
      setFieldErr(e instanceof UiError ? e.message : callsText.detail.audioError);
    },
  });

  const detail = detailQ.data;
  const durationMs = useMemo(() => {
    if (!detail) return 1000;
    const lastTurnMs = detail.turns.at(-1)?.started_ms ?? 0;
    return Math.max(1000, (detail.call.duration_sec ?? 0) * 1000, lastTurnMs + 1000);
  }, [detail]);

  const segments = useMemo(() => {
    if (!detail) return [] as VoiceSegment[];
    return parseVoicePeaks(detail.peaks) ?? turnsToVoiceSegments(detail.turns, durationMs);
  }, [detail, durationMs]);

  const unsureByTurn = useMemo(
    () => (detail ? findUnsureTurnSeqs(detail) : new Map<number, string[]>()),
    [detail],
  );

  const uniqueGuardrailHits = useMemo(() => {
    if (!detail) return [] as string[];
    const set = new Set<string>();
    for (const t of detail.turns) {
      for (const h of t.guardrail_hits) set.add(h);
    }
    return [...set];
  }, [detail]);

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <Link to="/app/calls" className="small">{callsText.detail.back}</Link>
        {isOwner && (
          <Suspense fallback={null}>
            <CallCost callId={id} />
          </Suspense>
        )}
      </div>

      <QueryState q={detailQ}>
        {(d) => {
          const who = d.call.lead_name?.trim() || callsText.detail.unknownCaller;
          const allFieldKeys = [...new Set([...Object.keys(d.fields), ...d.unsure_fields])];
          const unsureSet = new Set(d.unsure_fields);
          const ev = (d.evaluation && typeof d.evaluation === 'object' ? d.evaluation : null) as {
            overall?: number;
            goal_met?: boolean | null;
            scores?: Record<string, unknown>;
          } | null;
          const scoreOverall = d.call.quality ?? (typeof ev?.overall === 'number' ? ev.overall : null);
          const scoreParts = ev?.scores && typeof ev.scores === 'object'
            ? Object.entries(ev.scores).filter(([, v]) => typeof v === 'number' || typeof v === 'string')
            : [];

          return (
            <div className="stack">
              <div className="stack" style={{ gap: 4 }}>
                <h1>{who}</h1>
                <div className="row small quiet">
                  <Phone e164={d.call.customer_phone} masked={isViewer} />
                  <span>·</span>
                  <span>{d.call.agent_name}</span>
                  <span>·</span>
                  <span>{formatKeyLabel(d.call.mission)}</span>
                  {d.call.campaign_name && (
                    <>
                      <span>·</span>
                      <span>{d.call.campaign_name}</span>
                    </>
                  )}
                  <span>·</span>
                  <When at={d.call.created_at} />
                </div>
              </div>

              <section className="pane stack" style={{ padding: 'var(--pad)' }}>
                <VoiceLine
                  segments={segments}
                  duration_ms={durationMs}
                  position_ms={posMs}
                  onSeek={(ms) => void seekAndMaybePlay(ms, playing || Boolean(d.recording_url))}
                  label={who}
                />

                {d.recording_url ? (
                  <div className="row">
                    <Button type="button" kind="primary" busy={renewingAudio} onClick={togglePlay}>
                      {playing ? callsText.detail.pause : callsText.detail.play}
                    </Button>
                    <span className="small nums quiet">
                      {formatMsClock(posMs)} / {formatMsClock(durationMs)}
                    </span>
                    {renewingAudio && <span className="small quiet" role="status">{callsText.detail.renewingAudio}</span>}
                    {audioErr && <span className="error small" role="alert">{audioErr}</span>}
                    <audio
                      ref={audioRef}
                      src={d.recording_url}
                      preload="metadata"
                      onLoadedMetadata={applyPendingAction}
                      onCanPlay={applyPendingAction}
                      onTimeUpdate={(e) => setPosMs(Math.round(e.currentTarget.currentTime * 1000))}
                      onPlay={() => setPlaying(true)}
                      onPause={() => setPlaying(false)}
                      onEnded={() => setPlaying(false)}
                      onError={() => {
                        if (!retriedUrlRef.current) {
                          retriedUrlRef.current = true;
                          pendingActionRef.current = { ms: posMs, play: true };
                          setRenewingAudio(true);
                          void detailQ.refetch().finally(() => setRenewingAudio(false));
                        } else {
                          setPlaying(false);
                          setAudioErr(callsText.detail.audioError);
                        }
                      }}
                    />
                  </div>
                ) : (
                  <p className="small quiet" style={{ margin: 0 }}>
                    {isViewer ? callsText.detail.audioViewerHidden : callsText.detail.audioUnavailable}
                  </p>
                )}
              </section>

              <div className="call-layout">
                <section className="pane stack" aria-label={callsText.detail.transcript} style={{ padding: 'var(--pad)' }}>
                  <h2>{callsText.detail.transcript}</h2>
                  {d.turns.length === 0 ? (
                    <p className="quiet" style={{ margin: 0 }}>{callsText.detail.noTranscript}</p>
                  ) : (
                    <ul className="list">
                      {d.turns.map((turn) => {
                        const turnLang = asLang(turn.language, d.call.language);
                        const factsOpen = Boolean(expandedFacts[turn.seq]);
                        const unsureForTurn = unsureByTurn.get(turn.seq) ?? [];
                        const timeLabel = formatMsClock(turn.started_ms);
                        return (
                          <li
                            key={turn.seq}
                            data-testid={`turn-${turn.seq}`}
                            className={`turn-row${turn.role === 'customer' ? ' turn-row-customer' : ''}`}
                          >
                            <div className="row" style={{ justifyContent: 'space-between' }}>
                              <span className="small quiet">
                                <strong>{callsText.detail.speakers[turn.role] ?? turn.role}</strong>
                                {turn.node_id ? ` · ${turn.node_id}` : ''}
                              </span>
                              <div className="row" style={{ gap: 8 }}>
                                {turn.interrupted && (
                                  <Status tone="wait">{callsText.detail.interrupted}</Status>
                                )}
                                {unsureForTurn.length > 0 && (
                                  <Status tone="person">{callsText.detail.pleaseCheck}</Status>
                                )}
                                <span className="small nums quiet">{timeLabel}</span>
                              </div>
                            </div>

                            <button
                              type="button"
                              className="turn-jump"
                              data-testid={`turn-${turn.seq}-jump`}
                              aria-label={`${callsText.detail.playFromHere} (${timeLabel}): ${turn.text}`}
                              onClick={() => void seekAndMaybePlay(turn.started_ms, true)}
                            >
                              <LangText lang={turnLang}>{turn.text}</LangText>
                            </button>

                            {turn.role === 'agent' && turn.facts.length > 0 && (
                              <div className="stack" style={{ gap: 6 }}>
                                <div>
                                  <button
                                    type="button"
                                    className="linkish small"
                                    aria-expanded={factsOpen}
                                    onClick={() => setExpandedFacts((prev) => ({ ...prev, [turn.seq]: !prev[turn.seq] }))}
                                  >
                                    {callsText.detail.factsButton(turn.facts.length)}
                                  </button>
                                </div>
                                {factsOpen && (
                                  <div className="row small quiet">
                                    {turn.facts.map((fact) => (
                                      <span key={fact.chunk_id} className="group" style={{ padding: '4px 8px' }}>
                                        {fact.topic}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {turn.guardrail_hits.length > 0 && (
                              <div className="small quiet">
                                {turn.guardrail_hits.map(formatGuardrailHit).join(' ')}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <div className="stack">
                  <section className="pane stack" aria-label={callsText.detail.summaryTitle} style={{ padding: 'var(--pad)' }}>
                    <h2>{callsText.detail.summaryTitle}</h2>
                    <p style={{ margin: 0 }}>{d.call.summary || callsText.detail.noSummary}</p>
                    {d.error && <p role="status" className="notice small" style={{ margin: 0 }}>{d.error}</p>}
                    <div className="group stack" style={{ gap: 6 }}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="small quiet">{callsText.detail.outcome}</span>
                        <span>
                          {(d.call.outcome && (callsText.list.outcomes[d.call.outcome] ?? formatKeyLabel(d.call.outcome)))
                            || (callsText.list.statuses[d.call.status] ?? formatKeyLabel(d.call.status))}
                        </span>
                      </div>
                      {d.call.intent && (
                        <div className="row" style={{ justifyContent: 'space-between' }}>
                          <span className="small quiet">{callsText.detail.wants}</span>
                          <span>{formatKeyLabel(d.call.intent)}</span>
                        </div>
                      )}
                      {d.call.interest_score !== null && (
                        <div className="row" style={{ justifyContent: 'space-between' }}>
                          <span className="small quiet">Interest</span>
                          <span className="nums">{d.call.interest_score}/100</span>
                        </div>
                      )}
                      {d.credits_used !== null && (
                        <div className="row" style={{ justifyContent: 'space-between' }}>
                          <span className="small quiet">{callsText.detail.creditsUsed}</span>
                          <Credits n={d.credits_used} />
                        </div>
                      )}
                    </div>
                  </section>

                  <section className="pane stack" aria-label={callsText.detail.learnedTitle} data-testid="fields-section" style={{ padding: 'var(--pad)' }}>
                    <h2>{callsText.detail.learnedTitle}</h2>
                    {fieldMsg && <p role="status" className="small" style={{ margin: 0, color: 'var(--reef)' }}>{fieldMsg}</p>}
                    {fieldErr && <p role="alert" className="notice small" style={{ margin: 0 }}>{fieldErr}</p>}
                    {allFieldKeys.length === 0 ? (
                      <p className="quiet small" style={{ margin: 0 }}>{callsText.detail.noLearned}</p>
                    ) : (
                      <ul className="list">
                        {allFieldKeys.map((k) => {
                          const rawVal = d.fields[k];
                          const valText = rawVal === null || rawVal === undefined ? '—' : String(rawVal);
                          const isUnsure = unsureSet.has(k);
                          const isEditing = editingKey === k;
                          return (
                            <li key={k}>
                              <div className="row" style={{ justifyContent: 'space-between' }}>
                                <strong className="small">{formatKeyLabel(k)}</strong>
                                {isUnsure && <Status tone="person">{callsText.detail.pleaseCheck}</Status>}
                              </div>
                              {isEditing ? (
                                <form
                                  className="stack"
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    fixFieldMut.mutate({ fields: { [k]: editVal } });
                                  }}
                                >
                                  <Field
                                    label={formatKeyLabel(k)}
                                    value={editVal}
                                    onChange={(e) => setEditVal(e.target.value)}
                                  />
                                  <div className="row">
                                    <Button type="submit" kind="primary" busy={fixFieldMut.isPending}>
                                      {callsText.detail.save}
                                    </Button>
                                    <Button type="button" onClick={() => setEditingKey(null)}>
                                      {callsText.detail.cancel}
                                    </Button>
                                  </div>
                                </form>
                              ) : (
                                <div className="row" style={{ justifyContent: 'space-between' }}>
                                  <span>{valText}</span>
                                  {canCorrect && (
                                    <Button
                                      type="button"
                                      onClick={() => {
                                        setFieldMsg('');
                                        setFieldErr('');
                                        setEditingKey(k);
                                        setEditVal(rawVal === null || rawVal === undefined ? '' : String(rawVal));
                                      }}
                                    >
                                      {callsText.detail.correct}
                                    </Button>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>

                  <section className="pane stack" aria-label={callsText.detail.safetyTitle} data-testid="guardrail-section" style={{ padding: 'var(--pad)' }}>
                    <h2>{callsText.detail.safetyTitle}</h2>
                    {uniqueGuardrailHits.length > 0 ? (
                      <ul className="list">
                        {uniqueGuardrailHits.map((h) => (
                          <li key={h}>{formatGuardrailHit(h)}</li>
                        ))}
                      </ul>
                    ) : d.quality && d.quality.guardrail_hits > 0 ? (
                      <p className="small" style={{ margin: 0 }}>
                        {d.quality.guardrail_hits} {d.quality.guardrail_hits === 1 ? 'response was' : 'responses were'} stopped by safety rules.
                      </p>
                    ) : (
                      <p className="quiet small" style={{ margin: 0 }}>{callsText.detail.noSafetyHits}</p>
                    )}
                  </section>

                  <section className="pane stack" aria-label={callsText.detail.qualityTitle} data-testid="quality-section" style={{ padding: 'var(--pad)' }}>
                    <h2>{callsText.detail.qualityTitle}</h2>
                    {scoreOverall === null && !d.quality ? (
                      <p className="quiet small" style={{ margin: 0 }}>{callsText.detail.noQuality}</p>
                    ) : (
                      <div className="stack" style={{ gap: 8 }}>
                        {scoreOverall !== null && (
                          <div className="row" style={{ justifyContent: 'space-between' }}>
                            <strong>{callsText.detail.qualityTitle}</strong>
                            <strong className="nums">{callsText.detail.scoreOutOf(scoreOverall)}</strong>
                          </div>
                        )}
                        {ev && ev.goal_met !== undefined && ev.goal_met !== null && (
                          <div className="row small" style={{ justifyContent: 'space-between' }}>
                            <span className="quiet">{ev.goal_met ? callsText.detail.goalMet : callsText.detail.goalNotMet}</span>
                            <span>{ev.goal_met ? 'Yes' : 'No'}</span>
                          </div>
                        )}
                        {scoreParts.length > 0 && (
                          <div className="group stack" style={{ gap: 4 }}>
                            {scoreParts.map(([k, v]) => (
                              <div key={k} className="row small" style={{ justifyContent: 'space-between' }}>
                                <span className="quiet">{k}</span>
                                <span className="nums">{String(v)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {d.quality && (
                          <div className="group stack" style={{ gap: 4 }}>
                            <div className="row small" style={{ justifyContent: 'space-between' }}>
                              <span className="quiet">{callsText.detail.parts.turns}</span>
                              <span className="nums">{d.quality.turns}</span>
                            </div>
                            {d.quality.first_audio_p50 !== null && (
                              <div className="row small" style={{ justifyContent: 'space-between' }}>
                                <span className="quiet">{callsText.detail.parts.firstAudio}</span>
                                <span className="nums">{Math.round(d.quality.first_audio_p50)} ms</span>
                              </div>
                            )}
                            {d.quality.content_p50 !== null && (
                              <div className="row small" style={{ justifyContent: 'space-between' }}>
                                <span className="quiet">{callsText.detail.parts.replyStart}</span>
                                <span className="nums">{Math.round(d.quality.content_p50)} ms</span>
                              </div>
                            )}
                            <div className="row small" style={{ justifyContent: 'space-between' }}>
                              <span className="quiet">{callsText.detail.parts.bargeIns}</span>
                              <span className="nums">{d.quality.barge_ins}</span>
                            </div>
                            <div className="row small" style={{ justifyContent: 'space-between' }}>
                              <span className="quiet">{callsText.detail.parts.falseBargeIns}</span>
                              <span className="nums">{d.quality.false_barge_ins}</span>
                            </div>
                            <div className="row small" style={{ justifyContent: 'space-between' }}>
                              <span className="quiet">{callsText.detail.parts.agentTalk} / {callsText.detail.parts.customerTalk}</span>
                              <span className="nums">
                                {Math.round(d.quality.agent_talk_ms / 1000)} s / {Math.round(d.quality.customer_talk_ms / 1000)} s
                              </span>
                            </div>
                            <div className="row small" style={{ justifyContent: 'space-between' }}>
                              <span className="quiet">{callsText.detail.parts.safetySteps}</span>
                              <span className="nums">{d.quality.guardrail_hits}</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
