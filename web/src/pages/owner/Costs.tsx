import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';
import {
  BillList,
  BillRow,
  BillSave,
  CostEvent,
  FxSave,
  InfraList,
  InfraSave,
  LeakList,
  Pnl,
  RateList,
  RateSave,
} from '@contracts/billing.ts';
import { Created, Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { Button, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { formatDay, formatMoney } from '../../ui/format.tsx';
import { ErrorLine, useIsOwner } from './common.tsx';
import {
  CostAmount,
  CostTable,
  PROVIDER_LABELS,
  PURPOSE_LABELS,
  SERVICE_LABELS,
  downloadOwnerCsv,
  formatCount,
  formatPct,
  formatRupees2,
  formatUsd,
  istDay,
  istLastMonthRange,
  istMonthRange,
  purposesForService,
} from './CostTable.tsx';

export type CostsSearch = { from?: string; to?: string };

const PROVIDERS: Array<z.infer<typeof CostEvent>['provider']> = [
  'plivo',
  'sarvam',
  'deepgram',
  'openrouter',
  'meta',
];
const SERVICES: Array<z.infer<typeof CostEvent>['service']> = [
  'telephony',
  'number',
  'stt',
  'tts',
  'llm',
  'embedding',
  'message',
];
const UNITS: Array<z.infer<typeof RateSave>['unit']> = [
  'minute',
  'second',
  '1k_chars',
  'month',
  'message',
  '1m_tokens_in',
  '1m_tokens_cached',
  '1m_tokens_out',
];

function periodLabel(from: string, to: string): string {
  const today = istDay();
  const monthStart = `${today.slice(0, 7)}-01`;
  if (from === monthStart && to === today) {
    return `${new Date(`${from}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })} so far`;
  }
  const y = Number(from.slice(0, 4));
  const m = Number(from.slice(5, 7));
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (from === `${from.slice(0, 7)}-01` && to === `${from.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`) {
    return new Date(`${from}T00:00:00Z`).toLocaleDateString('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  return `${formatDay(from)} to ${formatDay(to)}`;
}

function providerLabel(p: z.infer<typeof Pnl>['providers'][number]): string {
  const prov = PROVIDER_LABELS[p.provider] ?? p.provider;
  const svc = SERVICE_LABELS[p.service] ?? p.service;
  return p.item && p.item !== p.service ? `${prov} ${svc} · ${p.item}` : `${prov} ${svc}`;
}

function providerQuantity(p: z.infer<typeof Pnl>['providers'][number]): string {
  if (p.tokens_in > 0 || p.tokens_cached > 0 || p.tokens_out > 0) {
    return `${formatCount(p.tokens_in)} in / ${formatCount(p.tokens_cached)} cached / ${formatCount(p.tokens_out)} out`;
  }
  return `${formatCount(p.quantity)} ${p.unit}`;
}

function billVerdict(b: z.infer<typeof BillRow>): string {
  if (b.difference_paise === null) return 'Waiting for check.';
  if (b.status === 'matched') {
    if (b.difference_paise === 0) return 'Matches exactly.';
    return `Matches, ${formatRupees2(Math.abs(b.difference_paise))} apart.`;
  }
  const dir = b.difference_paise >= 0 ? 'higher' : 'lower';
  return `Their bill is ${formatRupees2(Math.abs(b.difference_paise))} ${dir}.${b.note ? ` ${b.note}` : ''}`;
}

export function Costs() {
  const owner = useIsOwner();
  const qc = useQueryClient();
  const nav = useNavigate();
  const search = useSearch({ strict: false }) as CostsSearch;
  const def = istMonthRange();
  const from = search.from ?? def.from;
  const to = search.to ?? def.to;
  const validRange = from <= to;

  const setDates = (nextFrom: string, nextTo: string) => {
    void nav({ to: '/owner/costs', search: { from: nextFrom, to: nextTo } as never, replace: true });
  };

  const [csvErr, setCsvErr] = useState('');
  async function exportRangeCsv(fDay: string, tDay: string) {
    setCsvErr('');
    try {
      await downloadOwnerCsv(
        `/api/v1/owner/costs.csv?from=${fDay}&to=${tDay}`,
        `costs-${fDay}-to-${tDay}.csv`,
      );
    } catch (e) {
      setCsvErr(e instanceof Error ? e.message : 'Could not export CSV.');
    }
  }

  const pnlQ = useQuery({
    queryKey: ['owner', 'costs', from, to],
    enabled: owner && validRange,
    queryFn: () => call('GET', `/api/v1/owner/costs?from=${from}&to=${to}`, Pnl),
  });
  const leaksQ = useQuery({
    queryKey: ['owner', 'costs-leaks', from, to],
    enabled: owner && validRange,
    queryFn: () => call('GET', `/api/v1/owner/costs/leaks?from=${from}&to=${to}`, LeakList),
  });
  const billsQ = useQuery({
    queryKey: ['owner', 'bills'],
    enabled: owner,
    queryFn: () => call('GET', '/api/v1/owner/bills', BillList),
  });
  const ratesQ = useQuery({
    queryKey: ['owner', 'rates'],
    enabled: owner,
    queryFn: () => call('GET', '/api/v1/owner/rates', RateList),
  });
  const infraQ = useQuery({
    queryKey: ['owner', 'infra'],
    enabled: owner,
    queryFn: () => call('GET', '/api/v1/owner/infra', InfraList),
  });

  // Check a bill state
  const [billForm, setBillForm] = useState({
    provider: 'plivo' as z.infer<typeof CostEvent>['provider'],
    period_start: from,
    period_end: to,
    invoice_no: '',
    amount_rupees: '',
    gst_rupees: '0',
    note: '',
  });
  const [lastBill, setLastBill] = useState<z.infer<typeof BillRow> | null>(null);
  const billMut = useMutation({
    mutationFn: (b: z.infer<typeof BillSave>) =>
      call('POST', '/api/v1/owner/bills', BillRow, b),
    onSuccess: (row) => {
      setLastBill(row);
      setBillForm((prev) => ({ ...prev, invoice_no: '', amount_rupees: '', note: '' }));
      void qc.invalidateQueries({ queryKey: ['owner', 'bills'] });
    },
  });

  // FX rate state
  const [fxForm, setFxForm] = useState({
    day: istDay(),
    usd_inr: '',
    source: '',
  });
  const [fxSaved, setFxSaved] = useState(false);
  const fxMut = useMutation({
    mutationFn: (b: z.infer<typeof FxSave>) => call('POST', '/api/v1/owner/fx', Ok, b),
    onSuccess: () => {
      setFxSaved(true);
      setFxForm((prev) => ({ ...prev, usd_inr: '', source: '' }));
      void qc.invalidateQueries({ queryKey: ['owner', 'rates'] });
    },
  });

  // Hosting invoice state
  const [infraForm, setInfraForm] = useState({
    month: istDay().slice(0, 7),
    vendor: '',
    label: '',
    amount_rupees: '',
    invoice_ref: '',
  });
  const [infraSaved, setInfraSaved] = useState(false);
  const infraMut = useMutation({
    mutationFn: (b: z.infer<typeof InfraSave>) => call('POST', '/api/v1/owner/infra', Ok, b),
    onSuccess: () => {
      setInfraSaved(true);
      setInfraForm((prev) => ({ ...prev, vendor: '', label: '', amount_rupees: '', invoice_ref: '' }));
      void qc.invalidateQueries({ queryKey: ['owner', 'infra'] });
      void qc.invalidateQueries({ queryKey: ['owner', 'costs'] });
    },
  });

  // Provider price state
  const [rateForm, setRateForm] = useState({
    provider: 'plivo',
    service: 'telephony' as z.infer<typeof CostEvent>['service'],
    item: '',
    unit: 'minute' as z.infer<typeof RateSave>['unit'],
    currency: 'INR' as 'INR' | 'USD',
    price: '',
    effective_from: istDay(),
    source_note: '',
  });
  const [rateSaved, setRateSaved] = useState(false);
  const rateMut = useMutation({
    mutationFn: (b: z.infer<typeof RateSave>) => call('POST', '/api/v1/owner/rates', Created, b),
    onSuccess: () => {
      setRateSaved(true);
      setRateForm((prev) => ({ ...prev, item: '', price: '', source_note: '' }));
      void qc.invalidateQueries({ queryKey: ['owner', 'rates'] });
    },
  });

  if (!owner) {
    return (
      <div className="stack">
        <h1>Costs and profit</h1>
        <p className="quiet" style={{ margin: 0 }}>{t.errors.noAccess}</p>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h1>Costs and profit</h1>
        <Button type="button" onClick={() => void exportRangeCsv(from, to)}>
          Export CSV
        </Button>
      </div>

      <div className="pane row" style={{ alignItems: 'end', padding: 'var(--pad)' }}>
        <Field
          label="From"
          type="date"
          value={from}
          onChange={(e) => setDates(e.target.value, to)}
        />
        <Field
          label="To"
          type="date"
          value={to}
          onChange={(e) => setDates(from, e.target.value)}
        />
        <Button
          type="button"
          onClick={() => {
            const r = istMonthRange();
            setDates(r.from, r.to);
          }}
        >
          This month
        </Button>
        <Button
          type="button"
          onClick={() => {
            const r = istLastMonthRange();
            setDates(r.from, r.to);
          }}
        >
          Last month
        </Button>
      </div>

      {!validRange && (
        <p role="alert" className="notice" style={{ margin: 0 }}>
          Start date must be on or before end date.
        </p>
      )}
      {csvErr && (
        <p role="alert" className="notice" style={{ margin: 0 }}>
          {csvErr}
        </p>
      )}

      {validRange && (
        <QueryState q={pnlQ}>
          {(d) => {
            const totalCost = d.cost.total_paise;
            const loss = d.profit_paise < 0;
            return (
              <div className="stack">
                <section className="pane stack" style={{ padding: 'var(--pad)', gap: 8 }}>
                  <div className="row" style={{ gap: 10 }}>
                    <p style={{ margin: 0 }}>
                      <strong>{periodLabel(from, to)}:</strong>{' '}
                      <span className="nums">
                        {formatMoney(d.revenue.total_paise)} revenue,{' '}
                        {formatMoney(d.cost.total_paise)} real cost,{' '}
                        <strong>
                          {formatMoney(Math.abs(d.profit_paise))}{' '}
                          {loss ? 'net loss' : 'net profit'}
                        </strong>
                        , {d.margin_pct === null ? '–' : formatPct(d.margin_pct)} margin.
                      </span>
                    </p>
                    {loss && <Status tone="bad">Loss</Status>}
                  </div>
                  <p className="quiet small nums" style={{ margin: 0 }}>
                    {d.cost.estimated_paise > 0 && (
                      <>≈ {formatRupees2(d.cost.estimated_paise)} of the cost is still an estimate. </>
                    )}
                    {d.revenue.unpaid_paise > 0 && (
                      <>{formatMoney(d.revenue.unpaid_paise)} is not paid yet. </>
                    )}
                    {formatCount(d.minutes)} connected minutes
                    {d.cost_per_minute_paise !== null
                      ? `, ${formatRupees2(d.cost_per_minute_paise)} per minute.`
                      : '.'}
                  </p>
                  {d.cost.hosting_paise === 0 && (
                    <p className="quiet small" style={{ margin: 0 }}>
                      No hosting invoice entered for this period yet; hosting share is ₹0.00 until entered below.
                    </p>
                  )}
                </section>

                <section className="pane stack" aria-labelledby="providers-h" style={{ padding: 'var(--pad)' }}>
                  <h2 id="providers-h">Providers</h2>
                  <CostTable
                    caption="Costs by provider and service (open any row for purposes)"
                    rows={d.providers}
                    rowKey={(r) => `${r.provider}:${r.service}:${r.item}`}
                    empty="No provider charges in this period."
                    columns={[
                      {
                        key: 'provider',
                        header: 'Provider',
                        cell: (r, toggle, expanded) => (
                          <button
                            type="button"
                            className="linkish"
                            aria-expanded={Boolean(expanded)}
                            onClick={toggle}
                            style={{ padding: 0, minHeight: 24 }}
                          >
                            {providerLabel(r)}
                          </button>
                        ),
                      },
                      {
                        key: 'qty',
                        header: 'Quantity',
                        numeric: true,
                        cell: (r) => providerQuantity(r),
                      },
                      {
                        key: 'cost',
                        header: 'Real cost',
                        numeric: true,
                        cell: (r) => (
                          <CostAmount
                            paise={r.cost_paise}
                            usdMicros={r.usd_micros}
                            estimated={r.estimated_pct > 0}
                            estimateText={`${Math.round(r.estimated_pct)}% estimate`}
                          />
                        ),
                      },
                      {
                        key: 'share',
                        header: 'Share',
                        numeric: true,
                        cell: (r) =>
                          totalCost > 0 ? `${Math.round((r.cost_paise / totalCost) * 100)}%` : '—',
                      },
                    ]}
                    renderExpanded={(r) => {
                      const allowed = purposesForService(r.service);
                      const matching = d.purposes.filter((p) => allowed.has(p.purpose));
                      const rowsToShow = matching.length > 0 ? matching : d.purposes;
                      return (
                        <div className="group stack" style={{ gap: 8 }}>
                          <strong className="small">Purposes</strong>
                          {rowsToShow.length === 0 ? (
                            <p className="quiet small" style={{ margin: 0 }}>No purpose detail.</p>
                          ) : (
                            <ul className="list">
                              {rowsToShow.map((p) => (
                                <li key={p.purpose} className="row" style={{ justifyContent: 'space-between' }}>
                                  <span>
                                    {PURPOSE_LABELS[p.purpose] ?? p.purpose}{' '}
                                    <span className="quiet small nums">({formatCount(p.events)})</span>
                                  </span>
                                  <span className="nums">{formatRupees2(p.cost_paise)}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    }}
                  />
                  {d.cost.hosting_paise > 0 && (
                    <div className="row small" style={{ justifyContent: 'space-between' }}>
                      <span className="quiet">Hosting (Render, Supabase & infra)</span>
                      <span className="nums">{formatRupees2(d.cost.hosting_paise)}</span>
                    </div>
                  )}
                </section>

                <section className="pane stack" aria-labelledby="clients-h" style={{ padding: 'var(--pad)' }}>
                  <h2 id="clients-h">Clients</h2>
                  <CostTable
                    caption="Clients sorted by lowest margin"
                    rows={d.clients}
                    rowKey={(r) => r.tenant_id ?? 'our-own-tests'}
                    empty="No client activity in this period."
                    columns={[
                      {
                        key: 'client',
                        header: 'Client',
                        cell: (r) =>
                          r.tenant_id ? (
                            <Link to="/owner/clients/$id" params={{ id: r.tenant_id }}>
                              {r.name}
                            </Link>
                          ) : (
                            r.name
                          ),
                      },
                      {
                        key: 'min',
                        header: 'Minutes',
                        numeric: true,
                        cell: (r) => formatCount(r.minutes),
                      },
                      {
                        key: 'rev',
                        header: 'Revenue',
                        numeric: true,
                        cell: (r) => formatRupees2(r.revenue_paise),
                      },
                      {
                        key: 'cost',
                        header: 'Real cost',
                        numeric: true,
                        cell: (r) => formatRupees2(r.cost_paise),
                      },
                      {
                        key: 'profit',
                        header: 'Profit',
                        numeric: true,
                        cell: (r) => (
                          <span className="row" style={{ gap: 8 }}>
                            <span className="nums">{formatRupees2(r.profit_paise)}</span>
                            {r.profit_paise < 0 && <Status tone="bad">Loss</Status>}
                          </span>
                        ),
                      },
                      {
                        key: 'margin',
                        header: 'Margin',
                        numeric: true,
                        cell: (r) => (
                          <span className="stack" style={{ gap: 2 }}>
                            <span>{r.margin_pct === null ? '–' : formatPct(r.margin_pct)}</span>
                            {r.target_margin_pct !== null &&
                              r.margin_pct !== null &&
                              r.margin_pct < r.target_margin_pct && (
                                <span className="small quiet">
                                  Below {r.target_margin_pct}% target
                                </span>
                              )}
                          </span>
                        ),
                      },
                    ]}
                  />
                </section>
              </div>
            );
          }}
        </QueryState>
      )}

      <section className="pane stack" aria-labelledby="bill-h" style={{ padding: 'var(--pad)' }}>
        <h2 id="bill-h">Check a bill</h2>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            billMut.mutate({
              provider: billForm.provider,
              period_start: billForm.period_start,
              period_end: billForm.period_end,
              invoice_no: billForm.invoice_no.trim(),
              amount_paise: Math.round(Number(billForm.amount_rupees) * 100),
              gst_paise: Math.round(Number(billForm.gst_rupees || '0') * 100),
              note: billForm.note.trim(),
            });
          }}
        >
          <div className="grid">
            <SelectField
              label="Provider"
              value={billForm.provider}
              onChange={(e) =>
                setBillForm((p) => ({
                  ...p,
                  provider: e.target.value as z.infer<typeof CostEvent>['provider'],
                }))
              }
            >
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p] ?? p}
                </option>
              ))}
            </SelectField>
            <Field
              label="Bill from"
              type="date"
              value={billForm.period_start}
              onChange={(e) => setBillForm((p) => ({ ...p, period_start: e.target.value }))}
            />
            <Field
              label="Bill to"
              type="date"
              value={billForm.period_end}
              onChange={(e) => setBillForm((p) => ({ ...p, period_end: e.target.value }))}
            />
            <Field
              label="Invoice number"
              value={billForm.invoice_no}
              onChange={(e) => setBillForm((p) => ({ ...p, invoice_no: e.target.value }))}
              required
            />
            <Field
              label="Amount before GST (₹)"
              type="number"
              step="0.01"
              min="0"
              value={billForm.amount_rupees}
              onChange={(e) => setBillForm((p) => ({ ...p, amount_rupees: e.target.value }))}
              required
            />
            <Field
              label="GST (₹)"
              type="number"
              step="0.01"
              min="0"
              value={billForm.gst_rupees}
              onChange={(e) => setBillForm((p) => ({ ...p, gst_rupees: e.target.value }))}
            />
            <Field
              label="Note"
              value={billForm.note}
              onChange={(e) => setBillForm((p) => ({ ...p, note: e.target.value }))}
            />
          </div>
          <ErrorLine error={billMut.error} />
          <div>
            <Button type="submit" kind="primary" busy={billMut.isPending}>
              Check bill
            </Button>
          </div>
        </form>

        {lastBill && (
          <div role="status" className="group row" style={{ justifyContent: 'space-between' }}>
            <div className="row">
              <Status
                tone={
                  lastBill.status === 'matched'
                    ? 'ok'
                    : lastBill.status === 'mismatch'
                      ? 'bad'
                      : 'wait'
                }
              >
                {lastBill.status === 'matched'
                  ? 'Matched'
                  : lastBill.status === 'mismatch'
                    ? 'Mismatch'
                    : 'Open'}
              </Status>
              <span>{billVerdict(lastBill)}</span>
            </div>
            <Button
              type="button"
              onClick={() =>
                void exportRangeCsv(lastBill.period_start, lastBill.period_end)
              }
            >
              Download our rows (CSV)
            </Button>
          </div>
        )}

        <QueryState q={billsQ}>
          {(b) => (
            <CostTable
              caption="Checked provider bills"
              rows={b.items}
              rowKey={(r) => r.id}
              empty="No provider bills entered yet."
              columns={[
                {
                  key: 'prov',
                  header: 'Provider',
                  cell: (r) => `${PROVIDER_LABELS[r.provider] ?? r.provider} · ${r.invoice_no}`,
                },
                {
                  key: 'period',
                  header: 'Dates',
                  cell: (r) => `${r.period_start} to ${r.period_end}`,
                },
                {
                  key: 'their',
                  header: 'Their bill',
                  numeric: true,
                  cell: (r) => formatRupees2(r.amount_paise),
                },
                {
                  key: 'our',
                  header: 'Our rows',
                  numeric: true,
                  cell: (r) => (r.our_paise !== null ? formatRupees2(r.our_paise) : '—'),
                },
                {
                  key: 'status',
                  header: 'Check',
                  cell: (r) => (
                    <Status
                      tone={
                        r.status === 'matched' ? 'ok' : r.status === 'mismatch' ? 'bad' : 'wait'
                      }
                    >
                      {r.status === 'matched'
                        ? 'Matched'
                        : r.status === 'mismatch'
                          ? 'Mismatch'
                          : 'Open'}
                    </Status>
                  ),
                },
                {
                  key: 'csv',
                  header: '',
                  cell: (r) => (
                    <Button
                      type="button"
                      onClick={() => void exportRangeCsv(r.period_start, r.period_end)}
                    >
                      Our rows
                    </Button>
                  ),
                },
              ]}
            />
          )}
        </QueryState>
      </section>

      {validRange && (
        <section className="pane stack" aria-labelledby="leaks-h" style={{ padding: 'var(--pad)' }}>
          <h2 id="leaks-h">Leaks</h2>
          <QueryState q={leaksQ}>
            {(l) =>
              l.items.length === 0 ? (
                <p className="quiet" style={{ margin: 0 }}>
                  No leaks found in this period.
                </p>
              ) : (
                <ul className="list">
                  {l.items.map((leak, idx) => (
                    <li key={`${leak.key}:${idx}`}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <Status tone={leak.severity === 'act' ? 'bad' : 'wait'}>
                          {leak.severity === 'act' ? 'Act' : 'Watch'}
                        </Status>
                        {leak.lost_paise !== null && (
                          <span className="nums small">
                            Lost {formatRupees2(leak.lost_paise)}
                          </span>
                        )}
                      </div>
                      <p style={{ margin: 0 }}>{leak.text}</p>
                      {leak.calls.length > 0 && (
                        <div className="row">
                          {leak.calls.map((cid) => (
                            <Link
                              key={cid}
                              to="/app/calls/$id"
                              params={{ id: cid }}
                              className="btn"
                            >
                              Call {cid.slice(0, 4)}…{cid.slice(-4)}
                            </Link>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )
            }
          </QueryState>
        </section>
      )}

      <section className="pane stack" aria-labelledby="prices-h" style={{ padding: 'var(--pad)' }}>
        <h2 id="prices-h">Prices we pay</h2>

        <div className="grid">
          <form
            className="group stack"
            onSubmit={(e) => {
              e.preventDefault();
              setFxSaved(false);
              fxMut.mutate({
                day: fxForm.day,
                usd_inr: Number(fxForm.usd_inr),
                source: fxForm.source.trim(),
              });
            }}
          >
            <strong>Dollar rate</strong>
            <Field
              label="Rate date"
              type="date"
              value={fxForm.day}
              onChange={(e) => setFxForm((p) => ({ ...p, day: e.target.value }))}
              required
            />
            <Field
              label="Dollar rate (₹ per $1)"
              type="number"
              step="0.01"
              min="40"
              max="400"
              value={fxForm.usd_inr}
              onChange={(e) => setFxForm((p) => ({ ...p, usd_inr: e.target.value }))}
              required
            />
            <Field
              label="Rate source"
              value={fxForm.source}
              onChange={(e) => setFxForm((p) => ({ ...p, source: e.target.value }))}
              required
            />
            <ErrorLine error={fxMut.error} />
            {fxSaved && <p role="status" className="small" style={{ margin: 0 }}>Dollar rate saved.</p>}
            <div>
              <Button type="submit" busy={fxMut.isPending}>
                Save dollar rate
              </Button>
            </div>
            {ratesQ.data && ratesQ.data.fx.length > 0 && (
              <ul className="list">
                {ratesQ.data.fx.slice(0, 5).map((fx) => (
                  <li key={fx.day} className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small">{fx.day} · {fx.source}</span>
                    <span className="nums">₹{fx.usd_inr}/$</span>
                  </li>
                ))}
              </ul>
            )}
          </form>

          <form
            className="group stack"
            onSubmit={(e) => {
              e.preventDefault();
              setInfraSaved(false);
              infraMut.mutate({
                month: `${infraForm.month}-01`,
                vendor: infraForm.vendor.trim(),
                label: infraForm.label.trim(),
                amount_paise: Math.round(Number(infraForm.amount_rupees) * 100),
                invoice_ref: infraForm.invoice_ref.trim(),
              });
            }}
          >
            <strong>Hosting invoices</strong>
            <Field
              label="Month"
              type="month"
              value={infraForm.month}
              onChange={(e) => setInfraForm((p) => ({ ...p, month: e.target.value }))}
              required
            />
            <Field
              label="Vendor"
              value={infraForm.vendor}
              onChange={(e) => setInfraForm((p) => ({ ...p, vendor: e.target.value }))}
              required
            />
            <Field
              label="Hosting label"
              value={infraForm.label}
              onChange={(e) => setInfraForm((p) => ({ ...p, label: e.target.value }))}
            />
            <Field
              label="Hosting amount (₹)"
              type="number"
              step="0.01"
              min="0"
              value={infraForm.amount_rupees}
              onChange={(e) => setInfraForm((p) => ({ ...p, amount_rupees: e.target.value }))}
              required
            />
            <Field
              label="Hosting invoice ref"
              value={infraForm.invoice_ref}
              onChange={(e) => setInfraForm((p) => ({ ...p, invoice_ref: e.target.value }))}
            />
            <ErrorLine error={infraMut.error} />
            {infraSaved && <p role="status" className="small" style={{ margin: 0 }}>Hosting invoice saved.</p>}
            <div>
              <Button type="submit" busy={infraMut.isPending}>
                Save hosting invoice
              </Button>
            </div>
            {infraQ.data && infraQ.data.items.length > 0 && (
              <ul className="list">
                {infraQ.data.items.slice(0, 6).map((row) => (
                  <li key={row.id} className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small">
                      {row.month.slice(0, 7)} · {row.vendor}
                      {row.label ? ` (${row.label})` : ''}
                    </span>
                    <span className="nums">{formatRupees2(row.amount_paise)}</span>
                  </li>
                ))}
              </ul>
            )}
          </form>
        </div>

        <form
          className="group stack"
          onSubmit={(e) => {
            e.preventDefault();
            setRateSaved(false);
            const val = Number(rateForm.price);
            rateMut.mutate({
              provider: rateForm.provider.trim(),
              service: rateForm.service,
              item: rateForm.item.trim(),
              unit: rateForm.unit,
              price_paise: rateForm.currency === 'INR' ? Math.round(val * 100) : null,
              price_usd_micros: rateForm.currency === 'USD' ? Math.round(val * 1_000_000) : null,
              effective_from: rateForm.effective_from,
              source_note: rateForm.source_note.trim(),
            });
          }}
        >
          <strong>Provider prices</strong>
          <div className="grid">
            <Field
              label="Rate provider"
              value={rateForm.provider}
              onChange={(e) => setRateForm((p) => ({ ...p, provider: e.target.value }))}
              required
            />
            <SelectField
              label="Service"
              value={rateForm.service}
              onChange={(e) =>
                setRateForm((p) => ({
                  ...p,
                  service: e.target.value as z.infer<typeof CostEvent>['service'],
                }))
              }
            >
              {SERVICES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </SelectField>
            <Field
              label="Item"
              value={rateForm.item}
              onChange={(e) => setRateForm((p) => ({ ...p, item: e.target.value }))}
              required
            />
            <SelectField
              label="Unit"
              value={rateForm.unit}
              onChange={(e) =>
                setRateForm((p) => ({
                  ...p,
                  unit: e.target.value as z.infer<typeof RateSave>['unit'],
                }))
              }
            >
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Currency"
              value={rateForm.currency}
              onChange={(e) =>
                setRateForm((p) => ({ ...p, currency: e.target.value as 'INR' | 'USD' }))
              }
            >
              <option value="INR">Rupees (₹)</option>
              <option value="USD">Dollars ($)</option>
            </SelectField>
            <Field
              label="Unit price"
              type="number"
              step="0.0001"
              min="0"
              value={rateForm.price}
              onChange={(e) => setRateForm((p) => ({ ...p, price: e.target.value }))}
              required
            />
            <Field
              label="Starts on"
              type="date"
              value={rateForm.effective_from}
              onChange={(e) => setRateForm((p) => ({ ...p, effective_from: e.target.value }))}
              required
            />
            <Field
              label="Price source"
              value={rateForm.source_note}
              onChange={(e) => setRateForm((p) => ({ ...p, source_note: e.target.value }))}
              required
            />
          </div>
          <ErrorLine error={rateMut.error} />
          {rateSaved && <p role="status" className="small" style={{ margin: 0 }}>New price row added.</p>}
          <div>
            <Button type="submit" busy={rateMut.isPending}>
              Add price
            </Button>
          </div>

          <QueryState q={ratesQ}>
            {(r) => (
              <CostTable
                caption="Provider prices (new prices add a row; old costs never change)"
                rows={r.items}
                rowKey={(x) => x.id}
                empty="No provider prices recorded yet."
                columns={[
                  {
                    key: 'item',
                    header: 'Item',
                    cell: (x) => `${x.provider} · ${x.service} · ${x.item}`,
                  },
                  { key: 'unit', header: 'Unit', cell: (x) => x.unit },
                  {
                    key: 'price',
                    header: 'Price',
                    numeric: true,
                    cell: (x) =>
                      x.price_paise !== null ? (
                        formatRupees2(x.price_paise)
                      ) : (
                        <span className="nums">{formatUsd(x.price_usd_micros) ?? '—'}</span>
                      ),
                  },
                  { key: 'from', header: 'Starts on', cell: (x) => x.effective_from },
                  { key: 'note', header: 'Source', cell: (x) => x.source_note },
                ]}
              />
            )}
          </QueryState>
        </form>
      </section>
    </div>
  );
}
