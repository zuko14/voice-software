import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { AuditPage } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Field, QueryState } from '../../ui/controls.tsx';
import { When } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';

/** What happened, newest first. shortcut: the server takes no filter yet (06 section 4.1), so search and client filter work on the pages loaded so far; add server filters when the log outgrows a few pages. */
export function AuditTable({ tenantId }: { tenantId?: string }) {
  const [search, setSearch] = useState('');
  const q = useInfiniteQuery({
    queryKey: ['owner', 'audit'], initialPageParam: '',
    queryFn: ({ pageParam }) => call('GET', `/api/v1/owner/audit?limit=100${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`, AuditPage),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const all = (q.data?.pages.flatMap((p) => p.items) ?? []).filter((r) => !tenantId || r.tenant_id === tenantId);
  const needle = search.trim().toLowerCase();
  const rows = needle ? all.filter((r) => [r.action, r.target, r.actor_kind, r.actor_user_id, r.tenant_id].some((v) => v?.toLowerCase().includes(needle))) : all;
  return (
    <div className="stack">
      <div style={{ maxWidth: 420 }}><Field label={ownerText.audit.search} type="search" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      <QueryState q={q} isEmpty={() => !all.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.audit.empty}</p>}>
        {() => (
          <>
            <Table caption={ownerText.audit.caption} rowKey={(r) => String(r.id)} rows={rows} empty={ownerText.audit.noMatch} columns={[
              { key: 'w', header: ownerText.audit.when, cell: (r) => <When at={r.created_at} /> },
              { key: 'u', header: ownerText.audit.who, cell: (r) => (r.actor_user_id ? r.actor_user_id.slice(0, 8) : ownerText.audit.system) },
              { key: 'a', header: ownerText.audit.action, cell: (r) => r.action }, { key: 't', header: ownerText.audit.target, cell: (r) => r.target ?? '—' },
            ]} />
            {q.hasNextPage && <div><Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{ownerText.loadMore}</Button></div>}
          </>
        )}
      </QueryState>
    </div>
  );
}

export const Audit = () => <div className="stack"><h1>{ownerText.audit.title}</h1><AuditTable /></div>;
