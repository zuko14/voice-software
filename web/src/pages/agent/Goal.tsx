import { LANGS, type Lang } from '@contracts/common.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { useState } from 'react';
import { Check, Field } from '../../ui/controls.tsx';
import { EditField } from '../../ui/LangText.tsx';
import type { Studio } from './Agent.tsx';
import { langName } from './Lines.tsx';

/** "Who it is": its names, what it does, how it sounds, which languages it speaks. */
export function Goal({ s }: { s: Studio }) {
  const { spec } = s;
  const [name, setName] = useState(s.name);
  const voiced = LANGS.filter((l) => spec.voices[l] || spec.languages.includes(l)); // shortcut: a language can be added only if the draft already has a voice for it; choosing voices comes with the voice sound (P2-04)
  const toggle = (l: Lang, on: boolean) => s.edit((sp) => { sp.languages = on ? [...sp.languages, l] : sp.languages.filter((x) => x !== l); });
  return (
    <div className="stack">
      <Field label={w.who.listName} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onBlur={() => { const v = name.trim(); if (v && v !== s.name) void s.rename(v); else setName(s.name); }} />
      <EditField label={w.who.callName} data-path="persona.name" value={spec.persona.name} maxLength={40} onCommit={(v) => s.edit((sp) => { sp.persona.name = v.trim(); })} />
      <EditField label={w.who.role} value={spec.persona.role} ok={() => true} maxLength={200} onCommit={(v) => s.edit((sp) => { sp.persona.role = v; })} />
      <EditField area label={w.who.style} value={spec.persona.style} ok={() => true} maxLength={400} onCommit={(v) => s.edit((sp) => { sp.persona.style = v; })} />
      <EditField label={w.who.business} value={spec.business.name} ok={() => true} maxLength={120} onCommit={(v) => s.edit((sp) => { sp.business.name = v; })} />
      <EditField area label={w.who.summary} value={spec.business.summary} ok={() => true} maxLength={1000} onCommit={(v) => s.edit((sp) => { sp.business.summary = v; })} />
      <fieldset data-path="languages">
        <legend>{w.who.languages}</legend>
        {voiced.map((l) => <Check type="checkbox" key={l} label={langName(l)} checked={spec.languages.includes(l)} disabled={spec.languages.includes(l) && spec.languages.length === 1} onChange={(e) => toggle(l, e.target.checked)} />)}
        <span className="small quiet">{w.who.languagesHelp}</span>
      </fieldset>
      <Check type="checkbox" label={w.who.switching} checked={spec.allow_language_switch} onChange={(e) => s.edit((sp) => { sp.allow_language_switch = e.target.checked; })} />
    </div>
  );
}
