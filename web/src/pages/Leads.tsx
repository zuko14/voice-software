import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { BatchPage, BatchRow, LeadPage, LeadRow } from '@contracts/api.ts';
import { UiError, call } from '../api.ts';
import { getAccessToken, getTenantId } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { l } from '../i18n/leads-en.ts';
import { Button, Field, QueryState, SelectField, Status } from '../ui/controls.tsx';
import { useRole } from '../ui/CreditsBar.tsx';
import { Phone, When } from '../ui/format.tsx';
import { Table } from '../ui/Table.tsx';
import { AddLeads } from './leads/AddLeads.tsx';

type Batch = z.infer<typeof BatchRow>;
type Lead = z.infer<typeof LeadRow>;

const STAGES = ['new', 'contacted', 'interested', 'booked', 'converted', 'lost', 'invalid'] as const;

function batchState(b: Batch): { tone: 'ok' | 'wait' | 'person' | 'bad'; text: string } {
  if (b.status === 'uploaded') return { tone: 'wait', text: l.batches.states.uploaded };
  if (b.status === 'processing') return { tone: 'wait', text: l.batches.states.processing };
  if (b.status === 'needs_review') return { tone: 'person', text: l.batches.states.needs_review };
  if (b.status === 'failed') return { tone: 'bad', text: l.batches.states.failed };
  return { tone: 'ok', text: l.batches.states.ready };
}

export function LeadsPage() {
  const qc = useQueryClient();
  const role = useRole();
  const canAdd = role === 'admin' || role === 'supervisor';

  const [adding, setAdding] = useState(false);
  const [qText, setQText] = useState('');
  const [stage, setStage] = useState('');
  const [dlError, setDlError] = useState('');

  const batches = useQuery({
    queryKey: ['lead-batches'],
    queryFn: () => call('GET', '/api/v1/lead-batches?limit=20', BatchPage),
    refetchInterval: (q) => (q.state.data?.items.some((b) => b.status === 'uploaded' || b.status === 'processing') ? 5000 : false),
  });

  // When a batch finishes or gains accepted rows, refresh the leads table too.
  const sig = batches.data?.items.map((b) => `${b.id}:${b.status}:${b.counts.accepted ?? 0}`).join();
  const prevSig = useRef(sig);
  useEffect(() => {
    if (prevSig.current !== undefined && prevSig.current !== sig) {
      void qc.invalidateQueries({ queryKey: ['leads'] });
    }
    prevSig.current = sig;
  }, [sig, qc]);

  const leads = useInfiniteQuery({
    queryKey: ['leads', qText.trim(), stage],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({
        limit: '50',
        ...(qText.trim() && { q: qText.trim() }),
        ...(stage && { stage }),
        ...(pageParam && { cursor: pageParam }),
      }).toString();
      return call('GET', `/api/v1/leads?${qs}`, LeadPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  async function downloadRejected(batchId: string) {
    setDlError('');
    try {
      const tenant = getTenantId();
      const token = await getAccessToken();
      const res = await fetch(`/api/v1/lead-batches/${batchId}/rejected`, {
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(tenant && { 'x-tenant-id': tenant }),
        },
      });
      if (!res.ok) throw new UiError('internal_error', t.errors.generic);
      const a = document.createElement('a');
      const url = URL.createObjectURL(await res.blob());
      a.href = url;
      a.download = `rejected-${batchId}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setDlError(e instanceof UiError ? e.message : t.errors.network);
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{l.title}</h1>
        {canAdd && !adding && (
          <Button type="button" kind="primary" onClick={() => setAdding(true)}>{l.add}</Button>
        )}
      </div>

      {adding && <AddLeads onDone={() => setAdding(false)} />}

      <section className="pane stack" style={{ padding: 16 }} aria-label={l.batches.title}>
        <h2>{l.batches.title}</h2>
        {dlError && <p role="alert" className="notice" style={{ margin: 0 }}>{dlError}</p>}
        <QueryState q={batches} isEmpty={(d) => d.items.length === 0} empty={<p className="quiet" style={{ margin: 0 }}>{l.batches.empty}</p>}>
          {(d) => (
            <ul className="list">
              {d.items.map((b) => {
                const st = batchState(b);
                const hasCounts = Object.keys(b.counts).length > 0 && (b.counts.found ?? 0) > 0;
                const reviewCount = b.counts.review ?? 0;
                const invalidCount = b.counts.invalid ?? 0;
                return (
                  <li key={b.id}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span>
                        <strong>{b.label || (l.batches.sources[b.source as keyof typeof l.batches.sources] ?? b.source)}</strong>{' '}
                        <span className="small quiet">{l.batches.sources[b.source as keyof typeof l.batches.sources] ?? b.source}</span>
                      </span>
                      <Status tone={st.tone}>{st.text}</Status>
                    </div>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="small quiet nums">
                        {hasCounts ? l.batches.counts(b.counts) : <When at={b.created_at} />}
                      </span>
                      <span className="row">
                        {canAdd && reviewCount > 0 && (
                          <Link className="btn btn-primary" to="/app/leads/review/$batch" params={{ batch: b.id }}>
                            {l.batches.check(reviewCount)}
                          </Link>
                        )}
                        {canAdd && invalidCount > 0 && b.source !== 'photo' && (
                          <Button type="button" onClick={() => void downloadRejected(b.id)}>
                            {l.batches.downloadRejected}
                          </Button>
                        )}
                      </span>
                    </div>
                    {b.error && (
                      <p className="small" style={{ margin: 0 }}>
                        {b.error === 'no credits' ? (
                          <>{l.batches.noCredits} <Link to="/app/credits">{l.batches.requestCredits}</Link></>
                        ) : b.error}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </QueryState>
      </section>

      <section className="pane stack" style={{ padding: 16 }} aria-label={l.list.title}>
        <h2>{l.list.title}</h2>
        <div className="grid">
          <Field label={l.list.search} value={qText} onChange={(e) => setQText(e.target.value)} />
          <SelectField label={l.list.stage} value={stage} onChange={(e) => setStage(e.target.value)}>
            <option value="">{l.list.allStages}</option>
            {STAGES.map((s) => (
              <option key={s} value={s}>{l.list.stages[s]}</option>
            ))}
          </SelectField>
        </div>

        <QueryState
          q={leads}
          isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
          empty={<p className="quiet" style={{ margin: 0 }}>{l.list.empty}</p>}
        >
          {(d) => {
            const rows: Lead[] = d.pages.flatMap((p) => p.items);
            return (
              <>
                <Table
                  caption={l.list.caption}
                  rowKey={(r) => r.id}
                  rows={rows}
                  columns={[
                    {
                      key: 'name',
                      header: l.list.cols.name,
                      cell: (r) => (
                        <Link to="/app/leads/$id" params={{ id: r.id }}>
                          {r.name || l.list.unnamed}
                        </Link>
                      ),
                    },
                    {
                      key: 'phone',
                      header: l.list.cols.phone,
                      cell: (r) => <Phone e164={r.phone_e164} />,
                      numeric: true,
                    },
                    {
                      key: 'stage',
                      header: l.list.cols.stage,
                      cell: (r) => l.list.stages[r.stage as keyof typeof l.list.stages] ?? r.stage,
                    },
                    {
                      key: 'consent',
                      header: l.list.cols.consent,
                      cell: (r) => l.consentLabels[r.consent_basis] ?? r.consent_basis,
                    },
                    {
                      key: 'dnd',
                      header: l.list.cols.dnd,
                      cell: (r) => l.dndLabels[r.dnd_status] ?? r.dnd_status,
                    },
                    {
                      key: 'added',
                      header: l.list.cols.added,
                      cell: (r) => <When at={r.created_at} />,
                    },
                  ]}
                />
                {leads.hasNextPage && (
                  <div>
                    <Button type="button" busy={leads.isFetchingNextPage} onClick={() => void leads.fetchNextPage()}>
                      {l.list.loadMore}
                    </Button>
                  </div>
                )}
              </>
            );
          }}
        </QueryState>
      </section>
    </div>
  );
}
