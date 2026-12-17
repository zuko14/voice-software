import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Analytics, CampaignDetail, CampaignRow, CampaignUpdated } from '@contracts/api.ts';
import { UiError, call } from '../../api.ts';
import { formatKeyLabel } from '../../i18n/calls-en.ts';
import { c } from '../../i18n/campaigns-en.ts';
import { Button, Field, QueryState, Status } from '../../ui/controls.tsx';
import { setAsking, useCanAsk, useCreditsSummary } from '../../ui/CreditsBar.tsx';
import { formatCredits, When } from '../../ui/format.tsx';

type Detail = z.infer<typeof CampaignDetail>;

function statusTone(s: string): 'ok' | 'wait' | 'person' | 'bad' {
  if (s === 'running' || s === 'completed') return 'ok';
  if (s === 'paused') return 'person';
  if (s === 'canceled') return 'bad';
  return 'wait';
}

export function CampaignPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const canEdit = useCanAsk();
  const credits = useCreditsSummary();
  const maxLines = Math.max(1, credits.data?.limits.max_concurrent_calls ?? 10);

  const detailQ = useQuery({
    queryKey: ['campaigns', id],
    queryFn: () => call('GET', `/api/v1/campaigns/${id}`, CampaignDetail),
  });

  const today = new Date().toISOString().slice(0, 10);
  const analyticsQ = useQuery({
    queryKey: ['campaigns', id, 'analytics', today],
    enabled: Boolean(detailQ.data),
    queryFn: async () => {
      const created = detailQ.data!.campaign.created_at.slice(0, 10);
      const from = created <= today ? created : today;
      const qs = new URLSearchParams({ from, to: today, campaign_id: id }).toString();
      try {
        return await call('GET', `/api/v1/analytics?${qs}`, Analytics);
      } catch (e) {
        if (e instanceof UiError && e.code === 'unauthorized') throw e;
        return null;
      }
    },
  });

  const [openReason, setOpenReason] = useState<string | null>(null);
  const [lines, setLines] = useState('');
  const [windowStart, setWindowStart] = useState('');
  const [windowEnd, setWindowEnd] = useState('');
  const [notice, setNotice] = useState('');
  const [err, setErr] = useState('');
  const syncedKeyRef = useRef('');

  useEffect(() => {
    const d = detailQ.data;
    if (!d) return;
    const key = `${d.campaign.id}:${d.settings.max_concurrent}:${d.settings.window_start}:${d.settings.window_end}`;
    if (syncedKeyRef.current === key) return;
    syncedKeyRef.current = key;
    setLines(String(d.settings.max_concurrent));
    setWindowStart(d.settings.window_start);
    setWindowEnd(d.settings.window_end);
  }, [detailQ.data]);

  const act = useMutation({
    mutationFn: (action: 'launch' | 'pause' | 'resume' | 'cancel') =>
      call('POST', `/api/v1/campaigns/${id}/action`, CampaignRow, { action }),
    onSuccess: () => {
      setErr('');
      void qc.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : 'Action failed'),
  });

  const saveEdit = useMutation({
    mutationFn: (d: Detail) =>
      call('PATCH', `/api/v1/campaigns/${id}`, CampaignUpdated, {
        ...d.settings,
        max_concurrent: Math.max(1, Math.min(maxLines, Math.round(Number(lines) || d.settings.max_concurrent))),
        window_start: windowStart || d.settings.window_start,
        window_end: windowEnd || d.settings.window_end,
      }),
    onSuccess: () => {
      setErr('');
      setNotice(c.detail.saved);
      void qc.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: (e) => {
      setNotice('');
      setErr(e instanceof UiError ? e.message : 'Could not update');
    },
  });

  function stopCampaign() {
    if (window.confirm(c.detail.confirmStop)) {
      act.mutate('cancel');
    }
  }

  return (
    <div className="stack">
      <div>
        <Link className="small" to="/app/campaigns">← {c.back}</Link>
      </div>

      <QueryState q={detailQ}>
        {(d) => {
          const ca = d.campaign;
          const isPilotPause = ca.status === 'paused' && ca.pause_reason === 'pilot' && d.pilot !== null;
          const isSelfPaused = ca.status === 'paused' && ca.pause_reason !== null && !isPilotPause;
          const editable = ca.status === 'draft' || ca.status === 'scheduled' || ca.status === 'running' || ca.status === 'paused';
          const objections = analyticsQ.data?.objections ?? [];

          return (
            <div className="stack">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div className="row">
                  <h1>{ca.name}</h1>
                  <Status tone={statusTone(ca.status)}>
                    {c.status[ca.status as keyof typeof c.status] ?? ca.status}
                  </Status>
                </div>
                {canEdit && (
                  <div className="row">
                    {ca.status === 'draft' && (
                      <Button type="button" kind="primary" busy={act.isPending} onClick={() => act.mutate('launch')}>
                        {c.detail.launch}
                      </Button>
                    )}
                    {(ca.status === 'running' || ca.status === 'scheduled') && (
                      <Button type="button" busy={act.isPending} onClick={() => act.mutate('pause')}>
                        {c.detail.pause}
                      </Button>
                    )}
                    {ca.status === 'paused' && !isPilotPause && ca.pause_reason !== 'credits' && (
                      <Button type="button" kind="primary" busy={act.isPending} onClick={() => act.mutate('resume')}>
                        {c.detail.resume}
                      </Button>
                    )}
                    {ca.status !== 'completed' && ca.status !== 'canceled' && !isPilotPause && (
                      <Button type="button" kind="danger" busy={act.isPending} onClick={stopCampaign}>
                        {c.detail.stop}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
              {notice && <p role="status" className="small" style={{ margin: 0 }}>{notice}</p>}

              {isPilotPause && d.pilot && (
                <section className="pane stack" style={{ padding: 16, borderColor: 'var(--lamp)' }}>
                  <h2>{c.pauseReasons.pilot}</h2>
                  <p style={{ margin: 0 }}>
                    {c.detail.pilotHeading(d.pilot.called, d.pilot.answered, d.pilot.wins)}
                  </p>
                  {d.pilot.to_listen.length > 0 && (
                    <div className="row">
                      {d.pilot.to_listen.slice(0, 5).map((callId, i) => (
                        <Link key={callId} className="btn" to="/app/calls/$id" params={{ id: callId }}>
                          {c.detail.listenCall(i + 1)}
                        </Link>
                      ))}
                    </div>
                  )}
                  {canEdit && (
                    <div className="row">
                      <Button type="button" kind="primary" busy={act.isPending} onClick={() => act.mutate('resume')}>
                        {c.detail.continueAll(ca.pending)}
                      </Button>
                      <Link className="btn" to="/app/agents/$id" params={{ id: ca.agent_id }}>
                        {c.detail.changeAgent}
                      </Link>
                      <Button type="button" kind="danger" busy={act.isPending} onClick={stopCampaign}>
                        {c.detail.stop}
                      </Button>
                    </div>
                  )}
                </section>
              )}

              {isSelfPaused && ca.pause_reason && (
                <section className="pane stack" style={{ padding: 16, borderColor: 'var(--lamp)' }}>
                  <h2 style={{ margin: 0 }}>
                    {c.pauseReasons[ca.pause_reason as keyof typeof c.pauseReasons] ?? ca.pause_reason}
                  </h2>
                  <p style={{ margin: 0 }}>
                    {ca.pause_reason === 'credits'
                      ? c.pauseAdvice.credits(ca.pending)
                      : (c.pauseAdvice[ca.pause_reason as keyof Omit<typeof c.pauseAdvice, 'credits'>] ?? '')}
                  </p>
                  {ca.pause_reason === 'credits' && canEdit && (
                    <div className="row">
                      <Button type="button" kind="primary" onClick={() => setAsking(true)}>
                        {c.summary.requestCredits}
                      </Button>
                      <Button type="button" busy={act.isPending} onClick={() => act.mutate('resume')}>
                        {c.detail.resume}
                      </Button>
                    </div>
                  )}
                </section>
              )}

              <section className="pane grid" style={{ padding: 16 }}>
                <div>
                  <div className="small quiet">{c.detail.done}</div>
                  <div className="nums" style={{ fontSize: 22, fontWeight: 600 }}>
                    {formatCredits(ca.done)} / {formatCredits(ca.total)}
                  </div>
                </div>
                <div>
                  <div className="small quiet">{c.detail.pending}</div>
                  <div className="nums" style={{ fontSize: 22, fontWeight: 600 }}>{formatCredits(ca.pending)}</div>
                </div>
                <div>
                  <div className="small quiet">{c.detail.wins}</div>
                  <div className="nums" style={{ fontSize: 22, fontWeight: 600 }}>{formatCredits(ca.wins)}</div>
                </div>
                <div>
                  <div className="small quiet">{c.detail.creditsUsed}</div>
                  <div className="nums" style={{ fontSize: 22, fontWeight: 600 }}>{formatCredits(d.credits_used)}</div>
                </div>
                <div>
                  <div className="small quiet">{c.detail.linesNow}</div>
                  <div className="nums" style={{ fontSize: 22, fontWeight: 600 }}>{formatCredits(ca.active)}</div>
                </div>
                {ca.eta_at && (
                  <div>
                    <div className="small quiet">{c.list.eta}</div>
                    <div style={{ fontSize: 16, fontWeight: 600 }}><When at={ca.eta_at} /></div>
                  </div>
                )}
              </section>

              <div className="grid">
                <section className="pane stack" style={{ padding: 16 }}>
                  <h2>{c.detail.retriesTitle}</h2>
                  {d.waiting.length === 0 ? (
                    <p className="quiet small" style={{ margin: 0 }}>{c.detail.retriesEmpty}</p>
                  ) : (
                    <ul className="list">
                      {d.waiting.map((w) => (
                        <li key={w.reason} className="row" style={{ justifyContent: 'space-between' }}>
                          <span>{c.detail.retryReasons[w.reason] ?? w.reason}</span>
                          <span className="nums small">
                            {formatCredits(w.count)}
                            {w.next_at && <> · <When at={w.next_at} /></>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="pane stack" style={{ padding: 16 }}>
                  <h2>{objections.length > 0 ? c.detail.whyNoTitle : c.detail.outcomesTitle}</h2>
                  {objections.length > 0 ? (
                    <ul className="list">
                      {objections.map((o) => (
                        <li key={o.id} className="row" style={{ justifyContent: 'space-between' }}>
                          <span>{formatKeyLabel(o.id)}</span>
                          <span className="nums small">
                            {formatCredits(o.count)}
                            {o.won_after > 0 && ` · ${c.detail.wonAfter(o.won_after)}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : d.outcomes.length === 0 ? (
                    <p className="quiet small" style={{ margin: 0 }}>{c.detail.whyNoEmpty}</p>
                  ) : (
                    <ul className="list">
                      {d.outcomes.map((o) => (
                        <li key={o.key} className="row" style={{ justifyContent: 'space-between' }}>
                          <span>{o.label}</span>
                          <span className="nums small">{formatCredits(o.count)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>

              {d.blocked.length > 0 && (
                <section className="pane stack" style={{ padding: 16 }}>
                  <h2>{c.detail.blockedTitle}</h2>
                  <div className="row">
                    {d.blocked.map((b) => {
                      const info = c.reasons[b.reason] ?? { label: b.reason, help: b.reason };
                      const open = openReason === b.reason;
                      return (
                        <Button
                          key={b.reason}
                          type="button"
                          aria-expanded={open}
                          onClick={() => setOpenReason(open ? null : b.reason)}
                        >
                          {c.summary.blockedBtn(b.count, info.label)}
                        </Button>
                      );
                    })}
                  </div>
                  {openReason && (
                    <div className="small quiet" style={{ padding: '8px 12px', borderRadius: 12, background: 'color-mix(in oklab, var(--text) 6%, transparent)' }}>
                      <p style={{ margin: '0 0 6px' }}>{c.reasons[openReason]?.help ?? openReason}</p>
                      <Link to="/app/leads">{c.summary.openLeads}</Link>
                    </div>
                  )}
                </section>
              )}

              {d.batches.length > 0 && (
                <section className="pane stack" style={{ padding: 16 }}>
                  <h2>{c.detail.batchesTitle}</h2>
                  <ul className="list">
                    {d.batches.map((b) => (
                      <li key={b.wave} className="row" style={{ justifyContent: 'space-between' }}>
                        <span>{b.wave}. {b.label}</span>
                        <span className="nums small">{formatCredits(b.done)} / {formatCredits(b.total)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {canEdit && editable && (
                <section className="pane stack" style={{ padding: 16 }}>
                  <h2>{c.detail.editTitle}</h2>
                  <div className="grid">
                    <Field
                      label={c.form.lines}
                      type="number"
                      min={1}
                      max={maxLines}
                      value={lines}
                      onChange={(e) => setLines(e.target.value)}
                    />
                    <Field label={c.form.startHour} type="time" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} />
                    <Field label={c.form.endHour} type="time" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} />
                  </div>
                  <div>
                    <Button type="button" busy={saveEdit.isPending} onClick={() => saveEdit.mutate(d)}>
                      {c.detail.saveChanges}
                    </Button>
                  </div>
                </section>
              )}
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
