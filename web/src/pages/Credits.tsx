import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { CreditHistory, CreditKind, CreditUsage } from '@contracts/billing.ts';
import { call, UiError } from '../api.ts';
import { getAccessToken, getTenantId } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { CreditsBar, useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { Button, Field, QueryState, SelectField } from '../ui/controls.tsx';
import { Credits, formatCredits, formatDay, formatMoney, formatWhen, When } from '../ui/format.tsx';
import { Table } from '../ui/Table.tsx';

const BYS = ['agent', 'campaign', 'mission', 'channel', 'day'] as const;
const KINDS = CreditKind.options;
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const signed = (n: number) => (n < 0 ? `−${formatCredits(-n)}` : n > 0 ? `+${formatCredits(n)}` : '0');
const quiet = { margin: 0 } as const;

function Plan() {
  const s = useCreditsSummary().data;
  if (!s) return null;
  if (s.status === 'not_started' || !s.plan_name) return <p className="quiet" style={quiet}>{t.credits.page.none}</p>;
  const x = s.terms, l = s.limits;
  return (
    <div className="stack">
      <p style={quiet} className="nums">{t.credits.page.planLine(s.plan_name, formatMoney(s.monthly_price_paise ?? 0), s.renews_on ? formatDay(s.renews_on) : null)} <Credits n={s.monthly_credits} /> {t.credits.page.perMonth}.{s.next_plan_name && ` ${t.credits.page.next(s.next_plan_name)}`}</p>
      {x && <p style={quiet}>{t.credits.page.buys(Math.round((x.pulse_seconds / x.credits_per_pulse) * 10) / 10, x.credits_per_ocr_page, x.credits_per_whatsapp, x.credits_per_sms, x.credits_per_chat_reply)}</p>}
      <p className="quiet" style={quiet}>
        {[t.credits.page.lines(l.max_concurrent_calls), t.credits.page.agents(l.max_agents), t.credits.page.people(l.max_users)].join(', ')}. {l.languages.map((x) => t.langs[x]).join(', ')}. {l.features.map((f) => t.features[f]).join(', ')}.
      </p>
    </div>
  );
}

function Used() {
  const summary = useCreditsSummary();
  const s = summary.data;
  const [by, setBy] = useState<(typeof BYS)[number]>('agent');
  // this month = the plan month: from one month before the renewal day, or the first of the calendar month before a plan has a date
  const end = s?.renews_on ? new Date(`${s.renews_on}T00:00:00`) : null;
  const from = end ? iso(new Date(end.getFullYear(), end.getMonth() - 1, end.getDate())) : iso(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const to = iso(new Date());
  const q = useQuery({ queryKey: ['credits', 'usage', by, from, to], queryFn: () => call('GET', `/api/v1/credits/usage?from=${from}&to=${to}&by=${by}`, CreditUsage), enabled: !summary.isPending }); // the range needs the plan month; a failed summary falls back to the calendar month
  return (
    <div className="stack">
      <SelectField label={t.credits.page.by} value={by} onChange={(e) => setBy(e.target.value as typeof by)}>
        {BYS.map((b) => <option key={b} value={b}>{t.credits.page.bys[b]}</option>)}
      </SelectField>
      <QueryState q={q} isEmpty={(d) => !d.items.length} empty={<p className="quiet" style={quiet}>{t.credits.page.usedEmpty}</p>}>
        {(d) => (
          <>
            <Table caption={t.credits.page.usedCaption} rowKey={(r) => r.key} rows={d.items} columns={[
              { key: 'l', header: t.credits.page.what, cell: (r) => r.label }, { key: 'c', header: t.credits.page.credits, cell: (r) => formatCredits(r.credits), numeric: true },
              { key: 'n', header: t.credits.page.calls, cell: (r) => formatCredits(r.calls), numeric: true }, { key: 'm', header: t.credits.page.minutes, cell: (r) => formatCredits(Math.round(r.minutes)), numeric: true },
            ]} />
            <p style={quiet}><strong>{t.credits.page.total} <Credits n={d.total} /></strong></p>
          </>
        )}
      </QueryState>
    </div>
  );
}

function History() {
  const [f, setF] = useState({ kind: '', from: '', to: '' });
  const [problem, setProblem] = useState<unknown>(null);
  const qs = (cursor?: string) => new URLSearchParams({ ...(f.kind && { kind: f.kind }), ...(f.from && { from: f.from }), ...(f.to && { to: f.to }), ...(cursor && { cursor }) }).toString();
  const q = useInfiniteQuery({
    queryKey: ['credits', 'history', f], initialPageParam: '',
    queryFn: ({ pageParam }) => call('GET', `/api/v1/credits/history?limit=50&${qs(pageParam)}`, CreditHistory),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  // A plain link cannot carry the sign-in, so the file is fetched and handed to the browser.
  async function download() {
    setProblem(null);
    try {
      const tenant = getTenantId(), token = await getAccessToken();
      const res = await fetch(`/api/v1/credits/history.csv?${qs()}`, { headers: { ...(token && { authorization: `Bearer ${token}` }), ...(tenant && { 'x-tenant-id': tenant }) } });
      if (!res.ok) throw new UiError('internal_error', t.errors.generic);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob());
      a.download = 'credits.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) { setProblem(e instanceof UiError ? e : new UiError('network', t.errors.network)); }
  }
  return (
    <div className="stack">
      <div className="grid">
        <SelectField label={t.credits.page.kind} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
          <option value="">{t.credits.page.allKinds}</option>
          {KINDS.map((k) => <option key={k} value={k}>{t.credits.page.kinds[k]}</option>)}
        </SelectField>
        <Field label={t.credits.page.from} type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
        <Field label={t.credits.page.to} type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
      </div>
      <div><Button onClick={() => void download()}>{t.credits.page.csv}</Button></div>
      {problem instanceof UiError && <p role="alert" className="notice" style={quiet}>{problem.message}</p>}
      <QueryState q={q} isEmpty={(d) => !d.pages[0]?.items.length} empty={<p className="quiet" style={quiet}>{t.credits.page.noHistory}</p>}>
        {(d) => (
          <>
            <Table caption={t.credits.page.everyCaption} rowKey={(r) => String(r.id)} rows={d.pages.flatMap((p) => p.items)} columns={[
              { key: 'w', header: t.credits.page.when, cell: (r) => <When at={r.at} /> },
              { key: 'x', header: t.credits.page.what, cell: (r) => (r.call_id ? <Link to={`/app/calls/${r.call_id}`}>{r.what}</Link> : r.what) },
              { key: 'c', header: t.credits.page.credits, cell: (r) => signed(r.credits), numeric: true }, { key: 'b', header: '', cell: (r) => t.credits.page.bucket[r.bucket] },
            ]} />
            {q.hasNextPage && <div><Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>{t.common.loadMore}</Button></div>}
          </>
        )}
      </QueryState>
    </div>
  );
}

function Answers() {
  const r = useCreditsSummary().data?.open_request;
  const n = r && r.credits !== null ? formatCredits(r.credits) : null;
  return <p style={quiet}>{!r ? t.credits.page.noRequest : r.status === 'open' ? t.credits.page.waiting(n, formatWhen(r.created_at)) : t.credits.page.answered(n, formatWhen(r.created_at), r.reply || '—')}</p>;
}

export function CreditsPage() {
  const role = useRole();
  const reports = role === 'admin' || role === 'supervisor'; // the usage and history routes need a supervisor (06 section 4.1)
  const section = (id: string, title: string, body: ReactNode) => <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-labelledby={id}><h2 id={id}>{title}</h2>{body}</section>;
  return (
    <div className="stack">
      <h1>{t.credits.title}</h1>
      <div className="pane" style={{ padding: 'var(--pad)' }}><CreditsBar size="page" /></div>
      {section('plan-h', t.credits.page.plan, <Plan />)}
      {reports && section('used-h', t.credits.page.used, <Used />)}
      {reports && section('every-h', t.credits.page.every, <History />)}
      {section('answers-h', t.credits.page.requests, <Answers />)}
    </div>
  );
}
