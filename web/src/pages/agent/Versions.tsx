import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import type { AgentSpec } from '@contracts/agent-spec.ts';
import { PublishResult, VersionList } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Field, QueryState } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { When } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';
import { ErrorLine, newKey } from '../owner/common.tsx';
import type { Studio } from './Agent.tsx';

type Row = z.infer<typeof VersionList>['items'][number];
type Area = keyof typeof w.areas;
const AREA: Record<string, Area> = { persona: 'who', business: 'who', languages: 'who', voices: 'who', allow_language_switch: 'who', missions: 'jobs', fields: 'jobs', outcomes: 'jobs', lines: 'lines', policies: 'rules', transfer: 'rules', turn_taking: 'rules' };

const stable = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/** The parts of an agent that differ, in a person's words. */
export function areasChanged(a: AgentSpec, b: AgentSpec): string[] {
  const out = new Set<string>();
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (stable(a[k as keyof AgentSpec]) !== stable(b[k as keyof AgentSpec])) out.add(w.areas[AREA[k] ?? 'other']);
  return [...out];
}

function RollbackDialog({ s, v, onClose }: { s: Studio; v: Row; onClose(): void }) {
  const qc = useQueryClient();
  const [why, setWhy] = useState('');
  const [short, setShort] = useState(false);
  const m = useMutation({
    mutationFn: async () => { await s.flush(); return call('POST', `/api/v1/agents/${s.id}/rollback`, PublishResult, { version_id: v.id, reason: why.trim() }, { idempotencyKey: newKey() }); },
    onSuccess: async () => { await s.reload(); void qc.invalidateQueries({ queryKey: ['agent', s.id, 'versions'] }); onClose(); },
  });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); const ok = why.trim().length >= 5; setShort(!ok); if (ok) m.mutate(); }}>
      <Field label={w.versions.rollbackWhy} value={why} onChange={(e) => setWhy(e.target.value)} error={short ? t.common.reasonShort : undefined} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{w.versions.rollbackDo}</Button><Button type="button" onClick={onClose}>{t.common.cancel}</Button></div>
    </form>
  );
}

export function Versions({ s }: { s: Studio }) {
  const q = useQuery({ queryKey: ['agent', s.id, 'versions'], queryFn: () => call('GET', `/api/v1/agents/${s.id}/versions`, VersionList) });
  const [target, setTarget] = useState<Row | null>(null);
  return (
    <QueryState q={q} isEmpty={(d) => d.items.length === 0} empty={<p className="quiet">{w.versions.none}</p>}>
      {(d) => (
        <>
          <Table caption={w.versions.caption} rows={d.items} rowKey={(v) => v.id} columns={[
            { key: 'n', header: w.versions.version, numeric: true, cell: (v) => v.version },
            { key: 'state', header: w.versions.state, cell: (v) => (v.status === 'draft' ? w.versions.states.draft : v.id === s.liveVersionId ? w.versions.states.live : w.versions.states.earlier) },
            { key: 'by', header: w.versions.by, cell: (v) => v.published_by_name ?? w.versions.nobody },
            { key: 'when', header: w.versions.when, cell: (v) => (v.published_at ? <When at={v.published_at} /> : '') },
            { key: 'changes', header: w.versions.changes, cell: (v) => {
              const older = d.items.find((x) => x.version < v.version);
              return older ? areasChanged(v.spec, older.spec).join(', ') || w.versions.same : w.versions.first;
            } },
            { key: 'why', header: w.versions.why, cell: (v) => v.reason ?? '' },
            { key: 'do', header: '', cell: (v) => (v.status !== 'draft' && v.id !== s.liveVersionId ? <Button onClick={() => setTarget(v)}>{w.versions.rollback(v.version)}</Button> : null) },
          ]} />
          <Dialog open={target !== null} onClose={() => setTarget(null)} title={target ? w.versions.rollbackTitle(target.version) : ''}>
            {target && <RollbackDialog s={s} v={target} onClose={() => setTarget(null)} />}
          </Dialog>
        </>
      )}
    </QueryState>
  );
}
