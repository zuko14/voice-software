import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { IntegrationList, ItemList, MessageTemplateSave } from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { getTenantId, getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { When } from '../../ui/format.tsx';

const TemplateItem = z.object({
  id: z.string(),
  channel: z.enum(['whatsapp', 'sms']),
  name: z.string(),
  language: z.string(),
  body: z.string(),
  variables: z.array(z.string()).default([]),
  dlt_template_id: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
  created_at: z.string(),
});
type Tpl = z.infer<typeof TemplateItem>;

export function MessagesSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === 'admin' && !getViewing();
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];
  const hasWa = features.includes('whatsapp');
  const hasSms = features.includes('sms');

  const [waEdit, setWaEdit] = useState(false);
  const [waForm, setWaForm] = useState({ phone_number_id: '', access_token: '', app_secret: '' });
  const [waOk, setWaOk] = useState(false);

  const [smsEdit, setSmsEdit] = useState(false);
  const [smsForm, setSmsForm] = useState({ sender_id: '', dlt_entity_id: '' });
  const [smsOk, setSmsOk] = useState(false);

  const [tplOpen, setTplOpen] = useState(false);
  const [editingTpl, setEditingTpl] = useState<Tpl | null>(null);
  const [tplForm, setTplForm] = useState({
    channel: (hasWa ? 'whatsapp' : 'sms') as 'whatsapp' | 'sms',
    name: '',
    language: 'en-IN',
    body: '',
    variables: '',
    dlt_template_id: '',
  });
  const [err, setErr] = useState('');
  const [tplErr, setTplErr] = useState('');

  const intQ = useQuery({
    queryKey: ['integrations'],
    enabled: role === 'admin' && (hasWa || hasSms),
    queryFn: () => call('GET', '/api/v1/integrations', IntegrationList),
  });

  const tplQ = useQuery({
    queryKey: ['message-templates'],
    enabled: hasWa || hasSms,
    queryFn: async () => {
      const res = await call('GET', '/api/v1/message-templates', ItemList);
      return z.array(TemplateItem).parse(res.items);
    },
  });

  const saveWa = useMutation({
    mutationFn: () =>
      call('POST', '/api/v1/integrations', Created, {
        kind: 'whatsapp_cloud',
        phone_number_id: waForm.phone_number_id.trim(),
        access_token: waForm.access_token.trim(),
        app_secret: waForm.app_secret.trim(),
      }),
    onSuccess: () => {
      setWaForm({ phone_number_id: '', access_token: '', app_secret: '' });
      setWaEdit(false);
      setWaOk(true);
      setErr('');
      void qc.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (e) => {
      setWaOk(false);
      setErr(e instanceof UiError ? e.message : s.common.noPermission);
    },
  });

  const saveSms = useMutation({
    mutationFn: () =>
      call('POST', '/api/v1/integrations', Created, {
        kind: 'sms_plivo',
        sender_id: smsForm.sender_id.trim(),
        dlt_entity_id: smsForm.dlt_entity_id.trim(),
      }),
    onSuccess: () => {
      setSmsForm({ sender_id: '', dlt_entity_id: '' });
      setSmsEdit(false);
      setSmsOk(true);
      setErr('');
      void qc.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (e) => {
      setSmsOk(false);
      setErr(e instanceof UiError ? e.message : s.common.noPermission);
    },
  });

  const saveTpl = useMutation({
    mutationFn: async (payload: z.infer<typeof MessageTemplateSave>) => {
      if (editingTpl) await call('PATCH', `/api/v1/message-templates/${editingTpl.id}`, Ok, payload);
      else await call('POST', '/api/v1/message-templates', Created, payload);
    },
    onSuccess: () => {
      setTplOpen(false);
      setTplErr('');
      void qc.invalidateQueries({ queryKey: ['message-templates'] });
    },
    onError: (e) => setTplErr(e instanceof UiError ? e.message : s.settings.messages.templateForm.needName),
  });

  const delTpl = useMutation({
    mutationFn: (id: string) => call('DELETE', `/api/v1/message-templates/${id}`, Ok),
    onSuccess: () => {
      setErr('');
      void qc.invalidateQueries({ queryKey: ['message-templates'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  if (!hasWa && !hasSms) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  const waInt = intQ.data?.items.find((x) => x.kind === 'whatsapp_cloud');
  const smsInt = intQ.data?.items.find((x) => x.kind === 'sms_plivo');

  function openNewTpl() {
    setEditingTpl(null);
    setTplErr('');
    setTplForm({
      channel: hasWa ? 'whatsapp' : 'sms',
      name: '',
      language: 'en-IN',
      body: '',
      variables: '',
      dlt_template_id: '',
    });
    setTplOpen(true);
  }

  function openEditTpl(tRow: Tpl) {
    setEditingTpl(tRow);
    setTplErr('');
    setTplForm({
      channel: tRow.channel,
      name: tRow.name,
      language: tRow.language,
      body: tRow.body,
      variables: tRow.variables.join(', '),
      dlt_template_id: tRow.dlt_template_id ?? '',
    });
    setTplOpen(true);
  }

  function submitTpl(e: React.FormEvent) {
    e.preventDefault();
    setTplErr('');
    if (!tplForm.name.trim() || !tplForm.body.trim()) {
      setTplErr(s.settings.messages.templateForm.needName);
      return;
    }
    const variables = tplForm.variables
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (variables.some((v) => !/^[a-z][a-z0-9_]{0,39}$/.test(v))) {
      setTplErr(s.settings.messages.templateForm.badVar);
      return;
    }
    saveTpl.mutate({
      channel: tplForm.channel,
      name: tplForm.name.trim(),
      language: tplForm.language.trim() || 'en-IN',
      body: tplForm.body,
      variables,
      dlt_template_id: tplForm.channel === 'sms' ? tplForm.dlt_template_id.trim() || null : null,
    });
  }

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h2>{s.settings.messages.title}</h2>
        <p className="quiet" style={{ margin: 0 }}>{s.settings.messages.secretNotice}</p>
      </div>

      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      {role === 'admin' && hasWa && (
        <section className="pane stack" style={{ padding: 'var(--pad)' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>{s.settings.messages.whatsappTitle}</strong>
            {waInt && !waEdit && isAdmin && (
              <Button type="button" onClick={() => setWaEdit(true)}>{s.settings.messages.updateCreds}</Button>
            )}
          </div>
          {waInt && !waEdit ? (
            <div className="row small">
              <Status tone="ok">{s.settings.messages.connectedEnding(waInt.hint)}</Status>
              <span className="quiet"><When at={waInt.connected_at} /></span>
            </div>
          ) : (
            isAdmin && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveWa.mutate();
                }}
              >
                <Field
                  label={s.settings.messages.phoneNumberId}
                  value={waForm.phone_number_id}
                  onChange={(e) => setWaForm({ ...waForm, phone_number_id: e.target.value })}
                  required
                />
                <Field
                  label={s.settings.messages.accessToken}
                  type="password"
                  autoComplete="new-password"
                  value={waForm.access_token}
                  onChange={(e) => setWaForm({ ...waForm, access_token: e.target.value })}
                  required
                />
                <Field
                  label={s.settings.messages.appSecret}
                  type="password"
                  autoComplete="new-password"
                  value={waForm.app_secret}
                  onChange={(e) => setWaForm({ ...waForm, app_secret: e.target.value })}
                  required
                />
                <div className="row">
                  <Button type="submit" kind="primary" busy={saveWa.isPending}>{s.settings.messages.saveWhatsapp}</Button>
                  {waInt && <Button type="button" onClick={() => setWaEdit(false)}>{s.common.cancel}</Button>}
                </div>
              </form>
            )
          )}
          {waOk && <p role="status" className="status status-ok" style={{ margin: 0 }}>{s.settings.messages.whatsappSaved}</p>}
        </section>
      )}

      {role === 'admin' && hasSms && (
        <section className="pane stack" style={{ padding: 'var(--pad)' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>{s.settings.messages.smsTitle}</strong>
            {smsInt && !smsEdit && isAdmin && (
              <Button type="button" onClick={() => setSmsEdit(true)}>{s.settings.messages.updateCreds}</Button>
            )}
          </div>
          {smsInt && !smsEdit ? (
            <div className="row small">
              <Status tone="ok">{s.settings.messages.senderEnding(smsInt.hint)}</Status>
              <span className="quiet"><When at={smsInt.connected_at} /></span>
            </div>
          ) : (
            isAdmin && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveSms.mutate();
                }}
              >
                <Field
                  label={s.settings.messages.senderId}
                  value={smsForm.sender_id}
                  onChange={(e) => setSmsForm({ ...smsForm, sender_id: e.target.value })}
                  required
                />
                <Field
                  label={s.settings.messages.dltEntityId}
                  value={smsForm.dlt_entity_id}
                  onChange={(e) => setSmsForm({ ...smsForm, dlt_entity_id: e.target.value })}
                  required
                />
                <div className="row">
                  <Button type="submit" kind="primary" busy={saveSms.isPending}>{s.settings.messages.saveSms}</Button>
                  {smsInt && <Button type="button" onClick={() => setSmsEdit(false)}>{s.common.cancel}</Button>}
                </div>
              </form>
            )
          )}
          {smsOk && <p role="status" className="status status-ok" style={{ margin: 0 }}>{s.settings.messages.smsSaved}</p>}
        </section>
      )}

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>{s.settings.messages.templatesTitle}</strong>
          {isAdmin && (
            <Button type="button" onClick={openNewTpl}>{s.settings.messages.addTemplate}</Button>
          )}
        </div>
        <QueryState
          q={tplQ}
          isEmpty={(list) => list.filter((x) => (x.channel === 'whatsapp' && hasWa) || (x.channel === 'sms' && hasSms)).length === 0}
          empty={<Empty>{s.settings.messages.emptyTemplates}</Empty>}
        >
          {(list) => {
            const visible = list.filter((x) => (x.channel === 'whatsapp' && hasWa) || (x.channel === 'sms' && hasSms));
            return (
              <ul className="list">
                {visible.map((tpl) => (
                  <li key={tpl.id}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span>
                        <strong>{tpl.name}</strong> · <span className="small quiet">{tpl.channel.toUpperCase()} · {tpl.language}</span>
                      </span>
                      {isAdmin && (
                        <div className="row">
                          <Button type="button" onClick={() => openEditTpl(tpl)}>{s.common.edit}</Button>
                          <Button type="button" kind="danger" busy={delTpl.isPending} onClick={() => delTpl.mutate(tpl.id)}>
                            {s.common.delete}
                          </Button>
                        </div>
                      )}
                    </div>
                    <p style={{ margin: 0 }}>{tpl.body}</p>
                    {tpl.dlt_template_id && (
                      <span className="small quiet nums">DLT: {tpl.dlt_template_id}</span>
                    )}
                  </li>
                ))}
              </ul>
            );
          }}
        </QueryState>
      </section>

      <Dialog
        open={tplOpen}
        onClose={() => setTplOpen(false)}
        title={editingTpl ? s.settings.messages.templateForm.editTitle : s.settings.messages.templateForm.addTitle}
      >
        <form className="stack" onSubmit={submitTpl}>
          <SelectField
            label={s.settings.messages.templateForm.channel}
            value={tplForm.channel}
            onChange={(e) => setTplForm({ ...tplForm, channel: e.target.value as 'whatsapp' | 'sms' })}
          >
            {hasWa && <option value="whatsapp">WhatsApp</option>}
            {hasSms && <option value="sms">SMS</option>}
          </SelectField>
          <Field
            label={s.settings.messages.templateForm.name}
            value={tplForm.name}
            onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
            required
          />
          <Field
            label={s.settings.messages.templateForm.language}
            value={tplForm.language}
            onChange={(e) => setTplForm({ ...tplForm, language: e.target.value })}
            required
          />
          <div className="field">
            <label htmlFor="tpl-body">{s.settings.messages.templateForm.body}</label>
            <textarea
              id="tpl-body"
              value={tplForm.body}
              onChange={(e) => setTplForm({ ...tplForm, body: e.target.value })}
              required
            />
          </div>
          <Field
            label={s.settings.messages.templateForm.variables}
            value={tplForm.variables}
            onChange={(e) => setTplForm({ ...tplForm, variables: e.target.value })}
            placeholder="name, time"
          />
          {tplForm.channel === 'sms' && (
            <Field
              label={s.settings.messages.templateForm.dltTemplateId}
              value={tplForm.dlt_template_id}
              onChange={(e) => setTplForm({ ...tplForm, dlt_template_id: e.target.value })}
              required
            />
          )}
          {tplErr && <p role="alert" className="notice" style={{ margin: 0 }}>{tplErr}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={saveTpl.isPending}>{s.settings.messages.templateForm.save}</Button>
            <Button type="button" onClick={() => setTplOpen(false)}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
