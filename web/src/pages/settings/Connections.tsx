import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import {
  ActionTestResult,
  CampaignPage,
  DeliveryPage,
  ItemList,
  LeadSourceCreate,
  LeadSourceCreated,
  LeadSourcePatch,
  WebhookCreated,
  WebhookSave,
} from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { getTenantId, getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { When } from '../../ui/format.tsx';

const SourceItem = z.object({
  id: z.string(),
  kind: z.enum(['generic', 'meta_lead_ads', 'google_ads', 'website_form']),
  label: z.string(),
  campaign_id: z.string().nullable(),
  field_map: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean(),
  has_secret: z.boolean(),
  counts: z.record(z.string(), z.number()).default({}),
  last_received_at: z.string().nullable(),
  created_at: z.string(),
});
type Source = z.infer<typeof SourceItem>;

const WebhookItem = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  enabled: z.boolean(),
  consecutive_failures: z.number().default(0),
  created_at: z.string(),
});
type Webhook = z.infer<typeof WebhookItem>;

const WEBHOOK_EVENTS = WebhookSave.shape.events.element.options;
const SOURCE_KINDS = LeadSourceCreate.shape.kind.options;
const SAMPLE_JSON = '{"phone":"+919876543210","name":"Ravi Kumar"}';

export function ConnectionsSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === 'admin' && !getViewing();
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];
  const hasIngest = features.includes('api_ingest');
  const hasWebhooks = features.includes('webhooks');

  const [copied, setCopied] = useState('');
  const [ingestUrls, setIngestUrls] = useState<Record<string, string>>({});
  const [srcOpen, setSrcOpen] = useState(false);
  const [editingSrc, setEditingSrc] = useState<Source | null>(null);
  const [srcForm, setSrcForm] = useState({
    kind: 'website_form' as z.infer<typeof LeadSourceCreate>['kind'],
    label: '',
    campaign_id: '',
    app_secret: '',
    page_access_token: '',
  });
  const [srcErr, setSrcErr] = useState('');

  const [whOpen, setWhOpen] = useState(false);
  const [editingWh, setEditingWh] = useState<Webhook | null>(null);
  const [whForm, setWhForm] = useState<{
    url: string;
    events: Array<z.infer<typeof WebhookSave>['events'][number]>;
    enabled: boolean;
  }>({ url: '', events: ['call.completed'], enabled: true });
  const [whErr, setWhErr] = useState('');
  const [newWhSecret, setNewWhSecret] = useState('');
  const [testResults, setTestResults] = useState<Record<string, z.infer<typeof ActionTestResult>>>({});
  const [openDeliveries, setOpenDeliveries] = useState<string | null>(null);
  const [err, setErr] = useState('');

  const srcQ = useQuery({
    queryKey: ['lead-sources'],
    enabled: role === 'admin' && hasIngest,
    queryFn: async () => {
      const res = await call('GET', '/api/v1/lead-sources', ItemList);
      return z.array(SourceItem).parse(res.items);
    },
    refetchInterval: (query) =>
      query.state.data?.some((x) => x.enabled && x.last_received_at === null) ? 5_000 : false,
  });

  const campsQ = useQuery({
    queryKey: ['campaigns', 'for-connections'],
    enabled: role === 'admin' && hasIngest,
    queryFn: () => call('GET', '/api/v1/campaigns?limit=50', CampaignPage),
  });

  const whQ = useQuery({
    queryKey: ['webhooks'],
    enabled: role === 'admin' && hasWebhooks,
    queryFn: async () => {
      const res = await call('GET', '/api/v1/webhooks', ItemList);
      return z.array(WebhookItem).parse(res.items);
    },
  });

  const delQ = useQuery({
    queryKey: ['webhook-deliveries', openDeliveries],
    enabled: Boolean(openDeliveries) && role === 'admin' && hasWebhooks,
    queryFn: () => call('GET', `/api/v1/webhooks/${openDeliveries!}/deliveries?limit=25`, DeliveryPage),
  });

  const saveSrc = useMutation({
    mutationFn: async (o: { editingId: string | null; create?: z.infer<typeof LeadSourceCreate>; patch?: z.infer<typeof LeadSourcePatch> }) => {
      if (o.editingId && o.patch) {
        return call('PATCH', `/api/v1/lead-sources/${o.editingId}`, LeadSourceCreated, o.patch);
      }
      return call('POST', '/api/v1/lead-sources', LeadSourceCreated, o.create);
    },
    onSuccess: (res, vars) => {
      if (!vars.editingId && res.ingest_url) {
        setIngestUrls((prev) => ({ ...prev, [res.id]: res.ingest_url }));
      }
      setSrcOpen(false);
      setEditingSrc(null);
      setSrcErr('');
      setSrcForm({ kind: 'website_form', label: '', campaign_id: '', app_secret: '', page_access_token: '' });
      void qc.invalidateQueries({ queryKey: ['lead-sources'] });
    },
    onError: (e) => setSrcErr(e instanceof UiError ? e.message : s.settings.connections.sourceForm.needLabel),
  });

  const patchSrc = useMutation({
    mutationFn: ({ id, body }: { id: string; body: { enabled?: boolean; new_token?: true } }) =>
      call('PATCH', `/api/v1/lead-sources/${id}`, LeadSourceCreated, body),
    onSuccess: (res) => {
      if (res.ingest_url) setIngestUrls((prev) => ({ ...prev, [res.id]: res.ingest_url }));
      void qc.invalidateQueries({ queryKey: ['lead-sources'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  const saveWh = useMutation({
    mutationFn: async (o: { editingId: string | null; body: z.infer<typeof WebhookSave> }) => {
      if (o.editingId) {
        await call('PATCH', `/api/v1/webhooks/${o.editingId}`, Ok, o.body);
        return null;
      }
      return call('POST', '/api/v1/webhooks', WebhookCreated, o.body);
    },
    onSuccess: (res) => {
      if (res) setNewWhSecret(res.signing_secret);
      setWhOpen(false);
      setEditingWh(null);
      setWhErr('');
      setWhForm({ url: '', events: ['call.completed'], enabled: true });
      void qc.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (e) => setWhErr(e instanceof UiError ? e.message : s.settings.connections.webhookForm.needUrl),
  });

  const toggleWh = useMutation({
    mutationFn: (ep: Webhook) =>
      call('PATCH', `/api/v1/webhooks/${ep.id}`, Ok, { url: ep.url, events: ep.events, enabled: !ep.enabled }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['webhooks'] }),
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  const testWh = useMutation({
    mutationFn: (id: string) => call('POST', `/api/v1/webhooks/${id}/test`, ActionTestResult),
    onSuccess: (res, id) => {
      setTestResults((prev) => ({ ...prev, [id]: res }));
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  const resendDel = useMutation({
    mutationFn: (deliveryId: string) => call('POST', `/api/v1/webhook-deliveries/${deliveryId}/resend`, Ok),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['webhook-deliveries', openDeliveries] }),
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  if (role !== 'admin' || (!hasIngest && !hasWebhooks)) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  function copyText(text: string, key: string) {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(key);
    window.setTimeout(() => setCopied((c) => (c === key ? '' : c)), 2000);
  }

  function openNewSrc() {
    setEditingSrc(null);
    setSrcErr('');
    setSrcForm({ kind: 'website_form', label: '', campaign_id: '', app_secret: '', page_access_token: '' });
    setSrcOpen(true);
  }

  function openEditSrc(src: Source) {
    setEditingSrc(src);
    setSrcErr('');
    setSrcForm({
      kind: src.kind,
      label: src.label,
      campaign_id: src.campaign_id ?? '',
      app_secret: '',
      page_access_token: '',
    });
    setSrcOpen(true);
  }

  function openNewWh() {
    setEditingWh(null);
    setWhErr('');
    setWhForm({ url: '', events: ['call.completed'], enabled: true });
    setWhOpen(true);
  }

  function openEditWh(ep: Webhook) {
    setEditingWh(ep);
    setWhErr('');
    const validEvents = ep.events.filter((ev): ev is (typeof WEBHOOK_EVENTS)[number] =>
      (WEBHOOK_EVENTS as readonly string[]).includes(ev),
    );
    setWhForm({
      url: ep.url,
      events: validEvents.length > 0 ? validEvents : ['call.completed'],
      enabled: ep.enabled,
    });
    setWhOpen(true);
  }

  function submitSrc(e: React.FormEvent) {
    e.preventDefault();
    setSrcErr('');
    if (!srcForm.label.trim()) {
      setSrcErr(s.settings.connections.sourceForm.needLabel);
      return;
    }
    if (editingSrc) {
      saveSrc.mutate({
        editingId: editingSrc.id,
        patch: {
          label: srcForm.label.trim(),
          campaign_id: srcForm.campaign_id || null,
        },
      });
      return;
    }
    const needAppSecret = srcForm.kind === 'meta_lead_ads' || srcForm.kind === 'google_ads';
    const needPageToken = srcForm.kind === 'meta_lead_ads';
    saveSrc.mutate({
      editingId: null,
      create: {
        kind: srcForm.kind,
        label: srcForm.label.trim(),
        campaign_id: srcForm.campaign_id || null,
        field_map: {},
        ...(needAppSecret && srcForm.app_secret.trim() && { app_secret: srcForm.app_secret.trim() }),
        ...(needPageToken && srcForm.page_access_token.trim() && { page_access_token: srcForm.page_access_token.trim() }),
      },
    });
  }

  function submitWh(e: React.FormEvent) {
    e.preventDefault();
    setWhErr('');
    if (!whForm.url.startsWith('https://') || whForm.events.length === 0) {
      setWhErr(s.settings.connections.webhookForm.needUrl);
      return;
    }
    saveWh.mutate({ editingId: editingWh?.id ?? null, body: whForm });
  }

  const camps = campsQ.data?.items ?? [];

  return (
    <div className="stack">
      <h2>{s.settings.connections.title}</h2>
      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      {hasIngest && (
        <section className="pane stack" style={{ padding: 'var(--pad)' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="stack" style={{ gap: 4 }}>
              <strong>{s.settings.connections.adFormsTitle}</strong>
              <p className="small quiet" style={{ margin: 0 }}>{s.settings.connections.adFormsHelp}</p>
            </div>
            {isAdmin && (
              <Button type="button" kind="primary" onClick={openNewSrc}>
                {s.settings.connections.addSource}
              </Button>
            )}
          </div>

          <QueryState
            q={srcQ}
            isEmpty={(list) => list.length === 0}
            empty={<Empty>{s.settings.connections.emptySources}</Empty>}
          >
            {(list) => (
              <ul className="list">
                {list.map((src) => {
                  const url = ingestUrls[src.id];
                  const received = src.last_received_at !== null;
                  const steps = s.settings.connections.steps[src.kind] ?? s.settings.connections.steps.generic!;
                  return (
                    <li key={src.id}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span>
                          <strong>{src.label}</strong> ·{' '}
                          <span className="small quiet">{s.settings.connections.sourceKinds[src.kind] ?? src.kind}</span>
                        </span>
                        <Status tone={!src.enabled ? 'bad' : received ? 'ok' : 'wait'}>
                          {!src.enabled
                            ? s.common.paused
                            : received
                              ? s.settings.connections.receivingLeads
                              : s.settings.connections.waitingFirst}
                        </Status>
                      </div>

                      <div className="row small quiet nums">
                        <span>
                          {s.settings.connections.countsLine(
                            src.counts.found ?? 0,
                            src.counts.accepted ?? 0,
                            src.counts.duplicate ?? 0,
                            src.counts.invalid ?? 0,
                          )}
                        </span>
                        {src.last_received_at && (
                          <span>· <When at={src.last_received_at} /></span>
                        )}
                        {src.has_secret && <span>· {s.settings.connections.secretSaved}</span>}
                      </div>

                      {url && (
                        <div className="pane stack" style={{ padding: 12, gap: 8 }}>
                          <span className="small">{s.settings.connections.oneTimeUrlNote}</span>
                          <div className="row" style={{ justifyContent: 'space-between' }}>
                            <code className="addr">{url}</code>
                            <Button type="button" onClick={() => copyText(url, src.id)}>
                              {copied === src.id ? s.common.copied : s.settings.connections.copyUrl}
                            </Button>
                          </div>
                        </div>
                      )}

                      <div className="stack" style={{ gap: 6 }}>
                        <strong className="small">{s.settings.connections.setupStepsTitle}</strong>
                        <ol className="small quiet" style={{ margin: 0, paddingLeft: 20 }}>
                          {steps.map((step, i) => <li key={i}>{step}</li>)}
                        </ol>
                        {(src.kind === 'website_form' || src.kind === 'generic') && (
                          <div className="row">
                            <code className="addr">{SAMPLE_JSON}</code>
                            <Button type="button" onClick={() => copyText(SAMPLE_JSON, `sample-${src.id}`)}>
                              {copied === `sample-${src.id}` ? s.common.copied : s.settings.connections.copySample}
                            </Button>
                          </div>
                        )}
                      </div>

                      {isAdmin && (
                        <div className="row">
                          <Button type="button" onClick={() => openEditSrc(src)}>{s.common.edit}</Button>
                          <Button type="button" onClick={() => patchSrc.mutate({ id: src.id, body: { new_token: true } })}>
                            {s.settings.connections.rotateUrl}
                          </Button>
                          <Button type="button" onClick={() => patchSrc.mutate({ id: src.id, body: { enabled: !src.enabled } })}>
                            {src.enabled ? s.common.pause : s.common.enable}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </QueryState>
        </section>
      )}

      {hasWebhooks && (
        <section className="pane stack" style={{ padding: 'var(--pad)' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="stack" style={{ gap: 4 }}>
              <strong>{s.settings.connections.webhooksTitle}</strong>
              <p className="small quiet" style={{ margin: 0 }}>{s.settings.connections.webhooksHelp}</p>
            </div>
            {isAdmin && (
              <Button type="button" onClick={openNewWh}>
                {s.settings.connections.addWebhook}
              </Button>
            )}
          </div>

          {newWhSecret && (
            <div className="pane stack" style={{ padding: 12, gap: 8 }}>
              <span className="small">{s.settings.connections.oneTimeSecretNote}</span>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <code className="secret">{newWhSecret}</code>
                <div className="row">
                  <Button type="button" onClick={() => copyText(newWhSecret, 'whsec')}>
                    {copied === 'whsec' ? s.common.copied : s.settings.connections.copySecret}
                  </Button>
                  <Button type="button" onClick={() => setNewWhSecret('')}>{s.common.close}</Button>
                </div>
              </div>
            </div>
          )}

          <QueryState
            q={whQ}
            isEmpty={(list) => list.length === 0}
            empty={<Empty>{s.settings.connections.emptyWebhooks}</Empty>}
          >
            {(list) => (
              <ul className="list">
                {list.map((ep) => {
                  const testRes = testResults[ep.id];
                  const showingDel = openDeliveries === ep.id;
                  return (
                    <li key={ep.id}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <code className="addr" style={{ fontWeight: 600 }}>{ep.url}</code>
                        <Status tone={ep.enabled ? 'ok' : 'bad'}>
                          {ep.enabled ? s.common.enabled : s.common.disabled}
                        </Status>
                      </div>
                      <div className="row small quiet">
                        <span>{ep.events.map((ev) => s.settings.connections.webhookEvents[ev] ?? ev).join(', ')}</span>
                        {ep.consecutive_failures > 0 && (
                          <span className="notice nums">· {s.settings.connections.failuresCount(ep.consecutive_failures)}</span>
                        )}
                      </div>

                      {isAdmin && (
                        <div className="row">
                          <Button type="button" busy={testWh.isPending && testWh.variables === ep.id} onClick={() => testWh.mutate(ep.id)}>
                            {s.settings.connections.sendTest}
                          </Button>
                          <Button type="button" onClick={() => setOpenDeliveries(showingDel ? null : ep.id)}>
                            {showingDel ? s.settings.connections.hideDeliveries : s.settings.connections.deliveries}
                          </Button>
                          <Button type="button" onClick={() => openEditWh(ep)}>{s.common.edit}</Button>
                          <Button type="button" onClick={() => toggleWh.mutate(ep)}>
                            {ep.enabled ? s.settings.team.disable : s.settings.team.enable}
                          </Button>
                        </div>
                      )}

                      {testRes && (
                        <div className="stack" style={{ gap: 4 }}>
                          <Status tone={testRes.ok ? 'ok' : 'bad'}>
                            {testRes.ok
                              ? s.settings.connections.testOk(testRes.http_status, testRes.took_ms)
                              : s.settings.connections.testFail(testRes.http_status, testRes.took_ms, testRes.error)}
                          </Status>
                          {testRes.seen_by_agent.response && (
                            <code className="addr">{testRes.seen_by_agent.response}</code>
                          )}
                        </div>
                      )}

                      {showingDel && (
                        <QueryState
                          q={delQ}
                          isEmpty={(d) => d.items.length === 0}
                          empty={<p className="quiet small" style={{ margin: 0 }}>{s.settings.connections.noDeliveries}</p>}
                        >
                          {(d) => (
                            <ul className="list">
                              {d.items.map((del) => (
                                <li key={del.id}>
                                  <div className="row" style={{ justifyContent: 'space-between' }}>
                                    <span className="small">
                                      <strong>{del.event}</strong> ·{' '}
                                      <span className="nums">
                                        {del.response_status ? `HTTP ${del.response_status}` : '—'} · {del.attempts} tries
                                      </span>
                                    </span>
                                    <Status tone={del.status === 'delivered' ? 'ok' : del.status === 'pending' ? 'wait' : 'bad'}>
                                      {s.settings.connections.deliveryStatuses[del.status] ?? del.status}
                                    </Status>
                                  </div>
                                  {del.response_body && <code className="addr">{del.response_body}</code>}
                                  <div className="row" style={{ justifyContent: 'space-between' }}>
                                    <span className="small quiet"><When at={del.created_at} /></span>
                                    {isAdmin && ep.enabled && del.status === 'failed' && (
                                      <Button type="button" busy={resendDel.isPending} onClick={() => resendDel.mutate(del.id)}>
                                        {s.settings.connections.resend}
                                      </Button>
                                    )}
                                  </div>
                                </li>
                              ))}
                            </ul>
                          )}
                        </QueryState>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </QueryState>
        </section>
      )}

      <Dialog
        open={srcOpen}
        onClose={() => { setSrcOpen(false); setEditingSrc(null); }}
        title={editingSrc ? s.settings.connections.sourceForm.editTitle : s.settings.connections.sourceForm.title}
      >
        <form className="stack" onSubmit={submitSrc}>
          {!editingSrc && (
            <SelectField
              label={s.settings.connections.sourceForm.kind}
              value={srcForm.kind}
              onChange={(e) =>
                setSrcForm({
                  ...srcForm,
                  kind: e.target.value as typeof srcForm.kind,
                  app_secret: '',
                  page_access_token: '',
                })
              }
            >
              {SOURCE_KINDS.map((k) => (
                <option key={k} value={k}>{s.settings.connections.sourceKinds[k] ?? k}</option>
              ))}
            </SelectField>
          )}
          <Field
            label={s.settings.connections.sourceForm.label}
            value={srcForm.label}
            onChange={(e) => setSrcForm({ ...srcForm, label: e.target.value })}
            required
          />
          <SelectField
            label={s.settings.connections.sourceForm.campaign}
            value={srcForm.campaign_id}
            onChange={(e) => setSrcForm({ ...srcForm, campaign_id: e.target.value })}
          >
            <option value="">{s.settings.connections.sourceForm.noCampaign}</option>
            {camps.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </SelectField>
          {!editingSrc && srcForm.kind === 'meta_lead_ads' && (
            <>
              <Field
                label={s.settings.connections.sourceForm.appSecret}
                type="password"
                autoComplete="new-password"
                value={srcForm.app_secret}
                onChange={(e) => setSrcForm({ ...srcForm, app_secret: e.target.value })}
                required
              />
              <Field
                label={s.settings.connections.sourceForm.pageToken}
                type="password"
                autoComplete="new-password"
                value={srcForm.page_access_token}
                onChange={(e) => setSrcForm({ ...srcForm, page_access_token: e.target.value })}
                required
              />
            </>
          )}
          {!editingSrc && srcForm.kind === 'google_ads' && (
            <Field
              label={s.settings.connections.sourceForm.googleKey}
              type="password"
              autoComplete="new-password"
              value={srcForm.app_secret}
              onChange={(e) => setSrcForm({ ...srcForm, app_secret: e.target.value })}
              required
            />
          )}
          {srcErr && <p role="alert" className="notice" style={{ margin: 0 }}>{srcErr}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={saveSrc.isPending}>
              {editingSrc ? s.settings.connections.sourceForm.save : s.settings.connections.sourceForm.submit}
            </Button>
            <Button type="button" onClick={() => { setSrcOpen(false); setEditingSrc(null); }}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={whOpen}
        onClose={() => { setWhOpen(false); setEditingWh(null); }}
        title={editingWh ? s.settings.connections.webhookForm.editTitle : s.settings.connections.webhookForm.title}
      >
        <form className="stack" onSubmit={submitWh}>
          <Field
            label={s.settings.connections.webhookForm.url}
            type="url"
            placeholder="https://crm.example.com/webhook"
            value={whForm.url}
            onChange={(e) => setWhForm({ ...whForm, url: e.target.value })}
            required
          />
          <fieldset>
            <legend>{s.settings.connections.webhookForm.events}</legend>
            <div className="grid">
              {WEBHOOK_EVENTS.map((ev) => (
                <Check
                  key={ev}
                  type="checkbox"
                  label={s.settings.connections.webhookEvents[ev] ?? ev}
                  checked={whForm.events.includes(ev)}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...whForm.events, ev]
                      : whForm.events.filter((x) => x !== ev);
                    setWhForm({ ...whForm, events: next });
                  }}
                />
              ))}
            </div>
          </fieldset>
          <Check
            type="checkbox"
            label={s.settings.connections.webhookForm.enabled}
            checked={whForm.enabled}
            onChange={(e) => setWhForm({ ...whForm, enabled: e.target.checked })}
          />
          {whErr && <p role="alert" className="notice" style={{ margin: 0 }}>{whErr}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={saveWh.isPending}>
              {editingWh ? s.settings.connections.webhookForm.save : s.settings.connections.webhookForm.submit}
            </Button>
            <Button type="button" onClick={() => { setWhOpen(false); setEditingWh(null); }}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
