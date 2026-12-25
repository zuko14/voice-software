import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import type { AgentSpec, Mission } from '@contracts/agent-spec.ts';
import { DraftHelpReply } from '@contracts/api.ts';
import type { Lang } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Check, SelectField } from '../../ui/controls.tsx';
import { EditField, LangField } from '../../ui/LangText.tsx';
import { ErrorLine } from '../owner/common.tsx';
import type { Studio } from './Agent.tsx';
import { langName } from './Lines.tsx';

const LINE = /^lines\.([a-z0-9_]+)\.text\.([\w-]+)$/;

// The brief the model drafted goes into the draft, where a person checks it. A line that is some job's opening is played by the engine (06 section 1).
function apply(sp: AgentSpec, r: ReturnType<typeof DraftHelpReply.parse>) {
  const had = new Set(sp.fields.map((f) => f.key));
  sp.fields.push(...r.new_fields.filter((f) => !had.has(f.key)));
  if (r.mission) sp.missions.push(r.mission);
  for (const [path, text] of Object.entries(r.texts)) {
    const m = LINE.exec(path);
    if (!m) continue;
    const line = (sp.lines[m[1]!] ??= { text: {}, who: sp.missions.some((x) => x.opening === m[1]) ? 'engine' : 'model' });
    line.text[m[2] as Lang] = text;
  }
}

function AddJob({ s }: { s: Studio }) {
  const [text, setText] = useState('');
  const [questions, setQuestions] = useState<string[]>([]);
  const m = useMutation({
    mutationFn: async () => { await s.flush(); return call('POST', `/api/v1/agents/${s.id}/draft-help`, DraftHelpReply, { kind: 'job', text: text.trim() }); },
    onSuccess: (r) => { setQuestions(r.questions); if (r.mission) { s.edit((sp) => apply(sp, r)); setText(''); } },
  });
  return (
    <form className="pane stack" style={{ padding: 'var(--pad)' }} onSubmit={(e) => { e.preventDefault(); if (text.trim().length >= 5) m.mutate(); }}>
      <h2>{w.jobs.add}</h2>
      <LangField area lang="en-IN" label={w.jobs.describe} help={w.jobs.describeHelp} value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} />
      <ErrorLine error={m.error} />
      {questions.length > 0 && <div><p style={{ margin: 0 }}>{w.jobs.questions}</p><ul>{questions.map((q) => <li key={q}>{q}</li>)}</ul></div>}
      <div><Button type="submit" kind="primary" busy={m.isPending} disabled={text.trim().length < 5}>{w.jobs.addButton}</Button></div>
    </form>
  );
}

function Job({ s, m, i }: { s: Studio; m: Mission; i: number }) {
  const { spec } = s;
  const lang = spec.languages[0]!;
  const set = (f: (x: Mission, all: Mission[]) => void) => s.edit((sp) => f(sp.missions[i]!, sp.missions));
  const opening = spec.lines[m.opening]?.text[lang];
  return (
    <section className="pane stack" style={{ padding: 'var(--pad)' }} data-path={`missions[${i}]`} tabIndex={-1} aria-labelledby={`job-${m.id}`}>
      <h2 id={`job-${m.id}`}>{m.label}</h2>
      <EditField label={w.jobs.name} value={m.label} maxLength={60} onCommit={(v) => set((x) => { x.label = v.trim(); })} />
      <EditField area label={w.jobs.goal} value={m.objective} maxLength={600} onCommit={(v) => set((x) => { x.objective = v.trim(); })} />
      <div className="grid">
        <SelectField label={w.jobs.direction} value={m.direction} onChange={(e) => set((x) => { x.direction = e.target.value as Mission['direction']; })}>
          {Object.entries(w.jobs.directions).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </SelectField>
        <div>
          <SelectField label={w.jobs.purpose} value={m.purpose} onChange={(e) => set((x) => { x.purpose = e.target.value as Mission['purpose']; })}>
            {Object.entries(w.jobs.purposes).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </SelectField>
          <div className="help small quiet">{w.jobs.purposeHelp}</div>
        </div>
      </div>
      {opening !== undefined && <EditField area lang={lang} label={w.jobs.first(langName(lang))} value={opening} maxLength={600} onCommit={(v) => s.edit((sp) => { sp.lines[m.opening]!.text[lang] = v; })} />}
      <fieldset>
        <legend>{w.jobs.results}</legend>
        {spec.outcomes.map((o) => {
          const on = m.outcomes.includes(o.key);
          return <Check type="checkbox" key={o.key} label={o.label} checked={on} disabled={on && m.outcomes.length === 1} onChange={(e) => set((x) => { x.outcomes = e.target.checked ? [...x.outcomes, o.key] : x.outcomes.filter((k) => k !== o.key); })} />;
        })}
      </fieldset>
      {m.direction !== 'outbound' && (
        <Check type="checkbox" label={w.jobs.answers} data-path={`missions[${i}].default_inbound`} checked={m.default_inbound} onChange={(e) => set((x, all) => { for (const y of all) y.default_inbound = false; x.default_inbound = e.target.checked; })} /> // exactly one job answers
      )}
    </section>
  );
}

export function Jobs({ s }: { s: Studio }) {
  return <div className="stack"><AddJob s={s} />{s.spec.missions.map((m, i) => <Job key={m.id} s={s} m={m} i={i} />)}</div>;
}
