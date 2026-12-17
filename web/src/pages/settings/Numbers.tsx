import { useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { NumberHealth } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { s } from '../../i18n/settings-en.ts';
import { QueryState, Status } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { Table, type Column } from '../../ui/Table.tsx';

type HealthRow = z.infer<typeof NumberHealth>['items'][number];

function toneFor(state: HealthRow['state']): 'ok' | 'wait' | 'person' | 'bad' {
  if (state === 'good') return 'ok';
  if (state === 'watch') return 'person';
  if (state === 'tired') return 'bad';
  return 'wait';
}

function pct(rate: number | null): string {
  if (rate === null) return '—';
  return `${Math.round(rate * 100)}%`;
}

const COLUMNS: Column<HealthRow>[] = [
  { key: 'number', header: s.settings.numbers.number, numeric: true, cell: (r) => formatPhone(r.e164) },
  {
    key: 'status',
    header: s.settings.numbers.status,
    cell: (r) => <Status tone={toneFor(r.state)}>{s.settings.numbers.states[r.state]}</Status>,
  },
  { key: 'dials', header: s.settings.numbers.dials, numeric: true, cell: (r) => r.dials_7d },
  { key: 'thisWeek', header: s.settings.numbers.thisWeek, numeric: true, cell: (r) => pct(r.answer_rate_7d) },
  { key: 'lastWeek', header: s.settings.numbers.lastWeek, numeric: true, cell: (r) => pct(r.answer_rate_prev_7d) },
  { key: 'dncRate', header: s.settings.numbers.dncRate, numeric: true, cell: (r) => pct(r.dnc_rate_7d) },
  { key: 'shortRate', header: s.settings.numbers.shortRate, numeric: true, cell: (r) => pct(r.short_call_rate_7d) },
  {
    key: 'advice',
    header: s.settings.numbers.advice,
    cell: (r) => (r.state === 'tired' ? `${s.settings.numbers.tiredSummary} ${r.advice}` : r.advice || '—'),
  },
];

export function NumbersSettings() {
  const role = useRole();
  const canSee = role === 'supervisor' || role === 'admin';

  const q = useQuery({
    queryKey: ['numbers-health'],
    enabled: canSee,
    queryFn: () => call('GET', '/api/v1/numbers/health', NumberHealth),
  });

  if (!canSee) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h2>{s.settings.numbers.title}</h2>
        <p className="quiet" style={{ margin: 0 }}>{s.settings.numbers.help}</p>
      </div>

      <QueryState q={q}>
        {(data) => (
          <div className="pane" style={{ padding: 16 }}>
            <Table
              caption={s.settings.numbers.caption}
              columns={COLUMNS}
              rows={data.items}
              rowKey={(r) => r.number_id}
              empty={s.settings.numbers.empty}
            />
          </div>
        )}
      </QueryState>
    </div>
  );
}
