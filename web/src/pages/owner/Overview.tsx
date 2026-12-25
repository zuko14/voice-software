import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { PlatformOverview } from '@contracts/api.ts';
import { Pnl } from '@contracts/billing.ts';
import { call } from '../../api.ts';
import { getAccessToken } from '../../auth.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { QueryState, Status } from '../../ui/controls.tsx';
import { formatMoney } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';
import { formatPct, istMonthRange } from './CostTable.tsx';
import { useIsOwner } from './common.tsx';
import { Requests } from './Requests.tsx';

const TONE = { ok: 'ok', degraded: 'wait', down: 'bad' } as const;

export function Overview() {
  const owner = useIsOwner();
  const qc = useQueryClient();
  const [done, setDone] = useState('');
  const q = useQuery({ queryKey: ['owner', 'overview'], queryFn: () => call('GET', '/api/v1/owner/overview', PlatformOverview), refetchInterval: 30_000 });

  useEffect(() => {
    let stopped = false, close = () => {};
    void (async () => {
      const [{ createClient }, { PublicConfig }, cfg] = await Promise.all([
        import('@supabase/supabase-js'),
        import('@contracts/api.ts'),
        fetch('/config.json').then((r) => r.json() as Promise<unknown>),
      ]);
      if (stopped) return;
      const c = PublicConfig.parse(cfg);
      const sb = createClient(c.supabase_url, c.supabase_anon_key, { accessToken: async () => (await getAccessToken()) ?? '' });
      const refresh = () => {
        void qc.invalidateQueries({ queryKey: ['owner', 'overview'] });
        void qc.invalidateQueries({ queryKey: ['owner', 'credit-requests'] });
      };
      const ch = sb.channel('platform:live', { config: { private: true } })
        .on('broadcast', { event: 'alert' }, refresh)
        .on('broadcast', { event: 'credit.alert' }, refresh)
        .on('broadcast', { event: 'credit.request' }, refresh)
        .subscribe();
      close = () => { void sb.removeChannel(ch); void sb.realtime.disconnect(); };
    })().catch(() => { /* falls back to 30 s polling when Realtime is unavailable */ });
    return () => { stopped = true; close(); };
  }, [qc]);

  const range = istMonthRange();
  const pnl = useQuery({ queryKey: ['owner', 'costs', 'overview', range.from, range.to], enabled: owner, retry: false, staleTime: 60_000, queryFn: () => call('GET', `/api/v1/owner/costs?from=${range.from}&to=${range.to}`, Pnl) }).data; // where the money went; without it the page still says how much

  return (
    <div className="stack">
      <h1>{ownerText.title}</h1>
      <QueryState q={q}>
        {(o) => {
          const alerts = o.alerts ?? [];
          const m = o.money_month;
          return (
            <>
              <div className="bento">
                {m && (
                  <section className="pane hero">
                    <div className="row between" style={{ alignItems: 'flex-start' }}>
                      <div>
                        <h2 style={{ fontWeight: 520 }}><Link to="/owner/costs" style={{ textDecoration: 'none' }}>{ownerText.money.title}</Link></h2>
                        <div className="figure-xl" aria-hidden="true">{formatMoney(m.profit_paise)}</div>
                      </div>
                      <div className="in-out" aria-hidden="true">
                        <div style={{ fontWeight: 560 }}>{ownerText.money.in(formatMoney(m.revenue_paise))}</div>
                        <div className="quiet">{ownerText.money.out(formatMoney(m.cost_paise))}</div>
                      </div>
                    </div>
                    <p className="sr-only">{ownerText.money.line(formatMoney(m.revenue_paise), formatMoney(m.cost_paise), formatMoney(m.profit_paise), m.margin_pct)}</p>
                    <Ribbon cost={m.cost_paise} kept={m.profit_paise} margin={m.margin_pct} pnl={pnl} />
                  </section>
                )}
                <section className={`pane stack ${m ? '' : 'wide'}`}>
                  <h2>{ownerText.attention.title}</h2>
                  {alerts.length === 0 && o.low_credits.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{ownerText.attention.none}</p> : (
                    <ul className="list">
                      {alerts.map((a) => (
                        <li key={a.key} style={{ gap: 4 }}>
                          <Status tone={a.severity === 'page' ? 'bad' : 'wait'}>{a.severity === 'page' ? ownerText.attention.page : ownerText.attention.warn}</Status>
                          <span>{a.text}</span>
                        </li>
                      ))}
                      {o.low_credits.map((c) => (
                        <li key={c.tenant_id} style={{ gap: 4 }}>
                          <Status tone={c.alert === 'zero' ? 'bad' : 'wait'}>{c.alert === 'zero' ? ownerText.attention.zero : ownerText.attention.low}</Status>
                          <span className="row between"><Link to={`/owner/clients/${c.tenant_id}`}>{c.name}</Link><span className="quiet small nums">{ownerText.attention.left(c.credits_left)}</span></span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
              {owner && <Requests onDone={setDone} />}
              {done && <p role="status" style={{ margin: 0 }}>{done}</p>}
              {pnl && pnl.clients.length > 0 && <ClientsMonth rows={pnl.clients} />}
              <section className="pane row between" style={{ padding: '16px 28px', gap: '10px 32px' }}>
                <p style={{ margin: 0 }}><strong>{ownerText.health.calls(o.active_calls, o.capacity)}</strong>, {ownerText.health.workers(o.workers.length)}</p>
                <ul className="row" style={{ listStyle: 'none', margin: 0, padding: 0, gap: '8px 28px' }}>
                  {o.providers.map((p) => <li key={p.name} className="row" style={{ gap: 10 }}><span>{p.name}</span><Status tone={TONE[p.state]}>{ownerText.health[p.state]}</Status></li>)}
                </ul>
              </section>
            </>
          );
        }}
      </QueryState>
    </div>
  );
}

type PnlData = z.infer<typeof Pnl>;
const GROUPS = [['lines', ['telephony', 'number']], ['speech', ['stt', 'tts']], ['models', ['llm', 'embedding']]] as const;

/** The money that came in as one ribbon: where it went, dark to light, and what was kept, in champagne. */
function Ribbon({ cost, kept, margin, pnl }: { cost: number; kept: number; margin: number | null; pnl: PnlData | undefined }) {
  const parts = pnl && pnl.cost.total_paise > 0
    ? (() => {
      const known = GROUPS.map(([key, services]) => ({ key: key as keyof typeof ownerText.money.parts, paise: pnl.providers.filter((p) => (services as readonly string[]).includes(p.service)).reduce((n, p) => n + p.cost_paise, 0) }));
      return [...known, { key: 'rest' as const, paise: Math.max(0, pnl.cost.total_paise - known.reduce((n, p) => n + p.paise, 0)) }];
    })()
    : [{ key: 'all' as const, paise: cost }];
  if (cost <= 0 && kept <= 0) return null;
  const swatch = (i: number) => ({ ['--swatch' as string]: `var(--cost-${i + 1})` });
  return (
    <div className="stack" style={{ marginTop: 'auto' }}>
      <div className="ribbon" aria-hidden="true">
        {parts.map((p, i) => p.paise > 0 && <span key={p.key} title={`${ownerText.money.parts[p.key]} ${formatMoney(p.paise)}`} style={{ ...swatch(i), flex: p.paise }} />)}
        {kept > 0 && <span className="kept" style={{ flex: kept }}>{margin !== null && ownerText.money.kept(margin)}</span>}
      </div>
      <ul className="key">{parts.map((p, i) => <li key={p.key} style={swatch(i)}>{ownerText.money.parts[p.key]} <b>{formatMoney(p.paise)}</b></li>)}</ul>
    </div>
  );
}

function ClientsMonth({ rows }: { rows: PnlData['clients'] }) {
  const w = ownerText.money.table;
  const state = (r: PnlData['clients'][number]) => r.profit_paise < 0 ? <Status tone="bad">{w.loss}</Status>
    : r.margin_pct === null || r.target_margin_pct === null ? null
      : r.margin_pct < r.target_margin_pct ? <Status tone="wait">{w.below}</Status> : <Status tone="ok">{w.on}</Status>;
  return (
    <section className="pane stack" style={{ padding: '26px 28px 12px' }}>
      <h2>{w.title}</h2>
      <Table caption={w.caption} rows={rows.slice(0, 8)} rowKey={(r) => r.tenant_id ?? 'own'} columns={[
        { key: 'name', header: w.client, cell: (r) => (r.tenant_id ? <Link to={`/owner/clients/${r.tenant_id}`}>{r.name}</Link> : r.name) },
        { key: 'in', header: w.in, numeric: true, cell: (r) => formatMoney(r.revenue_paise) },
        { key: 'out', header: w.out, numeric: true, cell: (r) => formatMoney(r.cost_paise + r.hosting_paise) },
        { key: 'kept', header: w.kept, numeric: true, cell: (r) => <strong>{formatMoney(r.profit_paise)}</strong> },
        { key: 'margin', header: w.margin, numeric: true, cell: (r) => (r.margin_pct === null ? '—' : formatPct(Math.round(r.margin_pct))) },
        { key: 'state', header: w.state, cell: state },
      ]} />
    </section>
  );
}
