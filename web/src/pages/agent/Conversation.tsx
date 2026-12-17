import { useEffect, useState } from 'react';
import { ToolName } from '@contracts/agent-spec.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Check, SelectField } from '../../ui/controls.tsx';
import { EditField } from '../../ui/LangText.tsx';
import type { Studio } from './Agent.tsx';

/** The steps of one job, in order. A step is moved with its buttons or with Alt and an arrow key, and keeps the focus. */
export function Conversation({ s }: { s: Studio }) {
  const { spec } = s;
  const [jobId, setJobId] = useState(spec.missions[0]?.id ?? '');
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => { if (focus) { document.getElementById(`step-${focus}`)?.focus(); setFocus(null); } }, [focus]);
  const mi = Math.max(0, spec.missions.findIndex((m) => m.id === jobId));
  const job = spec.missions[mi];
  if (!job) return <p className="quiet">{w.steps.none}</p>;

  const move = (j: number, by: -1 | 1) => {
    if (j + by < 0 || j + by >= job.flow.length) return;
    s.edit((sp) => { const f = sp.missions[mi]!.flow; [f[j], f[j + by]] = [f[j + by]!, f[j]!]; });
    setFocus(job.flow[j]!.id);
  };
  const toggle = (list: string[], key: string, on: boolean) => (on ? [...list, key] : list.filter((k) => k !== key));

  return (
    <div className="stack">
      <SelectField label={w.steps.job} value={job.id} onChange={(e) => setJobId(e.target.value)}>{spec.missions.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</SelectField>
      <p className="quiet small" style={{ margin: 0 }}>{w.steps.help}</p>
      <ol className="steps">
        {job.flow.map((n, j) => (
          <li key={n.id} id={`step-${n.id}`} tabIndex={0} data-path={`missions[${mi}].flow[${j}]`}
            onKeyDown={(e) => { if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); move(j, e.key === 'ArrowUp' ? -1 : 1); } }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h3 style={{ margin: 0 }}>{w.steps.step(j + 1)}</h3>
              <div className="row">
                <Button type="button" disabled={j === 0} onClick={() => move(j, -1)}>{w.steps.up}</Button>
                <Button type="button" disabled={j === job.flow.length - 1} onClick={() => move(j, 1)}>{w.steps.down}</Button>
              </div>
            </div>
            <EditField area label={w.steps.goal(j + 1)} value={n.goal} maxLength={400} onCommit={(v) => s.edit((sp) => { sp.missions[mi]!.flow[j]!.goal = v.trim(); })} />
            {n.when.length > 0 && <p className="quiet small" style={{ margin: 0 }}>{w.steps.conditions}</p>}
            <fieldset>
              <legend>{w.steps.find}</legend>
              {spec.fields.map((f) => {
                const on = n.collects.includes(f.key);
                return <Check type="checkbox" key={f.key} label={f.label} checked={on} disabled={!on && n.collects.length >= 4} onChange={(e) => s.edit((sp) => { const x = sp.missions[mi]!.flow[j]!; x.collects = toggle(x.collects, f.key, e.target.checked); })} />;
              })}
            </fieldset>
            <fieldset>
              <legend>{w.steps.tools}</legend>
              {ToolName.options.map((tool) => (
                <Check type="checkbox" key={tool} label={w.steps.toolNames[tool] ?? tool} checked={n.tools.includes(tool)}
                  onChange={(e) => s.edit((sp) => { const x = sp.missions[mi]!.flow[j]!; x.tools = toggle(x.tools, tool, e.target.checked) as typeof x.tools; })} />
              ))}
            </fieldset>
          </li>
        ))}
      </ol>
    </div>
  );
}
