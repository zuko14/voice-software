import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useMemo } from 'react';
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
import { Status } from '../ui/controls.tsx';
import { DayLine } from '../ui/DayLine.tsx';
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

  const sentence = homeText.home.sentence(dialsToday, talkedToday, bookedToday, callbackCount);
  const credits = creditsQ.data && <section className="pane credits-pane"><CreditsBar size="page" /></section>;

  return (
    <div className="stack">
      <h1 className="sr-only">{homeText.home.title}</h1>
      {isNewClient && <Lead text={sentence} />}

      {isNewClient ? (
        <>
          <section className="pane stack" data-testid="setup-checklist" aria-label={homeText.home.checklist.title} style={{ padding: 'var(--pad)' }}>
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

          {creditsQ.data && <section className="pane" style={{ padding: 'var(--pad)' }}><CreditsBar size="page" /></section>}
        </>
      ) : (
        <div className="bento">
          <section className="pane hero">
            <Lead text={sentence} />
            <DayLine hours={todayQ.data?.by_hour ?? []} />
          </section>
          <div className="stack">
            {credits}
            {needItems.length > 0 && (
              <section className="pane stack" data-testid="needs-you" aria-label={homeText.home.needsYouTitle}>
                <h2>{homeText.home.needsYouTitle}</h2>
                <ul className="list needs">
                  {needItems.map((item) => (
                    <li key={item.id} style={{ gap: 2 }}>
                      <Status tone={item.tone}>{item.text}</Status>
                      <span style={{ paddingLeft: 16 }}>
                        {item.action.kind === 'button'
                          ? <button type="button" className="text-link" onClick={item.action.onClick}>{item.action.label}</button>
                          : <Link to={item.action.to} params={item.action.params as never} className="text-link">{item.action.label}</Link>}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>

          {agentsQ.isSuccess && (
            <section className={`pane stack ${thisWeekQ.data && lastWeekQ.data ? '' : 'wide'}`} aria-label={homeText.home.runningTitle}>
              <div className="row between">
                <h2>{homeText.home.runningTitle}</h2>
                {!isViewer && <Link to="/app/live" className="text-link">{homeText.home.openMonitor}</Link>}
              </div>
              {liveQ.data && <p className="quiet" style={{ margin: 0 }}>{homeText.home.liveLines(liveQ.data.active, liveQ.data.capacity)}</p>}
              {runningCampaigns.length === 0 ? (
                <p className="quiet small" style={{ margin: 0 }}>{homeText.home.runningEmpty}</p>
              ) : (
                <ul className="list">
                  {runningCampaigns.map((c) => (
                    <li key={c.id}>
                      <div className="row between">
                        <Link to="/app/campaigns/$id" params={{ id: c.id }} style={{ fontWeight: 620, textDecoration: 'none' }}>{c.name}</Link>
                        <span className="small quiet">
                          {homeText.home.campaignProgress(c.done, c.total, c.active)}
                          {c.eta_at ? ` · finishes around ${formatTime(c.eta_at)}` : ''}
                        </span>
                      </div>
                      <div className="meter-track" style={{ height: 6 }} aria-hidden="true"><span className="meter-month" style={{ width: `${(c.done / Math.max(c.total, 1)) * 100}%` }} /></div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {thisWeekQ.data && lastWeekQ.data && (
            <section className="pane stack" data-testid="weekly-summary" aria-label={homeText.home.weeklyTitle}>
              <h2>{homeText.home.weeklyTitle}</h2>
              <p className="sr-only">
                {homeText.home.weeklyReachedTalked(thisWeekQ.data.totals.connected, thisWeekQ.data.totals.conversations, lastWeekQ.data.totals.connected, lastWeekQ.data.totals.conversations)}{' '}
                {homeText.home.weeklyBooked(thisWeekQ.data.totals.wins, lastWeekQ.data.totals.wins)}{' '}
                {homeText.home.weeklyCreditsPerWin(thisWeekQ.data.totals.credits_per_win, lastWeekQ.data.totals.credits_per_win)}
              </p>
              <div className="pair" aria-hidden="true">
                <span /><span className="small quiet" style={{ textAlign: 'right' }}>{homeText.home.thisWeek}</span><span className="small quiet" style={{ textAlign: 'right' }}>{homeText.home.lastWeek}</span>
                {([['reached', 'connected'], ['talked', 'conversations'], ['booked', 'wins'], ['perBooking', 'credits_per_win']] as const).map(([label, key]) => (
                  <Fragment key={key}><span>{homeText.home[label]}</span><span className="now">{figure(thisWeekQ.data.totals[key])}</span><span className="then">{figure(lastWeekQ.data.totals[key])}</span></Fragment>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

/** The day in one sentence, broken only between its parts. */
const Lead = ({ text }: { text: string }) => <p className="lead" data-testid="home-sentence">{text.split(/(?<=\.) /).map((x, i) => <Fragment key={i}>{i > 0 && ' '}<span>{x}</span></Fragment>)}</p>;

const figure = (n: number | null) => (n === null ? '—' : Math.round(n).toLocaleString('en-IN'));
