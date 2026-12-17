import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { z } from 'zod';
import { CreditAsk, RequestRow, type CreditsSummary } from '@contracts/billing.ts';
import { Ok } from '@contracts/common.ts';
import { call } from '../api.ts';
import { t } from '../i18n/en.ts';
import { Button, Check, Field } from './controls.tsx';
import { Dialog } from './Dialog.tsx';
import { formatCredits, formatMoney } from './format.tsx';
import { ContactButtons, useCreditsSummary } from './CreditsBar.tsx';

type Summary = z.infer<typeof CreditsSummary>;

function Form({ s, onClose }: { s: Summary; onClose(): void }) {
  const qc = useQueryClient();
  const open = s.open_request?.status === 'open' ? s.open_request : null;
  const start = open ? (open.credits === null ? 'contact' : s.packs.some((p) => p.credits === open.credits) ? String(open.credits) : 'other') : String((s.packs[1] ?? s.packs[0])?.credits ?? 'other');
  const [choice, setChoice] = useState(start);
  const [other, setOther] = useState(open && start === 'other' ? String(open.credits) : '');
  const [note, setNote] = useState(open?.note ?? '');
  const [resume, setResume] = useState(open?.resume_campaigns ?? true);
  const [problem, setProblem] = useState('');
  const sent = useRef(false); // a fast double click is faster than the busy button
  const done = () => { void qc.invalidateQueries({ queryKey: ['credits'] }); onClose(); };
  const send = useMutation({
    mutationFn: (b: z.input<typeof CreditAsk>) => call('POST', '/api/v1/credits/requests', RequestRow, b),
    onSuccess: done, onError: () => { sent.current = false; },
  });
  const takeBack = useMutation({ mutationFn: () => call('DELETE', `/api/v1/credits/requests/${open!.id}`, Ok), onSuccess: done });
  function submit() {
    const credits = choice === 'contact' ? null : choice === 'other' ? Number(other) : Number(choice);
    if (credits !== null && !(Number.isInteger(credits) && credits >= 1)) return setProblem(t.credits.ask.needNumber);
    setProblem('');
    if (sent.current) return;
    sent.current = true;
    send.mutate({ credits, note: note.trim(), resume_campaigns: resume });
  }
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <fieldset>
        {s.packs.map((p) => <Check key={p.credits} type="radio" name="pack" label={t.credits.ask.pack(formatCredits(p.credits), formatMoney(p.price_paise))} checked={choice === String(p.credits)} onChange={() => setChoice(String(p.credits))} />)}
        <Check type="radio" name="pack" label={t.credits.ask.other} checked={choice === 'other'} onChange={() => setChoice('other')} />
        {choice === 'other' && <Field label={t.credits.ask.howMany} type="number" min={1} step={1} value={other} onChange={(e) => setOther(e.target.value)} error={problem || undefined} />}
        <Check type="radio" name="pack" label={t.credits.ask.contactMe} checked={choice === 'contact'} onChange={() => setChoice('contact')} />
      </fieldset>
      <Field label={t.credits.ask.note} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      <Check type="checkbox" label={t.credits.ask.resume} checked={resume} onChange={(e) => setResume(e.target.checked)} />
      {(send.error || takeBack.error) && <p role="alert" className="notice" style={{ margin: 0 }}>{(send.error ?? takeBack.error)!.message}</p>}
      <div className="row">
        <Button type="submit" kind="primary" busy={send.isPending}>{t.credits.ask.send}</Button>
        {open && <Button type="button" busy={takeBack.isPending} onClick={() => takeBack.mutate()}>{t.credits.ask.takeBack}</Button>}
        <Button type="button" onClick={onClose}>{t.common.cancel}</Button>
      </div>
      <ContactButtons s={s} />
      {s.contact.payment_note && <p className="quiet small" style={{ margin: 0 }}>{s.contact.payment_note}</p>}
    </form>
  );
}

/** One small dialog: a pack, another number, or "please contact me". One request is open at a time, so opening it again edits it. */
export function RequestCredits({ open, onClose }: { open: boolean; onClose(): void }) {
  const s = useCreditsSummary().data;
  return (
    <Dialog open={open} onClose={onClose} title={s?.open_request?.status === 'open' ? t.credits.ask.changeTitle : t.credits.ask.title}>
      {s && <Form s={s} onClose={onClose} />}
    </Dialog>
  );
}
