import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { NumberCreate, NumberRow, TelephonyAccountCreate, TelephonyAccountRow, TenantPage } from '@contracts/api.ts';
import { Created } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Field, QueryState, SelectField } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';
import { ErrorLine, useIsOwner } from './common.tsx';

type Account = z.infer<typeof TelephonyAccountRow>;

function Copy({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false);
  return <Button aria-label={label} onClick={() => { void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 2000); }); }}>{done ? ownerText.copied : ownerText.copy}</Button>;
}

function AccountCard({ a }: { a: Account }) {
  return (
    <li>
      <div className="row"><strong>{a.label}</strong><span className="quiet small nums">{ownerText.numbers.authId} {a.auth_id}</span><span className="quiet small nums">{ownerText.numbers.tokenEnd(a.key_hint)}</span></div>
      <span className="small">{ownerText.numbers.agreed(a.max_concurrent_calls, a.calls_per_second)}</span>
      <p className="quiet small" style={{ margin: 0 }}>{ownerText.numbers.paste}</p>
      <div className="row"><span className="small">{ownerText.numbers.answer}</span><code className="addr">{a.application_urls.answer_url}</code><Copy label={ownerText.numbers.copyAnswer} text={a.application_urls.answer_url} /></div>
      <div className="row"><span className="small">{ownerText.numbers.hangup}</span><code className="addr">{a.application_urls.hangup_url}</code><Copy label={ownerText.numbers.copyHangup} text={a.application_urls.hangup_url} /></div>
    </li>
  );
}

function AddAccount({ onClose }: { onClose(): void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ label: '', auth_id: '', auth_token: '', lines: '', cps: '' });
  const m = useMutation({
    mutationFn: (b: z.infer<typeof TelephonyAccountCreate>) => call('POST', '/api/v1/owner/telephony-accounts', TelephonyAccountRow, b),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['owner', 'accounts'] }); onClose(); }, // closing drops the typed token with the form
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  // shortcut: how many numbers of each series Plivo allows is not asked yet (series_max stays empty); add the three fields with P1 compliance work
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); m.mutate({ tenant_id: null, label: f.label.trim(), auth_id: f.auth_id.trim(), auth_token: f.auth_token.trim(), max_concurrent_calls: Number(f.lines), calls_per_second: Number(f.cps), series_max: {} }); }}>
      <Field label={ownerText.numbers.label} value={f.label} onChange={set('label')} required />
      <Field label={ownerText.numbers.authId} value={f.auth_id} onChange={set('auth_id')} autoComplete="off" required />
      <Field label={ownerText.numbers.token} help={ownerText.numbers.tokenHelp} type="password" value={f.auth_token} onChange={set('auth_token')} autoComplete="off" required />
      <Field label={ownerText.numbers.agreedLines} type="number" min={1} value={f.lines} onChange={set('lines')} required />
      <Field label={ownerText.numbers.agreedCps} type="number" min={0.1} step="any" value={f.cps} onChange={set('cps')} required />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{ownerText.numbers.saveAccount}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

function AddNumber({ accounts, onClose }: { accounts: Account[]; onClose(): void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ account: accounts[0]?.id ?? '', e164: '', series: '140', purpose: 'promotional', declared: '' });
  const m = useMutation({
    mutationFn: (b: z.input<typeof NumberCreate>) => call('POST', '/api/v1/owner/numbers', Created, b),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['owner'] }); onClose(); },
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); m.mutate({ telephony_account_id: f.account, tenant_id: null, e164: f.e164.replace(/[\s-]/g, ''), series: f.series as z.infer<typeof NumberCreate>['series'], purpose: f.purpose as z.infer<typeof NumberCreate>['purpose'], a2p_declared_at: f.declared || null }); }}>
      <SelectField label={ownerText.numbers.account} value={f.account} onChange={set('account')}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</SelectField>
      <Field label={ownerText.numbers.e164} value={f.e164} onChange={set('e164')} placeholder="+91…" required />
      <SelectField label={ownerText.numbers.series} value={f.series} onChange={set('series')}>{NumberCreate.shape.series.options.map((s) => <option key={s} value={s}>{s}</option>)}</SelectField>
      <SelectField label={ownerText.numbers.purpose} value={f.purpose} onChange={set('purpose')}>{NumberCreate.shape.purpose.options.map((p) => <option key={p} value={p}>{ownerText.numbers.purposes[p]}</option>)}</SelectField>
      <Field label={ownerText.numbers.declared} type="date" value={f.declared} onChange={set('declared')} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="primary" busy={m.isPending}>{ownerText.numbers.save}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

export function Numbers() {
  const owner = useIsOwner();
  const [dlg, setDlg] = useState<'account' | 'number' | null>(null);
  const accounts = useQuery({ queryKey: ['owner', 'accounts'], queryFn: () => call('GET', '/api/v1/owner/telephony-accounts', z.array(TelephonyAccountRow)) });
  const numbers = useQuery({ queryKey: ['owner', 'numbers'], queryFn: () => call('GET', '/api/v1/owner/numbers', z.array(NumberRow)) });
  // shortcut: names of the first 200 clients only; a number of a later client shows "Assigned" until the list is searched by id
  const names = useQuery({ queryKey: ['owner', 'tenant-names'], queryFn: () => call('GET', '/api/v1/owner/tenants?limit=200', TenantPage) });
  const nameOf = (id: string | null) => (id === null ? ownerText.numbers.pool : (names.data?.items.find((c) => c.id === id)?.name ?? ownerText.numbers.assignedTo));
  const close = () => setDlg(null);
  return (
    <div className="stack">
      <h1>{ownerText.numbers.title}</h1>
      <section className="stack">
        <div className="row" style={{ justifyContent: 'space-between' }}><h2>{ownerText.numbers.accounts}</h2>{owner && <Button onClick={() => setDlg('account')}>{ownerText.numbers.addAccount}</Button>}</div>
        <QueryState q={accounts} isEmpty={(d) => !d.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.numbers.accountsEmpty}</p>}>
          {(d) => <ul className="list">{d.map((a) => <AccountCard key={a.id} a={a} />)}</ul>}
        </QueryState>
      </section>
      <section className="stack">
        <div className="row" style={{ justifyContent: 'space-between' }}><h2>{ownerText.numbers.list}</h2>{owner && accounts.data?.length ? <Button onClick={() => setDlg('number')}>{ownerText.numbers.add}</Button> : null}</div>
        <QueryState q={numbers} isEmpty={(d) => !d.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.numbers.empty}</p>}>
          {(d) => (
            <Table caption={ownerText.numbers.list} rowKey={(n) => n.id} rows={d} columns={[
              { key: 'n', header: ownerText.numbers.number, cell: (n) => formatPhone(n.e164) }, { key: 's', header: ownerText.numbers.series, cell: (n) => n.series },
              { key: 'p', header: ownerText.numbers.purpose, cell: (n) => ownerText.numbers.purposes[n.purpose] }, { key: 'c', header: ownerText.numbers.client, cell: (n) => nameOf(n.tenant_id) },
              { key: 'a', header: ownerText.numbers.declared, cell: (n) => n.a2p_declared_at ?? '—' }, { key: 'd', header: ownerText.numbers.scrub, cell: (n) => (n.carrier_dnd_scrub ? ownerText.yes : ownerText.no) },
              { key: 'x', header: ownerText.numbers.state, cell: (n) => n.status },
            ]} />
          )}
        </QueryState>
      </section>
      <Dialog open={dlg === 'account'} onClose={close} title={ownerText.numbers.addAccount}>{dlg === 'account' && <AddAccount onClose={close} />}</Dialog>
      <Dialog open={dlg === 'number'} onClose={close} title={ownerText.numbers.add}>{dlg === 'number' && <AddNumber accounts={accounts.data ?? []} onClose={close} />}</Dialog>
    </div>
  );
}
