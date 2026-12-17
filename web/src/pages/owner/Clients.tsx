import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { TenantPage } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, QueryState, Status } from '../../ui/controls.tsx';
import { formatMoney } from '../../ui/format.tsx';
import { Table, type Column } from '../../ui/Table.tsx';
import { NF, useIsOwner } from './common.tsx';
import type { z } from 'zod';

type Row = z.infer<typeof TenantPage>['items'][number];
const TONE: Record<string, 'ok' | 'wait' | 'bad'> = { active: 'ok', onboarding: 'wait', suspended: 'bad', closed: 'bad' };

/** The word for a status, never only a colour. */
export const StatusWord = ({ status }: { status: string }) => <Status tone={TONE[status] ?? 'wait'}>{ownerText.status[status as keyof typeof ownerText.status] ?? status}</Status>;

export function Clients() {
  const owner = useIsOwner();
  const q = useInfiniteQuery({
    queryKey: ['owner', 'tenants'], initialPageParam: '',
    queryFn: ({ pageParam }) => call('GET', `/api/v1/owner/tenants?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`, TenantPage),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const columns: Column<Row>[] = [
    { key: 'name', header: ownerText.clients.name, cell: (r) => <Link to={`/owner/clients/${r.id}`}>{r.name}</Link> },
    { key: 'plan', header: ownerText.clients.plan, cell: (r) => r.plan_name ?? <span className="quiet">{ownerText.clients.notStarted}</span> },
    { key: 'status', header: ownerText.clients.status, cell: (r) => <StatusWord status={r.status} /> },
    { key: 'credits', header: ownerText.clients.credits, numeric: true, cell: (r) => <>{NF(r.credits_left)}{r.credit_alert !== 'none' && <span className="quiet small"> ({ownerText.clients.alert[r.credit_alert]})</span>}</> },
    { key: 'calls', header: ownerText.clients.calls, numeric: true, cell: (r) => r.active_calls },
    ...(owner ? [{ key: 'money', header: ownerText.clients.money, numeric: true, cell: (r: Row) => (r.money_30d ? ownerText.clients.moneyCell(formatMoney(r.money_30d.revenue_paise), r.money_30d.margin_pct) : '—') }] : []),
  ];
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{ownerText.clients.title}</h1>
        {owner && <Link to="/owner/clients/new" className="btn btn-primary">{ownerText.clients.new}</Link>}
      </div>
      <QueryState q={q} isEmpty={() => !rows.length} empty={<div className="stack"><p className="quiet" style={{ margin: 0 }}>{ownerText.clients.empty}</p>{owner && <div><Link to="/owner/clients/new" className="btn btn-primary">{ownerText.clients.first}</Link></div>}</div>}>
        {() => (
          <>
            <Table caption={ownerText.clients.caption} columns={columns} rows={rows} rowKey={(r) => r.id} />
            {q.hasNextPage && <div><Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{ownerText.loadMore}</Button></div>}
          </>
        )}
      </QueryState>
    </div>
  );
}
