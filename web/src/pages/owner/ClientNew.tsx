import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import type { z } from 'zod';
import { Industry, TenantCreate, TenantCreated } from '@contracts/api.ts';
import { Feature, PlanList, type PlanOverrides } from '@contracts/billing.ts';
import { LANGS, LANGS_READY, type Lang } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Check, Field, QueryState, SelectField } from '../../ui/controls.tsx';
import { ErrorLine, newKey, slugOf, useIsOwner } from './common.tsx';

export type Plan = z.infer<typeof PlanList>['items'][number];
type Overrides = z.infer<typeof PlanOverrides>;
type Feat = z.infer<typeof Feature>;

// What a plan does not say is what every client gets from the database (doc 04, tenant_limits).
// shortcut: copied here; read them from the plan once a plan always carries every limit.
const BASE_LIMITS = { max_concurrent_calls: 2, inbound_reserved_lines: 0, max_daily_calls: 500, max_agents: 2, max_users: 3, max_leads: 10_000, max_call_seconds: 300, recording_retention_days: 90, languages: ['en-IN', 'te-IN', 'hi-IN'] as Lang[], features: ['campaigns', 'inbound', 'ocr'] as Feat[] };
type LimitKey = 'max_concurrent_calls' | 'inbound_reserved_lines' | 'max_daily_calls' | 'max_agents' | 'max_users' | 'max_leads' | 'max_call_seconds' | 'recording_retention_days';
type Num = { key: 'monthly_price_paise' | 'monthly_credits' | LimitKey; label: string; scale: number };
const NUMS: Num[] = [
  { key: 'monthly_price_paise', label: ownerText.form.price, scale: 100 }, { key: 'monthly_credits', label: ownerText.form.credits, scale: 1 },
  { key: 'max_concurrent_calls', label: ownerText.form.lines, scale: 1 }, { key: 'inbound_reserved_lines', label: ownerText.form.reserved, scale: 1 }, { key: 'max_daily_calls', label: ownerText.form.daily, scale: 1 },
  { key: 'max_agents', label: ownerText.form.agents, scale: 1 }, { key: 'max_users', label: ownerText.form.users, scale: 1 }, { key: 'max_leads', label: ownerText.form.leads, scale: 1 },
  { key: 'max_call_seconds', label: ownerText.form.length, scale: 1 }, { key: 'recording_retention_days', label: ownerText.form.retention, scale: 1 },
];
const FEATURES = Feature.options;
const isTerm = (k: Num['key']): k is 'monthly_price_paise' | 'monthly_credits' => k === 'monthly_price_paise' || k === 'monthly_credits';
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
const baseOf = (p: Plan) => ({ monthly_price_paise: p.monthly_price_paise, monthly_credits: p.monthly_credits, ...BASE_LIMITS, ...p.limits });

/** The plan picked, and only what was changed from it. Overrides that are sent are exactly the marked fields (02 section 4.2). */
export function usePlanEdit(plans: Plan[], start?: { planId: string; overrides: Overrides }) {
  const o = start?.overrides;
  const [planId, setPlanId] = useState(start?.planId ?? '');
  const [raw, setRaw] = useState<Record<string, string>>(() => Object.fromEntries(NUMS.flatMap((n) => { const v = isTerm(n.key) ? o?.[n.key] : o?.limits?.[n.key]; return v === undefined ? [] : [[n.key, String(v / n.scale)]]; })));
  const [langs, setLangs] = useState<Lang[] | null>(o?.limits?.languages ?? null);
  const [feats, setFeats] = useState<Feat[] | null>(o?.limits?.features ?? null);
  const plan = plans.find((p) => p.id === planId) ?? null;
  const base = plan ? baseOf(plan) : null;
  const shown = (k: Num) => raw[k.key] ?? (base ? String((base[k.key] ?? 0) / k.scale) : '');
  const changed = (k: Num) => !!base && raw[k.key] !== undefined && raw[k.key] !== '' && Math.round(Number(raw[k.key]) * k.scale) !== base[k.key];
  const langsNow = langs ?? base?.languages ?? [];
  const featsNow = feats ?? base?.features ?? [];
  const langsChanged = !!base && !same(langsNow, base.languages);
  const featsChanged = !!base && !same(featsNow, base.features);

  const overrides = (): Overrides => {
    const out: Record<string, unknown> = {}, limits: Record<string, unknown> = {};
    for (const k of NUMS) if (changed(k)) (isTerm(k.key) ? out : limits)[k.key] = Math.round(Number(raw[k.key]) * k.scale);
    if (langsChanged) limits.languages = LANGS.filter((l) => langsNow.includes(l));
    if (featsChanged) limits.features = FEATURES.filter((f) => featsNow.includes(f));
    if (Object.keys(limits).length) out.limits = limits;
    return out as Overrides;
  };
  const choose = (id: string) => { setPlanId(id); setRaw({}); setLangs(null); setFeats(null); };
  const toggle = <T extends string>(now: T[], set: (v: T[]) => void, v: T, on: boolean) => set(on ? [...now, v] : now.filter((x) => x !== v));
  return { planId, plan, choose, shown, changed, set: (k: string, v: string) => setRaw({ ...raw, [k]: v }), langsNow, featsNow, langsChanged, featsChanged, overrides,
    toggleLang: (l: Lang, on: boolean) => toggle(langsNow, setLangs, l, on), toggleFeat: (f: Feat, on: boolean) => toggle(featsNow, setFeats, f, on) };
}

/** Plan picker and every value the plan fills in, each changeable for this client only. */
export function PlanFields({ s, plans }: { s: ReturnType<typeof usePlanEdit>; plans: Plan[] }) {
  return (
    <div className="stack">
      <SelectField label={ownerText.form.choosePlan} value={s.planId} onChange={(e) => s.choose(e.target.value)}>
        <option value="">{ownerText.form.none}</option>
        {plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </SelectField>
      {s.plan && (
        <>
          <div className="grid">
            {NUMS.map((k) => <Field key={k.key} label={k.label} type="number" min={0} value={s.shown(k)} onChange={(e) => s.set(k.key, e.target.value)} help={s.changed(k) ? ownerText.onlyThisClient : undefined} />)}
          </div>
          <fieldset>
            <legend>{ownerText.form.languages}</legend>
            <div className="grid">{LANGS.map((l) => <Check key={l} type="checkbox" label={ownerText.langs[l]} note={(LANGS_READY as readonly string[]).includes(l) ? undefined : ownerText.form.beta} checked={s.langsNow.includes(l)} onChange={(e) => s.toggleLang(l, e.target.checked)} />)}</div>
            {s.langsChanged && <p className="small quiet" style={{ margin: 0 }}>{ownerText.onlyThisClient}</p>}
          </fieldset>
          <fieldset>
            <legend>{ownerText.form.features}</legend>
            <div className="grid">{FEATURES.map((f) => <Check key={f} type="checkbox" label={ownerText.features[f]} checked={s.featsNow.includes(f)} onChange={(e) => s.toggleFeat(f, e.target.checked)} />)}</div>
            {s.featsChanged && <p className="small quiet" style={{ margin: 0 }}>{ownerText.onlyThisClient}</p>}
          </fieldset>
        </>
      )}
    </div>
  );
}

const phoneOf = (v: string) => { const x = v.replace(/[\s-]/g, ''); return /^\d{10}$/.test(x) ? `+91${x}` : x; };

function Form({ plans }: { plans: Plan[] }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const s = usePlanEdit(plans);
  const [key] = useState(newKey);
  const [f, setF] = useState({ name: '', industry: 'other', timezone: 'Asia/Kolkata', language: 'en-IN', adminName: '', adminEmail: '', adminPhone: '' });
  const [startNow, setStartNow] = useState(true);
  const [problem, setProblem] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const create = useMutation({
    mutationFn: (b: z.input<typeof TenantCreate>) => call('POST', '/api/v1/owner/tenants', TenantCreated, b, { idempotencyKey: key }),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['owner', 'tenants'] }); void nav({ to: `/owner/clients/${r.tenant_id}` }); },
  });
  const language = s.plan && !s.langsNow.includes(f.language as Lang) ? (s.langsNow[0] ?? f.language) : f.language;

  function submit(e: FormEvent) {
    e.preventDefault();
    const why = f.name.trim().length < 2 ? ownerText.form.needName : !f.adminName.trim() || !f.adminEmail.trim() ? ownerText.form.needAdmin : startNow && !s.plan ? ownerText.form.needPlan : s.plan && !s.langsNow.length ? ownerText.form.needLanguage : '';
    setProblem(why);
    if (why) return;
    // shortcut: the web address name comes from the business name; a clash is answered by the server as "conflict" and shown as it is
    create.mutate({ name: f.name.trim(), slug: slugOf(f.name), industry: f.industry as z.infer<typeof Industry>, timezone: f.timezone, default_language: language as Lang,
      admin: { email: f.adminEmail.trim(), full_name: f.adminName.trim(), ...(f.adminPhone.trim() && { phone_e164: phoneOf(f.adminPhone) }) },
      plan_id: startNow ? s.planId : null, plan_overrides: startNow ? s.overrides() : {} });
  }

  return (
    <form className="pane stack" style={{ padding: 'var(--pad)', gap: 28 }} onSubmit={submit} noValidate>
      <fieldset>
        <legend>{ownerText.form.business}</legend>
        <div className="grid">
          <Field label={ownerText.form.name} value={f.name} onChange={set('name')} />
          <SelectField label={ownerText.form.industry} value={f.industry} onChange={set('industry')}>{Industry.options.map((i) => <option key={i} value={i}>{ownerText.industries[i]}</option>)}</SelectField>
          <Field label={ownerText.form.timezone} value={f.timezone} onChange={set('timezone')} />
          <SelectField label={ownerText.form.language} value={language} onChange={set('language')}>
            {LANGS.filter((l) => !s.plan || s.langsNow.includes(l)).map((l) => <option key={l} value={l}>{ownerText.langs[l]}</option>)}
          </SelectField>
        </div>
      </fieldset>
      <fieldset>
        <legend>{ownerText.form.admin}</legend>
        <p className="quiet small" style={{ margin: 0 }}>{ownerText.form.adminHelp}</p>
        <div className="grid">
          <Field label={ownerText.form.adminName} value={f.adminName} onChange={set('adminName')} autoComplete="off" />
          <Field label={ownerText.form.adminEmail} type="email" value={f.adminEmail} onChange={set('adminEmail')} autoComplete="off" />
          <Field label={ownerText.form.adminPhone} type="tel" value={f.adminPhone} onChange={set('adminPhone')} autoComplete="off" />
        </div>
      </fieldset>
      <fieldset>
        <legend>{ownerText.form.plan}</legend>
        <PlanFields s={s} plans={plans} />
      </fieldset>
      <fieldset>
        <legend>{ownerText.form.start}</legend>
        <Check type="radio" name="start" label={ownerText.form.today} checked={startNow} onChange={() => setStartNow(true)} />
        <Check type="radio" name="start" label={ownerText.form.later} checked={!startNow} onChange={() => setStartNow(false)} />
        {!startNow && <p className="quiet small" style={{ margin: 0 }}>{ownerText.form.laterHelp}</p>}
      </fieldset>
      {problem && <p role="alert" className="notice" style={{ margin: 0 }}>{problem}</p>}
      <ErrorLine error={create.error} />
      <div><Button type="submit" kind="primary" busy={create.isPending}>{ownerText.form.create}</Button></div>
    </form>
  );
}

export function ClientNew() {
  const owner = useIsOwner();
  const q = useQuery({ queryKey: ['owner', 'plans'], queryFn: () => call('GET', '/api/v1/owner/plans', PlanList), enabled: owner });
  return (
    <div className="stack">
      <h1>{ownerText.form.title}</h1>
      {owner ? <QueryState q={q}>{(d) => <Form plans={d.items.filter((p) => p.active)} />}</QueryState> : <p className="quiet">{t.errors.noAccess}</p>}
    </div>
  );
}
