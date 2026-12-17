import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { PlatformOverview } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { getAccessToken } from '../../auth.ts';
import { ownerText } from '../../i18n/owner-en.ts';
import { QueryState, Status } from '../../ui/controls.tsx';
import { formatMoney } from '../../ui/format.tsx';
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

  return (
    <div className="stack">
      <h1>{ownerText.title}</h1>
      <QueryState q={q}>
        {(o) => {
          const alerts = o.alerts ?? [];
          return (
            <>
              <section className="stack">
                <p style={{ margin: 0 }}><strong>{ownerText.health.calls(o.active_calls, o.capacity)}</strong>, {ownerText.health.workers(o.workers.length)}</p>
                <ul className="list">
                  {o.providers.map((p) => <li key={p.name} className="row"><span>{p.name}</span><Status tone={TONE[p.state]}>{ownerText.health[p.state]}</Status></li>)}
                </ul>
              </section>
              {owner && <Requests onDone={setDone} />}
              {done && <p role="status" style={{ margin: 0 }}>{done}</p>}
              {o.money_month && (
                <section className="stack">
                  <h2><Link to="/owner/costs">{ownerText.money.title}</Link></h2>
                  <p className="nums" style={{ margin: 0 }}>{ownerText.money.line(formatMoney(o.money_month.revenue_paise), formatMoney(o.money_month.cost_paise), formatMoney(o.money_month.profit_paise), o.money_month.margin_pct)}</p>
                </section>
              )}
              <section className="stack">
                <h2>{ownerText.attention.title}</h2>
                {alerts.length === 0 && o.low_credits.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{ownerText.attention.none}</p> : (
                  <ul className="list">
                    {alerts.map((a) => (
                      <li key={a.key} className="row">
                        <Status tone={a.severity === 'page' ? 'bad' : 'wait'}>{a.severity === 'page' ? ownerText.attention.page : ownerText.attention.warn}</Status>
                        <span>{a.text}</span>
                      </li>
                    ))}
                    {o.low_credits.map((c) => (
                      <li key={c.tenant_id} className="row"><Link to={`/owner/clients/${c.tenant_id}`}>{c.name}</Link><Status tone={c.alert === 'zero' ? 'bad' : 'wait'}>{c.alert === 'zero' ? ownerText.attention.zero : ownerText.attention.low}</Status><span className="quiet small nums">{ownerText.attention.left(c.credits_left)}</span></li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          );
        }}
      </QueryState>
    </div>
  );
}
