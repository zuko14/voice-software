import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { AgentList, ProposalPage } from '@contracts/api.ts';
import { call, meQuery } from '../api.ts';
import { getTenantId, getViewing } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { improveText } from '../i18n/improve-en.ts';
import { Button, Empty, QueryState } from '../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { Suggestion } from './improve/Suggestion.tsx';
import { TestCalls } from './improve/TestCalls.tsx';

type Tab = 'suggestions' | 'testCalls';

export function ImprovePage() {
  const qc = useQueryClient();
  const role = useRole();
  const viewing = Boolean(getViewing());
  const meQ = useQuery(meQuery);
  const creditsQ = useCreditsSummary();
  const storedTenant = getTenantId();
  const currentMem = meQ.data?.memberships.find((m) => m.tenant_id === storedTenant) ?? meQ.data?.memberships[0];
  const features = creditsQ.data?.limits.features ?? currentMem?.features ?? [];

  const isAdmin = role === 'admin';
  const hasFeature = features.includes('self_improvement');
  const allowed = isAdmin && hasFeature;

  const [tab, setTab] = useState<Tab>('suggestions');

  const agentsQ = useQuery({
    queryKey: ['agents'],
    enabled: allowed,
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
    staleTime: 60_000,
  });

  const proposalsQ = useInfiniteQuery({
    queryKey: ['proposals', 'improve'],
    enabled: allowed,
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = pageParam ? `?limit=50&cursor=${encodeURIComponent(pageParam)}` : '?limit=50';
      return call('GET', `/api/v1/proposals${qs}`, ProposalPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const agents = agentsQ.data?.items ?? [];
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  if (role === null || meQ.isPending) {
    return <p role="status" className="quiet">{t.errors.loading}</p>;
  }

  if (!isAdmin) {
    return (
      <div className="stack">
        <h1>{improveText.title}</h1>
        <p className="quiet" style={{ margin: 0 }}>{t.errors.noAccess}</p>
      </div>
    );
  }

  if (!hasFeature) {
    return (
      <div className="stack">
        <h1>{improveText.title}</h1>
        <p className="quiet" style={{ margin: 0 }}>{improveText.planDisabled}</p>
      </div>
    );
  }

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    void qc.invalidateQueries({ queryKey: ['agents'] });
  };

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 6 }}>
        <h1>{improveText.title}</h1>
        <p className="quiet" style={{ margin: 0 }}>{improveText.subtitle}</p>
      </div>

      <div role="tablist" className="tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'suggestions'}
          onClick={() => setTab('suggestions')}
        >
          {improveText.tabs.suggestions}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'testCalls'}
          onClick={() => setTab('testCalls')}
        >
          {improveText.tabs.testCalls}
        </button>
      </div>

      {tab === 'suggestions' ? (
        <div role="tabpanel">
          <QueryState
            q={proposalsQ}
            isEmpty={(d) => d.pages.every((p) => p.items.length === 0)}
            empty={<Empty>{improveText.empty}</Empty>}
          >
            {(d) => {
              const items = d.pages.flatMap((p) => p.items);
              return (
                <div className="stack" data-testid="suggestions-list">
                  {items.map((p) => (
                    <Suggestion
                      key={p.id}
                      proposal={p}
                      agent={agentsById.get(p.agent_id)}
                      readOnly={viewing}
                      onUpdated={refreshAll}
                    />
                  ))}
                  {proposalsQ.hasNextPage && (
                    <div>
                      <Button
                        type="button"
                        busy={proposalsQ.isFetchingNextPage}
                        onClick={() => void proposalsQ.fetchNextPage()}
                      >
                        {improveText.loadMore}
                      </Button>
                    </div>
                  )}
                </div>
              );
            }}
          </QueryState>
        </div>
      ) : (
        <div role="tabpanel">
          <TestCalls agents={agents} readOnly={viewing} />
        </div>
      )}
    </div>
  );
}
