import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import { PlanList, PlatformSettings, type PlanSave } from '@contracts/billing.ts';
import { Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Check, Field, QueryState, SelectField } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { formatMoney } from '../../ui/format.tsx';
import { ErrorLine } from './common.tsx';
import { Requests } from './Requests.tsx';

type Plan = z.infer<typeof PlanList>['items'][number];
type Settings = z.infer<typeof PlatformSettings>;

const PLANNING_COST_PAISE = 161; // shortcut: the planning figure of 03 section 10 (₹1.61 a connected minute), used until a plan's clients have a measured minute
const perMinute = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
const asPhone = (v: string) => { const x = v.replace(/[\s-]/g, ''); return x === '' ? null : /^\d{10}$/.test(x) ? `+91${x}` : x; };

/** [field, label, divide by when shown]. Everything else of a plan (key, limits) is sent back as it was: shortcut, limits and features are shown on the card but edited per client; upgrade when a plan itself needs new limits. */
const NUMS = [
  ['monthly_price_paise', ownerText.form.price, 100], ['monthly_credits', ownerText.form.credits, 1], ['rollover_credits_cap', ownerText.plans.rollover, 1], ['credits_per_pulse', ownerText.plans.perPulse, 1],
  ['credits_per_ocr_page', ownerText.plans.ocr, 1], ['credits_per_whatsapp', ownerText.plans.whatsapp, 1], ['credits_per_sms', ownerText.plans.sms, 1], ['credits_per_chat_reply', ownerText.plans.chat, 1], ['target_margin_pct', ownerText.plans.target, 1],
] as const;

function PlanForm({ plan, onClose, onDone }: { plan: Plan; onClose(): void; onDone(message: string): void }) {
  const qc = useQueryClient();
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(NUMS.map(([k, , d]) => [k, String(plan[k] / d)])));
  const [name, setName] = useState(plan.name);
  const [pulse, setPulse] = useState(String(plan.pulse_seconds));
  const [note, setNote] = useState(plan.internal_note);
  const [active, setActive] = useState(plan.active);
  const n = (k: string, d = 1) => Math.round(Number(v[k]) * d);
  const save = useMutation({
    mutationFn: (b: z.infer<typeof PlanSave>) => call('PATCH', `/api/v1/owner/plans/${plan.id}`, Ok, b),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['owner'] }); onDone(ownerText.plans.saved(plan.clients)); onClose(); },
  });
  const body = (): z.infer<typeof PlanSave> => ({
    key: plan.key, name: name.trim(), monthly_price_paise: n('monthly_price_paise', 100), monthly_credits: n('monthly_credits'), rollover_credits_cap: n('rollover_credits_cap'), pulse_seconds: Number(pulse) as 15 | 30 | 60, credits_per_pulse: n('credits_per_pulse'),
    credits_per_ocr_page: n('credits_per_ocr_page'), credits_per_whatsapp: n('credits_per_whatsapp'), credits_per_sms: n('credits_per_sms'), credits_per_chat_reply: n('credits_per_chat_reply'),
    limits: plan.limits, target_margin_pct: n('target_margin_pct'), internal_note: note, active,
  });

  // what a client pays for a minute: price per credit × credits a minute; ours is measured, or the planning figure
  const price = n('monthly_price_paise', 100), credits = n('monthly_credits');
  const pays = credits > 0 ? (price / credits) * (60 / Number(pulse)) * n('credits_per_pulse') : 0;
  const measured = plan.cost_per_minute_paise;
  const cost = measured ?? PLANNING_COST_PAISE;
  const keep = pays > 0 ? ((pays - cost) / pays) * 100 : null;
  const target = n('target_margin_pct');
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); save.mutate(body()); }}>
      <p className="quiet small" style={{ margin: 0 }}>{ownerText.plans.clients(plan.clients)}. {ownerText.plans.keeps}</p>
      <div className="stack">
        <p style={{ margin: 0 }}><strong>{ownerText.plans.pays(perMinute(pays))}</strong></p>
        <p className="quiet small" style={{ margin: 0 }}>{measured === null ? ownerText.plans.guess(perMinute(cost)) : ownerText.plans.cost(perMinute(cost))}</p>
        {keep !== null && <p style={{ margin: 0 }}>{ownerText.plans.keep(Math.round(keep))}</p>}
        {keep !== null && keep < target && <p className="notice" style={{ margin: 0 }}>{ownerText.plans.warn(Math.round(keep), target)}</p>}
      </div>
      <div className="grid">
        <Field label={ownerText.plans.name} value={name} onChange={(e) => setName(e.target.value)} />
        {NUMS.map(([k, label]) => <Field key={k} label={label} type="number" min={0} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />)}
        <SelectField label={ownerText.plans.pulse} value={pulse} onChange={(e) => setPulse(e.target.value)}>{[15, 30, 60].map((s) => <option key={s} value={s}>{s}</option>)}</SelectField>
      </div>
      <Field label={ownerText.plans.note} value={note} onChange={(e) => setNote(e.target.value)} />
      <Check type="checkbox" label={ownerText.plans.active} checked={active} onChange={(e) => setActive(e.target.checked)} />
      <ErrorLine error={save.error} />
      <div className="row"><Button type="submit" kind="primary" busy={save.isPending}>{ownerText.plans.save}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

function SettingsForm({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ whatsapp: s.contact_whatsapp ?? '', phone: s.contact_phone ?? '', email: s.contact_email ?? '', note: s.payment_note, low: String(s.low_credit_pct) });
  const [packs, setPacks] = useState(() => s.credit_packs.map((p) => ({ credits: String(p.credits), price: String(p.price_paise / 100) })));
  const rows = packs.length < 6 ? [...packs, { credits: '', price: '' }] : packs; // one empty row to add a pack; clear a row to remove it
  const setPack = (i: number, k: 'credits' | 'price', val: string) => setPacks(rows.map((p, j) => (j === i ? { ...p, [k]: val } : p)));
  const [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () => call('PATCH', '/api/v1/owner/settings', Ok, {
      contact_whatsapp: asPhone(f.whatsapp), contact_phone: asPhone(f.phone), contact_email: f.email.trim() || null, payment_note: f.note, low_credit_pct: Number(f.low),
      credit_packs: rows.filter((p) => p.credits.trim()).map((p) => ({ credits: Number(p.credits), price_paise: Math.round(Number(p.price) * 100) })),
    } satisfies Settings),
    onSuccess: () => { setDone(true); void qc.invalidateQueries({ queryKey: ['owner', 'settings'] }); },
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setDone(false); setF({ ...f, [k]: e.target.value }); };
  return (
    <form className="pane stack" style={{ padding: 'var(--pad)' }} onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <div className="grid">
        <Field label={ownerText.plans.contactWhatsapp} type="tel" value={f.whatsapp} onChange={set('whatsapp')} />
        <Field label={ownerText.plans.contactPhone} type="tel" value={f.phone} onChange={set('phone')} />
        <Field label={ownerText.plans.contactEmail} type="email" value={f.email} onChange={set('email')} />
        <Field label={ownerText.plans.low} type="number" min={1} max={90} value={f.low} onChange={set('low')} />
      </div>
      <Field label={ownerText.plans.payNote} value={f.note} onChange={set('note')} />
      <fieldset>
        <legend>{ownerText.plans.packs}</legend>
        <div className="grid">
          {rows.map((p, i) => (
            <div key={i} className="row">
              <Field label={ownerText.plans.packCredits(i + 1)} type="number" min={1} value={p.credits} onChange={(e) => { setDone(false); setPack(i, 'credits', e.target.value); }} />
              <Field label={ownerText.plans.packPrice(i + 1)} type="number" min={0} value={p.price} onChange={(e) => { setDone(false); setPack(i, 'price', e.target.value); }} />
            </div>
          ))}
        </div>
      </fieldset>
      <ErrorLine error={save.error} />
      {done && <p role="status" style={{ margin: 0 }}>{ownerText.plans.settingsSaved}</p>}
      <div><Button type="submit" kind="primary" busy={save.isPending}>{ownerText.plans.saveSettings}</Button></div>
    </form>
  );
}

export function Plans() {
  const [done, setDone] = useState('');
  const [editing, setEditing] = useState<Plan | null>(null);
  const plans = useQuery({ queryKey: ['owner', 'plans'], queryFn: () => call('GET', '/api/v1/owner/plans', PlanList) });
  const settings = useQuery({ queryKey: ['owner', 'settings'], queryFn: () => call('GET', '/api/v1/owner/settings', PlatformSettings) });
  return (
    <div className="stack">
      <h1>{ownerText.plans.title}</h1>
      <Requests onDone={setDone} />
      {done && <p role="status" style={{ margin: 0 }}>{done}</p>}
      <section className="stack" aria-labelledby="plans-h">
        <h2 id="plans-h">{ownerText.plans.cards}</h2>
        <QueryState q={plans}>
          {(d) => (
            <ul className="list plans">
              {d.items.map((p) => (
                <li key={p.id}>
                  <h3>{p.name}</h3>
                  <p style={{ margin: 0 }}><span className="figure">{formatMoney(p.monthly_price_paise)}</span><span className="quiet"> {ownerText.plans.month('').trim()}</span></p>
                  <p className="nums" style={{ margin: 0 }}>{ownerText.plans.credits(p.monthly_credits)}. {ownerText.plans.buys(Math.round((p.pulse_seconds / p.credits_per_pulse) * 10) / 10)}.</p>
                  <p className="quiet small" style={{ margin: 0 }}>
                    {[p.limits.max_concurrent_calls !== undefined && ownerText.plans.lines(p.limits.max_concurrent_calls), ...(p.limits.features ?? []).map((f) => ownerText.features[f])].filter(Boolean).join(', ')}
                  </p>
                  <p className="quiet small" style={{ margin: 0 }}>{ownerText.plans.clients(p.clients)}{p.active ? '' : `. ${ownerText.plans.inactive}`}</p>
                  <div><Button onClick={() => setEditing(p)}>{ownerText.plans.edit}</Button></div>
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </section>
      <Dialog open={!!editing} onClose={() => setEditing(null)} title={editing ? ownerText.plans.editTitle(editing.name) : ''}>
        {editing && <PlanForm plan={editing} onClose={() => setEditing(null)} onDone={setDone} />}
      </Dialog>
      <section className="stack" aria-labelledby="settings-h">
        <h2 id="settings-h">{ownerText.plans.settings}</h2>
        <QueryState q={settings}>{(s) => <SettingsForm s={s} />}</QueryState>
      </section>
    </div>
  );
}
