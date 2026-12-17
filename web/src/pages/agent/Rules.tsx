import { useState } from 'react';
import { Phone } from '@contracts/common.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Check } from '../../ui/controls.tsx';
import { EditField } from '../../ui/LangText.tsx';
import type { Studio } from './Agent.tsx';

const lines = (v: string) => v.split('\n').map((x) => x.trim()).filter(Boolean);

/** What the agent must always do: say it is an AI, tell people about recording, how long a call lasts, who it hands over to. */
export function Rules({ s }: { s: Studio }) {
  const { policies, transfer } = s.spec;
  const [forbidden, setForbidden] = useState(policies.forbidden_phrases.join('\n'));
  const [when, setWhen] = useState(transfer.when.join('\n'));
  return (
    <div className="stack">
      <Check type="checkbox" label={w.rules.ai} checked={policies.disclose_ai_in_opening} onChange={(e) => s.edit((sp) => { sp.policies.disclose_ai_in_opening = e.target.checked; })} />
      <Check type="checkbox" label={w.rules.record} checked={policies.record_calls} onChange={(e) => s.edit((sp) => { sp.policies.record_calls = e.target.checked; })} />
      <Check type="checkbox" label={w.rules.machine} checked={policies.leave_machine_message} onChange={(e) => s.edit((sp) => { sp.policies.leave_machine_message = e.target.checked; })} />
      <EditField label={w.rules.longest} help={w.rules.longestHelp} invalid={w.rules.longestHelp} inputMode="numeric" data-path="policies.max_call_sec" value={String(policies.max_call_sec)}
        ok={(v) => /^\d+$/.test(v) && +v >= 60 && +v <= 900} onCommit={(v) => s.edit((sp) => { sp.policies.max_call_sec = +v; })} />
      <div className="field">
        <label htmlFor="forbidden">{w.rules.forbidden}</label>
        <textarea id="forbidden" value={forbidden} onChange={(e) => { setForbidden(e.target.value); s.edit((sp) => { sp.policies.forbidden_phrases = lines(e.target.value).filter((x) => x.length >= 2); }); }} />
      </div>
      <fieldset data-path="transfer">
        <Check type="checkbox" label={w.rules.transfer} checked={transfer.enabled} onChange={(e) => s.edit((sp) => { sp.transfer.enabled = e.target.checked; })} />
        <EditField label={w.rules.transferTo} inputMode="tel" value={transfer.to ?? ''} ok={(v) => v === '' || Phone.safeParse(v).success} invalid={w.rules.transferToHelp}
          onCommit={(v) => s.edit((sp) => { sp.transfer.to = v === '' ? null : v; })} />
        <div className="field">
          <label htmlFor="when">{w.rules.transferWhen}</label>
          <textarea id="when" value={when} onChange={(e) => { setWhen(e.target.value); s.edit((sp) => { sp.transfer.when = lines(e.target.value).slice(0, 10); }); }} />
        </div>
      </fieldset>
    </div>
  );
}
