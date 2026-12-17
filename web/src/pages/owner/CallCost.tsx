import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import { CallCost as CallCostSchema } from '@contracts/billing.ts';
import { call } from '../../api.ts';
import { Button, QueryState, Status } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { Credits } from '../../ui/format.tsx';
import {
  CostAmount,
  CostTable,
  PROVIDER_LABELS,
  PURPOSE_LABELS,
  formatCount,
  formatRupees2,
} from './CostTable.tsx';

type CallCostItem = z.infer<typeof CallCostSchema>['items'][number];

function formatItemQuantity(it: CallCostItem): string {
  if (it.tokens_in > 0 || it.tokens_cached > 0 || it.tokens_out > 0) {
    return `${formatCount(it.tokens_in)} in / ${formatCount(it.tokens_cached)} cached / ${formatCount(it.tokens_out)} out`;
  }
  return `${formatCount(it.quantity)} ${it.unit}`;
}

/**
 * Owner-only drawer ("What this call cost us") loaded lazily on `/app/calls/:id`.
 * Never rendered or fetched for client users or support staff (02 §4.6).
 */
export function CallCost({ callId }: { callId: string }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ['owner', 'call-cost', callId],
    queryFn: () => call('GET', `/api/v1/owner/calls/${callId}/cost`, CallCostSchema),
    enabled: open,
  });

  return (
    <>
      <Button type="button" onClick={() => setOpen(true)}>
        What this call cost us
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="What this call cost us">
        <QueryState q={q}>
          {(d) => {
            const marginPaise =
              d.revenue_share_paise !== null ? d.revenue_share_paise - d.total_paise : null;
            return (
              <div className="stack">
                <div className="group stack" style={{ gap: 8 }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small quiet">Total real cost</span>
                    <CostAmount
                      paise={d.total_paise}
                      estimated={!d.complete}
                      estimateText="Estimate"
                    />
                  </div>
                  {d.credits_used !== null && (
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="small quiet">Credits used</span>
                      <Credits n={d.credits_used} />
                    </div>
                  )}
                  {d.revenue_share_paise !== null && (
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="small quiet">Credits worth</span>
                      <span className="nums">{formatRupees2(d.revenue_share_paise)}</span>
                    </div>
                  )}
                  {marginPaise !== null && (
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="small quiet">Left on this call</span>
                      <span className="row" style={{ gap: 8 }}>
                        <span className="nums">{formatRupees2(marginPaise)}</span>
                        {marginPaise < 0 && <Status tone="bad">Loss</Status>}
                      </span>
                    </div>
                  )}
                </div>

                {!d.complete && (
                  <p className="quiet small" style={{ margin: 0 }}>
                    Some lines are still estimates until the provider invoice arrives.
                  </p>
                )}

                <CostTable
                  caption="Cost parts for this call"
                  rows={d.items}
                  rowKey={(r) => `${r.purpose}:${r.provider}:${r.model}:${r.source}`}
                  empty="No cost events recorded for this call yet."
                  columns={[
                    {
                      key: 'purpose',
                      header: 'Part',
                      cell: (r) => (
                        <div className="stack" style={{ gap: 2 }}>
                          <strong>{PURPOSE_LABELS[r.purpose] ?? r.purpose}</strong>
                          <span className="small quiet">
                            {PROVIDER_LABELS[r.provider] ?? r.provider}
                            {r.model ? ` · ${r.model}` : ''}
                            {r.usd_inr_rate !== null ? ` · ₹${r.usd_inr_rate}/$` : ''}
                          </span>
                        </div>
                      ),
                    },
                    {
                      key: 'qty',
                      header: 'Used',
                      numeric: true,
                      cell: (r) => formatItemQuantity(r),
                    },
                    {
                      key: 'cost',
                      header: 'Cost',
                      numeric: true,
                      cell: (r) => (
                        <CostAmount
                          paise={r.cost_paise}
                          usdMicros={r.usd_micros}
                          estimated={r.source === 'estimated'}
                          estimateText="Estimate"
                        />
                      ),
                    },
                  ]}
                />

                <div className="row">
                  <Button type="button" onClick={() => setOpen(false)}>
                    Close
                  </Button>
                </div>
              </div>
            );
          }}
        </QueryState>
      </Dialog>
    </>
  );
}
