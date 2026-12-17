import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';
import { AgentDetail, TemplateList } from '@contracts/api.ts';
import { Created, type Lang } from '@contracts/common.ts';
import { call } from '../api.ts';
import { t } from '../i18n/en.ts';
import { w } from '../i18n/studio-en.ts';
import { Button, Check, Field, QueryState, SelectField } from '../ui/controls.tsx';
import { LangField } from '../ui/LangText.tsx';
import { ErrorLine, newKey } from './owner/common.tsx';

const CHOICES: Lang[] = ['en-IN', 'te-IN', 'hi-IN']; // shortcut: the languages every template ships; more come with their voices (P1-14)

function Form({ templates }: { templates: z.infer<typeof TemplateList>['items'] }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [key, setKey] = useState(templates[0]?.key ?? '');
  const [langs, setLangs] = useState<Lang[]>(CHOICES);
  const [about, setAbout] = useState('');
  const [name, setName] = useState('Front desk');
  const [idem] = useState(newKey); // one key per opened page: a second press cannot make a second agent
  const [needLang, setNeedLang] = useState(false);
  const go = useMutation({
    mutationFn: async () => {
      const template = templates.find((x) => x.key === key)!;
      const { id } = await call('POST', '/api/v1/agents', Created, { name: name.trim() || 'Front desk', direction: template.direction, template_key: key, prompt: about.trim() || null }, { idempotencyKey: idem });
      const d = await call('GET', `/api/v1/agents/${id}`, AgentDetail);
      const spec = d.draft!.spec;
      const keep = spec.languages.filter((l) => langs.includes(l));
      if (keep.length && keep.length !== spec.languages.length) await call('PATCH', `/api/v1/agents/${id}/draft`, AgentDetail, { spec: { ...spec, languages: keep }, base_hash: d.draft!.spec_hash }); // the languages chosen here
      return id;
    },
    onSuccess: (id) => { void qc.invalidateQueries({ queryKey: ['agents'] }); void nav({ to: '/app/agents/$id', params: { id } }); },
  });
  return (
    <form className="pane stack" style={{ padding: 24, maxWidth: 640 }} onSubmit={(e) => { e.preventDefault(); setNeedLang(!langs.length); if (langs.length) go.mutate(); }}>
      <SelectField label={w.welcome.industry} value={key} onChange={(e) => setKey(e.target.value)}>{templates.map((x) => <option key={x.key} value={x.key}>{x.name}</option>)}</SelectField>
      <fieldset>
        <legend>{w.welcome.languages}</legend>
        {CHOICES.map((l) => <Check type="checkbox" key={l} label={t.langs[l]} checked={langs.includes(l)} onChange={(e) => setLangs(e.target.checked ? CHOICES.filter((x) => x === l || langs.includes(x)) : langs.filter((x) => x !== l))} />)}
        {needLang && <span className="error">{w.welcome.needLanguage}</span>}
      </fieldset>
      <LangField area lang="en-IN" label={w.welcome.about} help={w.welcome.aboutHelp} value={about} maxLength={20000} onChange={(e) => setAbout(e.target.value)} />
      <Field label={w.welcome.name} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      <ErrorLine error={go.error} />
      <div><Button type="submit" kind="primary" busy={go.isPending}>{w.welcome.create}</Button></div>
    </form>
  );
}

/** First run: the goal is to hear the agent within five minutes, before any paperwork (02 section 5.1). The facts are checked next (P1-12). */
export function Welcome() {
  const q = useQuery({ queryKey: ['templates'], queryFn: () => call('GET', '/api/v1/templates', TemplateList), staleTime: 60 * 60_000 });
  return (
    <div className="stack">
      <h1>{w.welcome.title}</h1>
      <p className="quiet" style={{ margin: 0 }}>{w.welcome.line}</p>
      <QueryState q={q}>{(d) => <Form templates={d.items} />}</QueryState>
    </div>
  );
}
