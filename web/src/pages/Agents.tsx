import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AgentList } from '@contracts/api.ts';
import { call } from '../api.ts';
import { w } from '../i18n/studio-en.ts';
import { QueryState } from '../ui/controls.tsx';
import { When } from '../ui/format.tsx';
import { Table } from '../ui/Table.tsx';
import { langName } from './agent/Lines.tsx';

export function AgentsPage() {
  const q = useQuery({ queryKey: ['agents'], queryFn: () => call('GET', '/api/v1/agents', AgentList) });
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{w.title}</h1>
        <Link to="/app/welcome" className="btn btn-primary">{w.new}</Link>
      </div>
      <QueryState q={q} isEmpty={(d) => d.items.length === 0} empty={<div className="stack"><p className="quiet" style={{ margin: 0 }}>{w.empty}</p><div><Link to="/app/welcome" className="btn btn-primary">{w.first}</Link></div></div>}>
        {(d) => (
          <Table caption={w.caption} rows={d.items} rowKey={(x) => x.id} columns={[
            { key: 'name', header: w.name, cell: (x) => <Link to="/app/agents/$id" params={{ id: x.id }}>{x.name}</Link> },
            { key: 'state', header: w.state, cell: (x) => w.states[x.status] ?? x.status },
            { key: 'langs', header: w.languages, cell: (x) => x.languages.map(langName).join(', ') },
            { key: 'jobs', header: w.jobCount, numeric: true, cell: (x) => x.missions.length },
            { key: 'calls', header: w.calls, numeric: true, cell: (x) => x.calls_7d },
            { key: 'updated', header: w.updated, cell: (x) => <When at={x.updated_at} /> },
          ]} />
        )}
      </QueryState>
    </div>
  );
}
