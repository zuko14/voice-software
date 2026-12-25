import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { z } from 'zod';
import { AgentList, Analytics, CampaignPage } from '@contracts/api.ts';
import { call, meQuery } from '../api.ts';
import { getTenantId } from '../auth.ts';
import { formatKeyLabel } from '../i18n/calls-en.ts';
import { homeText } from '../i18n/home-en.ts';
import { BarChart, TrendChart, type BarDatum, type TrendPoint } from '../ui/charts.tsx';
import { Button, Field, QueryState, SelectField, Status } from '../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { formatCredits, formatDay } from '../ui/format.tsx';
import { Table } from '../ui/Table.tsx';

export type ReportsSearch = {
  from?: string;
  to?: string;
  agent_id?: string;
  campaign_id?: string;
};

type AnalyticsData = z.infer<typeof Analytics>;

function localIsoDay(daysAgo = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatHour(hour: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12} ${hour < 12 ? 'am' : 'pm'}`;
}

function csvCell(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function buildReportsCsv(d: AnalyticsData, from: string, to: string): string {
  const lines: string[] = ['\uFEFFSection,Label,Metric,Value,Extra'];
  const row = (sec: string, label: string, metric: string, value: unknown, extra: unknown = '') =>
    lines.push([sec, label, metric, value, extra].map(csvCell).join(','));

  row('Totals', `${from} to ${to}`, 'Dials', d.totals.dials);
  row('Totals', `${from} to ${to}`, 'Reached', d.totals.connected);
  row('Totals', `${from} to ${to}`, 'Talked', d.totals.conversations);
  row('Totals', `${from} to ${to}`, 'Booked', d.totals.wins);
  row('Totals', `${from} to ${to}`, 'Credits', d.totals.credits);
  row('Totals', `${from} to ${to}`, 'Credits per booking', d.totals.credits_per_win ?? '');

  for (const s of d.funnel) row('Funnel', homeText.reports.steps[s.step] ?? s.step, 'Count', s.count);
  for (const day of d.by_day) row('By day', day.day, 'Dials / Reached / Booked', day.dials, `${day.connected} / ${day.wins}`);
  for (const h of d.by_hour) row('By hour', formatHour(h.hour), 'Connect rate', `${Math.round(h.connect_rate * 100)}%`, `${h.dials} calls`);
  for (const o of d.outcomes) row('Outcomes', formatKeyLabel(o.key), 'Count', o.count);
  for (const ob of d.objections) row('Objections', formatKeyLabel(ob.id), 'Count', ob.count, `${ob.won_after} won anyway`);
  for (const q of d.top_questions) row('Top questions', q.topic, 'Count', q.count, q.answered ? 'Answered' : 'No answer');
  for (const m of d.by_mission) row('By job', m.label, 'Booked / Talked', m.wins, m.credits_per_win ?? '');
  return lines.join('\r\n') + '\r\n';
}

export function ReportsPage() {
  const nav = useNavigate();
  const raw = useSearch({ strict: false }) as ReportsSearch;
  const from = raw.from || localIsoDay(29);
  const to = raw.to || localIsoDay(0);
  const agentId = raw.agent_id || '';
  const campaignId = raw.campaign_id || '';

  const role = useRole();
  const isAdmin = role === 'admin';
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary().data;
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits?.limits.features ?? mem?.features ?? [];
  const hasCampaigns = features.includes('campaigns');

  const update = (patch: Partial<ReportsSearch>) => {
    const next: ReportsSearch = { from, to, ...(agentId && { agent_id: agentId }), ...(campaignId && { campaign_id: campaignId }), ...patch };
    const clean: ReportsSearch = {};
    for (const [k, v] of Object.entries(next)) {
      if (v && v.trim()) clean[k as keyof ReportsSearch] = v.trim();
    }
    void nav({ to: '/app/reports', search: clean as never, replace: true });
  };

  const agentsQ = useQuery({
    queryKey: ['agents'],
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
    staleTime: 60_000,
  });

  const campaignsQ = useQuery({
    queryKey: ['campaigns', 'reports'],
    enabled: hasCampaigns,
    queryFn: () => call('GET', '/api/v1/campaigns?limit=100', CampaignPage),
    staleTime: 60_000,
  });

  const analyticsQ = useQuery({
    queryKey: ['analytics', 'reports', from, to, agentId, campaignId],
    queryFn: () => {
      const qs = new URLSearchParams({
        from,
        to,
        ...(agentId && { agent_id: agentId }),
        ...(campaignId && { campaign_id: campaignId }),
      }).toString();
      return call('GET', `/api/v1/analytics?${qs}`, Analytics);
    },
  });

  function downloadCsv(d: AnalyticsData) {
    const csv = buildReportsCsv(d, from, to);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `reports-${from}-to-${to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h1>{homeText.reports.title}</h1>
          {analyticsQ.data && (
            <p className="quiet" style={{ margin: 0 }}>
              {homeText.reports.summary(
                analyticsQ.data.totals.dials,
                analyticsQ.data.totals.connected,
                analyticsQ.data.totals.conversations,
                analyticsQ.data.totals.wins,
                analyticsQ.data.totals.credits_per_win,
              )}
            </p>
          )}
        </div>
        {analyticsQ.data && (
          <Button type="button" onClick={() => downloadCsv(analyticsQ.data!)}>
            {homeText.reports.exportCsv}
          </Button>
        )}
      </div>

      <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label="Report filters">
        <div className="grid">
          <Field label={homeText.reports.from} type="date" value={from} onChange={(e) => update({ from: e.target.value })} />
          <Field label={homeText.reports.to} type="date" value={to} onChange={(e) => update({ to: e.target.value })} />
          <SelectField label={homeText.reports.agent} value={agentId} onChange={(e) => update({ agent_id: e.target.value })}>
            <option value="">{homeText.reports.all}</option>
            {(agentsQ.data?.items ?? []).map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </SelectField>
          {hasCampaigns && (
            <SelectField label={homeText.reports.campaign} value={campaignId} onChange={(e) => update({ campaign_id: e.target.value })}>
              <option value="">{homeText.reports.all}</option>
              {(campaignsQ.data?.items ?? []).map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </SelectField>
          )}
        </div>
      </section>

      <QueryState q={analyticsQ}>
        {(d) => {
          const funnelBars: BarDatum[] = d.funnel.map((s) => ({
            key: s.step,
            label: homeText.reports.steps[s.step] ?? formatKeyLabel(s.step),
            value: s.count,
            tone: s.step === 'won' ? 'lamp' : 'reef',
          }));

          const dayPoints: TrendPoint[] = d.by_day.map((day) => ({
            key: day.day,
            label: formatDay(day.day),
            dials: day.dials,
            connected: day.connected,
            wins: day.wins,
          }));

          const bestHour = d.by_hour.length > 0
            ? [...d.by_hour].sort((a, b) => b.connect_rate - a.connect_rate || b.dials - a.dials)[0]!
            : null;

          const hourBars: BarDatum[] = d.by_hour.map((h) => ({
            key: String(h.hour),
            label: formatHour(h.hour),
            value: Math.round(h.connect_rate * 100),
            valueLabel: `${Math.round(h.connect_rate * 100)}%`,
            note: `${formatCredits(h.dials)} calls`,
            tone: bestHour && h.hour === bestHour.hour ? 'lamp' : 'reef',
          }));

          const outcomeBars: BarDatum[] = d.outcomes.map((o) => ({
            key: o.key,
            label: formatKeyLabel(o.key),
            value: o.count,
            tone: 'reef',
          }));

          const objectionBars: BarDatum[] = d.objections.map((ob) => ({
            key: ob.id,
            label: formatKeyLabel(ob.id),
            value: ob.count,
            valueLabel: `${ob.count} (${ob.won_after} won anyway)`,
            note: `${ob.won_after} won anyway`,
            tone: 'ember',
          }));

          const firstAgent = agentsQ.data?.items[0];

          return (
            <div className="stack">
              <div className="grid">
                <BarChart
                  title={homeText.reports.funnelTitle}
                  caption={homeText.reports.funnelCaption}
                  items={funnelBars}
                />
                <TrendChart
                  title={homeText.reports.byDayTitle}
                  caption={homeText.reports.byDayCaption}
                  points={dayPoints}
                />
              </div>

              <div className="stack">
                {bestHour && (
                  <p style={{ margin: 0 }}>
                    <strong>{homeText.reports.bestHourNote(formatHour(bestHour.hour), Math.round(bestHour.connect_rate * 100))}</strong>
                  </p>
                )}
                <div className="grid">
                  <BarChart
                    title={homeText.reports.bestHourTitle}
                    caption={homeText.reports.bestHourCaption}
                    items={hourBars}
                    labelHeader={homeText.reports.cols.hour}
                    valueHeader={homeText.reports.cols.rate}
                    noteHeader={homeText.reports.cols.dials}
                  />
                  <BarChart
                    title={homeText.reports.outcomesTitle}
                    caption={homeText.reports.outcomesCaption}
                    items={outcomeBars}
                    labelHeader={homeText.reports.cols.outcome}
                  />
                </div>
              </div>

              <div className="grid">
                <BarChart
                  title={homeText.reports.objectionsTitle}
                  caption={homeText.reports.objectionsCaption}
                  items={objectionBars}
                  labelHeader={homeText.reports.cols.objection}
                  noteHeader={homeText.reports.cols.wonAfter}
                />

                <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={homeText.reports.topQuestionsTitle}>
                  <h2>{homeText.reports.topQuestionsTitle}</h2>
                  {d.top_questions.length === 0 ? (
                    <p className="quiet small" style={{ margin: 0 }}>{homeText.reports.empty}</p>
                  ) : (
                    <Table
                      caption={homeText.reports.topQuestionsCaption}
                      rowKey={(q) => q.topic}
                      rows={d.top_questions}
                      columns={[
                        { key: 'topic', header: homeText.reports.cols.topic, cell: (q) => q.topic },
                        { key: 'count', header: homeText.reports.cols.count, numeric: true, cell: (q) => formatCredits(q.count) },
                        {
                          key: 'status',
                          header: homeText.reports.cols.status,
                          cell: (q) =>
                            q.answered ? (
                              <Status tone="ok">{homeText.reports.answered}</Status>
                            ) : (
                              <span className="row" style={{ gap: 8 }}>
                                <Status tone="wait">{homeText.reports.noAnswer}</Status>
                                {isAdmin && firstAgent && (
                                  <Link to="/app/agents/$id/knowledge" params={{ id: firstAgent.id }} className="small">
                                    {homeText.reports.teach}
                                  </Link>
                                )}
                              </span>
                            ),
                        },
                      ]}
                    />
                  )}
                </section>
              </div>

              <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={homeText.reports.speedTitle}>
                <h2>{homeText.reports.speedTitle}</h2>
                <div className="grid">
                  <div>
                    <div className="small quiet">{homeText.reports.firstAudio}</div>
                    <div className="nums" style={{ fontWeight: 600 }}>
                      {d.latency.first_audio_p50 !== null ? `${d.latency.first_audio_p50} ms` : '—'}
                      {d.latency.first_audio_p95 !== null ? ` / ${d.latency.first_audio_p95} ms` : ''}
                    </div>
                  </div>
                  <div>
                    <div className="small quiet">{homeText.reports.replyStart}</div>
                    <div className="nums" style={{ fontWeight: 600 }}>
                      {d.latency.content_p50 !== null ? `${d.latency.content_p50} ms` : '—'}
                      {d.latency.content_p95 !== null ? ` / ${d.latency.content_p95} ms` : ''}
                    </div>
                  </div>
                  <div>
                    <div className="small quiet">{homeText.reports.qualityAvg}</div>
                    <div className="nums" style={{ fontWeight: 600 }}>
                      {d.quality_avg !== null ? `${Math.round(d.quality_avg)} / 100` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="small quiet">{homeText.reports.creditsPerBooking}</div>
                    <div className="nums" style={{ fontWeight: 600 }}>
                      {d.totals.credits_per_win !== null ? `${formatCredits(d.totals.credits_per_win)} credits per booking` : '—'}
                    </div>
                  </div>
                </div>
              </section>

              <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={homeText.reports.missionsTitle}>
                <h2>{homeText.reports.missionsTitle}</h2>
                <Table
                  caption={homeText.reports.missionsCaption}
                  rowKey={(m) => `${m.agent_id}:${m.mission}`}
                  rows={d.by_mission}
                  columns={[
                    { key: 'job', header: homeText.reports.cols.job, cell: (m) => m.label },
                    { key: 'talked', header: homeText.reports.cols.talked, numeric: true, cell: (m) => formatCredits(m.conversations) },
                    { key: 'wins', header: homeText.reports.cols.wins, numeric: true, cell: (m) => formatCredits(m.wins) },
                    {
                      key: 'cpw',
                      header: homeText.reports.cols.cpw,
                      numeric: true,
                      cell: (m) => (m.credits_per_win !== null ? formatCredits(m.credits_per_win) : '—'),
                    },
                  ]}
                />
              </section>

              {hasCampaigns && (campaignsQ.data?.items.length ?? 0) > 0 && (
                <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={homeText.reports.campaignsTitle}>
                  <h2>{homeText.reports.campaignsTitle}</h2>
                  <Table
                    caption={homeText.reports.campaignsCaption}
                    rowKey={(c) => c.id}
                    rows={campaignsQ.data!.items}
                    columns={[
                      {
                        key: 'name',
                        header: homeText.reports.cols.campaign,
                        cell: (c) => <Link to="/app/campaigns/$id" params={{ id: c.id }}>{c.name}</Link>,
                      },
                      { key: 'done', header: homeText.reports.cols.dials, numeric: true, cell: (c) => formatCredits(c.done) },
                      { key: 'wins', header: homeText.reports.cols.wins, numeric: true, cell: (c) => formatCredits(c.wins) },
                      {
                        key: 'rate',
                        header: homeText.reports.cols.rate,
                        numeric: true,
                        cell: (c) => (c.connect_rate !== null ? `${Math.round(c.connect_rate * 100)}%` : '—'),
                      },
                    ]}
                  />
                </section>
              )}

              {(agentsQ.data?.items.length ?? 0) > 0 && (
                <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={homeText.reports.agentsTitle}>
                  <h2>{homeText.reports.agentsTitle}</h2>
                  <Table
                    caption={homeText.reports.agentsCaption}
                    rowKey={(a) => a.id}
                    rows={agentsQ.data!.items}
                    columns={[
                      { key: 'name', header: homeText.reports.cols.agent, cell: (a) => a.name },
                      { key: 'ver', header: homeText.reports.cols.version, numeric: true, cell: (a) => (a.live_version !== null ? `v${a.live_version}` : '—') },
                      { key: 'calls', header: homeText.reports.cols.calls7d, numeric: true, cell: (a) => formatCredits(a.calls_7d) },
                    ]}
                  />
                </section>
              )}
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
