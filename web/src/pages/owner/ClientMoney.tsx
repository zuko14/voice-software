import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';
import { LeakList, Pnl } from '@contracts/billing.ts';
import { Button, Field, QueryState, Status } from '../../ui/controls.tsx';
import { call } from '../../api.ts';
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
  istLastMonthRange,
  istMonthRange,
} from './CostTable.tsx';

function sumServices(providers: z.infer<typeof Pnl>['providers'], services: string[]): number {
  return providers
    .filter((p) => services.includes(p.service))
    .reduce((acc, p) => acc + p.cost_paise, 0);
}

/**
 * Owner-only Money tab on `/owner/clients/:id` (02 §4.2).
 * Shows In, Out, Left, cost per connected minute, cost by purpose, and target margin gap.
 */
export function ClientMoney({ tenantId }: { tenantId: string }) {
  const initial = istMonthRange();
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [csvErr, setCsvErr] = useState('');

  const validRange = from <= to;
  const pnlQ = useQuery({
    queryKey: ['owner', 'costs', tenantId, from, to],
    enabled: validRange,
    queryFn: () =>
      call('GET', `/api/v1/owner/costs?from=${from}&to=${to}&tenant_id=${tenantId}`, Pnl),
  });
  const leaksQ = useQuery({
    queryKey: ['owner', 'costs-leaks', tenantId, from, to],
    enabled: validRange,
    queryFn: () =>
      call('GET', `/api/v1/owner/costs/leaks?from=${from}&to=${to}&tenant_id=${tenantId}`, LeakList),
  });

  async function onExport() {
    setCsvErr('');
    try {
      await downloadOwnerCsv(
        `/api/v1/owner/costs.csv?from=${from}&to=${to}&tenant_id=${tenantId}`,
        `client-costs-${from}-to-${to}.csv`,
      );
    } catch (e) {
      setCsvErr(e instanceof Error ? e.message : 'Could not export CSV.');
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'end', justifyContent: 'space-between' }}>
        <div className="row" style={{ alignItems: 'end' }}>
          <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <Button
            type="button"
            onClick={() => {
              const r = istMonthRange();
              setFrom(r.from);
              setTo(r.to);
            }}
          >
            This month
          </Button>
          <Button
            type="button"
            onClick={() => {
              const r = istLastMonthRange();
              setFrom(r.from);
              setTo(r.to);
            }}
          >
            Last month
          </Button>
        </div>
        <Button type="button" onClick={() => void onExport()}>
          Export CSV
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
            const clientRow = d.clients.find((c) => c.tenant_id === tenantId) ?? d.clients[0] ?? null;
            const plivo = sumServices(d.providers, ['telephony', 'number']);
            const speech = sumServices(d.providers, ['stt', 'tts']);
            const ai = sumServices(d.providers, ['llm', 'embedding']);
            const messages = sumServices(d.providers, ['message']);
            const hosting = d.cost.hosting_paise;
            const targetMargin = clientRow?.target_margin_pct ?? null;
            const gap =
              targetMargin !== null &&
              clientRow?.margin_pct !== null &&
              clientRow?.margin_pct !== undefined &&
              clientRow.margin_pct < targetMargin
                ? Math.round(targetMargin - clientRow.margin_pct)
                : null;

            return (
              <div className="stack">
                <div className="grid">
                  <div className="pane stack" style={{ padding: 'var(--pad)', gap: 6 }}>
                    <h2 style={{ margin: 0 }}>In</h2>
                    <p className="nums" style={{ margin: 0 }}>
                      <strong>{formatRupees2(d.revenue.total_paise)}</strong>
                    </p>
                    <p className="small quiet nums" style={{ margin: 0 }}>
                      Plan {formatRupees2(d.revenue.subscriptions_paise)}, extra credits{' '}
                      {formatRupees2(d.revenue.topups_paise)}
                    </p>
                    {d.revenue.unpaid_paise > 0 && (
                      <p className="small quiet nums" style={{ margin: 0 }}>
                        {formatRupees2(d.revenue.unpaid_paise)} unpaid
                      </p>
                    )}
                  </div>

                  <div className="pane stack" style={{ padding: 'var(--pad)', gap: 6 }}>
                    <h2 style={{ margin: 0 }}>Out</h2>
                    <CostAmount
                      paise={d.cost.total_paise}
                      estimated={d.cost.estimated_paise > 0}
                      estimateText="Includes estimates"
                    />
                    <p className="small quiet nums" style={{ margin: 0 }}>
                      Plivo {formatRupees2(plivo)}, speech {formatRupees2(speech)}, AI{' '}
                      {formatRupees2(ai)}, messages {formatRupees2(messages)}, hosting share{' '}
                      {formatRupees2(hosting)}
                    </p>
                  </div>

                  <div className="pane stack" style={{ padding: 'var(--pad)', gap: 6 }}>
                    <h2 style={{ margin: 0 }}>Left</h2>
                    <div className="row" style={{ gap: 8 }}>
                      <strong className="nums">
                        {formatRupees2(d.profit_paise)},{' '}
                        {d.margin_pct === null ? '–' : formatPct(d.margin_pct)}
                      </strong>
                      {d.profit_paise < 0 && <Status tone="bad">Loss</Status>}
                    </div>
                    {gap !== null && targetMargin !== null && (
                      <p className="notice small" style={{ margin: 0 }}>
                        {gap} {gap === 1 ? 'point' : 'points'} under the {targetMargin}% you planned.
                      </p>
                    )}
                  </div>
                </div>

                <div className="pane row" style={{ justifyContent: 'space-between', padding: '14px var(--pad)' }}>
                  <span>Cost per connected minute</span>
                  <span className="nums">
                    {d.cost_per_minute_paise !== null
                      ? `${formatRupees2(d.cost_per_minute_paise)} (${d.minutes} min)`
                      : '—'}
                  </span>
                </div>

                <section className="stack" aria-labelledby="client-purpose-h">
                  <h2 id="client-purpose-h">Cost by purpose</h2>
                  <CostTable
                    caption="Cost by purpose for this client"
                    rows={d.purposes}
                    rowKey={(r) => r.purpose}
                    empty="No cost events in this range."
                    columns={[
                      {
                        key: 'purpose',
                        header: 'Purpose',
                        cell: (r) => PURPOSE_LABELS[r.purpose] ?? r.purpose,
                      },
                      {
                        key: 'events',
                        header: 'Events',
                        numeric: true,
                        cell: (r) => formatCount(r.events),
                      },
                      {
                        key: 'cost',
                        header: 'Cost',
                        numeric: true,
                        cell: (r) => <CostAmount paise={r.cost_paise} />,
                      },
                    ]}
                  />
                </section>

                <section className="stack" aria-labelledby="client-prov-h">
                  <h2 id="client-prov-h">Providers</h2>
                  <CostTable
                    caption="Provider costs for this client"
                    rows={d.providers}
                    rowKey={(r) => `${r.provider}:${r.service}:${r.item}`}
                    empty="No provider charges in this range."
                    columns={[
                      {
                        key: 'provider',
                        header: 'Provider',
                        cell: (r) =>
                          `${PROVIDER_LABELS[r.provider] ?? r.provider} ${SERVICE_LABELS[r.service] ?? r.service} · ${r.item}`,
                      },
                      {
                        key: 'qty',
                        header: 'Quantity',
                        numeric: true,
                        cell: (r) =>
                          r.tokens_in > 0 || r.tokens_cached > 0 || r.tokens_out > 0
                            ? `${formatCount(r.tokens_in)} in / ${formatCount(r.tokens_cached)} cached / ${formatCount(r.tokens_out)} out`
                            : `${formatCount(r.quantity)} ${r.unit}`,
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
                    ]}
                  />
                </section>

                {leaksQ.data && leaksQ.data.items.length > 0 && (
                  <section className="stack" aria-labelledby="client-leaks-h">
                    <h2 id="client-leaks-h">Flagged calls and leaks</h2>
                    <ul className="list">
                      {leaksQ.data.items.map((leak, idx) => (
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
                                  Open call {cid.slice(0, 4)}…{cid.slice(-4)}
                                </Link>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </div>
            );
          }}
        </QueryState>
      )}
    </div>
  );
}
