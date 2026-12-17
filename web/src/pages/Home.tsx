import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import {
  AgentList,
  Analytics,
  BatchPage,
  CampaignPage,
  LiveCalls,
  NumberHealth,
  ProposalPage,
  TaskPage,
} from '@contracts/api.ts';
import { UiError, call, meQuery } from '../api.ts';
import { getTenantId, getViewing } from '../auth.ts';
import { homeText } from '../i18n/home-en.ts';
import { Button, Status } from '../ui/controls.tsx';
import { CreditsBar, setAsking, useCanAsk, useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { formatPhone, formatTime } from '../ui/format.tsx';

function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

type NeedItem = {
  id: string;
  urgency: number;
  tone: 'bad' | 'person' | 'wait';
  text: string;
  action:
    | { kind: 'button'; label: string; onClick(): void }
    | { kind: 'link'; label: string; to: string; params?: Record<string, string> };
};

export function HomePage() {
  const role = useRole();
  const viewing = Boolean(getViewing());
  const canAsk = useCanAsk();
  const meQ = useQuery(meQuery);
  const creditsQ = useCreditsSummary();

  const storedTenant = getTenantId();
  const currentMem = meQ.data?.memberships.find((m) => m.tenant_id === storedTenant) ?? meQ.data?.memberships[0];
  const features = creditsQ.data?.limits.features ?? currentMem?.features ?? [];

  const isAdmin = role === 'admin';
  const isSupOrAdmin = role === 'admin' || role === 'supervisor';
  const isTelecaller = role === 'telecaller' && !viewing;
  const isViewer = role === 'viewer' && !viewing;

  const today = localDay(0);
  const weekStart = localDay(-6);
  const prevEnd = localDay(-7);
  const prevStart = localDay(-13);

  const todayQ = useQuery({
    queryKey: ['analytics', 'home-today', today],
    queryFn: () => call('GET', `/api/v1/analytics?from=${today}&to=${today}`, Analytics),
    staleTime: 15_000,
  });

  const thisWeekQ = useQuery({
    queryKey: ['analytics', 'home-week', weekStart, today],
    queryFn: () => call('GET', `/api/v1/analytics?from=${weekStart}&to=${today}`, Analytics),
    staleTime: 30_000,
  });

  const lastWeekQ = useQuery({
    queryKey: ['analytics', 'home-prev-week', prevStart, prevEnd],
    queryFn: () => call('GET', `/api/v1/analytics?from=${prevStart}&to=${prevEnd}`, Analytics),
    staleTime: 60_000,
  });

  const agentsQ = useQuery({
    queryKey: ['agents'],
    enabled: Boolean(role),
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
    staleTime: 60_000,
  });

  const campaignsQ = useQuery({
    queryKey: ['campaigns', 'home'],
    enabled: features.includes('campaigns') && !isTelecaller,
    queryFn: () => call('GET', '/api/v1/campaigns?limit=50', CampaignPage),
    staleTime: 15_000,
  });

  const liveQ = useQuery({
    queryKey: ['live', 'home'],
    enabled: !isViewer,
    queryFn: () => call('GET', '/api/v1/live', LiveCalls),
    staleTime: 15_000,
  });

  const batchesQ = useQuery({
    queryKey: ['lead-batches', 'home'],
    enabled: isSupOrAdmin && features.includes('ocr'),
    queryFn: () => call('GET', '/api/v1/lead-batches?limit=50', BatchPage),
    staleTime: 20_000,
  });

  const tasksQ = useQuery({
    queryKey: ['tasks', 'home-open'],
    enabled: !isViewer,
    queryFn: () => call('GET', '/api/v1/tasks?status=open&limit=50', TaskPage),
    staleTime: 15_000,
  });

  const numberHealthQ = useQuery({
    queryKey: ['numbers', 'health', 'home'],
    enabled: isSupOrAdmin,
    queryFn: () => call('GET', '/api/v1/numbers/health', NumberHealth),
    staleTime: 60_000,
  });

  const proposalsQ = useQuery({
    queryKey: ['proposals', 'home-open'],
    enabled: isAdmin && features.includes('self_improvement'),
    queryFn: async () => {
      try {
        return await call('GET', '/api/v1/proposals?limit=50', ProposalPage);
      } catch (e) {
        if (e instanceof UiError && (e.code === 'not_found' || e.code === 'forbidden')) {
          return { items: [], next_cursor: null };
        }
        throw e;
      }
    },
    staleTime: 30_000,
  });

  const openTasks = tasksQ.data?.items ?? [];
  const intentCb = todayQ.data?.intents.find((x) => x.key === 'request_callback')?.count;
  const callbackCount = intentCb ?? openTasks.filter((x) => x.kind === 'callback').length;
  const dialsToday = todayQ.data?.totals.dials ?? creditsQ.data?.calls_today ?? 0;
  const talkedToday = todayQ.data?.totals.conversations ?? 0;
  const bookedToday = todayQ.data?.totals.wins ?? 0;

  const agents = agentsQ.data?.items ?? [];
  const hasLiveAgent = agents.some((a) => a.live_version !== null);
  const totalCallsWeek = thisWeekQ.data?.totals.dials ?? 0;
  const isNewClient =
    agentsQ.isSuccess
    && !hasLiveAgent
    && dialsToday === 0
    && totalCallsWeek === 0
    && (creditsQ.data?.calls_today ?? 0) === 0;

  const needItems = useMemo(() => {
    const out: NeedItem[] = [];
    const cr = creditsQ.data;

    if (isViewer || !agentsQ.isSuccess) return out;

    if (isTelecaller) {
      if (openTasks.length > 0) {
        out.push({
          id: 'telecaller-tasks',
          urgency: 1,
          tone: 'person',
          text: homeText.home.needs.telecallerTasks(openTasks.length),
          action: { kind: 'link', label: homeText.home.needs.openFollowUps, to: '/app/follow-ups' },
        });
      }
      return out;
    }

    if (isSupOrAdmin && canAsk && cr?.alert === 'zero') {
      out.push({
        id: 'credits-zero',
        urgency: 1,
        tone: 'bad',
        text: homeText.home.needs.zeroCredits,
        action: { kind: 'button', label: homeText.home.needs.requestCredits, onClick: () => setAsking(true) },
      });
    }

    if (isSupOrAdmin) {
      for (const c of campaignsQ.data?.items ?? []) {
        if (c.status === 'paused') {
          const reason = (c.pause_reason && homeText.home.pauseReasons[c.pause_reason]) || c.pause_reason || 'Paused';
          out.push({
            id: `campaign-${c.id}`,
            urgency: 2,
            tone: 'person',
            text: homeText.home.needs.pausedCampaign(c.name, reason),
            action: { kind: 'link', label: homeText.home.needs.openCampaign, to: '/app/campaigns/$id', params: { id: c.id } },
          });
        }
      }
    }

    if (isSupOrAdmin) {
      const hotUnassigned = openTasks.filter((t) => t.kind === 'hot_lead' && t.assigned_to === null);
      if (hotUnassigned.length > 0) {
        out.push({
          id: 'hot-leads',
          urgency: 3,
          tone: 'person',
          text: homeText.home.needs.hotLeads(hotUnassigned.length),
          action: { kind: 'link', label: homeText.home.needs.assignLeads, to: '/app/follow-ups' },
        });
      }
    }

    if (isSupOrAdmin && canAsk && cr?.alert === 'low') {
      out.push({
        id: 'credits-low',
        urgency: 4,
        tone: 'wait',
        text: homeText.home.needs.lowCredits(cr.available, cr.days_left),
        action: { kind: 'button', label: homeText.home.needs.requestCredits, onClick: () => setAsking(true) },
      });
    }

    if (isSupOrAdmin) {
      for (const num of numberHealthQ.data?.items ?? []) {
        if (num.state === 'tired') {
          out.push({
            id: `number-${num.number_id}`,
            urgency: 5,
            tone: 'wait',
            text: homeText.home.needs.tiredNumber(formatPhone(num.e164), num.advice),
            action: { kind: 'link', label: homeText.home.needs.checkNumbers, to: '/app/settings/$section', params: { section: 'numbers' } },
          });
        }
      }
    }

    if (isSupOrAdmin) {
      for (const b of batchesQ.data?.items ?? []) {
        const reviewCount = b.counts.review ?? 0;
        if (b.source === 'photo' && reviewCount > 0) {
          out.push({
            id: `batch-${b.id}`,
            urgency: 6,
            tone: 'person',
            text: homeText.home.needs.photoRows(reviewCount, b.label || 'photo upload'),
            action: { kind: 'link', label: homeText.home.needs.checkRows, to: '/app/leads/review/$batch', params: { batch: b.id } },
          });
        }
      }
    }

    const qTasks = openTasks.filter((t) => t.kind === 'question');
    const unansweredTop = (thisWeekQ.data?.top_questions ?? []).filter((q) => !q.answered);
    const qCount = qTasks.length > 0 ? qTasks.length : unansweredTop.reduce((sum, x) => sum + x.count, 0);
    if (isAdmin && qCount > 0) {
      out.push({
        id: 'questions',
        urgency: 7,
        tone: 'wait',
        text: homeText.home.needs.questions(qCount, unansweredTop[0]?.topic ?? null),
        action: qTasks.length > 0
          ? { kind: 'link', label: homeText.home.needs.answerQuestions, to: '/app/follow-ups' }
          : { kind: 'link', label: homeText.home.needs.answerQuestions, to: '/app/agents' },
      });
    }

    if (isAdmin) {
      const pendingProposals = (proposalsQ.data?.items ?? []).filter((p) => p.status === 'awaiting_approval');
      if (pendingProposals.length > 0) {
        out.push({
          id: 'proposals',
          urgency: 8,
          tone: 'wait',
          text: homeText.home.needs.improvements(pendingProposals.length),
          action: { kind: 'link', label: homeText.home.needs.reviewImprovements, to: '/app/improve' },
        });
      }
    }

    return out.sort((a, b) => a.urgency - b.urgency);
  }, [
    agentsQ.isSuccess,
    batchesQ.data,
    campaignsQ.data,
    canAsk,
    creditsQ.data,
    isAdmin,
    isSupOrAdmin,
    isTelecaller,
    isViewer,
    numberHealthQ.data,
    openTasks,
    proposalsQ.data,
    thisWeekQ.data,
  ]);

  const runningCampaigns = (campaignsQ.data?.items ?? []).filter((c) => c.status === 'running');
  const firstAgentId = agents[0]?.id;

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 6 }}>
        <h1>{homeText.home.title}</h1>
        <p data-testid="home-sentence" style={{ margin: 0, fontSize: 18, lineHeight: '26px' }}>
          {homeText.home.sentence(dialsToday, talkedToday, bookedToday, callbackCount)}
        </p>
      </div>

      {isNewClient ? (
        <>
          <section className="pane stack" data-testid="setup-checklist" aria-label={homeText.home.checklist.title} style={{ padding: 16 }}>
            <h2>{homeText.home.checklist.title}</h2>
            <p className="quiet" style={{ margin: 0 }}>{homeText.home.checklist.intro}</p>
            <ul className="list">
              <li className="row" style={{ justifyContent: 'space-between' }}>
                <Status tone={agents.length > 0 ? 'ok' : 'wait'}>
                  {homeText.home.checklist.steps.create}
                </Status>
                <Link to={agents.length > 0 ? '/app/agents' : '/app/welcome'} className="btn">
                  {homeText.home.checklist.actions.create}
                </Link>
              </li>
              <li className="row" style={{ justifyContent: 'space-between' }}>
                <Status tone={hasLiveAgent ? 'ok' : 'wait'}>
                  {homeText.home.checklist.steps.brain}
                </Status>
                <Link
                  to={firstAgentId ? '/app/agents/$id/knowledge' : '/app/agents'}
                  params={firstAgentId ? { id: firstAgentId } : undefined}
                  className="btn"
                >
                  {homeText.home.checklist.actions.brain}
                </Link>
              </li>
              <li className="row" style={{ justifyContent: 'space-between' }}>
                <Status tone={hasLiveAgent ? 'ok' : 'wait'}>
                  {homeText.home.checklist.steps.talk}
                </Status>
                <Link
                  to={firstAgentId ? '/app/agents/$id' : '/app/welcome'}
                  params={firstAgentId ? { id: firstAgentId } : undefined}
                  className="btn"
                >
                  {homeText.home.checklist.actions.talk}
                </Link>
              </li>
              <li className="row" style={{ justifyContent: 'space-between' }}>
                <Status tone={hasLiveAgent ? 'ok' : 'wait'}>
                  {homeText.home.checklist.steps.publish}
                </Status>
                <Link
                  to={firstAgentId ? '/app/agents/$id' : '/app/agents'}
                  params={firstAgentId ? { id: firstAgentId } : undefined}
                  className="btn"
                >
                  {homeText.home.checklist.actions.publish}
                </Link>
              </li>
              <li className="row" style={{ justifyContent: 'space-between' }}>
                <Status tone="wait">
                  {homeText.home.checklist.steps.leads}
                </Status>
                <Link to="/app/leads" className="btn">
                  {homeText.home.checklist.actions.leads}
                </Link>
              </li>
            </ul>
          </section>

          {creditsQ.data && (
            <section className="pane" style={{ padding: 16 }}>
              <CreditsBar size="page" />
            </section>
          )}
        </>
      ) : (
        <>
          {needItems.length > 0 && (
            <section className="pane stack" data-testid="needs-you" aria-label={homeText.home.needsYouTitle} style={{ padding: 16 }}>
              <h2>{homeText.home.needsYouTitle}</h2>
              <ul className="list">
                {needItems.map((item) => (
                  <li key={item.id} className="row" style={{ justifyContent: 'space-between' }}>
                    <Status tone={item.tone}>{item.text}</Status>
                    {item.action.kind === 'button' ? (
                      <Button type="button" onClick={item.action.onClick}>{item.action.label}</Button>
                    ) : (
                      <Link
                        to={item.action.to}
                        params={item.action.params as never}
                        className="btn"
                      >
                        {item.action.label}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {creditsQ.data && (
            <section className="pane" style={{ padding: 16 }}>
              <CreditsBar size="page" />
            </section>
          )}

          {agentsQ.isSuccess && (
            <section className="pane stack" aria-label={homeText.home.runningTitle} style={{ padding: 16 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h2>{homeText.home.runningTitle}</h2>
                {!isViewer && (
                  <Link to="/app/live" className="btn">{homeText.home.openMonitor}</Link>
                )}
              </div>
              {liveQ.data && (
                <p className="quiet" style={{ margin: 0 }}>
                  {homeText.home.liveLines(liveQ.data.active, liveQ.data.capacity)}
                </p>
              )}
              {runningCampaigns.length === 0 ? (
                <p className="quiet small" style={{ margin: 0 }}>{homeText.home.runningEmpty}</p>
              ) : (
                <ul className="list">
                  {runningCampaigns.map((c) => (
                    <li key={c.id} className="row" style={{ justifyContent: 'space-between' }}>
                      <div className="stack" style={{ gap: 2 }}>
                        <strong>{c.name}</strong>
                        <span className="small quiet">
                          {homeText.home.campaignProgress(c.done, c.total, c.active)}
                          {c.eta_at ? ` · finishes around ${formatTime(c.eta_at)}` : ''}
                        </span>
                      </div>
                      <Link to="/app/campaigns/$id" params={{ id: c.id }} className="btn">
                        {homeText.home.needs.openCampaign}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {thisWeekQ.data && lastWeekQ.data && (
            <section className="pane stack" data-testid="weekly-summary" aria-label={homeText.home.weeklyTitle} style={{ padding: 16 }}>
              <h2>{homeText.home.weeklyTitle}</h2>
              <p style={{ margin: 0 }}>
                {homeText.home.weeklyReachedTalked(
                  thisWeekQ.data.totals.connected,
                  thisWeekQ.data.totals.conversations,
                  lastWeekQ.data.totals.connected,
                  lastWeekQ.data.totals.conversations,
                )}
              </p>
              <p style={{ margin: 0 }}>
                {homeText.home.weeklyBooked(thisWeekQ.data.totals.wins, lastWeekQ.data.totals.wins)}
              </p>
              <p style={{ margin: 0 }}>
                {homeText.home.weeklyCreditsPerWin(
                  thisWeekQ.data.totals.credits_per_win,
                  lastWeekQ.data.totals.credits_per_win,
                )}
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}
