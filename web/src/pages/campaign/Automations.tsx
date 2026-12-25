import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  AgentList,
  AutomationConfig,
  AutomationList,
  AutomationPreview,
  AutomationSave,
  CampaignPage,
  ItemList,
} from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { getTenantId, getViewing } from '../../auth.ts';
import { c } from '../../i18n/campaigns-en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { When } from '../../ui/format.tsx';

type AutoRow = z.infer<typeof AutomationList>['items'][number];
type AutoConfig = z.infer<typeof AutomationConfig>;
type Trigger = AutoConfig['trigger'];
type Preview = z.infer<typeof AutomationPreview>;

const CalItem = z.object({ id: z.string(), name: z.string() });
type Cal = z.infer<typeof CalItem>;

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HOUR_MIN_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function durationWords(minutes: number): string {
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? 'One day' : `${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? 'One hour' : `${hours} hours`;
  }
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

function dayWords(days: number): string {
  return days === 1 ? 'One day' : `${days} days`;
}

export function formatAutomationSentence(cfg: AutoConfig, jobLabel: string, calendars: Cal[]): string {
  const job = jobLabel || 'this job';
  if (cfg.trigger === 'before_booking' || cfg.trigger === 'after_booking') {
    const calNames = cfg.calendar_ids
      .map((id) => calendars.find((x) => x.id === id)?.name)
      .filter((x): x is string => Boolean(x));
    const atCal = calNames.length > 0 ? ` at ${calNames.join(', ')}` : '';
    const rel = cfg.trigger === 'before_booking' ? 'before' : 'after';
    return `${durationWords(cfg.minutes)} ${rel} a booking${atCal}, call with the job ${job}.`;
  }
  if (cfg.trigger === 'booking_no_show') {
    return `${durationWords(cfg.minutes)} after a missed booking, call with the job ${job}.`;
  }
  if (cfg.trigger === 'date_field') {
    if (cfg.days === 0) return `On the day of ${cfg.field} at ${cfg.at}, call with the job ${job}.`;
    const rel = cfg.days > 0 ? `${dayWords(cfg.days)} before` : `${dayWords(-cfg.days)} after`;
    return `${rel} ${cfg.field} at ${cfg.at}, call with the job ${job}.`;
  }
  const stage = c.automations.form.stages[cfg.stage] ?? cfg.stage;
  return `${durationWords(cfg.minutes)} after someone becomes ${stage.toLowerCase()}, call with the job ${job}.`;
}

export function AutomationsPage() {
  const qc = useQueryClient();
  const role = useRole();
  const viewing = Boolean(getViewing());
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];
  const hasFeature = features.includes('automations');
  const canEdit = role === 'admin' && !viewing && hasFeature;

  const autoQ = useQuery({
    queryKey: ['automations'],
    queryFn: () => call('GET', '/api/v1/automations', AutomationList),
  });
  const campsQ = useQuery({
    queryKey: ['campaigns', 'for-automations'],
    queryFn: () => call('GET', '/api/v1/campaigns?limit=50', CampaignPage),
  });
  const calsQ = useQuery({
    queryKey: ['calendars'],
    queryFn: async () => z.array(CalItem).parse((await call('GET', '/api/v1/calendars', ItemList)).items),
  });
  const agentsQ = useQuery({
    queryKey: ['agents'],
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
  });

  const [openForm, setOpenForm] = useState(false);
  const [editing, setEditing] = useState<AutoRow | null>(null);
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<Trigger>('before_booking');
  const [minutesText, setMinutesText] = useState('1440');
  const [calendarIds, setCalendarIds] = useState<string[]>([]);
  const [fieldKey, setFieldKey] = useState('fee_due_date');
  const [daysText, setDaysText] = useState('3');
  const [atTime, setAtTime] = useState('10:00');
  const [stage, setStage] = useState<'contacted' | 'interested' | 'booked' | 'converted' | 'lost'>('interested');
  const [campaignId, setCampaignId] = useState('');
  const [enabledNow, setEnabledNow] = useState(true);
  const [formErr, setFormErr] = useState('');

  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewSeq = useRef(0);

  const [enableCandidate, setEnableCandidate] = useState<AutoRow | null>(null);
  const [enablePreview, setEnablePreview] = useState<Preview | null>(null);
  const [enablePreviewBusy, setEnablePreviewBusy] = useState(false);
  const [enableErr, setEnableErr] = useState('');
  const [deleting, setDeleting] = useState<AutoRow | null>(null);
  const [deleteErr, setDeleteErr] = useState('');
  const [err, setErr] = useState('');

  const campaigns = campsQ.data?.items ?? [];
  const activeCampaigns = campaigns.filter((x) => x.status !== 'completed' && x.status !== 'canceled');
  const editingCampaignMissing = Boolean(editing && !activeCampaigns.some((x) => x.id === editing.campaign_id));
  const editingCampaign = editingCampaignMissing ? campaigns.find((x) => x.id === editing?.campaign_id) : undefined;
  const selectableCampaigns = editingCampaign ? [...activeCampaigns, editingCampaign] : activeCampaigns;
  const calendars = calsQ.data ?? [];
  const agents = agentsQ.data?.items ?? [];

  function jobLabelForCampaign(campId: string): string {
    const camp = campaigns.find((x) => x.id === campId);
    if (!camp) return '';
    const ag = agents.find((a) => a.id === camp.agent_id);
    return ag?.missions.find((m) => m.id === camp.mission)?.label ?? camp.mission;
  }

  function parsedMinutes(): number {
    const n = Number(minutesText);
    return Number.isFinite(n) ? Math.max(5, Math.min(86400, Math.round(n))) : 5;
  }

  function parsedDays(): number {
    const n = Number(daysText);
    return Number.isFinite(n) ? Math.max(-60, Math.min(60, Math.round(n))) : 0;
  }

  function currentConfig(): AutoConfig {
    if (trigger === 'before_booking' || trigger === 'after_booking') {
      return { trigger, minutes: parsedMinutes(), calendar_ids: calendarIds };
    }
    if (trigger === 'booking_no_show') {
      return { trigger, minutes: parsedMinutes() };
    }
    if (trigger === 'date_field') {
      return {
        trigger,
        field: fieldKey.trim() || 'fee_due_date',
        days: parsedDays(),
        at: atTime || '10:00',
      };
    }
    return { trigger: 'stage_reached', stage, minutes: parsedMinutes() };
  }

  // Live 7-day preview whenever the builder is open and valid.
  const calendarKey = calendarIds.join(',');
  useEffect(() => {
    if (!openForm || !canEdit || !campaignId) {
      ++previewSeq.current;
      setPreview(null);
      setPreviewBusy(false);
      return;
    }
    const minsNum = Number(minutesText);
    const daysNum = Number(daysText);
    const cfg: AutoConfig =
      trigger === 'before_booking' || trigger === 'after_booking'
        ? { trigger, minutes: Number.isFinite(minsNum) ? Math.round(minsNum) : -1, calendar_ids: calendarKey ? calendarKey.split(',') : [] }
        : trigger === 'booking_no_show'
          ? { trigger, minutes: Number.isFinite(minsNum) ? Math.round(minsNum) : -1 }
          : trigger === 'date_field'
            ? {
                trigger,
                field: fieldKey.trim(),
                days: daysText.trim() !== '' && Number.isFinite(daysNum) ? Math.round(daysNum) : 999,
                at: atTime,
              }
            : { trigger: 'stage_reached', stage, minutes: Number.isFinite(minsNum) ? Math.round(minsNum) : -1 };
    const payload = {
      name: name.trim() || 'Automation',
      config: cfg,
      campaign_id: campaignId,
      enabled: enabledNow,
    };
    const parsed = AutomationSave.safeParse(payload);
    if (!parsed.success) {
      ++previewSeq.current;
      setPreview(null);
      setPreviewBusy(false);
      return;
    }

    const seq = ++previewSeq.current;
    setPreviewBusy(true);
    void call('POST', '/api/v1/automations/preview', AutomationPreview, parsed.data)
      .then((res) => {
        if (previewSeq.current === seq) setPreview(res);
      })
      .catch(() => {
        if (previewSeq.current === seq) setPreview(null);
      })
      .finally(() => {
        if (previewSeq.current === seq) setPreviewBusy(false);
      });
  }, [openForm, canEdit, name, trigger, minutesText, calendarKey, fieldKey, daysText, atTime, stage, campaignId, enabledNow]);

  function openNew() {
    setEditing(null);
    setFormErr('');
    setName('');
    setTrigger('before_booking');
    setMinutesText('1440');
    setCalendarIds([]);
    setFieldKey('fee_due_date');
    setDaysText('3');
    setAtTime('10:00');
    setStage('interested');
    setCampaignId(activeCampaigns[0]?.id ?? '');
    setEnabledNow(true);
    setPreview(null);
    setOpenForm(true);
  }

  function openEdit(a: AutoRow) {
    setEditing(a);
    setFormErr('');
    setName(a.name);
    setTrigger(a.config.trigger);
    if (a.config.trigger === 'before_booking' || a.config.trigger === 'after_booking') {
      setMinutesText(String(a.config.minutes));
      setCalendarIds(a.config.calendar_ids);
    } else if (a.config.trigger === 'booking_no_show') {
      setMinutesText(String(a.config.minutes));
    } else if (a.config.trigger === 'date_field') {
      setFieldKey(a.config.field);
      setDaysText(String(a.config.days));
      setAtTime(a.config.at);
    } else {
      setStage(a.config.stage);
      setMinutesText(String(a.config.minutes));
    }
    setCampaignId(a.campaign_id);
    setEnabledNow(a.enabled);
    setPreview(null);
    setOpenForm(true);
  }

  function applyPreset(kind: 'reminder' | 'noshow' | 'date' | 'feedback') {
    if (kind === 'reminder') {
      setName((v) => v || c.automations.presets.bookingReminder);
      setTrigger('before_booking');
      setMinutesText('1440');
      setCalendarIds([]);
    } else if (kind === 'noshow') {
      setName((v) => v || c.automations.presets.noShow);
      setTrigger('booking_no_show');
      setMinutesText('60');
    } else if (kind === 'date') {
      setName((v) => v || c.automations.presets.dateField);
      setTrigger('date_field');
      setFieldKey('fee_due_date');
      setDaysText('3');
      setAtTime('10:00');
    } else {
      setName((v) => v || c.automations.presets.afterVisit);
      setTrigger('after_booking');
      setMinutesText('120');
      setCalendarIds([]);
    }
  }

  const saveAuto = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new UiError('validation_failed', c.automations.form.needName);
      if (!campaignId) throw new UiError('validation_failed', c.automations.form.needCampaign);

      let cfg: AutoConfig;
      if (trigger === 'date_field') {
        const cleanField = fieldKey.trim();
        if (!KEY_RE.test(cleanField)) throw new UiError('validation_failed', c.automations.form.needField);
        const daysVal = Number(daysText);
        if (daysText.trim() === '' || !Number.isInteger(daysVal) || daysVal < -60 || daysVal > 60) {
          throw new UiError('validation_failed', c.automations.form.needDays);
        }
        if (!HOUR_MIN_RE.test(atTime)) throw new UiError('validation_failed', c.automations.form.needAt);
        cfg = { trigger: 'date_field', field: cleanField, days: daysVal, at: atTime };
      } else {
        const minVal = Number(minutesText);
        if (minutesText.trim() === '' || !Number.isInteger(minVal) || minVal < 5 || minVal > 86400) {
          throw new UiError('validation_failed', c.automations.form.needMinutes);
        }
        cfg =
          trigger === 'before_booking' || trigger === 'after_booking'
            ? { trigger, minutes: minVal, calendar_ids: calendarIds }
            : trigger === 'booking_no_show'
              ? { trigger, minutes: minVal }
              : { trigger: 'stage_reached', stage, minutes: minVal };
      }

      const parsed = AutomationSave.safeParse({
        name: name.trim(),
        config: cfg,
        campaign_id: campaignId,
        enabled: enabledNow,
      });
      if (!parsed.success) {
        throw new UiError('validation_failed', parsed.error.issues[0]?.message ?? c.automations.form.needName);
      }
      if (editing) {
        return call('PATCH', `/api/v1/automations/${editing.id}`, Ok, parsed.data);
      }
      return call('POST', '/api/v1/automations', Created, parsed.data);
    },
    onSuccess: () => {
      setOpenForm(false);
      setEditing(null);
      setFormErr('');
      void qc.invalidateQueries({ queryKey: ['automations'] });
    },
    onError: (e) => setFormErr(e instanceof UiError ? e.message : c.automations.form.needName),
  });

  const toggleAuto = useMutation({
    mutationFn: ({ a, enabled }: { a: AutoRow; enabled: boolean }) =>
      call('PATCH', `/api/v1/automations/${a.id}`, Ok, {
        name: a.name,
        config: a.config,
        campaign_id: a.campaign_id,
        enabled,
      }),
    onSuccess: () => {
      setErr('');
      setEnableErr('');
      setEnableCandidate(null);
      void qc.invalidateQueries({ queryKey: ['automations'] });
    },
    onError: (e) => {
      const msg = e instanceof UiError ? e.message : 'Could not update automation.';
      if (enableCandidate) setEnableErr(msg);
      else setErr(msg);
    },
  });

  const deleteAuto = useMutation({
    mutationFn: (id: string) => call('DELETE', `/api/v1/automations/${id}`, Ok),
    onSuccess: () => {
      setDeleting(null);
      setDeleteErr('');
      void qc.invalidateQueries({ queryKey: ['automations'] });
    },
    onError: (e) => setDeleteErr(e instanceof UiError ? e.message : 'Could not delete automation.'),
  });

  async function requestSwitchOn(a: AutoRow) {
    setEnableCandidate(a);
    setEnablePreview(null);
    setEnableErr('');
    setEnablePreviewBusy(true);
    try {
      const res = await call('POST', '/api/v1/automations/preview', AutomationPreview, {
        name: a.name,
        config: a.config,
        campaign_id: a.campaign_id,
        enabled: true,
      });
      setEnablePreview(res);
    } catch (e) {
      setEnableErr(e instanceof UiError ? e.message : c.automations.preview.loadError);
    } finally {
      setEnablePreviewBusy(false);
    }
  }

  const items = autoQ.data?.items ?? [];
  const activeCount = items.filter((x) => x.enabled).length;
  const builderSentence = formatAutomationSentence(currentConfig(), jobLabelForCampaign(campaignId), calendars);

  return (
    <div className="stack">
      <div>
        <Link className="small" to="/app/campaigns">{c.back}</Link>
      </div>

      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h1>{c.automations.title}</h1>
          {autoQ.isSuccess && (
            <p className="quiet" style={{ margin: 0 }}>{c.automations.summary(items.length, activeCount)}</p>
          )}
        </div>
        {canEdit && (
          <Button type="button" kind="primary" onClick={openNew}>{c.automations.add}</Button>
        )}
      </div>

      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={autoQ}
          isEmpty={(d) => d.items.length === 0}
          empty={<Empty>{c.automations.empty}</Empty>}
        >
          {(d) => (
            <ul className="list">
              {d.items.map((a) => (
                <li key={a.id}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>{a.name}</strong>
                    <Status tone={a.enabled ? 'ok' : 'wait'}>
                      {a.enabled ? c.automations.on : c.automations.off}
                    </Status>
                  </div>
                  <p style={{ margin: 0 }}>
                    {formatAutomationSentence(a.config, jobLabelForCampaign(a.campaign_id), calendars)}
                  </p>
                  <p className="small quiet nums" style={{ margin: 0 }}>
                    {c.automations.added7d(a.added_7d)} ·{' '}
                    {a.last_run_at ? <>{c.automations.lastRun} <When at={a.last_run_at} /></> : c.automations.neverRun}
                  </p>
                  {canEdit && (
                    <div className="row">
                      {a.enabled ? (
                        <Button type="button" onClick={() => toggleAuto.mutate({ a, enabled: false })}>
                          {c.automations.switchOff}
                        </Button>
                      ) : (
                        <Button type="button" kind="primary" onClick={() => void requestSwitchOn(a)}>
                          {c.automations.switchOn}
                        </Button>
                      )}
                      <Button type="button" onClick={() => openEdit(a)}>{c.automations.edit}</Button>
                      <Button type="button" kind="danger" onClick={() => { setDeleteErr(''); setDeleting(a); }}>{c.automations.delete}</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </section>

      <Dialog
        open={openForm}
        onClose={() => { setOpenForm(false); setEditing(null); }}
        title={editing ? c.automations.form.editTitle : c.automations.form.newTitle}
      >
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            saveAuto.mutate();
          }}
        >
          {!editing && (
            <div className="stack" style={{ gap: 6 }}>
              <strong className="small">{c.automations.presetsTitle}</strong>
              <div className="row">
                <Button type="button" onClick={() => applyPreset('reminder')}>{c.automations.presets.bookingReminder}</Button>
                <Button type="button" onClick={() => applyPreset('noshow')}>{c.automations.presets.noShow}</Button>
                <Button type="button" onClick={() => applyPreset('date')}>{c.automations.presets.dateField}</Button>
                <Button type="button" onClick={() => applyPreset('feedback')}>{c.automations.presets.afterVisit}</Button>
              </div>
            </div>
          )}

          <Field
            label={c.automations.form.name}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />

          <SelectField
            label={c.automations.form.when}
            value={trigger}
            onChange={(e) => setTrigger(e.target.value as Trigger)}
          >
            {(Object.keys(c.automations.form.triggers) as Trigger[]).map((k) => (
              <option key={k} value={k}>{c.automations.form.triggers[k]}</option>
            ))}
          </SelectField>

          {trigger !== 'date_field' && (
            <Field
              label={c.automations.form.minutes}
              type="number"
              min={5}
              max={86400}
              value={minutesText}
              onChange={(e) => setMinutesText(e.target.value)}
            />
          )}

          {(trigger === 'before_booking' || trigger === 'after_booking') && calendars.length > 0 && (
            <fieldset>
              <legend className="small">{c.automations.form.calendars}</legend>
              <div className="row">
                {calendars.map((cal) => (
                  <Check
                    key={cal.id}
                    type="checkbox"
                    label={cal.name}
                    checked={calendarIds.includes(cal.id)}
                    onChange={(e) =>
                      setCalendarIds(
                        e.target.checked
                          ? [...calendarIds, cal.id]
                          : calendarIds.filter((x) => x !== cal.id),
                      )
                    }
                  />
                ))}
              </div>
            </fieldset>
          )}

          {trigger === 'date_field' && (
            <>
              <Field
                label={c.automations.form.field}
                value={fieldKey}
                error={fieldKey.trim() && !KEY_RE.test(fieldKey.trim()) ? c.automations.form.needField : undefined}
                onChange={(e) => setFieldKey(e.target.value)}
              />
              <div className="grid">
                <Field
                  label={c.automations.form.days}
                  type="number"
                  min={-60}
                  max={60}
                  value={daysText}
                  onChange={(e) => setDaysText(e.target.value)}
                />
                <Field
                  label={c.automations.form.at}
                  type="time"
                  value={atTime}
                  onChange={(e) => setAtTime(e.target.value)}
                />
              </div>
            </>
          )}

          {trigger === 'stage_reached' && (
            <SelectField
              label={c.automations.form.stage}
              value={stage}
              onChange={(e) => setStage(e.target.value as typeof stage)}
            >
              {(['contacted', 'interested', 'booked', 'converted', 'lost'] as const).map((st) => (
                <option key={st} value={st}>{c.automations.form.stages[st]}</option>
              ))}
            </SelectField>
          )}

          <SelectField
            label={c.automations.form.campaign}
            value={campaignId}
            onChange={(e) => setCampaignId(e.target.value)}
          >
            {selectableCampaigns.length === 0 ? (
              <option value="">{c.automations.form.noCampaigns}</option>
            ) : (
              selectableCampaigns.map((camp) => (
                <option key={camp.id} value={camp.id}>
                  {camp.name} ({jobLabelForCampaign(camp.id)})
                  {camp.status === 'completed' || camp.status === 'canceled' ? ` ${c.automations.form.finishedSuffix}` : ''}
                </option>
              ))
            )}
          </SelectField>

          <p className="group small" style={{ margin: 0 }}>
            {builderSentence}
          </p>

          <div className="group stack" style={{ gap: 6 }}>
            <strong className="small">{c.automations.preview.title}</strong>
            {previewBusy && !preview ? (
              <p className="small quiet" style={{ margin: 0 }}>{c.automations.preview.loading}</p>
            ) : preview ? (
              <>
                <p className="small nums" style={{ margin: 0 }}>{c.automations.preview.count(preview.next_7_days)}</p>
                {preview.sample.length > 0 && (
                  <ul className="list">
                    {preview.sample.map((p, idx) => (
                      <li key={idx}>
                        <span className="small"><strong>{p.name}</strong> · <When at={p.at} /></span>
                        <span className="small quiet">{p.because}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </div>

          <Check
            type="checkbox"
            label={c.automations.form.enabledNow}
            checked={enabledNow}
            onChange={(e) => setEnabledNow(e.target.checked)}
          />

          {formErr && <p role="alert" className="notice" style={{ margin: 0 }}>{formErr}</p>}

          <div className="row">
            <Button type="submit" kind="primary" busy={saveAuto.isPending}>{c.automations.form.save}</Button>
            <Button type="button" onClick={() => { setOpenForm(false); setEditing(null); }}>{c.automations.form.cancel}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={Boolean(enableCandidate)}
        onClose={() => { setEnableCandidate(null); setEnableErr(''); }}
        title={c.automations.preview.confirmTitle}
      >
        {enableCandidate && (
          <div className="stack">
            <p style={{ margin: 0 }}>
              {formatAutomationSentence(enableCandidate.config, jobLabelForCampaign(enableCandidate.campaign_id), calendars)}
            </p>
            {enablePreviewBusy ? (
              <p className="small quiet" style={{ margin: 0 }}>{c.automations.preview.loading}</p>
            ) : enablePreview ? (
              <div className="stack" style={{ gap: 8 }}>
                <p className="nums" style={{ margin: 0 }}>{c.automations.preview.count(enablePreview.next_7_days)}</p>
                {enablePreview.sample.length > 0 && (
                  <ul className="list">
                    {enablePreview.sample.map((p, idx) => (
                      <li key={idx}>
                        <span className="small"><strong>{p.name}</strong> · <When at={p.at} /></span>
                        <span className="small quiet">{p.because}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
            {enableErr && <p role="alert" className="notice" style={{ margin: 0 }}>{enableErr}</p>}
            <div className="row">
              <Button
                type="button"
                kind="primary"
                disabled={enablePreviewBusy || !enablePreview}
                busy={toggleAuto.isPending}
                onClick={() => toggleAuto.mutate({ a: enableCandidate, enabled: true })}
              >
                {c.automations.preview.confirmButton}
              </Button>
              <Button type="button" onClick={() => { setEnableCandidate(null); setEnableErr(''); }}>{c.automations.form.cancel}</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(deleting)}
        onClose={() => { setDeleting(null); setDeleteErr(''); }}
        title={c.automations.delete}
      >
        {deleting && (
          <div className="stack">
            <p style={{ margin: 0 }}>{c.automations.confirmDelete(deleting.name)}</p>
            {deleteErr && <p role="alert" className="notice" style={{ margin: 0 }}>{deleteErr}</p>}
            <div className="row">
              <Button
                type="button"
                kind="danger"
                busy={deleteAuto.isPending}
                onClick={() => deleteAuto.mutate(deleting.id)}
              >
                {c.automations.delete}
              </Button>
              <Button type="button" onClick={() => { setDeleting(null); setDeleteErr(''); }}>{c.automations.form.cancel}</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
