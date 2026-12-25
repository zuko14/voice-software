import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { NumberRow, SupportSession, SupportSessionCreate, TenantDetail } from '@contracts/api.ts';
import { PlanAssigned, PlanList } from '@contracts/billing.ts';
import { Created, Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { startViewing } from '../../auth.ts';
import { t } from '../../i18n/en.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';
import { AuditTable } from './Audit.tsx';
import { ClientCredits } from './ClientCredits.tsx';
import { StatusWord } from './Clients.tsx';
import { PlanFields, usePlanEdit, type Plan } from './ClientNew.tsx';
import { ErrorLine, newKey, useIsOwner } from './common.tsx';

const ClientMoney = lazy(() => import('./ClientMoney.tsx').then((m) => ({ default: m.ClientMoney })));

type Detail = z.infer<typeof TenantDetail>;
type Tab = keyof typeof ownerText.client.tabs;

/** Anything on this page that changes something refreshes every owner list, so no screen shows an old number. */
const useRefresh = () => { const qc = useQueryClient(); return () => void qc.invalidateQueries({ queryKey: ['owner'] }); };

// ---------- dialogs ----------
function StatusDialog({ d, to, onClose }: { d: Detail; to: 'suspended' | 'active'; onClose(): void }) {
  const refresh = useRefresh();
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => call('PATCH', `/api/v1/owner/tenants/${d.tenant.id}`, Ok, { status: to, reason: reason.trim() }), onSuccess: () => { refresh(); onClose(); } });
  const suspending = to === 'suspended';
  const ready = reason.trim().length >= 5 && (!suspending || name === d.tenant.name);
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready) m.mutate(); }}>
      {suspending && <><p style={{ margin: 0 }}>{ownerText.client.suspendLine}</p><Field label={ownerText.client.typeName} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></>}
      <Field label={suspending ? ownerText.client.suspendWhy : ownerText.client.reactivateWhy} value={reason} onChange={(e) => setReason(e.target.value)} />
      <ErrorLine error={m.error} />
      <div className="row">
        <Button type="submit" kind={suspending ? 'danger' : 'primary'} disabled={!ready} busy={m.isPending}>{suspending ? ownerText.client.suspendTitle : ownerText.client.reactivateTitle}</Button>
        <Button type="button" onClick={onClose}>{ownerText.cancel}</Button>
      </div>
    </form>
  );
}

function ViewDialog({ d, onClose }: { d: Detail; onClose(): void }) {
  const nav = useNavigate();
  const [reason, setReason] = useState('');
  const [short, setShort] = useState(false);
  const m = useMutation({
    mutationFn: (b: z.infer<typeof SupportSessionCreate>) => call('POST', '/api/v1/owner/support-sessions', SupportSession, b),
    onSuccess: (s) => { startViewing({ session_id: s.id, tenant_id: s.tenant_id, tenant_name: d.tenant.name, expires_at: s.expires_at }); onClose(); void nav({ to: '/app' }); },
  });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); const r = reason.trim(); setShort(r.length < 5); if (r.length >= 5) m.mutate({ tenant_id: d.tenant.id, reason: r }); }}>
      <p style={{ margin: 0 }}>{ownerText.client.viewLine}</p>
      <Field label={ownerText.client.viewWhy} value={reason} onChange={(e) => setReason(e.target.value)} error={short ? ownerText.client.reasonShort : undefined} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{ownerText.client.viewStart}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

function DetailsDialog({ d, onClose }: { d: Detail; onClose(): void }) {
  const refresh = useRefresh();
  const [kyc, setKyc] = useState(d.tenant.kyc_status);
  const [dlt, setDlt] = useState('');
  const [reason, setReason] = useState('');
  const [short, setShort] = useState(false);
  const m = useMutation({
    mutationFn: () => call('PATCH', `/api/v1/owner/tenants/${d.tenant.id}`, Ok, { kyc_status: kyc as 'pending' | 'verified' | 'rejected', ...(dlt.trim() && { dlt_entity_id: dlt.trim() }), reason: reason.trim() }),
    onSuccess: () => { refresh(); onClose(); },
  });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); setShort(reason.trim().length < 5); if (reason.trim().length >= 5) m.mutate(); }}>
      <SelectField label={ownerText.client.kyc} value={kyc} onChange={(e) => setKyc(e.target.value)}>
        {(['pending', 'verified', 'rejected'] as const).map((k) => <option key={k} value={k}>{ownerText.client.kycStates[k]}</option>)}
      </SelectField>
      <Field label={ownerText.client.dlt} value={dlt} onChange={(e) => setDlt(e.target.value)} autoComplete="off" />
      <Field label={ownerText.client.detailsWhy} value={reason} onChange={(e) => setReason(e.target.value)} error={short ? ownerText.client.reasonShort : undefined} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{ownerText.client.detailsSave}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

// ---------- tabs ----------
function Summary({ d, owner }: { d: Detail; owner: boolean }) {
  const [dlg, setDlg] = useState<'suspend' | 'reactivate' | 'view' | 'details' | null>(null);
  const close = () => setDlg(null);
  const suspended = d.tenant.status === 'suspended';
  return (
    <div className="pane stack" style={{ padding: 'var(--pad)' }}>
      <p style={{ margin: 0 }}>{d.subscription ? ownerText.client.planName(d.subscription.plan_name) : ownerText.client.planNone}. <span className="nums">{ownerText.client.creditsLeft(d.tenant.credits_left)}.</span></p>
      <h2>{ownerText.client.goLive}</h2>
      <ul className="list">
        {d.go_live.map((g) => (
          <li key={g.key}>
            <div className="row"><Status tone={g.done ? 'ok' : 'wait'}>{g.done ? ownerText.done : ownerText.todo}</Status><span>{ownerText.client.steps[g.key]}</span></div>
            {!g.done && <span className="quiet small">{g.hint}</span>}
          </li>
        ))}
      </ul>
      <div className="row">
        {owner && <Button onClick={() => setDlg('details')}>{ownerText.client.details}</Button>}
        <Button onClick={() => setDlg('view')}>{ownerText.client.view}</Button>
        {owner && (suspended ? <Button onClick={() => setDlg('reactivate')}>{ownerText.client.reactivate}</Button> : <Button kind="danger" onClick={() => setDlg('suspend')}>{ownerText.client.suspend}</Button>)}
      </div>
      <Dialog open={dlg === 'suspend'} onClose={close} title={ownerText.client.suspendTitle}>{dlg === 'suspend' && <StatusDialog d={d} to="suspended" onClose={close} />}</Dialog>
      <Dialog open={dlg === 'reactivate'} onClose={close} title={ownerText.client.reactivateTitle}>{dlg === 'reactivate' && <StatusDialog d={d} to="active" onClose={close} />}</Dialog>
      <Dialog open={dlg === 'view'} onClose={close} title={ownerText.client.viewTitle}>{dlg === 'view' && <ViewDialog d={d} onClose={close} />}</Dialog>
      <Dialog open={dlg === 'details'} onClose={close} title={ownerText.client.detailsTitle}>{dlg === 'details' && <DetailsDialog d={d} onClose={close} />}</Dialog>
    </div>
  );
}

function PlanEditor({ d, plans }: { d: Detail; plans: Plan[] }) {
  const refresh = useRefresh();
  const s = usePlanEdit(plans, d.subscription ? { planId: d.subscription.plan_id, overrides: d.subscription.overrides } : undefined);
  const assign = useMutation({
    mutationFn: (when: 'now' | 'next_cycle') => call('POST', `/api/v1/owner/tenants/${d.tenant.id}/plan`, PlanAssigned, { plan_id: s.planId, overrides: s.overrides(), when }, { idempotencyKey: newKey() }),
    onSuccess: refresh,
  });
  return (
    <div className="pane stack" style={{ padding: 'var(--pad)' }}>
      <p style={{ margin: 0 }}>{d.subscription ? ownerText.client.started(d.subscription.cycle_start) : ownerText.client.planNone}</p>
      <p className="quiet small" style={{ margin: 0 }}>{ownerText.client.planLine}</p>
      <PlanFields s={s} plans={plans} />
      <ErrorLine error={assign.error} />
      <div className="row">
        {d.subscription
          ? <><Button kind="primary" disabled={!s.plan} busy={assign.isPending} onClick={() => assign.mutate('now')}>{ownerText.client.changeNow}</Button><Button disabled={!s.plan} busy={assign.isPending} onClick={() => assign.mutate('next_cycle')}>{ownerText.client.changeNext}</Button></>
          : <Button kind="primary" disabled={!s.plan} busy={assign.isPending} onClick={() => assign.mutate('now')}>{ownerText.client.startToday}</Button>}
      </div>
    </div>
  );
}

function PlanTab({ d, owner }: { d: Detail; owner: boolean }) {
  const q = useQuery({ queryKey: ['owner', 'plans'], queryFn: () => call('GET', '/api/v1/owner/plans', PlanList), enabled: owner });
  if (!owner) return <p style={{ margin: 0 }}>{d.subscription ? `${ownerText.client.planName(d.subscription.plan_name)}. ${ownerText.client.started(d.subscription.cycle_start)}` : ownerText.client.planNone}</p>;
  return <QueryState q={q}>{(p) => <PlanEditor d={d} plans={p.items} />}</QueryState>;
}

function NumbersTab({ d, owner }: { d: Detail; owner: boolean }) {
  const refresh = useRefresh();
  const [pick, setPick] = useState('');
  const pool = useQuery({ queryKey: ['owner', 'numbers'], queryFn: () => call('GET', '/api/v1/owner/numbers', z.array(NumberRow)), enabled: owner });
  const move = useMutation({ mutationFn: (v: { id: string; to: string | null }) => call('PATCH', `/api/v1/owner/numbers/${v.id}`, Ok, { tenant_id: v.to }), onSuccess: () => { setPick(''); refresh(); } });
  const free = (pool.data ?? []).filter((n) => n.tenant_id === null && n.status === 'active');
  return (
    <div className="stack">
      {d.numbers.length ? (
        <Table caption={ownerText.client.tabs.numbers} rowKey={(n) => n.id} rows={d.numbers} columns={[
          { key: 'n', header: ownerText.numbers.number, cell: (n) => formatPhone(n.e164) }, { key: 's', header: ownerText.numbers.series, cell: (n) => n.series },
          { key: 'p', header: ownerText.numbers.purpose, cell: (n) => ownerText.numbers.purposes[n.purpose] }, { key: 'a', header: ownerText.numbers.declared, cell: (n) => n.a2p_declared_at ?? '—' },
          ...(owner ? [{ key: 'x', header: '', cell: (n: (typeof d.numbers)[number]) => <Button onClick={() => move.mutate({ id: n.id, to: null })}>{ownerText.client.release}</Button> }] : []),
        ]} />
      ) : <p className="quiet" style={{ margin: 0 }}>{ownerText.client.noNumbers}</p>}
      {owner && (
        <QueryState q={pool}>
          {() => free.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{ownerText.client.noPool}</p> : (
            <div className="row" style={{ alignItems: 'end' }}>
              <SelectField label={ownerText.client.pool} value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">{ownerText.form.none}</option>
                {free.map((n) => <option key={n.id} value={n.id}>{formatPhone(n.e164)} · {n.series}</option>)}
              </SelectField>
              <Button kind="primary" disabled={!pick} busy={move.isPending} onClick={() => move.mutate({ id: pick, to: d.tenant.id })}>{ownerText.client.assign}</Button>
            </div>
          )}
        </QueryState>
      )}
      <ErrorLine error={move.error} />
    </div>
  );
}

function UsersTab({ d, owner }: { d: Detail; owner: boolean }) {
  const refresh = useRefresh();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', email: '', phone: '' });
  const [short, setShort] = useState(false);
  const toggle = useMutation({ mutationFn: (u: { user_id: string; disabled: boolean }) => call('PATCH', `/api/v1/owner/tenants/${d.tenant.id}/members/${u.user_id}`, Ok, { disabled: u.disabled }), onSuccess: refresh });
  const invite = useMutation({
    mutationFn: () => call('POST', `/api/v1/owner/tenants/${d.tenant.id}/admins`, Created, { email: f.email.trim(), full_name: f.name.trim(), role: 'admin', ...(f.phone.trim() && { phone_e164: f.phone.replace(/[\s-]/g, '') }) }),
    onSuccess: () => { setAdding(false); setF({ name: '', email: '', phone: '' }); refresh(); },
  });
  return (
    <div className="stack">
      <Table caption={ownerText.client.usersCaption} rowKey={(u) => u.user_id} rows={d.users} columns={[
        { key: 'n', header: ownerText.client.person, cell: (u) => u.full_name }, { key: 'e', header: ownerText.client.email, cell: (u) => u.email }, { key: 'r', header: ownerText.client.role, cell: (u) => u.role },
        { key: 's', header: ownerText.client.state, cell: (u) => (u.disabled ? ownerText.client.disabled : ownerText.client.activeUser) },
        ...(owner ? [{ key: 'x', header: '', cell: (u: (typeof d.users)[number]) => <Button onClick={() => toggle.mutate({ user_id: u.user_id, disabled: !u.disabled })}>{u.disabled ? ownerText.client.enable : ownerText.client.disable}</Button> }] : []),
      ]} />
      <ErrorLine error={toggle.error} />
      {owner && <div><Button onClick={() => setAdding(true)}>{ownerText.client.addAdmin}</Button></div>}
      <Dialog open={adding} onClose={() => setAdding(false)} title={ownerText.client.addAdmin}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); setShort(!f.name.trim() || !f.email.trim()); if (f.name.trim() && f.email.trim()) invite.mutate(); }}>
          <Field label={ownerText.form.adminName} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="off" error={short ? ownerText.form.needAdmin : undefined} />
          <Field label={ownerText.form.adminEmail} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoComplete="off" />
          <Field label={ownerText.form.adminPhone} type="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} autoComplete="off" />
          <ErrorLine error={invite.error} />
          <div className="row"><Button type="submit" kind="primary" busy={invite.isPending}>{ownerText.client.invite}</Button><Button type="button" onClick={() => setAdding(false)}>{ownerText.cancel}</Button></div>
        </form>
      </Dialog>
    </div>
  );
}

export function Client() {
  const { id } = useParams({ strict: false }) as { id: string };
  const owner = useIsOwner();
  const [tab, setTab] = useState<Tab>('summary');
  const q = useQuery({ queryKey: ['owner', 'tenant', id], queryFn: () => call('GET', `/api/v1/owner/tenants/${id}`, TenantDetail) });
  const tabs = (Object.keys(ownerText.client.tabs) as Tab[]).filter((k) => k !== 'money' || owner);
  return (
    <div className="stack">
      <QueryState q={q}>
        {(d) => {
          const body: Record<Tab, ReactNode> = {
            summary: <Summary d={d} owner={owner} />, plan: <PlanTab d={d} owner={owner} />,
            credits: <ClientCredits d={d} owner={owner} />,
            money: (
              <Suspense fallback={<p role="status" className="quiet">{t.errors.loading}</p>}>
                <ClientMoney tenantId={id} />
              </Suspense>
            ),
            numbers: <NumbersTab d={d} owner={owner} />, users: <UsersTab d={d} owner={owner} />, audit: <AuditTable tenantId={id} />,
          };
          return (
            <>
              <div className="row"><h1>{d.tenant.name}</h1><StatusWord status={d.tenant.status} /></div>
              <div role="tablist" className="tabs">
                {tabs.map((k) => <button key={k} role="tab" type="button" aria-selected={tab === k} onClick={() => setTab(k)}>{ownerText.client.tabs[k]}</button>)}
              </div>
              <div role="tabpanel">{body[tab]}</div>
            </>
          );
        }}
      </QueryState>
    </div>
  );
}
