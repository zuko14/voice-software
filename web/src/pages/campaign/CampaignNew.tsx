import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import {
  AgentList,
  BatchPage,
  Business,
  CampaignCreated,
  CampaignPreview,
  CampaignRow,
  CampaignSave,
  CampaignUpdated,
  ItemList,
  NumberRow,
} from '@contracts/api.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { c } from '../../i18n/campaigns-en.ts';
import { t } from '../../i18n/en.ts';
import { Button, Check, Field, SelectField } from '../../ui/controls.tsx';
import { setAsking, useCanAsk, useCreditsSummary } from '../../ui/CreditsBar.tsx';
import { formatCredits, When } from '../../ui/format.tsx';
import { newKey } from '../owner/common.tsx';

type Preview = z.infer<typeof CampaignPreview>;
const NumberList = z.array(NumberRow);
const STAGES = ['new', 'contacted', 'interested', 'booked', 'converted', 'lost'] as const;
const TemplateItem = z.object({ id: z.string(), name: z.string(), channel: z.string(), language: z.string() });

function formatMinutes(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function parseMinList(raw: string, fallback: number[]): number[] {
  const nums = raw
    .split(',')
    .map((s) => Math.round(Number(s.trim())))
    .filter((n) => Number.isFinite(n) && n >= 5);
  return nums.length ? nums : fallback;
}

export function CampaignNewPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const meQ = useQuery(meQuery);
  const canEdit = useCanAsk();
  const credits = useCreditsSummary();
  const maxAllowedLines = Math.max(1, credits.data?.limits.max_concurrent_calls ?? 5);

  const agentsQ = useQuery({ queryKey: ['agents'], enabled: canEdit, queryFn: () => call('GET', '/api/v1/agents', AgentList) });
  const numbersQ = useQuery({ queryKey: ['numbers'], enabled: canEdit, queryFn: () => call('GET', '/api/v1/numbers', NumberList) });
  const batchesQ = useQuery({
    queryKey: ['lead-batches', 'campaign-new'],
    enabled: canEdit,
    queryFn: () => call('GET', '/api/v1/lead-batches?limit=50', BatchPage),
  });
  const templatesQ = useQuery({
    queryKey: ['message-templates'],
    enabled: canEdit,
    queryFn: () => call('GET', '/api/v1/message-templates', ItemList),
  });
  const businessQ = useQuery({ queryKey: ['business'], enabled: canEdit, queryFn: () => call('GET', '/api/v1/business', Business) });

  const outboundAgents = useMemo(
    () => (agentsQ.data?.items ?? []).filter((a) => a.status !== 'archived' && a.missions.some((m) => m.direction !== 'inbound')),
    [agentsQ.data],
  );
  const activeNumbers = useMemo(
    () => (numbersQ.data ?? []).filter((n) => n.status === 'active'),
    [numbersQ.data],
  );
  const readyBatches = useMemo(
    () => (batchesQ.data?.items ?? []).filter((b) => b.status === 'ready' || b.status === 'needs_review'),
    [batchesQ.data],
  );
  const templates = useMemo(
    () => (templatesQ.data?.items ?? []).map((x) => TemplateItem.safeParse(x)).filter((r) => r.success).map((r) => r.data),
    [templatesQ.data],
  );

  const [name, setName] = useState<string>(c.form.defaultName);
  const [agentId, setAgentId] = useState('');
  const [mission, setMission] = useState('');
  const [brief, setBrief] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [batchIds, setBatchIds] = useState<string[]>([]);
  const [stages, setStages] = useState<string[]>([]);
  const [windowStart, setWindowStart] = useState('10:00');
  const [windowEnd, setWindowEnd] = useState('19:00');
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 2, 3, 4, 5, 6]);
  const [holidays, setHolidays] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [maxAttempts, setMaxAttempts] = useState('4');
  const [noAnswerMin, setNoAnswerMin] = useState('60, 240, 1440');
  const [busyMin, setBusyMin] = useState('15, 60, 240');
  const [failedMin, setFailedMin] = useState('10, 60');
  const [missedTemplateId, setMissedTemplateId] = useState('');
  const [pilotEnabled, setPilotEnabled] = useState(true);
  const [maxNewPerDay, setMaxNewPerDay] = useState('');
  const [lines, setLines] = useState('5');

  const initLines = useRef(false);
  useEffect(() => {
    const limit = credits.data?.limits.max_concurrent_calls;
    if (!limit || initLines.current) return;
    initLines.current = true;
    setLines((cur) => String(Math.max(1, Math.min(limit, Math.round(Number(cur) || 1)))));
  }, [credits.data?.limits.max_concurrent_calls]);

  const initBiz = useRef(false);
  useEffect(() => {
    const b = businessQ.data;
    if (!b || initBiz.current) return;
    initBiz.current = true;
    setWindowStart(b.work_start);
    setWindowEnd(b.work_end);
    setDaysOfWeek(b.work_days);
    setHolidays(b.closed_dates.join(', '));
    setTimezone(b.timezone);
  }, [businessQ.data]);

  useEffect(() => {
    if (!agentId && outboundAgents.length > 0) setAgentId(outboundAgents[0]!.id);
  }, [agentId, outboundAgents]);

  const selectedAgent = useMemo(
    () => outboundAgents.find((a) => a.id === agentId) ?? null,
    [outboundAgents, agentId],
  );
  const outboundMissions = useMemo(
    () => (selectedAgent?.missions ?? []).filter((m) => m.direction !== 'inbound'),
    [selectedAgent],
  );

  useEffect(() => {
    if (outboundMissions.length > 0 && !outboundMissions.some((m) => m.id === mission)) {
      setMission(outboundMissions[0]!.id);
    }
  }, [mission, outboundMissions]);

  const selectedMission = useMemo(
    () => outboundMissions.find((m) => m.id === mission) ?? null,
    [outboundMissions, mission],
  );

  useEffect(() => {
    if (!phoneNumberId && activeNumbers.length > 0) {
      const preferred =
        selectedMission?.purpose === 'promotional'
          ? activeNumbers.find((n) => n.series === '140') ?? activeNumbers[0]!
          : activeNumbers[0]!;
      setPhoneNumberId(preferred.id);
    }
  }, [phoneNumberId, activeNumbers, selectedMission?.purpose]);

  const payload = useMemo<z.infer<typeof CampaignSave> | null>(() => {
    if (!agentId || !mission || !phoneNumberId) return null;
    const blackouts = holidays
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
    const parsedLines = Math.max(1, Math.min(maxAllowedLines, Math.round(Number(lines) || 1)));
    const parsedNew = maxNewPerDay.trim() ? Math.max(1, Math.round(Number(maxNewPerDay) || 1)) : null;
    return {
      name: name.trim() || c.form.defaultName,
      kind: 'bulk',
      mission,
      brief: brief.trim(),
      agent_id: agentId,
      phone_number_id: phoneNumberId,
      priority: 5,
      max_concurrent: parsedLines,
      timezone,
      window_start: windowStart,
      window_end: windowEnd,
      days_of_week: daysOfWeek.length ? daysOfWeek : [1, 2, 3, 4, 5, 6],
      blackout_dates: blackouts,
      retry_policy: {
        max_attempts: Math.max(1, Math.min(8, Math.round(Number(maxAttempts) || 4))),
        no_answer_min: parseMinList(noAnswerMin, [60, 240, 1440]),
        busy_min: parseMinList(busyMin, [15, 60, 240]),
        failed_min: parseMinList(failedMin, [10, 60]),
      },
      starts_at: null,
      ends_at: null,
      pilot_size: pilotEnabled ? 20 : null,
      max_new_per_day: parsedNew,
      missed_call_template_id: missedTemplateId || null,
      audience: {
        ...(batchIds.length > 0 && { batch_ids: batchIds }),
        ...(stages.length > 0 && { stages }),
      },
    };
  }, [
    name,
    agentId,
    mission,
    brief,
    phoneNumberId,
    maxAllowedLines,
    lines,
    timezone,
    windowStart,
    windowEnd,
    daysOfWeek,
    holidays,
    maxAttempts,
    noAnswerMin,
    busyMin,
    failedMin,
    pilotEnabled,
    maxNewPerDay,
    missedTemplateId,
    batchIds,
    stages,
  ]);

  const hasAudience = batchIds.length > 0 || stages.length > 0;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [openReason, setOpenReason] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const previewSeqRef = useRef(0);
  const createdDraftIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!payload || !hasAudience) {
      previewSeqRef.current++;
      setPreview(null);
      setPreviewBusy(false);
      setOpenReason(null);
      return;
    }
    const seq = ++previewSeqRef.current;
    const h = window.setTimeout(() => {
      setPreviewBusy(true);
      void call('POST', '/api/v1/campaigns/preview', CampaignPreview, payload)
        .then((res) => {
          if (seq !== previewSeqRef.current) return;
          setPreview(res);
          setOpenReason((cur) => (cur && res.blocked.some((b) => b.reason === cur) ? cur : null));
          setErrMsg('');
        })
        .catch((e) => {
          if (seq !== previewSeqRef.current) return;
          setPreview(null);
          setErrMsg(e instanceof UiError ? e.message : c.summary.loading);
        })
        .finally(() => {
          if (seq === previewSeqRef.current) setPreviewBusy(false);
        });
    }, 100);
    return () => window.clearTimeout(h);
  }, [payload, hasAudience]);

  function toggleBatch(id: string) {
    setBatchIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }

  function moveBatch(id: string, delta: -1 | 1) {
    setBatchIds((cur) => {
      const i = cur.indexOf(id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= cur.length) return cur;
      const copy = [...cur];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });
  }

  function toggleStage(st: string) {
    setStages((cur) => (cur.includes(st) ? cur.filter((x) => x !== st) : [...cur, st]));
  }

  function toggleDay(day: number) {
    setDaysOfWeek((cur) =>
      cur.includes(day) ? (cur.length > 1 ? cur.filter((d) => d !== day) : cur) : [...cur, day].sort((a, b) => a - b),
    );
  }

  async function saveCampaign(andLaunch: boolean) {
    setErrMsg('');
    if (!payload || !hasAudience) {
      setErrMsg(c.form.needAudience);
      return;
    }
    setSubmitBusy(true);
    try {
      let campaignId = createdDraftIdRef.current;
      if (campaignId) {
        await call('PATCH', `/api/v1/campaigns/${campaignId}`, CampaignUpdated, payload);
      } else {
        const created = await call('POST', '/api/v1/campaigns', CampaignCreated, payload, { idempotencyKey: newKey() });
        campaignId = created.id;
        createdDraftIdRef.current = campaignId;
      }
      if (andLaunch) {
        await call('POST', `/api/v1/campaigns/${campaignId}/action`, CampaignRow, { action: 'launch' });
      }
      await qc.invalidateQueries({ queryKey: ['campaigns'] });
      void nav({ to: '/app/campaigns/$id', params: { id: campaignId } });
    } catch (e) {
      setErrMsg(e instanceof UiError ? e.message : 'Could not save campaign');
    } finally {
      setSubmitBusy(false);
    }
  }

  const batchMap = useMemo(() => new Map(readyBatches.map((b) => [b.id, b])), [readyBatches]);
  const agentNotLive = selectedAgent !== null && selectedAgent.live_version === null;
  const approxStop = preview && preview.credits.high > 0
    ? Math.max(0, Math.floor((preview.credits.available / preview.credits.high) * preview.callable_now))
    : 0;

  if (meQ.isSuccess && !canEdit) {
    return (
      <div className="stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h1>{c.form.title}</h1>
          <Link className="btn" to="/app/campaigns">{c.back}</Link>
        </div>
        <section className="pane" style={{ padding: 'var(--pad)' }}>
          <p className="quiet" style={{ margin: 0 }}>{t.errors.noAccess}</p>
        </section>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{c.form.title}</h1>
        <Link className="btn" to="/app/campaigns">{c.back}</Link>
      </div>

      <div className="studio">
        <div className="stack">
          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <Field label={c.form.name} value={name} onChange={(e) => setName(e.target.value)} />
          </section>

          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <h2>{c.form.who}</h2>
            <p className="quiet small" style={{ margin: 0 }}>{c.form.whoHelp}</p>
            {readyBatches.length === 0 ? (
              <p className="quiet small" style={{ margin: 0 }}>
                {c.form.noBatches} <Link to="/app/leads">{c.form.addLeadsLink}</Link>
              </p>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {readyBatches.map((b) => {
                  const label = b.label || b.source;
                  return (
                    <Check
                      key={b.id}
                      type="checkbox"
                      checked={batchIds.includes(b.id)}
                      onChange={() => toggleBatch(b.id)}
                      label={label}
                      note={b.counts.accepted !== undefined ? `(${formatCredits(b.counts.accepted)} ready)` : undefined}
                    />
                  );
                })}
              </div>
            )}

            {batchIds.length > 1 && (
              <ol className="list" aria-label="Calling order">
                {batchIds.map((id, idx) => {
                  const b = batchMap.get(id);
                  const label = b?.label || b?.source || id;
                  return (
                    <li key={id} className="row" style={{ justifyContent: 'space-between' }}>
                      <span>{idx + 1}. {label}</span>
                      <span className="row">
                        <Button type="button" disabled={idx === 0} aria-label={c.form.moveUp(label)} onClick={() => moveBatch(id, -1)}>
                          ↑
                        </Button>
                        <Button
                          type="button"
                          disabled={idx === batchIds.length - 1}
                          aria-label={c.form.moveDown(label)}
                          onClick={() => moveBatch(id, 1)}
                        >
                          ↓
                        </Button>
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}

            <fieldset>
              <legend>{c.form.stages}</legend>
              <div className="row">
                {STAGES.map((st) => (
                  <Check
                    key={st}
                    type="checkbox"
                    checked={stages.includes(st)}
                    onChange={() => toggleStage(st)}
                    label={c.form.stageNames[st] ?? st}
                  />
                ))}
              </div>
            </fieldset>
          </section>

          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <h2>{c.form.what}</h2>
            {outboundAgents.length === 0 ? (
              <p className="quiet small" style={{ margin: 0 }}>
                {c.form.noAgent} <Link to="/app/agents">{c.form.openAgent}</Link>
              </p>
            ) : (
              <>
                <div className="grid">
                  <SelectField label={c.form.agent} value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                    {outboundAgents.map((a) => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </SelectField>
                  <SelectField label={c.form.job} value={mission} onChange={(e) => setMission(e.target.value)}>
                    {outboundMissions.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                  </SelectField>
                </div>

                {selectedMission && (
                  <p className="quiet small" style={{ margin: 0 }}>
                    {c.form.whyWeCall(c.purposes[selectedMission.purpose as keyof typeof c.purposes] ?? selectedMission.purpose)}
                  </p>
                )}

                {agentNotLive && selectedAgent && (
                  <p className="notice small" style={{ margin: 0 }}>
                    {c.form.notPublished}{' '}
                    <Link to="/app/agents/$id" params={{ id: selectedAgent.id }}>{c.form.openAgent}</Link>
                  </p>
                )}

                <div className="field">
                  <label htmlFor="camp-brief">{c.form.brief}</label>
                  <textarea
                    id="camp-brief"
                    value={brief}
                    onChange={(e) => setBrief(e.target.value)}
                    aria-describedby="camp-brief-help"
                  />
                  <div id="camp-brief-help" className="help">{c.form.briefHelp}</div>
                </div>
              </>
            )}
          </section>

          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <h2>{c.form.from}</h2>
            {activeNumbers.length === 0 ? (
              <p className="quiet small" style={{ margin: 0 }}>{c.form.noNumbers}</p>
            ) : (
              <SelectField label={c.form.callerId} value={phoneNumberId} onChange={(e) => setPhoneNumberId(e.target.value)}>
                {activeNumbers.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.e164} ({n.series}, {c.purposes[n.purpose as keyof typeof c.purposes] ?? n.purpose})
                  </option>
                ))}
              </SelectField>
            )}
          </section>

          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <h2>{c.form.when}</h2>
            <div className="grid">
              <Field label={c.form.startHour} type="time" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} />
              <Field label={c.form.endHour} type="time" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} />
            </div>
            <fieldset>
              <legend>{c.form.days}</legend>
              <div className="row">
                {c.days.map((d) => (
                  <Check
                    key={d.n}
                    type="checkbox"
                    checked={daysOfWeek.includes(d.n)}
                    onChange={() => toggleDay(d.n)}
                    label={d.label}
                  />
                ))}
              </div>
            </fieldset>
            <Field label={c.form.holidays} value={holidays} onChange={(e) => setHolidays(e.target.value)} />
            <div className="grid">
              <Field
                label={c.form.maxAttempts}
                type="number"
                min={1}
                max={8}
                value={maxAttempts}
                onChange={(e) => setMaxAttempts(e.target.value)}
              />
              <Field label={c.form.noAnswerMin} value={noAnswerMin} onChange={(e) => setNoAnswerMin(e.target.value)} />
              <Field label={c.form.busyMin} value={busyMin} onChange={(e) => setBusyMin(e.target.value)} />
              <Field label={c.form.failedMin} value={failedMin} onChange={(e) => setFailedMin(e.target.value)} />
            </div>
            <SelectField label={c.form.missedTpl} value={missedTemplateId} onChange={(e) => setMissedTemplateId(e.target.value)}>
              <option value="">{c.form.noMissedTpl}</option>
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name} ({tpl.channel}, {tpl.language})
                </option>
              ))}
            </SelectField>
          </section>

          <section className="pane stack" style={{ padding: 'var(--pad)' }}>
            <h2>{c.form.pace}</h2>
            <Check
              type="checkbox"
              checked={pilotEnabled}
              onChange={(e) => setPilotEnabled(e.target.checked)}
              label={c.form.pilot}
              note={c.form.pilotHelp}
            />
            <div className="grid">
              <Field
                label={c.form.maxNewPerDay}
                type="number"
                min={1}
                value={maxNewPerDay}
                onChange={(e) => setMaxNewPerDay(e.target.value)}
              />
              <Field
                label={c.form.lines}
                type="number"
                min={1}
                max={maxAllowedLines}
                value={lines}
                help={c.form.linesHelp(maxAllowedLines)}
                onChange={(e) => setLines(e.target.value)}
              />
            </div>
          </section>
        </div>

        <aside className="pane stack" aria-label={c.summary.title}>
          <h2>{c.summary.title}</h2>
          {!hasAudience && <p className="quiet small" style={{ margin: 0 }}>{c.summary.pickAudience}</p>}
          {hasAudience && previewBusy && !preview && <p className="quiet small" style={{ margin: 0 }}>{c.summary.loading}</p>}

          {preview && (
            <>
              <p className="nums" style={{ margin: 0, fontWeight: 600 }}>
                {c.summary.callable(preview.callable_now, preview.total)}
              </p>

              {preview.blocked.length > 0 && (
                <div className="stack" style={{ gap: 8 }}>
                  <div className="row">
                    {preview.blocked.map((b) => {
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
                </div>
              )}

              {preview.window.clamped && (
                <p className="small quiet" style={{ margin: 0 }}>
                  {c.summary.clamped(preview.window.start, preview.window.end)}
                </p>
              )}

              <p className="small nums" style={{ margin: 0 }}>
                {c.summary.paceLine(
                  payload?.max_concurrent ?? Math.max(1, Math.min(maxAllowedLines, Math.round(Number(lines) || 1))),
                  formatMinutes(preview.eta.first_pass_minutes),
                  preview.credits.low,
                  preview.credits.high,
                  preview.credits.available,
                )}
              </p>

              {preview.eta.finishes_at && (
                <p className="small quiet" style={{ margin: 0 }}>
                  {c.summary.finish} <When at={preview.eta.finishes_at} />.
                </p>
              )}

              {!preview.credits.enough && (
                <div className="stack" style={{ gap: 8, padding: 12, borderRadius: 12, border: '1px solid var(--lamp)' }}>
                  <p className="small" style={{ margin: 0 }}>
                    {c.summary.tooFewCredits(preview.credits.available, approxStop)}
                  </p>
                  <div>
                    <Button type="button" onClick={() => setAsking(true)}>{c.summary.requestCredits}</Button>
                  </div>
                </div>
              )}
            </>
          )}

          {errMsg && <p role="alert" className="notice small" style={{ margin: 0 }}>{errMsg}</p>}

          <div className="stack" style={{ gap: 8 }}>
            <Button
              type="button"
              kind="primary"
              busy={submitBusy}
              disabled={!hasAudience || !payload || agentNotLive || (preview !== null && preview.callable_now === 0)}
              onClick={() => void saveCampaign(true)}
            >
              {preview ? c.form.launch(preview.callable_now) : c.form.launchEmpty}
            </Button>
            <Button
              type="button"
              busy={submitBusy}
              disabled={!hasAudience || !payload}
              onClick={() => void saveCampaign(false)}
            >
              {c.form.saveDraft}
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
