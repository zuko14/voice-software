import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { z } from 'zod';
import { GrantResult, OwnerRequestPage, RequestDecision } from '@contracts/billing.ts';
import { call } from '../../api.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { Button, Check, Field, QueryState } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { ErrorLine, newKey, useOnce } from './common.tsx';

type Req = z.infer<typeof OwnerRequestPage>['items'][number];
const POLL_MS = 2000; // shortcut: asked every 2 s while the tab is open, so a new request shows in under 3 s; push it from the realtime channel (`platform:live`) when the web app gets a realtime client

const soundOn = () => localStorage.getItem('sound') !== 'off';
const soundListeners = new Set<() => void>();
function beep() {
  try { const c = new AudioContext(), o = c.createOscillator(); o.connect(c.destination); o.frequency.value = 880; o.start(); o.stop(c.currentTime + 0.15); } catch { /* the browser may not allow sound yet; the list still updates */ }
}

/** The open credit requests, each with one button to give the credits. Used on Overview and on Plans. */
export function Requests({ onDone }: { onDone(message: string): void }) {
  const q = useQuery({ queryKey: ['owner', 'requests'], queryFn: () => call('GET', '/api/v1/owner/credit-requests?limit=50', OwnerRequestPage), refetchInterval: POLL_MS });
  const sound = useSyncExternalStore((l) => { soundListeners.add(l); return () => { soundListeners.delete(l); }; }, soundOn);
  const [deciding, setDeciding] = useState<Req | null>(null);
  const known = useRef<Set<string> | null>(null);
  const open = (q.data?.items ?? []).filter((r) => r.status === 'open');
  useEffect(() => {
    if (!q.data) return;
    const seen = known.current;
    if (seen && open.some((r) => !seen.has(r.id)) && sound) beep();
    known.current = new Set(open.map((r) => r.id));
  });
  return (
    <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-labelledby="req-h">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 id="req-h">{ownerText.requests.title}</h2>
        <Check label={ownerText.requests.sound} checked={sound} onChange={(e) => { localStorage.setItem('sound', e.target.checked ? 'on' : 'off'); soundListeners.forEach((l) => l()); }} type="checkbox" />
      </div>
      <QueryState q={q} isEmpty={() => !open.length} empty={<p className="quiet" style={{ margin: 0 }}>{ownerText.requests.none}</p>}>
        {() => (
          <ul className="list">
            {open.map((r) => (
              <li key={r.id}>
                <div className="row"><Link to={`/owner/clients/${r.tenant_id}`}>{r.tenant_name}</Link><strong>{ownerText.requests.asked(r.credits)}</strong></div>
                {r.note && <p style={{ margin: 0 }}>{r.note}</p>}
                <p className="quiet small" style={{ margin: 0 }}>{ownerText.requests.facts(r.credits_left, r.used_30d, r.paused_campaigns)}</p>
                <div><Button kind="primary" onClick={() => setDeciding(r)}>{ownerText.requests.approve}</Button></div>
              </li>
            ))}
          </ul>
        )}
      </QueryState>
      <Dialog open={!!deciding} onClose={() => setDeciding(null)} title={ownerText.requests.dialog}>
        {deciding && <Decide r={deciding} onClose={() => setDeciding(null)} onDone={onDone} />}
      </Dialog>
    </section>
  );
}

function Decide({ r, onClose, onDone }: { r: Req; onClose(): void; onDone(message: string): void }) {
  const qc = useQueryClient();
  const [key] = useState(newKey);
  const once = useOnce();
  const price = r.suggested_price_paise ?? 0;
  const [credits, setCredits] = useState(String(r.credits ?? ''));
  const [rupees, setRupees] = useState(String(price / 100));
  const [gstTyped, setGst] = useState<string | null>(null);
  const gst = gstTyped ?? String(Math.round(Number(rupees) * 100 * 0.18) / 100); // shortcut: GST at 18% follows the price until the owner types a figure
  const [invoice, setInvoice] = useState('');
  const [ref, setRef] = useState('');
  const [paid, setPaid] = useState(false);
  const [reply, setReply] = useState('');
  const [problem, setProblem] = useState('');
  const send = useMutation({
    mutationFn: (body: z.input<typeof RequestDecision>) => call('POST', `/api/v1/owner/credit-requests/${r.id}/decision`, GrantResult, body, { idempotencyKey: key }),
    onSuccess: (g, body) => { void qc.invalidateQueries({ queryKey: ['owner'] }); onDone(body.action === 'approve' ? ownerText.requests.approved(g.resumed_campaigns) : ownerText.requests.declined); onClose(); },
    onError: once.reset,
  });
  const approve = () => once.go(() => send.mutate({ action: 'approve', credits: Number(credits), amount_paise: Math.round(Number(rupees) * 100), gst_paise: Math.round(Number(gst) * 100), invoice_no: invoice || null, payment_ref: ref || null, paid, reply }));
  const decline = () => { if (reply.trim().length < 3) return setProblem(ownerText.requests.declineNeeds); once.go(() => send.mutate({ action: 'decline', reply })); };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); approve(); }}>
      <p style={{ margin: 0 }}>{r.tenant_name}</p>
      <Field label={ownerText.requests.credits} type="number" min={1} value={credits} onChange={(e) => setCredits(e.target.value)} required />
      <Field label={ownerText.requests.price} type="number" min={0} value={rupees} onChange={(e) => setRupees(e.target.value)} />
      <Field label={ownerText.requests.gst} type="number" min={0} value={gst} onChange={(e) => setGst(e.target.value)} />
      <Field label={ownerText.requests.invoice} value={invoice} onChange={(e) => setInvoice(e.target.value)} />
      <Field label={ownerText.requests.ref} value={ref} onChange={(e) => setRef(e.target.value)} />
      <Check label={ownerText.requests.paid} type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} />
      <Field label={ownerText.requests.reply} value={reply} onChange={(e) => setReply(e.target.value)} error={problem || undefined} />
      <ErrorLine error={send.error} />
      <div className="row">
        <Button type="submit" kind="primary" busy={send.isPending}>{ownerText.requests.give}</Button>
        <Button type="button" onClick={decline} disabled={send.isPending}>{ownerText.requests.decline}</Button>
        <Button type="button" onClick={onClose}>{ownerText.cancel}</Button>
      </div>
    </form>
  );
}
