import { MutationCache, QueryCache, QueryClient, useQueryClient } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, Link, lazyRouteComponent, Outlet, redirect, useLocation, type ErrorComponentProps } from '@tanstack/react-router';
import { homeFor, meQuery, UiError } from './api.ts';
import { getAccessToken, getViewing, isTwoStep, onSessionEnd } from './auth.ts';
import { t } from './i18n/en.ts';
import { Login, safeNext } from './pages/Login.tsx';
import { SetPassword } from './pages/SetPassword.tsx';
import { Button } from './ui/controls.tsx';
import { Shell } from './ui/Shell.tsx';

const sessionEnded = (e: unknown) => e instanceof UiError && e.code === 'unauthorized';
function backToLogin() {
  if (router.state.location.pathname !== '/login') void router.navigate({ to: '/login', search: { next: router.state.location.href } });
}
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } }, // a failed list says so and offers "Try again"; it does not keep the person waiting through silent retries
  queryCache: new QueryCache({ onError: (e) => { if (sessionEnded(e)) backToLogin(); } }),
  mutationCache: new MutationCache({ onError: (e) => { if (sessionEnded(e)) backToLogin(); } }),
});

// Everything behind the shell needs a session, a chosen password and (for platform staff) the authenticator code.
async function gate(next: string) {
  const to = { to: '/login', search: { next } } as const;
  if (!(await getAccessToken())) throw redirect(to);
  let me;
  try { me = await queryClient.ensureQueryData(meQuery); } catch (e) { if (sessionEnded(e)) throw redirect(to); throw e; }
  if (me.must_change_password) throw redirect({ to: '/set-password', search: { next } });
  if (me.platform_role && !(await isTwoStep())) throw redirect(to);
  return me;
}

function Fail({ error, reset }: ErrorComponentProps) {
  const e = error instanceof UiError ? error : null;
  return (
    <div className="center"><div className="pane card" role="alert">
      <h1>{e?.message ?? t.errors.generic}</h1>
      {e?.requestId && <p className="quiet small nums">{e.requestId}</p>}
      <Button kind="primary" onClick={reset}>{t.errors.retry}</Button>
    </div></div>
  );
}

const root = createRootRoute({
  component: () => <><div className="sky" aria-hidden="true" /><Outlet /></>,
  errorComponent: Fail,
  pendingComponent: () => <p className="quiet center" role="status">{t.errors.loading}</p>,
});

const index = createRoute({ getParentRoute: () => root, path: '/', beforeLoad: async () => { throw redirect({ to: homeFor(await gate('/')) }); } });

const nextOnly = (s: Record<string, unknown>): { next?: string } => (typeof s.next === 'string' ? { next: s.next } : {});
const login = createRoute({
  getParentRoute: () => root, path: '/login', validateSearch: nextOnly,
  component: () => <Login next={login.useSearch().next} go={(p) => router.history.push(p)} />,
});
const setPassword = createRoute({
  getParentRoute: () => root, path: '/set-password', validateSearch: nextOnly,
  beforeLoad: ({ location }) => getAccessToken().then((tok) => { if (!tok) throw redirect({ to: '/login', search: { next: location.href } }); }),
  component: function SetPasswordRoute() {
    const qc = useQueryClient();
    const next = safeNext(setPassword.useSearch().next);
    return <SetPassword onDone={async () => { const me = await qc.fetchQuery({ ...meQuery, staleTime: 0 }); router.history.push(next ?? homeFor(me)); }} />; // refetch: the cached copy still says the password must change
  },
});

const shell = createRoute({
  getParentRoute: () => root, id: 'shell',
  beforeLoad: async ({ location }) => ({ me: await gate(location.href) }),
  component: function ShellRoute() {
    const { me } = shell.useRouteContext();
    return <Shell me={me} area={useLocation().pathname.startsWith('/owner') ? 'owner' : 'app'} />;
  },
});

const home = createRoute({
  getParentRoute: () => shell, path: '/app',
  beforeLoad: ({ context }) => { if (!context.me.memberships.length && !getViewing()) throw redirect({ to: '/owner' }); },
  component: lazyRouteComponent(() => import('./pages/Home.tsx'), 'HomePage'),
});
// Platform staff only. Pages load on first visit, so the first screen stays light.
const ownerRoute = (path: string, component: ReturnType<typeof lazyRouteComponent>) => createRoute({
  getParentRoute: () => shell, path, component,
  beforeLoad: ({ context }) => { if (!context.me.platform_role) throw redirect({ to: '/app' }); },
});
const page = (name: string) => lazyRouteComponent(() => import(`./pages/owner/${name}.tsx`) as Promise<Record<string, never>>, name);
const credits = createRoute({ getParentRoute: () => shell, path: '/app/credits', component: lazyRouteComponent(() => import('./pages/Credits.tsx'), 'CreditsPage') });
const lazy = (path: string, component: ReturnType<typeof lazyRouteComponent>) => createRoute({ getParentRoute: () => shell, path, component });
const studio = [
  lazy('/app/welcome', lazyRouteComponent(() => import('./pages/Welcome.tsx'), 'Welcome')),
  lazy('/app/agents', lazyRouteComponent(() => import('./pages/Agents.tsx'), 'AgentsPage')),
  lazy('/app/agents/$id', lazyRouteComponent(() => import('./pages/agent/Agent.tsx'), 'AgentStudio')),
  lazy('/app/agents/$id/knowledge', lazyRouteComponent(() => import('./pages/agent/Knowledge.tsx'), 'KnowledgePage')),
  lazy('/app/leads', lazyRouteComponent(() => import('./pages/Leads.tsx'), 'LeadsPage')),
  lazy('/app/leads/review/$batch', lazyRouteComponent(() => import('./pages/leads/Review.tsx'), 'ReviewPage')),
  lazy('/app/leads/$id', lazyRouteComponent(() => import('./pages/leads/Lead.tsx'), 'LeadPage')),
  lazy('/app/campaigns', lazyRouteComponent(() => import('./pages/Campaigns.tsx'), 'CampaignsPage')),
  lazy('/app/campaigns/automations', lazyRouteComponent(() => import('./pages/campaign/Automations.tsx'), 'AutomationsPage')),
  lazy('/app/campaigns/new', lazyRouteComponent(() => import('./pages/campaign/CampaignNew.tsx'), 'CampaignNewPage')),
  lazy('/app/campaigns/$id', lazyRouteComponent(() => import('./pages/campaign/Campaign.tsx'), 'CampaignPage')),
  lazy('/app/follow-ups', lazyRouteComponent(() => import('./pages/FollowUps.tsx'), 'FollowUpsPage')),
  lazy('/app/chats', lazyRouteComponent(() => import('./pages/Chats.tsx'), 'ChatsPage')),
  lazy('/app/live', lazyRouteComponent(() => import('./pages/Live.tsx'), 'LivePage')),
  createRoute({
    getParentRoute: () => shell,
    path: '/app/calls',
    validateSearch: (raw: Record<string, unknown>) => {
      const out: Record<string, string> = {};
      for (const k of ['q', 'outcome', 'status', 'agent_id', 'campaign_id', 'lead_id', 'from', 'to']) {
        const v = raw[k];
        if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
      return out;
    },
    component: lazyRouteComponent(() => import('./pages/Calls.tsx'), 'CallsPage'),
  }),
  lazy('/app/calls/$id', lazyRouteComponent(() => import('./pages/Call.tsx'), 'CallPage')),
  lazy('/app/reports', lazyRouteComponent(() => import('./pages/Reports.tsx'), 'ReportsPage')),
  lazy('/app/improve', lazyRouteComponent(() => import('./pages/Improve.tsx'), 'ImprovePage')),
  lazy('/app/bookings', lazyRouteComponent(() => import('./pages/Bookings.tsx'), 'BookingsPage')),
  lazy('/app/settings', lazyRouteComponent(() => import('./pages/Settings.tsx'), 'SettingsPage')),
  lazy('/app/settings/$section', lazyRouteComponent(() => import('./pages/Settings.tsx'), 'SettingsPage')),
];
const notReady = createRoute({
  getParentRoute: () => shell, path: '$',
  component: () => <div className="stack"><h1>{t.notReady.title}</h1><p className="quiet" style={{ margin: 0 }}>{t.notReady.line}</p><Link to="/" className="small">{t.nav.home}</Link></div>,
});

const owners = [
  ownerRoute('/owner', page('Overview')), ownerRoute('/owner/clients', page('Clients')), ownerRoute('/owner/clients/new', page('ClientNew')), ownerRoute('/owner/clients/$id', page('Client')), ownerRoute('/owner/plans', page('Plans')),
  createRoute({
    getParentRoute: () => shell,
    path: '/owner/costs',
    validateSearch: (raw: Record<string, unknown>) => {
      const out: { from?: string; to?: string } = {};
      if (typeof raw.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.from)) out.from = raw.from;
      if (typeof raw.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.to)) out.to = raw.to;
      return out;
    },
    beforeLoad: ({ context }) => { if (!context.me.platform_role) throw redirect({ to: '/app' }); },
    component: page('Costs'),
  }),
  ownerRoute('/owner/numbers', page('Numbers')), ownerRoute('/owner/compliance', page('Compliance')), ownerRoute('/owner/audit', page('Audit')),
];

export const router = createRouter({ routeTree: root.addChildren([index, login, setPassword, shell.addChildren([home, credits, ...studio, ...owners, notReady])]), defaultPreload: 'intent', context: {} });
onSessionEnd(() => { queryClient.clear(); void router.navigate({ to: '/login' }); });
