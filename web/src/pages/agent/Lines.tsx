import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import type { AgentSpec } from '@contracts/agent-spec.ts';
import { DraftHelpReply } from '@contracts/api.ts';
import type { Lang } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Status } from '../../ui/controls.tsx';
import { LangField, LangText } from '../../ui/LangText.tsx';
import { ErrorLine } from '../owner/common.tsx';
import type { Studio } from './Agent.tsx';

export const langName = (l: string): string => t.langs[l as Lang] ?? l;

/** What a person calls a line: the opening of a job, a known name, or the key spoken as words. */
export function lineLabel(spec: AgentSpec, key: string): string {
  const job = spec.missions.find((m) => m.opening === key);
  if (job) return w.lines.openingOf(job.label);
  const known = w.lines.names[key];
  if (known) return known;
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const PATH = /^lines\.([a-z0-9_]+)\.text\.([\w-]+)$/;
type Proposal = { lang: Lang; items: [string, string][] };

export function Lines({ s }: { s: Studio }) {
  const { spec } = s;
  const first = spec.languages[0]!;
  const keys = Object.keys(spec.lines);
  const lacks = (k: string, l: Lang) => !spec.lines[k]!.text[l];
  const ordered = [...keys.filter((k) => spec.languages.some((l) => lacks(k, l))), ...keys.filter((k) => !spec.languages.some((l) => lacks(k, l)))]; // what needs attention first
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const draft = useMutation({
    mutationFn: async (lang: Lang) => {
      await s.flush();
      const texts = Object.fromEntries(keys.filter((k) => lacks(k, lang) && spec.lines[k]!.text[first]).slice(0, 60).map((k) => [`lines.${k}.text.${lang}`, spec.lines[k]!.text[first]!])); // 60 at a time
      const r = await call('POST', `/api/v1/agents/${s.id}/draft-help`, DraftHelpReply, { kind: 'translate', from: first, to: lang, texts });
      setProposal({ lang, items: Object.entries(r.texts) });
    },
  });
  const use = () => {
    s.edit((sp) => { for (const [path, text] of proposal!.items) { const m = PATH.exec(path); if (m && sp.lines[m[1]!]) sp.lines[m[1]!]!.text[m[2] as Lang] = text; } });
    setProposal(null);
  };

  if (!keys.length) return <p className="quiet">{w.lines.none}</p>;
  return (
    <div className="stack">
      <p className="quiet" style={{ margin: 0 }}>{w.lines.line}</p>
      <div className="row">
        {spec.languages.slice(1).filter((l) => keys.some((k) => lacks(k, l) && spec.lines[k]!.text[first])).map((l) => (
          <Button key={l} busy={draft.isPending && draft.variables === l} onClick={() => draft.mutate(l)}>{w.lines.draft(langName(l))}</Button>
        ))}
      </div>
      <ErrorLine error={draft.error} />
      {proposal && (
        <div className="pane stack" style={{ padding: 'var(--pad)' }}>
          <p style={{ margin: 0 }}>{w.lines.proposal(langName(proposal.lang))}</p>
          <ul className="list">{proposal.items.map(([path, text]) => <li key={path}><span className="small quiet">{lineLabel(spec, PATH.exec(path)?.[1] ?? '')}</span><LangText lang={proposal.lang}>{text}</LangText></li>)}</ul>
          <div className="row"><Button kind="primary" onClick={use}>{w.lines.use}</Button><Button onClick={() => setProposal(null)}>{w.lines.discard}</Button></div>
        </div>
      )}
      {ordered.map((k) => (
        <fieldset key={k}>
          <legend>{lineLabel(spec, k)}</legend>
          {spec.languages.map((l) => {
            const text = spec.lines[k]!.text[l] ?? '';
            return (
              <div key={l} className="row" style={{ alignItems: 'start' }}>
                <span className="small quiet" style={{ width: 72, paddingTop: 12 }}>{langName(l)}</span>
                <div style={{ flex: '1 1 260px' }}>
                  <LangField lang={l} hideLabel label={w.lines.inLang(lineLabel(spec, k), langName(l))} data-path={`lines.${k}.text.${l}`} value={text} maxLength={600}
                    onChange={(e) => { const v = e.target.value; s.edit((sp) => { const x = sp.lines[k]!.text; if (v) x[l] = v; else delete x[l]; }); }} /> {/* empty means missing: a line may not hold an empty text */}
                </div>
                <span style={{ paddingTop: 12, minWidth: 80 }}>{!text && <Status tone="bad">{w.lines.missing}</Status>}</span>
              </div>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}
