import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { z } from 'zod';
import { CreditsSummary } from '@contracts/billing.ts';
import type { TenantRole } from '@contracts/common.ts';
import { call, meQuery } from '../api.ts';
import { getAccessToken, getTenantId, getViewing, subscribeTenant, subscribeViewing, viewingRaw } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { Button } from './controls.tsx';
import { formatCredits, formatDay, formatTime } from './format.tsx';

type Summary = z.infer<typeof CreditsSummary>;
const RANK: Record<TenantRole, number> = { viewer: 0, telecaller: 1, supervisor: 2, admin: 3 };

// ---------- one small request for every page, refreshed by Realtime ----------
export function useCreditsSummary() {
  const tenant = useSyncExternalStore(subscribeTenant, getTenantId);
  return useQuery({ queryKey: ['credits', 'summary', tenant], queryFn: () => call('GET', '/api/v1/credits', CreditsSummary), staleTime: 60_000 });
}

/** The person's role in the client they are working in; platform staff looking in count as nobody who may ask. */
function useMembership() {
  const me = useQuery(meQuery).data;
  const stored = useSyncExternalStore(subscribeTenant, getTenantId);
  useSyncExternalStore(subscribeViewing, viewingRaw);
  const m = me?.memberships.find((x) => x.tenant_id === stored) ?? me?.memberships[0];
  return { tenantId: m?.tenant_id ?? stored ?? undefined, name: m?.tenant_name ?? getViewing()?.tenant_name ?? '', role: m?.role ?? null, viewing: !!getViewing() };
}
export const useClientName = (): string => useMembership().name;
export function useRole(): TenantRole | null { const m = useMembership(); return m.viewing ? 'admin' : m.role; } // staff looking in may read everything the admin could
export function useCanAsk(): boolean { const m = useMembership(); return !m.viewing && !!m.role && RANK[m.role] >= RANK.supervisor; }

/** Joins the client's private channel once for the whole app. shortcut: only `credits.updated`, `document.updated`, `batch.progress` and `campaign.progress` are used; other events of the channel are ignored until a screen needs them. */
export function useCreditsLive(tenantId: string | undefined, ready: boolean): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!tenantId || !ready) return;
    let stopped = false, close = () => {};
    void (async () => {
      // loaded after the first screen: the realtime half of the SDK and full API contracts are heavy (ADR-042)
      const [{ createClient }, { PublicConfig }, cfg] = await Promise.all([
        import('@supabase/supabase-js'),
        import('@contracts/api.ts'),
        fetch('/config.json').then((r) => r.json() as Promise<unknown>),
      ]);
      if (stopped) return;
      const c = PublicConfig.parse(cfg);
      const sb = createClient(c.supabase_url, c.supabase_anon_key, { accessToken: async () => (await getAccessToken()) ?? '' });
      let first = true;
      const refresh = () => void qc.invalidateQueries({ queryKey: ['credits'] });
      const documents = () => void qc.invalidateQueries({ queryKey: ['documents'] }); // the Business Brain screen asks again (P1-12)
      const batches = () => { void qc.invalidateQueries({ queryKey: ['lead-batches'] }); void qc.invalidateQueries({ queryKey: ['leads'] }); }; // the Leads screen updates live (P3-08)
      const campaigns = () => void qc.invalidateQueries({ queryKey: ['campaigns'] }); // the Campaigns screens update live (P4-10)
      const tasks = () => void qc.invalidateQueries({ queryKey: ['tasks'] }); // the Follow-ups screen updates live (P4-17)
      const chats = () => { void qc.invalidateQueries({ queryKey: ['chats'] }); void qc.invalidateQueries({ queryKey: ['chat'] }); }; // the Chats screen updates live (P4-17)
      const calls = () => { void qc.invalidateQueries({ queryKey: ['analytics'] }); void qc.invalidateQueries({ queryKey: ['live'] }); void qc.invalidateQueries({ queryKey: ['calls'] }); refresh(); }; // Home and Calls update live (P5-08)
      const channel = sb.channel(`tenant:${tenantId}:live`, { config: { private: true } })
        .on('broadcast', { event: 'credits.updated' }, refresh)
        .on('broadcast', { event: 'document.updated' }, documents)
        .on('broadcast', { event: 'batch.progress' }, batches)
        .on('broadcast', { event: 'campaign.progress' }, campaigns)
        .on('broadcast', { event: 'task.created' }, tasks)
        .on('broadcast', { event: 'chat.updated' }, chats)
        .on('broadcast', { event: 'call.state' }, calls)
        .subscribe((status) => { if (status === 'SUBSCRIBED') { if (!first) { refresh(); documents(); batches(); campaigns(); tasks(); chats(); calls(); } first = false; } }); // after a dropped connection, what was missed is asked for once
      close = () => { void sb.removeChannel(channel); void sb.realtime.disconnect(); };
    })().catch(() => { /* without Realtime the numbers refresh when the page is opened again */ });
    return () => { stopped = true; close(); };
  }, [tenantId, ready, qc]);
}

// ---------- asking: one dialog, opened from the bar or a band ----------
let asking = false;
const askers = new Set<() => void>();
export const setAsking = (v: boolean) => { asking = v; askers.forEach((l) => l()); };
export const useAsking = (): boolean => useSyncExternalStore((l) => { askers.add(l); return () => { askers.delete(l); }; }, () => asking);

/** The owner's WhatsApp, phone and email as buttons; an empty detail has no button. WhatsApp opens with a message already written, which holds no customer's number. */
export function ContactButtons({ s }: { s: Summary }) {
  const client = useClientName();
  const asked = s.open_request?.status === 'open' ? s.open_request.credits : null;
  const text = [t.credits.contact.message(client, formatCredits(Math.max(s.available, 0))), asked !== null && t.credits.contact.asked(formatCredits(asked))].filter(Boolean).join(' ');
  const { whatsapp, phone, email } = s.contact;
  return (
    <span className="row">
      {whatsapp && <a className="btn" href={`https://wa.me/${whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">{t.credits.contact.whatsapp}</a>}
      {phone && <a className="btn" href={`tel:${phone}`}>{t.credits.contact.phone}</a>}
      {email && <a className="btn" href={`mailto:${email}?subject=${encodeURIComponent(t.credits.contact.subject(client))}&body=${encodeURIComponent(text)}`}>{t.credits.contact.email}</a>}
    </span>
  );
}

// ---------- the bar ----------


/** Plan, what is left, extra, a two-part meter, about how many calls, the renewal day, and the way to ask. `side` is small, `page` is full size. */
export function CreditsBar({ size }: { size: 'side' | 'page' }) {
  const q = useCreditsSummary();
  const canAsk = useCanAsk();
  const s = q.data;
  if (!s) return null;
  const big = size === 'page';
  const label = big ? t.credits.bar.pageLabel : t.credits.bar.label;
  if (s.status === 'not_started') return <section aria-label={label}><p className="quiet small" style={{ margin: 0 }}>{t.credits.bar.notStarted}</p></section>;
  const total = Math.max(s.monthly_credits, 1), extra = Math.max(s.extra_left, 0);
  const span = Math.max(total, s.monthly_left + extra); // the track holds this month's credits; extra credits extend it only when they do not fit
  const open = s.open_request?.status === 'open';
  const when = [s.est_calls_left !== null ? t.credits.bar.calls(formatCredits(s.est_calls_left)) : t.credits.bar.minutes(formatCredits(s.est_minutes_left)), s.renews_on && t.credits.bar.renews(formatDay(s.renews_on))].filter(Boolean).join(' · ');
  const lineStyle = { margin: 0, fontSize: big ? 20 : undefined, lineHeight: big ? '28px' : '20px' };
  return (
    <section aria-label={label} className="stack" style={{ gap: 8 }}>
      <p className={big ? '' : 'small'} style={lineStyle}>
        <Link to="/app/credits" style={{ display: 'inline', minHeight: 0, padding: 0, fontWeight: 600 }}>{s.plan_name}</Link>
        {` · ${t.credits.bar.month(formatCredits(s.monthly_left), formatCredits(s.monthly_credits))}`}
        {s.extra_left > 0 && ` · ${t.credits.bar.extra(formatCredits(s.extra_left))}`}{s.extra_left < 0 && ` · ${t.credits.bar.owed(formatCredits(-s.extra_left))}`}
      </p>
      <div className="meter-track" aria-hidden="true">
        <span className="meter-month" style={{ width: `${(s.monthly_left / span) * 100}%` }} />
        <span className="meter-extra" style={{ width: `${(extra / span) * 100}%` }} />
      </div>
      <meter min={0} max={span} value={Math.min(s.monthly_left + extra, span)} aria-label={t.credits.bar.meter(formatCredits(s.monthly_left), formatCredits(s.monthly_credits), formatCredits(s.extra_left))} style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }} />
      <p className="quiet small" style={{ margin: 0 }}>{when}</p>
      {canAsk
        ? <div><Button kind={s.alert === 'none' ? 'plain' : 'primary'} onClick={() => setAsking(true)}>{open ? t.credits.bar.change : t.credits.bar.request}</Button></div>
        : <p className="quiet small" style={{ margin: 0 }}>{t.credits.bar.askWho}</p>}
    </section>
  );
}

// ---------- the band across the top of every /app page ----------
const DAY = 86_400_000;
const closedKey = (tenant: string | null) => `credits-low-closed:${tenant ?? ''}`;
const TONE = { alarm: 'var(--alarm)', lamp: 'var(--lamp)', reef: 'var(--reef)' } as const;

/** "Granted": the moment an open request is answered and credits arrive, seen as a change between two summaries. Shown for 10 s. */
function useGranted(s: Summary | undefined): { added: number; resume: boolean } | null {
  const prev = useRef<Summary | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const [g, setG] = useState<{ added: number; resume: boolean } | null>(null);
  useEffect(() => {
    const p = prev.current;
    prev.current = s;
    if (!s || !p || p === s) return;
    if (p.open_request?.status === 'open' && s.open_request?.status !== 'open' && s.available > p.available) {
      window.clearTimeout(timer.current);
      setG({ added: s.available - p.available, resume: p.open_request.resume_campaigns });
      timer.current = window.setTimeout(() => setG(null), 10_000);
    }
  }, [s]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return g;
}

export function CreditsBand() {
  const s = useCreditsSummary().data;
  const canAsk = useCanAsk();
  const granted = useGranted(s);
  const tenant = useSyncExternalStore(subscribeTenant, getTenantId);
  const [, again] = useState(0);
  if (!s) return null;

  const req = s.open_request;
  const at = req ? formatTime(req.created_at) : '';
  const n = req && req.credits !== null ? formatCredits(req.credits) : null;
  const asked = req?.status === 'open' ? t.credits.band.asked(n, at) : null;
  const declined = req?.status === 'declined' ? t.credits.band.declined(n, req.reply || '—') : null;
  const lowClosed = Date.now() - Number(localStorage.getItem(closedKey(tenant))) < DAY;
  const month = s.renews_on ? new Date(new Date(`${s.renews_on}T00:00:00`).getTime() - DAY).toLocaleDateString('en-IN', { month: 'long' }) : '';

  let tone: keyof typeof TONE | null = null, role: 'status' | 'alert' = 'status', text = '', contact = false, ask = false, closable = false;
  if (granted) { tone = 'reef'; text = t.credits.band.granted(formatCredits(granted.added), granted.resume); }
  else if (s.status === 'not_started') text = t.credits.band.notStarted;
  else if (s.alert === 'zero') { tone = 'alarm'; role = 'alert'; text = [asked ?? t.credits.band.zero, declined].filter(Boolean).join(' '); contact = !!asked || !!declined; ask = !asked; }
  else if (s.alert === 'low' && !lowClosed) { tone = 'lamp'; text = [asked ?? t.credits.band.low(formatCredits(s.available), s.days_left), declined].filter(Boolean).join(' '); contact = !!asked || !!declined; ask = !asked; closable = !asked; }
  else if (asked) { text = asked; contact = true; }
  else if (s.status === 'past_due') { text = t.credits.band.pastDue(month); contact = true; }
  else if (declined) { text = declined; contact = true; }
  if (!text) return null;

  const content: ReactNode = (
    <>
      <span>{text}</span>
      {ask && (canAsk ? <Button kind="primary" onClick={() => setAsking(true)}>{t.credits.band.request}</Button> : <span className="quiet small">{t.credits.bar.askWho}</span>)}
      {contact && <ContactButtons s={s} />}
      {closable && <Button onClick={() => { localStorage.setItem(closedKey(tenant), String(Date.now())); again((x) => x + 1); }}>{t.credits.close}</Button>}
    </>
  );
  return <div role={role} className="pane row" style={{ padding: '12px 16px', marginBottom: 16, ...(tone && { borderColor: TONE[tone] }) }}>{content}</div>;
}
