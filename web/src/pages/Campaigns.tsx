import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { z } from 'zod';
import { CampaignPage, CampaignRow } from '@contracts/api.ts';
import { call } from '../api.ts';
import { c } from '../i18n/campaigns-en.ts';
import { Button, Empty, QueryState, Status } from '../ui/controls.tsx';
import { useCanAsk, useCreditsSummary } from '../ui/CreditsBar.tsx';
import { When } from '../ui/format.tsx';

type Campaign = z.infer<typeof CampaignRow>;

function statusTone(s: string): 'ok' | 'wait' | 'person' | 'bad' {
  if (s === 'running' || s === 'completed') return 'ok';
  if (s === 'paused') return 'person';
  if (s === 'canceled') return 'bad';
  return 'wait';
}

export function CampaignsPage() {
  const canEdit = useCanAsk();
  const credits = useCreditsSummary();
  const hasFeature = credits.data?.limits.features.includes('campaigns') ?? true;
  const hasAutomations = credits.data?.limits.features.includes('automations') ?? false;

  const q = useInfiniteQuery({
    queryKey: ['campaigns'],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: '50', ...(pageParam && { cursor: pageParam }) }).toString();
      return call('GET', `/api/v1/campaigns?${qs}`, CampaignPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{c.title}</h1>
        <div className="row">
          {hasAutomations && (
            <Link className="btn" to="/app/campaigns/automations">{c.automations.nav}</Link>
          )}
          {canEdit && hasFeature && (
            <Link className="btn btn-primary" to="/app/campaigns/new">{c.newCampaign}</Link>
          )}
        </div>
      </div>

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={q}
          isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
          empty={<Empty>{c.empty}</Empty>}
        >
          {(d) => {
            const rows: Campaign[] = d.pages.flatMap((p) => p.items);
            return (
              <>
                <ul className="list">
                  {rows.map((r) => (
                    <li key={r.id}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span>
                          <Link to="/app/campaigns/$id" params={{ id: r.id }} style={{ fontWeight: 600 }}>
                            {r.name}
                          </Link>{' '}
                          <span className="small quiet">
                            {c.purposes[r.purpose as keyof typeof c.purposes] ?? r.purpose}
                          </span>
                        </span>
                        <span className="row">
                          {r.status === 'running' && (
                            <span className="small nums">{c.list.linesNow(r.active)}</span>
                          )}
                          <Status tone={statusTone(r.status)}>
                            {c.status[r.status as keyof typeof c.status] ?? r.status}
                          </Status>
                        </span>
                      </div>

                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="small quiet nums">
                          {c.list.progress(r.done, r.total, r.wins)}
                          {r.connect_rate !== null && ` · ${c.list.connectRate(r.connect_rate)}`}
                          {r.pending > 0 && ` · ${c.list.pending(r.pending)}`}
                        </span>
                        {r.eta_at && (
                          <span className="small quiet">
                            {c.list.eta} <When at={r.eta_at} />
                          </span>
                        )}
                      </div>

                      {r.status === 'paused' && r.pause_reason && (
                        <p className="small" style={{ margin: 0 }}>
                          {c.pauseReasons[r.pause_reason as keyof typeof c.pauseReasons] ?? r.pause_reason}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>

                {q.hasNextPage && (
                  <div>
                    <Button type="button" busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                      {c.loadMore}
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
