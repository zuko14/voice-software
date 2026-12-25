import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';
import { AgentList, CallPage, CallRow, CampaignPage } from '@contracts/api.ts';
import type { Lang } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../api.ts';
import { getAccessToken, getTenantId } from '../auth.ts';
import { callsText, formatDuration, formatKeyLabel } from '../i18n/calls-en.ts';
import { t } from '../i18n/en.ts';
import { Button, Field, QueryState, SelectField, Status } from '../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { Phone, When } from '../ui/format.tsx';
import { LangText } from '../ui/LangText.tsx';
import { Table } from '../ui/Table.tsx';

export type CallsSearch = {
  q?: string;
  status?: string;
  outcome?: string;
  agent_id?: string;
  campaign_id?: string;
  lead_id?: string;
  from?: string;
  to?: string;
};

type Row = z.infer<typeof CallRow>;

const STATUS_OPTS = ['completed', 'in_progress', 'failed', 'busy', 'no_answer', 'canceled'] as const;
const OUTCOME_OPTS = ['booked_visit', 'booked', 'callback', 'interested', 'not_interested', 'dnc', 'wrong_number', 'voicemail'] as const;

function statusTone(status: string): 'ok' | 'wait' | 'person' | 'bad' {
  if (status === 'completed') return 'ok';
  if (status === 'transferring') return 'person';
  if (status === 'failed' || status === 'busy' || status === 'no_answer' || status === 'canceled') return 'bad';
  return 'wait';
}

function toIsoStart(day: string | undefined): string | undefined {
  if (!day) return undefined;
  const d = new Date(`${day}T00:00:00`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function toIsoEnd(day: string | undefined): string | undefined {
  if (!day) return undefined;
  const d = new Date(`${day}T23:59:59.999`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function buildApiQuery(s: CallsSearch, cursor?: string): string {
  const fromIso = toIsoStart(s.from);
  const toIso = toIsoEnd(s.to);
  return new URLSearchParams({
    limit: '50',
    ...(s.q?.trim() && { q: s.q.trim() }),
    ...(s.status && { status: s.status }),
    ...(s.outcome && { outcome: s.outcome }),
    ...(s.agent_id && { agent_id: s.agent_id }),
    ...(s.campaign_id && { campaign_id: s.campaign_id }),
    ...(s.lead_id && { lead_id: s.lead_id }),
    ...(fromIso && { from: fromIso }),
    ...(toIso && { to: toIso }),
    ...(cursor && { cursor }),
  }).toString();
}

export function CallsPage() {
  const nav = useNavigate();
  const rawSearch = useSearch({ strict: false }) as CallsSearch;
  const s: CallsSearch = {
    ...(rawSearch.q && { q: rawSearch.q }),
    ...(rawSearch.status && { status: rawSearch.status }),
    ...(rawSearch.outcome && { outcome: rawSearch.outcome }),
    ...(rawSearch.agent_id && { agent_id: rawSearch.agent_id }),
    ...(rawSearch.campaign_id && { campaign_id: rawSearch.campaign_id }),
    ...(rawSearch.lead_id && { lead_id: rawSearch.lead_id }),
    ...(rawSearch.from && { from: rawSearch.from }),
    ...(rawSearch.to && { to: rawSearch.to }),
  };

  const role = useRole();
  const isViewer = role === 'viewer';
  const canExport = role === 'admin' || role === 'supervisor';
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary().data;
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits?.limits.features ?? mem?.features ?? [];
  const hasCampaigns = features.includes('campaigns');

  const [dlError, setDlError] = useState('');

  const updateFilter = (patch: Partial<CallsSearch>) => {
    const next: CallsSearch = { ...s, ...patch };
    const clean: CallsSearch = {};
    for (const [k, v] of Object.entries(next)) {
      if (v && v.trim() !== '') {
        clean[k as keyof CallsSearch] = v;
      }
    }
    void nav({ to: '/app/calls', search: clean as never, replace: true });
  };

  const agentsQ = useQuery({
    queryKey: ['agents'],
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
    staleTime: 60_000,
  });

  const campaignsQ = useQuery({
    queryKey: ['campaigns', 'filter'],
    enabled: hasCampaigns,
    queryFn: () => call('GET', '/api/v1/campaigns?limit=100', CampaignPage),
    staleTime: 60_000,
  });

  const callsQ = useInfiniteQuery({
    queryKey: ['calls', s],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      call('GET', `/api/v1/calls?${buildApiQuery(s, pageParam || undefined)}`, CallPage),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  async function exportCsv() {
    setDlError('');
    try {
      const token = await getAccessToken();
      const tenant = getTenantId();
      const res = await fetch(`/api/v1/calls/export?${buildApiQuery(s)}`, {
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(tenant && { 'x-tenant-id': tenant }),
        },
      });
      if (!res.ok) throw new UiError('internal_error', t.errors.generic);
      const a = document.createElement('a');
      const url = URL.createObjectURL(await res.blob());
      a.href = url;
      a.download = 'calls.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setDlError(e instanceof UiError ? e.message : t.errors.network);
    }
  }

  const allRows: Row[] = callsQ.data?.pages.flatMap((p) => p.items) ?? [];
  const hasAnyFilter = Object.values(s).some(Boolean);
  const outcomes = [...new Set([...OUTCOME_OPTS, ...(s.outcome ? [s.outcome] : []), ...allRows.map((r) => r.outcome).filter((x): x is string => Boolean(x))])];

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h1>{callsText.list.title}</h1>
          {callsQ.isSuccess && (
            <p className="quiet" style={{ margin: 0 }}>
              {callsText.list.summary(allRows.length, Boolean(callsQ.hasNextPage))}
            </p>
          )}
        </div>
        <div className="row">
          {hasAnyFilter && (
            <Button type="button" onClick={() => void nav({ to: '/app/calls', search: {} as never, replace: true })}>
              {callsText.list.clear}
            </Button>
          )}
          {canExport && (
            <Button type="button" onClick={() => void exportCsv()}>
              {callsText.list.exportCsv}
            </Button>
          )}
        </div>
      </div>

      {dlError && <p role="alert" className="notice" style={{ margin: 0 }}>{dlError}</p>}

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label="Filter calls">
        <div className="grid">
          <Field
            label={callsText.list.filters.search}
            placeholder={callsText.list.filters.searchPlaceholder}
            value={s.q ?? ''}
            onChange={(e) => updateFilter({ q: e.target.value })}
          />
          <SelectField
            label={callsText.list.filters.status}
            value={s.status ?? ''}
            onChange={(e) => updateFilter({ status: e.target.value })}
          >
            <option value="">{callsText.list.filters.all}</option>
            {STATUS_OPTS.map((st) => (
              <option key={st} value={st}>
                {callsText.list.statuses[st] ?? formatKeyLabel(st)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={callsText.list.filters.outcome}
            value={s.outcome ?? ''}
            onChange={(e) => updateFilter({ outcome: e.target.value })}
          >
            <option value="">{callsText.list.filters.all}</option>
            {outcomes.map((o) => (
              <option key={o} value={o}>
                {callsText.list.outcomes[o] ?? formatKeyLabel(o)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={callsText.list.filters.agent}
            value={s.agent_id ?? ''}
            onChange={(e) => updateFilter({ agent_id: e.target.value })}
          >
            <option value="">{callsText.list.filters.all}</option>
            {(agentsQ.data?.items ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </SelectField>
          {hasCampaigns && (
            <SelectField
              label={callsText.list.filters.campaign}
              value={s.campaign_id ?? ''}
              onChange={(e) => updateFilter({ campaign_id: e.target.value })}
            >
              <option value="">{callsText.list.filters.all}</option>
              {(campaignsQ.data?.items ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectField>
          )}
          <Field
            label={callsText.list.filters.from}
            type="date"
            value={s.from ?? ''}
            onChange={(e) => updateFilter({ from: e.target.value })}
          />
          <Field
            label={callsText.list.filters.to}
            type="date"
            value={s.to ?? ''}
            onChange={(e) => updateFilter({ to: e.target.value })}
          />
        </div>
      </section>

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={callsQ}
          isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
          empty={<p className="quiet" style={{ margin: 0 }}>{callsText.list.empty}</p>}
        >
          {() => (
            <>
              <Table
                caption={callsText.list.caption}
                rowKey={(r) => r.id}
                rows={allRows}
                columns={[
                  {
                    key: 'when',
                    header: callsText.list.cols.when,
                    cell: (r) => <When at={r.created_at} />,
                  },
                  {
                    key: 'who',
                    header: callsText.list.cols.who,
                    cell: (r) => (
                      <div className="stack" style={{ gap: 2 }}>
                        <Link to="/app/calls/$id" params={{ id: r.id }} style={{ fontWeight: 600 }}>
                          {r.lead_name?.trim() || r.customer_phone}
                        </Link>
                        <span className="small quiet">
                          <Phone e164={r.customer_phone} masked={isViewer} /> ·{' '}
                          {callsText.list.directions[r.direction] ?? r.direction}
                        </span>
                      </div>
                    ),
                  },
                  {
                    key: 'agent',
                    header: callsText.list.cols.agent,
                    cell: (r) => (
                      <div className="stack" style={{ gap: 2 }}>
                        <span>{r.agent_name || '—'}</span>
                        <span className="small quiet">
                          {r.campaign_name ? `${r.campaign_name} · ` : ''}
                          {formatKeyLabel(r.mission)}
                        </span>
                      </div>
                    ),
                  },
                  {
                    key: 'status',
                    header: callsText.list.cols.status,
                    cell: (r) => (
                      <div className="stack" style={{ gap: 2 }}>
                        <Status tone={statusTone(r.status)}>
                          {callsText.list.statuses[r.status] ?? formatKeyLabel(r.status)}
                        </Status>
                        {r.outcome && (
                          <span className="small quiet">
                            {callsText.list.outcomes[r.outcome] ?? formatKeyLabel(r.outcome)}
                          </span>
                        )}
                      </div>
                    ),
                  },
                  {
                    key: 'duration',
                    header: callsText.list.cols.duration,
                    numeric: true,
                    cell: (r) => formatDuration(r.duration_sec),
                  },
                  {
                    key: 'quality',
                    header: callsText.list.cols.quality,
                    numeric: true,
                    cell: (r) => (r.quality !== null ? `${Math.round(r.quality)} / 100` : '—'),
                  },
                  {
                    key: 'summary',
                    header: callsText.list.cols.summary,
                    cell: (r) =>
                      r.summary ? (
                        <LangText lang={(r.language ?? 'en-IN') as Lang}>{r.summary}</LangText>
                      ) : (
                        <span className="quiet">—</span>
                      ),
                  },
                ]}
              />
              {callsQ.hasNextPage && (
                <div>
                  <Button busy={callsQ.isFetchingNextPage} onClick={() => void callsQ.fetchNextPage()}>
                    {t.common.loadMore}
                  </Button>
                </div>
              )}
            </>
          )}
        </QueryState>
      </section>
    </div>
  );
}
