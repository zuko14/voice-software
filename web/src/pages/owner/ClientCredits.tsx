import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import type { TenantDetail } from '@contracts/api.ts';
import { CreditGrant, CreditHistory, GrantResult, RevenuePage, RevenuePatched, type RevenuePatch, type SubscriptionPatch } from '@contracts/billing.ts';
import { Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Check, Field, QueryState, SelectField } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { formatMoney, When } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';
import { ErrorLine, newKey, NF, useOnce } from './common.tsx';

type Detail = z.infer<typeof TenantDetail>;
type Invoice = z.infer<typeof RevenuePage>['items'][number];
type Kind = 'topup' | 'adjustment' | 'refund';
const signed = (n: number) => (n < 0 ? `−${NF(-n)}` : n > 0 ? `+${NF(n)}` : '0');
const GST_RATE = 0.18; // shortcut: 18% follows the price until the owner types a figure

function Give({ tenantId, onClose, onDone }: { tenantId: string; onClose(): void; onDone(message: string): void }) {
  const qc = useQueryClient();
  const [ref] = useState(() => `manual:${newKey()}`); // one reference per opened dialog: sending twice gives credits once
  const [f, setF] = useState({ kind: 'topup' as Kind, credits: '', rupees: '0', invoice: '', payment: '', note: '' });
  const [gstTyped, setGst] = useState<string | null>(null);
  const [paid, setPaid] = useState(false);
  const [problem, setProblem] = useState('');
  const once = useOnce();
  const gst = gstTyped ?? String(Math.round(Number(f.rupees) * 100 * GST_RATE) / 100);
  const send = useMutation({
    mutationFn: (b: z.input<typeof CreditGrant>) => call('POST', `/api/v1/owner/tenants/${tenantId}/credits`, GrantResult, b, { idempotencyKey: ref }),
    onSuccess: (g) => { void qc.invalidateQueries({ queryKey: ['owner'] }); onDone(g.added ? ownerText.credits.added(g.credits_left) : ownerText.credits.notAdded); onClose(); },
    onError: once.reset,
  });
  function submit() {
    const credits = Math.round(Number(f.credits)), sign = f.kind === 'refund' ? -1 : 1;
    const why = !credits ? ownerText.credits.needCredits : f.kind === 'topup' && !f.invoice.trim() && !f.payment.trim() ? ownerText.credits.needRef : '';
    setProblem(why);
    if (why) return;
    once.go(() => send.mutate({ kind: f.kind, credits: sign * Math.abs(credits), amount_paise: sign * Math.round(Number(f.rupees) * 100), gst_paise: sign * Math.round(Number(gst) * 100), invoice_no: f.invoice.trim() || null, payment_ref: f.payment.trim() || null, paid, ref, note: f.note }));
  }
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <SelectField label={ownerText.credits.giveKind} value={f.kind} onChange={set('kind')}>
        {(Object.keys(ownerText.credits.kindsGive) as Kind[]).map((k) => <option key={k} value={k}>{ownerText.credits.kindsGive[k]}</option>)}
      </SelectField>
      <Field label={ownerText.credits.amountCredits} type="number" value={f.credits} onChange={set('credits')} />
      <Field label={ownerText.requests.price} type="number" min={0} value={f.rupees} onChange={set('rupees')} />
      <Field label={ownerText.requests.gst} type="number" min={0} value={gst} onChange={(e) => setGst(e.target.value)} />
      <Field label={ownerText.requests.invoice} value={f.invoice} onChange={set('invoice')} />
      <Field label={ownerText.requests.ref} value={f.payment} onChange={set('payment')} />
      <Check type="checkbox" label={ownerText.requests.paid} checked={paid} onChange={(e) => setPaid(e.target.checked)} />
      <Field label={ownerText.credits.note} value={f.note} onChange={set('note')} />
      {problem && <p role="alert" className="notice" style={{ margin: 0 }}>{problem}</p>}
      <ErrorLine error={send.error} />
      <div className="row"><Button type="submit" kind="primary" busy={send.isPending}>{ownerText.credits.give}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

function CancelInvoice({ inv, onClose, onDone }: { inv: Invoice; onClose(): void; onDone(message: string): void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [short, setShort] = useState(false);
  const m = useMutation({
    mutationFn: () => call('PATCH', `/api/v1/owner/revenue/${inv.id}`, RevenuePatched, { canceled: true, note: reason.trim() } satisfies z.infer<typeof RevenuePatch>),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['owner'] }); onDone(r.note); onClose(); },
  });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); const ok = reason.trim().length >= 5; setShort(!ok); if (ok) m.mutate(); }}>
      <Field label={ownerText.credits.cancelWhy} value={reason} onChange={(e) => setReason(e.target.value)} error={short ? ownerText.client.reasonShort : undefined} />
      <ErrorLine error={m.error} />
      <div className="row"><Button type="submit" kind="danger" busy={m.isPending}>{ownerText.credits.cancel}</Button><Button type="button" onClick={onClose}>{ownerText.cancel}</Button></div>
    </form>
  );
}

function Invoices({ tenantId, onDone }: { tenantId: string; onDone(message: string): void }) {
  const qc = useQueryClient();
  const [canceling, setCanceling] = useState<Invoice | null>(null);
  const q = useQuery({ queryKey: ['owner', 'revenue', tenantId], queryFn: () => call('GET', `/api/v1/owner/revenue?tenant_id=${tenantId}&limit=50`, RevenuePage) });
  const paid = useMutation({
    mutationFn: (id: number) => call('PATCH', `/api/v1/owner/revenue/${id}`, RevenuePatched, { paid: true } satisfies z.infer<typeof RevenuePatch>),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['owner'] }),
  });
  return (
    <section className="stack" aria-labelledby="inv-h">
      <h2 id="inv-h">{ownerText.credits.invoices}</h2>
      <QueryState q={q} isEmpty={(d) => !d.items.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.credits.noInvoices}</p>}>
        {(d) => (
          <Table caption={ownerText.credits.invoicesCaption} rowKey={(r) => String(r.id)} rows={d.items} columns={[
            { key: 'd', header: ownerText.credits.date, cell: (r) => r.on_date }, { key: 'k', header: ownerText.credits.kind, cell: (r) => ownerText.credits.kinds[r.kind] },
            { key: 'a', header: ownerText.credits.price, cell: (r) => formatMoney(r.amount_paise), numeric: true }, { key: 'g', header: ownerText.credits.gst, cell: (r) => formatMoney(r.gst_paise), numeric: true },
            { key: 'i', header: ownerText.credits.invoiceNo, cell: (r) => r.invoice_no ?? '—' }, { key: 'p', header: ownerText.credits.ref, cell: (r) => r.payment_ref ?? '—' },
            { key: 's', header: ownerText.credits.state, cell: (r) => (r.canceled_at ? ownerText.credits.canceled : r.paid_at ? ownerText.credits.paid : ownerText.credits.unpaid) },
            { key: 'x', header: '', cell: (r) => r.canceled_at ? null : (
              <span className="row">
                {!r.paid_at && <Button busy={paid.isPending && paid.variables === r.id} onClick={() => paid.mutate(r.id)}>{ownerText.credits.markPaid}</Button>}
                <Button onClick={() => setCanceling(r)}>{ownerText.credits.cancel}</Button>
              </span>
            ) },
          ]} />
        )}
      </QueryState>
      <ErrorLine error={paid.error} />
      <Dialog open={!!canceling} onClose={() => setCanceling(null)} title={ownerText.credits.cancel}>
        {canceling && <CancelInvoice inv={canceling} onClose={() => setCanceling(null)} onDone={onDone} />}
      </Dialog>
    </section>
  );
}

function Rules({ d }: { d: Detail & { subscription: NonNullable<Detail['subscription']> } }) {
  const qc = useQueryClient();
  const s = d.subscription;
  const [renew, setRenew] = useState(s.auto_renew);
  const [message, setMessage] = useState(s.inbound_zero_mode === 'message');
  const [grace, setGrace] = useState(String(s.inbound_grace_credits));
  const [resume, setResume] = useState(s.resume_after_credits);
  const [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () => call('PATCH', `/api/v1/owner/tenants/${d.tenant.id}/subscription`, Ok, { auto_renew: renew, inbound_zero_mode: message ? 'message' : 'grace', inbound_grace_credits: Number(grace), resume_after_credits: resume } satisfies z.infer<typeof SubscriptionPatch>),
    onSuccess: () => { setDone(true); void qc.invalidateQueries({ queryKey: ['owner'] }); },
  });
  const touch = <T,>(set: (v: T) => void) => (v: T) => { setDone(false); set(v); };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <h2>{ownerText.credits.rules}</h2>
      <Check type="checkbox" label={ownerText.credits.renew} checked={renew} onChange={(e) => touch(setRenew)(e.target.checked)} />
      <Check type="checkbox" label={ownerText.credits.zeroMessage} checked={message} onChange={(e) => touch(setMessage)(e.target.checked)} />
      {!message && <Field label={ownerText.credits.graceLine} type="number" min={0} max={1000} value={grace} onChange={(e) => touch(setGrace)(e.target.value)} />}
      <Check type="checkbox" label={ownerText.credits.resume} checked={resume} onChange={(e) => touch(setResume)(e.target.checked)} />
      <ErrorLine error={save.error} />
      {done && <p role="status" style={{ margin: 0 }}>{ownerText.credits.rulesSaved}</p>}
      <div><Button type="submit" kind="primary" busy={save.isPending}>{ownerText.credits.saveRules}</Button></div>
    </form>
  );
}

/** The Credits tab of a client: balance, history, and for the owner also invoices, giving credits and the rules. `support` sees the balance and history only. */
export function ClientCredits({ d, owner }: { d: Detail; owner: boolean }) {
  const id = d.tenant.id;
  const [done, setDone] = useState('');
  const [giving, setGiving] = useState(false);
  const q = useInfiniteQuery({
    queryKey: ['owner', 'credit-history', id], initialPageParam: '',
    queryFn: ({ pageParam }) => call('GET', `/api/v1/owner/tenants/${id}/credits?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`, CreditHistory),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const s = d.subscription;
  return (
    <div className="stack">
      <p style={{ margin: 0 }} className="nums">{s ? ownerText.credits.balance(s.monthly_left, s.monthly_credits, s.extra_left) : ownerText.client.planNone}</p>
      {owner && s && <div><Button kind="primary" onClick={() => setGiving(true)}>{ownerText.credits.give}</Button></div>}
      {done && <p role="status" style={{ margin: 0 }}>{done}</p>}
      <Dialog open={giving} onClose={() => setGiving(false)} title={ownerText.credits.give}>{giving && <Give tenantId={id} onClose={() => setGiving(false)} onDone={setDone} />}</Dialog>
      {owner && <Invoices tenantId={id} onDone={setDone} />}
      <section className="stack" aria-labelledby="hist-h">
        <h2 id="hist-h">{ownerText.credits.history}</h2>
        <QueryState q={q} isEmpty={(x) => !x.pages[0]?.items.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.credits.noHistory}</p>}>
          {(x) => (
            <>
              <Table caption={ownerText.credits.historyCaption} rowKey={(r) => String(r.id)} rows={x.pages.flatMap((p) => p.items)} columns={[
                { key: 'w', header: ownerText.credits.when, cell: (r) => <When at={r.at} /> }, { key: 'x', header: ownerText.credits.what, cell: (r) => r.what },
                { key: 'c', header: ownerText.credits.amount, cell: (r) => signed(r.credits), numeric: true }, { key: 'b', header: '', cell: (r) => ownerText.credits.bucket[r.bucket] },
              ]} />
              {q.hasNextPage && <div><Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{ownerText.loadMore}</Button></div>}
            </>
          )}
        </QueryState>
      </section>
      {owner && s && <Rules d={{ ...d, subscription: s }} />}
    </div>
  );
}
