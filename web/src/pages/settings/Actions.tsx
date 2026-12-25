import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import {
  ActionParam,
  ActionTestResult,
  CustomActionList,
  CustomActionSave,
} from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { getTenantId, getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { t } from '../../i18n/en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';

type ActionRow = z.infer<typeof CustomActionList>['items'][number];
type ParamItem = z.infer<typeof ActionParam>;
type TestResult = z.infer<typeof ActionTestResult>;

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HEADER_RE = /^[A-Za-z0-9-]{1,60}$/;
const PATH_RE = /^[A-Za-z0-9_.[\]]{1,120}$/;

function testInputKey(p: ParamItem): string {
  return p.from === 'field' && p.field ? p.field : p.key;
}

export function ActionsSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const viewing = Boolean(getViewing());
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];
  const hasFeature = features.includes('custom_actions');
  const isAdmin = role === 'admin' && !viewing;

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ActionRow | null>(null);
  const [deleting, setDeleting] = useState<ActionRow | null>(null);

  const [key, setKey] = useState('');
  const [description, setDescription] = useState('');
  const [method, setMethod] = useState<'GET' | 'POST'>('GET');
  const [url, setUrl] = useState('');
  const [authHeader, setAuthHeader] = useState('Authorization');
  const [authValue, setAuthValue] = useState('');
  const [params, setParams] = useState<ParamItem[]>([
    { key: 'order_id', label: 'Order number', from: 'customer', field: null, required: true },
  ]);
  const [replyRows, setReplyRows] = useState<Array<{ key: string; path: string }>>([
    { key: '', path: '' },
  ]);
  const [changesData, setChangesData] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [formErr, setFormErr] = useState('');

  const [testInputs, setTestInputs] = useState<Record<string, Record<string, string>>>({});
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [deleteErr, setDeleteErr] = useState('');
  const [err, setErr] = useState('');

  const actionsQ = useQuery({
    queryKey: ['actions'],
    enabled: role === 'admin' && hasFeature,
    queryFn: () => call('GET', '/api/v1/actions', CustomActionList),
  });

  const saveAction = useMutation({
    mutationFn: async () => {
      const cleanKey = key.trim();
      const cleanDesc = description.trim();
      const cleanUrl = url.trim();
      const cleanHeader = authHeader.trim() || 'Authorization';
      const cleanAuthVal = authValue.trim();

      if (!KEY_RE.test(cleanKey)) throw new UiError('validation_failed', s.settings.actions.form.needKey);
      if (cleanDesc.length < 5 || cleanDesc.length > 300) throw new UiError('validation_failed', s.settings.actions.form.needDescription);
      if (!cleanUrl.startsWith('https://')) throw new UiError('validation_failed', s.settings.actions.form.needUrl);
      if (cleanAuthVal && !HEADER_RE.test(cleanHeader)) throw new UiError('validation_failed', s.settings.actions.form.needAuthHeader);

      const nonEmptyParams = params.filter((p) => p.key.trim() || p.label.trim());
      if (nonEmptyParams.some((p) => !KEY_RE.test(p.key.trim()) || !p.label.trim())) {
        throw new UiError('validation_failed', s.settings.actions.form.needParam);
      }

      const reply_map: Record<string, string> = {};
      for (const r of replyRows) {
        const rk = r.key.trim();
        const rp = r.path.trim();
        if (!rk && !rp) continue;
        if (!KEY_RE.test(rk) || !PATH_RE.test(rp)) {
          throw new UiError('validation_failed', s.settings.actions.form.needReply);
        }
        reply_map[rk] = rp;
      }
      if (Object.keys(reply_map).length === 0) {
        throw new UiError('validation_failed', s.settings.actions.form.needReply);
      }

      const cleanParams = nonEmptyParams.map((p) => ({
        ...p,
        key: p.key.trim(),
        label: p.label.trim(),
        field: p.from === 'field' ? (p.field?.trim() || p.key.trim()) : null,
      }));

      const payload = {
        key: cleanKey,
        description: cleanDesc,
        method,
        url: cleanUrl,
        auth: cleanAuthVal ? { header: cleanHeader, value: cleanAuthVal } : null,
        params: cleanParams,
        reply_map,
        changes_data: changesData,
        enabled,
      };
      const parsed = CustomActionSave.safeParse(payload);
      if (!parsed.success) {
        throw new UiError('validation_failed', s.settings.actions.form.needFields);
      }
      if (editing) {
        return call('PATCH', `/api/v1/actions/${editing.id}`, Ok, parsed.data);
      }
      return call('POST', '/api/v1/actions', Created, parsed.data);
    },
    onSuccess: () => {
      setOpen(false);
      setEditing(null);
      setFormErr('');
      void qc.invalidateQueries({ queryKey: ['actions'] });
    },
    onError: (e) => setFormErr(e instanceof UiError ? e.message : s.settings.actions.form.needFields),
  });

  const delAction = useMutation({
    mutationFn: (id: string) => call('DELETE', `/api/v1/actions/${id}`, Ok),
    onSuccess: () => {
      setDeleting(null);
      setDeleteErr('');
      void qc.invalidateQueries({ queryKey: ['actions'] });
    },
    onError: (e) => setDeleteErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  const runTest = useMutation({
    mutationFn: ({ id, values }: { id: string; values: Record<string, string> }) =>
      call('POST', `/api/v1/actions/${id}/test`, ActionTestResult, { values }),
    onSuccess: (res, vars) => {
      setErr('');
      setTestResults((prev) => ({ ...prev, [vars.id]: res }));
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : 'Test failed.'),
  });

  if (viewing && !credits.data && credits.isPending) {
    return <p role="status" className="quiet">{t.errors.loading}</p>;
  }
  if (role !== 'admin' || !hasFeature) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  function openNew() {
    setEditing(null);
    setFormErr('');
    setKey('');
    setDescription('');
    setMethod('GET');
    setUrl('');
    setAuthHeader('Authorization');
    setAuthValue('');
    setParams([{ key: '', label: '', from: 'customer', field: null, required: true }]);
    setReplyRows([{ key: '', path: '' }]);
    setChangesData(false);
    setEnabled(true);
    setOpen(true);
  }

  function openEdit(a: ActionRow) {
    setEditing(a);
    setFormErr('');
    setKey(a.key);
    setDescription(a.description);
    setMethod(a.method);
    setUrl(a.url);
    setAuthHeader('Authorization');
    setAuthValue('');
    setParams(a.params.length > 0 ? a.params : []);
    setReplyRows(Object.entries(a.reply_map).map(([k, p]) => ({ key: k, path: p })));
    setChangesData(a.changes_data);
    setEnabled(a.enabled);
    setOpen(true);
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h2>{s.settings.actions.title}</h2>
          <p className="small quiet" style={{ margin: 0 }}>{s.settings.actions.help}</p>
        </div>
        {isAdmin && (
          <Button type="button" kind="primary" onClick={openNew}>
            {s.settings.actions.add}
          </Button>
        )}
      </div>

      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={actionsQ}
          isEmpty={(d) => d.items.length === 0}
          empty={<Empty>{s.settings.actions.empty}</Empty>}
        >
          {(d) => (
            <ul className="list">
              {d.items.map((act) => {
                const values = testInputs[act.id] ?? {};
                const res = testResults[act.id];
                const seenEntries = res ? Object.entries(res.seen_by_agent) : [];

                return (
                  <li key={act.id}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span>
                        <strong>{act.key}</strong> ·{' '}
                        <span className="small quiet">{act.method}</span>{' '}
                        <code className="addr">{act.url}</code>
                      </span>
                      <Status tone={act.enabled ? 'ok' : 'wait'}>
                        {act.enabled ? s.common.enabled : s.common.disabled}
                      </Status>
                    </div>

                    <p style={{ margin: 0 }}>{act.description}</p>
                    <p className="small quiet" style={{ margin: 0 }}>
                      {act.has_auth ? s.settings.actions.secretSaved : s.settings.actions.noSecret}
                      {act.changes_data ? ` · ${s.settings.actions.changesData}` : ''}
                    </p>
                    {act.last_error && (
                      <p className="small notice" style={{ margin: 0 }}>{act.last_error}</p>
                    )}

                    {isAdmin && (
                      <div className="row">
                        <Button type="button" onClick={() => openEdit(act)}>{s.common.edit}</Button>
                        <Button type="button" kind="danger" onClick={() => { setDeleteErr(''); setDeleting(act); }}>{s.common.delete}</Button>
                      </div>
                    )}

                    {isAdmin && (
                      <form
                        className="group stack"
                        style={{ gap: 10 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          runTest.mutate({ id: act.id, values });
                        }}
                      >
                        <strong className="small">{s.settings.actions.tryTitle}</strong>
                        <div className="grid">
                          {act.params.map((p) => {
                            const inputKey = testInputKey(p);
                            return (
                              <Field
                                key={`${p.key}:${p.from}:${p.field ?? ''}`}
                                label={p.label}
                                value={values[inputKey] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setTestInputs((prev) => ({
                                    ...prev,
                                    [act.id]: { ...prev[act.id], [inputKey]: val },
                                  }));
                                }}
                              />
                            );
                          })}
                        </div>
                        <div>
                          <Button
                            type="submit"
                            busy={runTest.isPending && runTest.variables?.id === act.id}
                          >
                            {s.settings.actions.tryBtn}
                          </Button>
                        </div>

                        {res && (
                          <div className="stack" style={{ gap: 6 }}>
                            <Status tone={res.ok ? 'ok' : 'bad'}>
                              {res.ok
                                ? s.settings.actions.resultOk(res.http_status, res.took_ms)
                                : s.settings.actions.resultFail(res.http_status, res.took_ms, res.error)}
                            </Status>
                            <strong className="small">{s.settings.actions.seenByAgent}</strong>
                            {seenEntries.length === 0 ? (
                              <p className="small quiet" style={{ margin: 0 }}>{s.settings.actions.seenEmpty}</p>
                            ) : (
                              <ul className="list">
                                {seenEntries.map(([k, v]) => (
                                  <li key={k}>
                                    <span className="small"><strong>{k}</strong>: {v}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            <p className="small quiet" style={{ margin: 0 }}>{s.settings.actions.nothingElse}</p>
                          </div>
                        )}
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </QueryState>
      </section>

      <Dialog
        open={open}
        onClose={() => { setOpen(false); setEditing(null); }}
        title={editing ? s.settings.actions.form.editTitle : s.settings.actions.form.newTitle}
      >
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            saveAction.mutate();
          }}
        >
          <Field
            label={s.settings.actions.form.key}
            help={s.settings.actions.form.keyHelp}
            value={key}
            error={key && !KEY_RE.test(key) ? s.settings.actions.form.keyHelp : undefined}
            onChange={(e) => setKey(e.target.value)}
            required
          />
          <Field
            label={s.settings.actions.form.description}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
          />
          <div className="grid">
            <SelectField
              label={s.settings.actions.form.method}
              value={method}
              onChange={(e) => setMethod(e.target.value as 'GET' | 'POST')}
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
            </SelectField>
            <Field
              label={s.settings.actions.form.url}
              help={s.settings.actions.form.urlHelp}
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              required
            />
          </div>

          <div className="grid">
            <Field
              label={s.settings.actions.form.authHeader}
              value={authHeader}
              onChange={(e) => setAuthHeader(e.target.value)}
            />
            <Field
              label={s.settings.actions.form.authSecret}
              help={editing?.has_auth ? s.settings.actions.form.authSecretHelpEdit : s.settings.actions.form.authSecretHelpNew}
              type="password"
              autoComplete="new-password"
              value={authValue}
              onChange={(e) => setAuthValue(e.target.value)}
            />
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong className="small">{s.settings.actions.form.paramsTitle}</strong>
              {params.length < 6 && (
                <Button
                  type="button"
                  onClick={() =>
                    setParams([...params, { key: '', label: '', from: 'customer', field: null, required: true }])
                  }
                >
                  {s.settings.actions.form.addParam}
                </Button>
              )}
            </div>
            {params.map((p, idx) => (
              <div key={idx} className="group stack" style={{ gap: 8 }}>
                <div className="grid">
                  <Field
                    label={s.settings.actions.form.paramKey(idx + 1)}
                    value={p.key}
                    onChange={(e) =>
                      setParams(params.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)))
                    }
                  />
                  <Field
                    label={s.settings.actions.form.paramLabel(idx + 1)}
                    value={p.label}
                    onChange={(e) =>
                      setParams(params.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))
                    }
                  />
                </div>
                <div className="grid">
                  <SelectField
                    label={s.settings.actions.form.paramFrom(idx + 1)}
                    value={p.from}
                    onChange={(e) =>
                      setParams(
                        params.map((x, i) =>
                          i === idx ? { ...x, from: e.target.value as ParamItem['from'] } : x,
                        ),
                      )
                    }
                  >
                    <option value="customer">{s.settings.actions.form.froms.customer}</option>
                    <option value="caller_phone">{s.settings.actions.form.froms.caller_phone}</option>
                    <option value="field">{s.settings.actions.form.froms.field}</option>
                  </SelectField>
                  {p.from === 'field' && (
                    <Field
                      label={s.settings.actions.form.paramField(idx + 1)}
                      value={p.field ?? ''}
                      onChange={(e) =>
                        setParams(params.map((x, i) => (i === idx ? { ...x, field: e.target.value } : x)))
                      }
                    />
                  )}
                </div>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <Check
                    type="checkbox"
                    label={s.settings.actions.form.paramRequired}
                    checked={p.required}
                    onChange={(e) =>
                      setParams(params.map((x, i) => (i === idx ? { ...x, required: e.target.checked } : x)))
                    }
                  />
                  <Button type="button" onClick={() => setParams(params.filter((_, i) => i !== idx))}>
                    {s.settings.actions.form.removeParam}
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong className="small">{s.settings.actions.form.replyTitle}</strong>
              {replyRows.length < 8 && (
                <Button
                  type="button"
                  onClick={() => setReplyRows([...replyRows, { key: '', path: '' }])}
                >
                  {s.settings.actions.form.addReply}
                </Button>
              )}
            </div>
            {replyRows.map((r, idx) => (
              <div key={idx} className="row" style={{ alignItems: 'end' }}>
                <div style={{ flex: '1 1 120px' }}>
                  <Field
                    label={s.settings.actions.form.replyName(idx + 1)}
                    value={r.key}
                    onChange={(e) =>
                      setReplyRows(replyRows.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)))
                    }
                  />
                </div>
                <div style={{ flex: '1 1 140px' }}>
                  <Field
                    label={s.settings.actions.form.replyPath(idx + 1)}
                    value={r.path}
                    onChange={(e) =>
                      setReplyRows(replyRows.map((x, i) => (i === idx ? { ...x, path: e.target.value } : x)))
                    }
                  />
                </div>
                {replyRows.length > 1 && (
                  <Button type="button" onClick={() => setReplyRows(replyRows.filter((_, i) => i !== idx))}>
                    {s.settings.actions.form.removeParam}
                  </Button>
                )}
              </div>
            ))}
          </div>

          <Check
            type="checkbox"
            label={s.settings.actions.form.changesData}
            checked={changesData}
            onChange={(e) => setChangesData(e.target.checked)}
          />
          <Check
            type="checkbox"
            label={s.settings.actions.form.enabled}
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />

          {formErr && <p role="alert" className="notice" style={{ margin: 0 }}>{formErr}</p>}

          <div className="row">
            <Button type="submit" kind="primary" busy={saveAction.isPending}>{s.settings.actions.form.save}</Button>
            <Button type="button" onClick={() => { setOpen(false); setEditing(null); }}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={Boolean(deleting)} onClose={() => { setDeleting(null); setDeleteErr(''); }} title={s.common.delete}>
        {deleting && (
          <div className="stack">
            <p style={{ margin: 0 }}>{s.settings.actions.confirmDelete(deleting.key)}</p>
            {deleteErr && <p role="alert" className="notice" style={{ margin: 0 }}>{deleteErr}</p>}
            <div className="row">
              <Button type="button" kind="danger" busy={delAction.isPending} onClick={() => delAction.mutate(deleting.id)}>
                {s.common.delete}
              </Button>
              <Button type="button" onClick={() => { setDeleting(null); setDeleteErr(''); }}>{s.common.cancel}</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
