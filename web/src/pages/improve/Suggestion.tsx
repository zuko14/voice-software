import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { AgentDetail, CallDetail, ProposalDecision, ProposalPage } from '@contracts/api.ts';
import { LANGS, Ok, type Lang } from '@contracts/common.ts';
import type { ProposalPatch } from '@contracts/improve.ts';
import { UiError, call } from '../../api.ts';
import { getAccessToken, getTenantId } from '../../auth.ts';
import { improveText } from '../../i18n/improve-en.ts';
import { Button, Field, Status } from '../../ui/controls.tsx';
import { When } from '../../ui/format.tsx';
import { ErrorLine, newKey } from '../owner/common.tsx';

export type ProposalItem = z.infer<typeof ProposalPage>['items'][number];
type AgentSummary = { id: string; name: string; languages: Lang[]; calls_7d: number };
type RegressionInfo = {
  status: string;
  verdict: { pass?: boolean; reasons?: string[]; coverage?: 'ok' | 'low' } | null;
  summary: { total_runs?: number; passed_runs?: number; goldens?: number } | null;
};
type ExperimentInfo = {
  status: string;
  candidate_share: number;
  control_n: number;
  control_wins: number;
  candidate_n: number;
  candidate_wins: number;
  decision: Record<string, unknown> | null;
  ended_at: string | null;
};

const CANARY_MIN_WEEKLY_CALLS = 700;
const STATS_JARGON_RE = /\b(bayesian|posterior|prior|beta|p-value|p value|confidence|significance|thompson|variance|p95|sigma|regression|control|candidate|arm)\b/i;

function parseRegression(raw: unknown): RegressionInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const status = typeof o.status === 'string' ? o.status : 'running';
  const verdict = o.verdict && typeof o.verdict === 'object'
    ? (o.verdict as { pass?: boolean; reasons?: string[]; coverage?: 'ok' | 'low' })
    : null;
  const summary = o.summary && typeof o.summary === 'object'
    ? (o.summary as { total_runs?: number; passed_runs?: number; goldens?: number })
    : null;
  return { status, verdict, summary };
}

function parseExperiment(raw: unknown): ExperimentInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    status: typeof o.status === 'string' ? o.status : 'running',
    candidate_share: typeof o.candidate_share === 'number' ? o.candidate_share : 0.1,
    control_n: typeof o.control_n === 'number' ? o.control_n : 0,
    control_wins: typeof o.control_wins === 'number' ? o.control_wins : 0,
    candidate_n: typeof o.candidate_n === 'number' ? o.candidate_n : 0,
    candidate_wins: typeof o.candidate_wins === 'number' ? o.candidate_wins : 0,
    decision: o.decision && typeof o.decision === 'object' ? (o.decision as Record<string, unknown>) : null,
    ended_at: typeof o.ended_at === 'string' ? o.ended_at : null,
  };
}

function firstLocaleEntry(map: Record<string, string | undefined>, preferred?: Lang[]): { lang: Lang; text: string } | null {
  for (const l of preferred ?? []) {
    const v = map[l];
    if (v && v.trim()) return { lang: l, text: v.trim() };
  }
  for (const [k, v] of Object.entries(map)) {
    if (v && v.trim() && (LANGS as readonly string[]).includes(k)) {
      return { lang: k as Lang, text: v.trim() };
    }
  }
  return null;
}

function speakableFromPatch(patch: ProposalPatch, preferred?: Lang[]): { lang: Lang | null; text: string } | null {
  switch (patch.kind) {
    case 'objection_playbook':
      return { lang: preferred?.[0] ?? null, text: patch.guidance };
    case 'line_edit': {
      const hit = firstLocaleEntry(patch.text, preferred);
      return hit ? { lang: hit.lang, text: hit.text } : null;
    }
    case 'prompt_patch':
      return { lang: preferred?.[0] ?? null, text: patch.goal };
    case 'pronunciation': {
      const hit = firstLocaleEntry(patch.spoken, preferred);
      return hit ? { lang: hit.lang, text: hit.text } : null;
    }
    case 'faq_variant':
      return patch.add_variants[0] ? { lang: preferred?.[0] ?? null, text: patch.add_variants[0] } : null;
    default:
      return null;
  }
}

function plainFailureReason(raw: string): string {
  const low = raw.toLowerCase();
  if (low.includes('violation') || low.includes('safety')) return 'A safety rule was broken during the check.';
  if (low.includes('critical')) return 'An important saved call did not pass all 3 tries.';
  if (low.includes('cluster')) return 'It did not fix the original calls that failed.';
  if (low.includes('score') || low.includes('judge')) return 'Reply quality dropped compared with before.';
  if (low.includes('token') || low.includes('p95') || low.includes('latency')) return 'Replies became too long or too slow.';
  if (low.includes('dropped') || low.includes('flipped')) return 'Fewer saved calls passed than before.';
  return STATS_JARGON_RE.test(raw) ? 'The check found a drop in quality.' : raw;
}

function statusBadge(p: ProposalItem): { tone: 'ok' | 'wait' | 'person' | 'bad'; label: string } {
  if (p.status === 'awaiting_approval' && p.needs_fact) return { tone: 'person', label: improveText.status.awaitingFact };
  if (p.status === 'awaiting_approval') return { tone: 'wait', label: improveText.status.awaitingApproval };
  if (p.status === 'draft' || p.status === 'testing') return { tone: 'wait', label: improveText.status.testing };
  if (p.status === 'test_failed') return { tone: 'bad', label: improveText.status.testFailed };
  if (p.status === 'canary') return { tone: 'wait', label: improveText.status.canary };
  if (p.status === 'promoted') return { tone: 'ok', label: improveText.status.promoted };
  if (p.status === 'rolled_back') return { tone: 'bad', label: improveText.status.rolledBack };
  return { tone: 'wait', label: improveText.status.rejected };
}

function formatMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

export function Suggestion({
  proposal,
  agent,
  readOnly,
  onUpdated,
}: {
  proposal: ProposalItem;
  agent: AgentSummary | undefined;
  readOnly: boolean;
  onUpdated(): void;
}) {
  const qc = useQueryClient();
  const patch = proposal.patch;
  const reg = parseRegression(proposal.regression);
  const exp = parseExperiment(proposal.experiment);
  const badge = statusBadge(proposal);

  // Quick answer state for ask_admin_fact
  const [answer, setAnswer] = useState('');
  const [factClass, setFactClass] = useState<'verified' | 'conditional' | 'forbidden'>('verified');
  const [factErr, setFactErr] = useState('');

  // Reject / Undo inline confirmation
  const [mode, setMode] = useState<'idle' | 'reject' | 'undo'>('idle');
  const [reason, setReason] = useState('');
  const [reasonErr, setReasonErr] = useState('');

  // Evidence call playback
  const evAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekSecRef = useRef<{ sec: number; play: boolean } | null>(null);
  const [activeEvidenceKey, setActiveEvidenceKey] = useState<string | null>(null);
  const [evUrl, setEvUrl] = useState<string | null>(null);
  const [evSeekMs, setEvSeekMs] = useState<number>(0);
  const [evPlaying, setEvPlaying] = useState(false);
  const [evBusy, setEvBusy] = useState(false);
  const [evErr, setEvErr] = useState('');

  // "Hear it" voice preview playback
  const hearAudioRef = useRef<HTMLAudioElement | null>(null);
  const [hearUrl, setHearUrl] = useState<string | null>(null);
  const [hearBusy, setHearBusy] = useState(false);
  const [hearErr, setHearErr] = useState('');

  useEffect(() => {
    return () => {
      if (hearUrl) URL.revokeObjectURL(hearUrl);
    };
  }, [hearUrl]);

  const decisionMut = useMutation({
    mutationFn: (body: z.infer<typeof ProposalDecision>) =>
      call('POST', `/api/v1/proposals/${proposal.id}/decision`, Ok, body, { idempotencyKey: newKey() }),
    onSuccess: () => {
      setMode('idle');
      setReason('');
      setReasonErr('');
      setFactErr('');
      onUpdated();
    },
  });

  const applyEvidenceSeek = useCallback(() => {
    const audio = evAudioRef.current;
    const pending = pendingSeekSecRef.current;
    if (!audio || !pending) return;
    pendingSeekSecRef.current = null;
    const maxSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : pending.sec;
    audio.currentTime = Math.min(pending.sec, maxSec);
    if (pending.play) {
      void audio.play().catch(() => {});
    }
  }, []);

  async function playEvidence(callId: string, turnSeq: number) {
    const key = `${callId}:${turnSeq}`;
    if (activeEvidenceKey === key && evAudioRef.current) {
      if (evPlaying) {
        evAudioRef.current.pause();
      } else {
        evAudioRef.current.currentTime = evSeekMs / 1000;
        void evAudioRef.current.play().catch(() => {});
      }
      return;
    }

    setEvErr('');
    setEvBusy(true);
    try {
      const detail = await qc.ensureQueryData({
        queryKey: ['call', callId],
        queryFn: () => call('GET', `/api/v1/calls/${callId}`, CallDetail),
        staleTime: 60_000,
      });
      if (!detail.recording_url) {
        setEvErr(improveText.evidence.noRecording);
        return;
      }
      const turn = detail.turns.find((t) => t.seq === turnSeq);
      const startMs = Math.max(0, turn?.started_ms ?? 0);
      setActiveEvidenceKey(key);
      setEvSeekMs(startMs);
      pendingSeekSecRef.current = { sec: startMs / 1000, play: true };

      if (evUrl === detail.recording_url && evAudioRef.current && evAudioRef.current.readyState >= 1) {
        applyEvidenceSeek();
      } else {
        setEvUrl(detail.recording_url);
      }
    } catch (e) {
      setEvErr(e instanceof UiError ? e.message : improveText.evidence.loadError);
    } finally {
      setEvBusy(false);
    }
  }

  const speakable =
    patch.kind === 'ask_admin_fact'
      ? (answer.trim() ? { lang: agent?.languages[0] ?? null, text: answer.trim() } : null)
      : speakableFromPatch(patch, agent?.languages);

  async function hearIt() {
    if (!speakable) return;
    setHearErr('');
    setHearBusy(true);
    try {
      const detail = await qc.ensureQueryData({
        queryKey: ['agent', proposal.agent_id],
        queryFn: () => call('GET', `/api/v1/agents/${proposal.agent_id}`, AgentDetail),
        staleTime: 60_000,
      });
      const spec = (detail.live ?? detail.draft)?.spec;
      if (!spec) {
        setHearErr(improveText.hearIt.noVoice);
        return;
      }
      const lang = (speakable.lang && spec.voices[speakable.lang] ? speakable.lang : spec.languages[0]) as Lang;
      const route = spec.voices[lang] ?? Object.values(spec.voices)[0];
      if (!route?.tts) {
        setHearErr(improveText.hearIt.noVoice);
        return;
      }

      const token = await getAccessToken();
      const tenant = getTenantId();
      const res = await fetch('/api/v1/voices/preview', {
        method: 'POST',
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(tenant && { 'x-tenant-id': tenant }),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          language: lang,
          provider: route.tts.provider,
          model: route.tts.model,
          voice: route.tts.voice,
          pace: route.tts.pace,
          text: speakable.text.slice(0, 300),
        }),
      });
      if (!res.ok) {
        setHearErr(improveText.hearIt.error);
        return;
      }
      const blob = await res.blob();
      const nextUrl = URL.createObjectURL(blob);
      setHearUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      queueMicrotask(() => {
        if (hearAudioRef.current) {
          hearAudioRef.current.currentTime = 0;
          void hearAudioRef.current.play().catch(() => {});
        }
      });
    } catch {
      setHearErr(improveText.hearIt.error);
    } finally {
      setHearBusy(false);
    }
  }

  const canCanary = (agent?.calls_7d ?? 0) * 1 >= CANARY_MIN_WEEKLY_CALLS && patch.kind !== 'faq_variant';
  const showUndo = !readOnly && (proposal.status === 'canary' || proposal.status === 'promoted');
  const isFactWaiting = proposal.status === 'awaiting_approval' && (proposal.needs_fact || patch.kind === 'ask_admin_fact');
  const isReadyToApprove = proposal.status === 'awaiting_approval' && !proposal.needs_fact && patch.kind !== 'ask_admin_fact';
  const canReject = !readOnly && (proposal.status === 'awaiting_approval' || proposal.status === 'test_failed' || proposal.status === 'draft' || proposal.status === 'testing');

  return (
    <article className="pane stack" style={{ padding: 20 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div className="stack" style={{ gap: 4 }}>
          <div className="row small quiet">
            <span>{agent?.name ?? 'Agent'}</span>
            <span>·</span>
            <When at={proposal.created_at} />
          </div>
          <h2>{proposal.title}</h2>
        </div>
        <Status tone={badge.tone}>{badge.label}</Status>
      </div>

      <p className="quiet" style={{ margin: 0 }}>{proposal.rationale}</p>

      {/* Plain-word view of the suggested change */}
      {patch.kind === 'objection_playbook' && (
        <p style={{ margin: 0 }}>
          <strong>{improveText.patch.suggestedReply}</strong> "{patch.guidance}"
        </p>
      )}
      {patch.kind === 'line_edit' && (
        <p style={{ margin: 0 }}>
          <strong>{improveText.patch.suggestedLine}</strong> "{firstLocaleEntry(patch.text, agent?.languages)?.text ?? ''}"
        </p>
      )}
      {patch.kind === 'prompt_patch' && (
        <p style={{ margin: 0 }}>
          <strong>{improveText.patch.suggestedGuidance}</strong> "{patch.goal}"
        </p>
      )}
      {patch.kind === 'faq_variant' && (
        <p style={{ margin: 0 }}>
          <strong>{improveText.patch.faqVariants}</strong> {patch.add_variants.join(' · ')}
        </p>
      )}
      {patch.kind === 'stt_keyterm' && (
        <p style={{ margin: 0 }}>
          <strong>{improveText.patch.keyterms}</strong> {patch.add.join(', ')}
        </p>
      )}
      {patch.kind === 'pronunciation' && (
        <p style={{ margin: 0 }}>
          {improveText.patch.pronunciation(patch.word, firstLocaleEntry(patch.spoken, agent?.languages)?.text ?? '')}
        </p>
      )}
      {patch.kind === 'endpointing_param' && (
        <p style={{ margin: 0 }}>
          {(improveText.patch.timing[patch.param] ?? ((v: number) => `${v}`))(patch.value)}
        </p>
      )}

      {/* Evidence quotes with exact-moment playback */}
      {proposal.evidence.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <strong className="small">{improveText.evidence.heading}</strong>
          <ul className="list">
            {proposal.evidence.map((ev) => {
              const key = `${ev.call_id}:${ev.turn_seq}`;
              const isActive = activeEvidenceKey === key;
              return (
                <li key={key}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span>"{ev.text}"</span>
                    <div className="row">
                      <Button
                        type="button"
                        busy={evBusy && isActive}
                        onClick={() => void playEvidence(ev.call_id, ev.turn_seq)}
                      >
                        {isActive && evPlaying ? improveText.evidence.pause : improveText.evidence.playMoment}
                      </Button>
                      <Link to="/app/calls/$id" params={{ id: ev.call_id }} className="small">
                        {improveText.evidence.openCall}
                      </Link>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {evUrl && (
            <div className="row">
              <audio
                ref={evAudioRef}
                src={evUrl}
                controls
                onLoadedMetadata={applyEvidenceSeek}
                onPlay={() => setEvPlaying(true)}
                onPause={() => setEvPlaying(false)}
                onEnded={() => setEvPlaying(false)}
                onError={() => setEvErr(improveText.evidence.loadError)}
              />
              <span className="small quiet nums">{formatMs(evSeekMs)}</span>
            </div>
          )}
          {evErr && <p role="alert" className="notice small" style={{ margin: 0 }}>{evErr}</p>}
        </div>
      )}

      {/* Saved-call check results in plain words (no statistics words) */}
      {reg && (
        <div className="stack" style={{ gap: 6 }}>
          {reg.status === 'running' ? (
            <p className="quiet small" style={{ margin: 0 }}>{improveText.checks.running}</p>
          ) : reg.verdict?.pass !== false && reg.status === 'passed' ? (
            <p style={{ margin: 0 }}>
              {improveText.checks.passed(reg.summary?.goldens ?? 0)}
            </p>
          ) : (
            <div className="stack" style={{ gap: 4 }}>
              <p className="notice" style={{ margin: 0 }}>
                {improveText.checks.failed(reg.summary?.goldens ?? 0)}
              </p>
              {(reg.verdict?.reasons ?? []).length > 0 && (
                <ul className="list">
                  {(reg.verdict?.reasons ?? []).slice(0, 3).map((r, idx) => (
                    <li key={idx} className="small">{plainFailureReason(r)}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {reg.verdict?.coverage === 'low' && (
            <p className="small" style={{ margin: 0 }}>
              <Status tone="wait">{improveText.checks.lowCoverage}</Status>
            </p>
          )}
        </div>
      )}

      {/* Post-approval trial progress, result, or rollback */}
      {proposal.status === 'canary' && exp && (
        <p style={{ margin: 0 }}>
          {improveText.rollout.canaryProgress(
            exp.candidate_share <= 0.15 ? '1 in 10 callers' : exp.candidate_share <= 0.35 ? '1 in 4 callers' : 'half of callers',
            exp.control_n + exp.candidate_n,
          )}
        </p>
      )}
      {proposal.status === 'promoted' && (
        <p style={{ margin: 0 }}>
          {exp?.decision?.mode === 'canary' && exp.control_n > 0 && exp.candidate_n > 0
            ? improveText.rollout.promotedRates(
                Math.round((exp.control_wins / exp.control_n) * 100),
                Math.round((exp.candidate_wins / exp.candidate_n) * 100),
              )
            : exp?.decision?.mode === 'watch'
              ? exp.ended_at
                ? improveText.rollout.watchKept
                : improveText.rollout.watchProgress(exp.candidate_n)
              : patch.kind === 'ask_admin_fact'
                ? improveText.fact.savedNote
                : improveText.rollout.promotedNow}
        </p>
      )}
      {proposal.status === 'rolled_back' && (
        <p style={{ margin: 0 }}>
          {exp?.decision?.by ? improveText.rollout.manualRolledBack : improveText.rollout.autoRolledBack}
        </p>
      )}
      {proposal.status === 'rejected' && (
        <p className="quiet small" style={{ margin: 0 }}>{improveText.rollout.rejectedNote}</p>
      )}

      {/* Missing fact fast answer form (< 30 s) */}
      {isFactWaiting && !readOnly && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            const text = answer.trim();
            if (!text) {
              setFactErr(improveText.fact.needAnswer);
              return;
            }
            setFactErr('');
            decisionMut.mutate({ action: 'answer_fact', answer: text, class: factClass, triggers: [] });
          }}
        >
          <div className="field">
            <label htmlFor={`fact-${proposal.id}`}>{improveText.fact.label}</label>
            <textarea
              id={`fact-${proposal.id}`}
              value={answer}
              placeholder={improveText.fact.placeholder}
              onChange={(e) => {
                setAnswer(e.target.value);
                if (factErr) setFactErr('');
              }}
              aria-invalid={factErr ? true : undefined}
            />
            {factErr && <div className="error">{factErr}</div>}
          </div>
          <fieldset>
            <div className="row">
              {improveText.fact.classes.map((c) => (
                <label key={c.value} className="check">
                  <input
                    type="radio"
                    name={`class-${proposal.id}`}
                    checked={factClass === c.value}
                    onChange={() => setFactClass(c.value)}
                  />
                  <span>{c.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="row">
            <Button type="submit" kind="primary" busy={decisionMut.isPending}>
              {improveText.fact.save}
            </Button>
            {speakable && (
              <Button type="button" busy={hearBusy} onClick={() => void hearIt()}>
                {hearBusy ? improveText.hearIt.loading : improveText.hearIt.button}
              </Button>
            )}
            {canReject && mode !== 'reject' && (
              <Button type="button" onClick={() => { setMode('reject'); setReason(''); setReasonErr(''); }}>
                {improveText.actions.reject}
              </Button>
            )}
          </div>
        </form>
      )}

      {/* Tested suggestion actions: Hear it, Approve, Reject */}
      {!isFactWaiting && (
        <div className="row">
          {speakable && (
            <Button type="button" busy={hearBusy} onClick={() => void hearIt()}>
              {hearBusy ? improveText.hearIt.loading : improveText.hearIt.button}
            </Button>
          )}
          {isReadyToApprove && !readOnly && agent && (
            <>
              <Button
                type="button"
                kind="primary"
                busy={decisionMut.isPending}
                onClick={() => decisionMut.mutate({ action: 'approve', rollout: canCanary ? 'canary' : 'full' })}
              >
                {improveText.actions.approve}
              </Button>
              {canCanary && (
                <Button
                  type="button"
                  busy={decisionMut.isPending}
                  onClick={() => decisionMut.mutate({ action: 'approve', rollout: 'full' })}
                >
                  {improveText.actions.approveFull}
                </Button>
              )}
            </>
          )}
          {canReject && mode !== 'reject' && (
            <Button type="button" onClick={() => { setMode('reject'); setReason(''); setReasonErr(''); }}>
              {improveText.actions.reject}
            </Button>
          )}
          {showUndo && mode !== 'undo' && (
            <Button type="button" kind="danger" onClick={() => { setMode('undo'); setReason(''); setReasonErr(''); }}>
              {improveText.actions.undo}
            </Button>
          )}
        </div>
      )}

      {/* Voice preview player */}
      {hearUrl && (
        <div className="row">
          <audio ref={hearAudioRef} data-testid="hear-it-audio" src={hearUrl} controls autoPlay />
        </div>
      )}
      {hearErr && <p role="alert" className="notice small" style={{ margin: 0 }}>{hearErr}</p>}

      {/* Inline Reject or Undo reason form */}
      {mode !== 'idle' && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            const r = reason.trim();
            if (r.length < 3) {
              setReasonErr(improveText.actions.needReason);
              return;
            }
            setReasonErr('');
            decisionMut.mutate(
              mode === 'reject'
                ? { action: 'reject', reason: r }
                : { action: 'rollback', reason: r },
            );
          }}
        >
          <Field
            label={mode === 'reject' ? improveText.actions.rejectWhy : improveText.actions.undoWhy}
            value={reason}
            onChange={(e) => { setReason(e.target.value); if (reasonErr) setReasonErr(''); }}
            error={reasonErr || undefined}
          />
          <div className="row">
            <Button type="submit" kind={mode === 'undo' ? 'danger' : 'primary'} busy={decisionMut.isPending}>
              {mode === 'reject' ? improveText.actions.confirmReject : improveText.actions.confirmUndo}
            </Button>
            <Button type="button" onClick={() => { setMode('idle'); setReasonErr(''); }}>
              {improveText.actions.cancel}
            </Button>
          </div>
        </form>
      )}

      <ErrorLine error={decisionMut.error} />
    </article>
  );
}
