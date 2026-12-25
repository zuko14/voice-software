import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { LeadDetail } from '@contracts/api.ts';
import { LANGS, Ok, type Lang } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { l } from '../../i18n/leads-en.ts';
import { Button, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { Phone, When } from '../../ui/format.tsx';
import { ErrorLine } from '../owner/common.tsx';

type Detail = z.infer<typeof LeadDetail>;
const STAGES = ['new', 'contacted', 'interested', 'booked', 'converted', 'lost', 'invalid'] as const;

function LeadBody({ data, id }: { data: Detail; id: string }) {
  const qc = useQueryClient();
  const role = useRole();
  const canEdit = role !== 'viewer' && role !== null;
  const canDnc = role === 'admin' || role === 'supervisor';

  const { lead, timeline } = data;
  const [name, setName] = useState(lead.name);
  const [stage, setStage] = useState(lead.stage);
  const [language, setLanguage] = useState<string>(lead.language ?? '');
  const [savedMsg, setSavedMsg] = useState('');

  useEffect(() => {
    setName(lead.name);
    setStage(lead.stage);
    setLanguage(lead.language ?? '');
  }, [lead.id, lead.name, lead.stage, lead.language]);

  const save = useMutation({
    mutationFn: () =>
      call('PATCH', `/api/v1/leads/${id}`, Ok, {
        name: name.trim(),
        stage,
        language: (language || null) as Lang | null,
      }),
    onSuccess: async () => {
      setSavedMsg(l.detail.saved);
      await qc.invalidateQueries({ queryKey: ['lead', id] });
      await qc.invalidateQueries({ queryKey: ['leads'] });
    },
  });

  const dnc = useMutation({
    mutationFn: () => call('POST', '/api/v1/dnc', Ok, { phones: [lead.phone_e164], reason: 'admin' }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['lead', id] });
      await qc.invalidateQueries({ queryKey: ['leads'] });
    },
  });

  const attrs = Object.entries(lead.attributes ?? {});

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h1>{lead.name || l.detail.unnamed}</h1>
          <p className="quiet" style={{ margin: '4px 0 0' }}><Phone e164={lead.phone_e164} /></p>
        </div>
        <Link to="/app/leads">{l.detail.back}</Link>
      </div>

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={l.detail.consent}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>{l.detail.consent}</h2>
          {lead.do_not_call
            ? <Status tone="bad">{l.detail.blocked}</Status>
            : <Status tone={lead.dnd_status === 'blocked' ? 'wait' : 'ok'}>{l.dndLabels[lead.dnd_status] ?? lead.dnd_status}</Status>}
        </div>
        <p style={{ margin: 0 }}>
          <strong>{l.detail.consentBasis}:</strong> {l.consentLabels[lead.consent_basis] ?? lead.consent_basis}
          {lead.consent_proof && <> · <span className="quiet">{lead.consent_proof}</span></>}
        </p>
        {canDnc && !lead.do_not_call && (
          <div>
            <Button type="button" kind="danger" busy={dnc.isPending} onClick={() => dnc.mutate()}>{l.detail.dncButton}</Button>
          </div>
        )}
        <ErrorLine error={dnc.error} />
      </section>

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={l.detail.details}>
        <h2>{l.detail.details}</h2>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setSavedMsg('');
            save.mutate();
          }}
        >
          <div className="grid">
            <Field label={l.detail.name} disabled={!canEdit} value={name} onChange={(e) => setName(e.target.value)} />
            <SelectField label={l.detail.stage} disabled={!canEdit} value={stage} onChange={(e) => setStage(e.target.value)}>
              {STAGES.map((s) => (
                <option key={s} value={s}>{l.list.stages[s]}</option>
              ))}
            </SelectField>
            <SelectField label={l.detail.language} disabled={!canEdit} value={language} onChange={(e) => setLanguage(e.target.value)}>
              <option value="">—</option>
              {LANGS.map((code) => (
                <option key={code} value={code}>{t.langs[code]}</option>
              ))}
            </SelectField>
          </div>
          {attrs.length > 0 && (
            <div className="stack" style={{ gap: 4 }}>
              <strong className="small">{l.detail.attributes}</strong>
              <p className="small quiet" style={{ margin: 0 }}>
                {attrs.map(([k, v]) => `${k}: ${String(v)}`).join(' · ')}
              </p>
            </div>
          )}
          <ErrorLine error={save.error} />
          {savedMsg && <p role="status" className="small" style={{ margin: 0 }}>{savedMsg}</p>}
          {canEdit && (
            <div>
              <Button type="submit" kind="primary" busy={save.isPending}>{l.detail.save}</Button>
            </div>
          )}
        </form>
      </section>

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={l.detail.campaigns}>
        <h2>{l.detail.campaigns}</h2>
        {lead.in_campaigns.length === 0 ? (
          <p className="quiet" style={{ margin: 0 }}>{l.detail.noCampaigns}</p>
        ) : (
          <ul className="list">
            {lead.in_campaigns.map((c) => (
              <li key={c.id}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{c.name}</strong>
                  <span className="small quiet">{c.state}{c.next_attempt_at ? <> · <When at={c.next_attempt_at} /></> : null}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={l.detail.timeline}>
        <h2>{l.detail.timeline}</h2>
        {timeline.length === 0 ? (
          <p className="quiet" style={{ margin: 0 }}>{l.detail.noTimeline}</p>
        ) : (
          <ul className="list">
            {timeline.map((item, idx) => (
              <li key={`${item.kind}-${item.at}-${idx}`}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{item.title}</strong>
                  <span className="small quiet"><When at={item.at} /></span>
                </div>
                {item.detail && <p className="small" style={{ margin: 0 }}>{item.detail}</p>}
                {item.kind === 'call' && item.ref_id && (
                  <div><Link className="small" to="/app/calls/$id" params={{ id: item.ref_id }}>{l.detail.openCall}</Link></div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function LeadPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const q = useQuery({
    queryKey: ['lead', id],
    queryFn: () => call('GET', `/api/v1/leads/${id}`, LeadDetail),
  });

  return (
    <QueryState q={q}>
      {(d) => <LeadBody data={d} id={id} />}
    </QueryState>
  );
}
