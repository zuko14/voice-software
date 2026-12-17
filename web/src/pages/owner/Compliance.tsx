import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { ComplianceRulePatch } from '@contracts/api.ts';
import { HourMin, Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Check, Field, QueryState } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { Table } from '../../ui/Table.tsx';
import { ErrorLine, useIsOwner } from './common.tsx';

// Doc 06 types this reply as a plain list of items; these are the fields the server sends (owner-ops.ts).
const Rule = z.object({ purpose: z.string(), earliest: HourMin, latest: HourMin, allowed_series: z.array(z.string()), requires_a2p_declaration: z.boolean(), inquiry_valid_days: z.number(), dnd_valid_days: z.number(), max_attempts_per_day: z.number(), source_note: z.string() });
const Rules = z.object({ items: z.array(Rule) });
const Saved = Ok.extend({ affected_campaigns: z.number().int() });
type Rule = z.infer<typeof Rule>;

function Edit({ rule, onClose, onSaved }: { rule: Rule; onClose(): void; onSaved(n: number): void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ earliest: rule.earliest, latest: rule.latest, series: rule.allowed_series.join(', '), a2p: rule.requires_a2p_declaration, inquiry: String(rule.inquiry_valid_days), dnd: String(rule.dnd_valid_days), attempts: String(rule.max_attempts_per_day), source: '' });
  const [problem, setProblem] = useState('');
  const m = useMutation({
    mutationFn: (b: z.infer<typeof ComplianceRulePatch>) => call('PATCH', `/api/v1/owner/compliance-rules/${rule.purpose}`, Saved, b),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['owner', 'rules'] }); onSaved(r.affected_campaigns); onClose(); },
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  function submit() {
    const series = f.series.split(',').map((x) => x.trim()).filter(Boolean);
    const why = f.source.trim().length < 10 ? ownerText.compliance.sourceShort : !series.length ? ownerText.compliance.needSeries : '';
    setProblem(why);
    if (!why) m.mutate({ earliest: f.earliest, latest: f.latest, allowed_series: series, requires_a2p_declaration: f.a2p, inquiry_valid_days: Number(f.inquiry), dnd_valid_days: Number(f.dnd), max_attempts_per_day: Number(f.attempts), source_note: f.source.trim() });
  }
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }} noValidate>
      <div className="grid">
        <Field label={ownerText.compliance.earliest} type="time" value={f.earliest} onChange={set('earliest')} />
        <Field label={ownerText.compliance.latest} type="time" value={f.latest} onChange={set('latest')} />
      </div>
      <Field label={ownerText.compliance.allowedSeries} value={f.series} onChange={set('series')} />
      <Check type="checkbox" label={ownerText.compliance.a2pCheck} checked={f.a2p} onChange={(e) => setF({ ...f, a2p: e.target.checked })} />
      <Field label={ownerText.compliance.inquiryDays} type="number" min={0} value={f.inquiry} onChange={set('inquiry')} />
      <Field label={ownerText.compliance.dndDays} type="number" min={1} value={f.dnd} onChange={set('dnd')} />
      <Field label={ownerText.compliance.maxAttempts} type="number" min={1} value={f.attempts} onChange={set('attempts')} />
      <Field label={ownerText.compliance.sourceNote} value={f.source} onChange={set('source')} error={problem || undefined} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{ownerText.compliance.save}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

export function Compliance() {
  const owner = useIsOwner();
  const [editing, setEditing] = useState<Rule | null>(null);
  const [saved, setSaved] = useState('');
  const q = useQuery({ queryKey: ['owner', 'rules'], queryFn: () => call('GET', '/api/v1/owner/compliance-rules', Rules) });
  return (
    <div className="stack">
      <h1>{ownerText.compliance.title}</h1>
      {saved && <p role="status" style={{ margin: 0 }}>{saved}</p>}
      <QueryState q={q} isEmpty={(d) => !d.items.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.compliance.empty}</p>}>
        {(d) => (
          <Table caption={ownerText.compliance.caption} rowKey={(r) => r.purpose} rows={d.items} columns={[
            { key: 'p', header: ownerText.compliance.purpose, cell: (r) => r.purpose }, { key: 'h', header: ownerText.compliance.hours, cell: (r) => ownerText.compliance.hoursCell(r.earliest, r.latest) },
            { key: 's', header: ownerText.compliance.series, cell: (r) => r.allowed_series.join(', ') }, { key: 'a', header: ownerText.compliance.a2p, cell: (r) => (r.requires_a2p_declaration ? ownerText.yes : ownerText.no) },
            { key: 'i', header: ownerText.compliance.inquiry, numeric: true, cell: (r) => r.inquiry_valid_days }, { key: 'd', header: ownerText.compliance.dnd, numeric: true, cell: (r) => r.dnd_valid_days },
            { key: 'm', header: ownerText.compliance.attempts, numeric: true, cell: (r) => r.max_attempts_per_day }, { key: 'o', header: ownerText.compliance.source, cell: (r) => r.source_note },
            ...(owner ? [{ key: 'e', header: '', cell: (r: Rule) => <Button onClick={() => { setSaved(''); setEditing(r); }}>{ownerText.edit}</Button> }] : []),
          ]} />
        )}
      </QueryState>
      <Dialog open={!!editing} onClose={() => setEditing(null)} title={ownerText.compliance.edit}>
        {editing && <Edit rule={editing} onClose={() => setEditing(null)} onSaved={(n) => setSaved(ownerText.compliance.saved(n))} />}
      </Dialog>
    </div>
  );
}
