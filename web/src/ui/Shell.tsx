import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { z } from 'zod';
import type { Me } from '@contracts/api.ts';
import { Ok, type TenantRole } from '@contracts/common.ts';
import { call } from '../api.ts';
import { getTenantId, getViewing, setTenantId, signOut, stopViewing, subscribeTenant, subscribeViewing, viewingRaw } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { getTheme, setTheme, type Theme } from '../theme.ts';
import { Brand } from './Brand.tsx';
import { Button, SelectField } from './controls.tsx';
import { Dialog } from './Dialog.tsx';
import { CreditsBand, CreditsBar, setAsking, useAsking, useCreditsLive, useCreditsSummary } from './CreditsBar.tsx';
import { formatWhen } from './format.tsx';
import { RequestCredits } from './RequestCredits.tsx';

type Who = z.infer<typeof Me>;
const WIDE = '(min-width: 900px)';
const useWide = () => useSyncExternalStore((l) => { const m = matchMedia(WIDE); m.addEventListener('change', l); return () => m.removeEventListener('change', l); }, () => matchMedia(WIDE).matches);
const RANK: Record<TenantRole, number> = { viewer: 0, telecaller: 1, supervisor: 2, admin: 3 };

// Only what the person's role and plan allow is shown; hidden items are not greyed out (02 section 3). The server refuses the rest anyway.
const CLIENT_NAV: { to: string; label: string; min: TenantRole; feature?: string }[] = [
  { to: '/app', label: t.nav.home, min: 'viewer' }, { to: '/app/agents', label: t.nav.agents, min: 'admin' }, { to: '/app/leads', label: t.nav.leads, min: 'supervisor' },
  { to: '/app/campaigns', label: t.nav.campaigns, min: 'supervisor', feature: 'campaigns' }, { to: '/app/calls', label: t.nav.calls, min: 'viewer' },
];
const MORE_NAV: { to: string; label: string; min: TenantRole; feature?: string; always?: boolean }[] = [
  { to: '/app/live', label: t.nav.live, min: 'telecaller' }, { to: '/app/follow-ups', label: t.nav.followUps, min: 'telecaller' },
  { to: '/app/chats', label: t.nav.chats, min: 'telecaller', feature: 'whatsapp_chat' }, { to: '/app/improve', label: t.nav.improve, min: 'admin', feature: 'self_improvement' },
  { to: '/app/bookings', label: t.nav.bookings, min: 'viewer', always: true }, { to: '/app/reports', label: t.nav.reports, min: 'viewer', always: true },
  { to: '/app/settings', label: t.nav.settings, min: 'viewer', always: true },
];
const OWNER_NAV: { to: string; label: string; ownerOnly?: boolean }[] = [
  { to: '/owner', label: t.nav.overview }, { to: '/owner/clients', label: t.nav.clients }, { to: '/owner/plans', label: t.nav.plans, ownerOnly: true },
  { to: '/owner/costs', label: t.nav.costs, ownerOnly: true },
  { to: '/owner/numbers', label: t.nav.numbers }, { to: '/owner/compliance', label: t.nav.compliance }, { to: '/owner/audit', label: t.nav.audit },
];

/** The frame of every signed-in page: side bar (a bottom bar on a phone), top bar, content. The only two always-blurred panes. */
export function Shell({ me, area }: { me: Who; area: 'app' | 'owner' }) {
  const qc = useQueryClient();
  const [account, setAccount] = useState(false);
  const stored = useSyncExternalStore(subscribeTenant, getTenantId);
  const current = me.memberships.find((m) => m.tenant_id === stored) ?? me.memberships[0];
  useSyncExternalStore(subscribeViewing, viewingRaw);
  const viewing = getViewing();
  const nav = useNavigate();
  const wide = useWide();
  const asking = useAsking();
  const credits = useCreditsSummary();
  useCreditsLive(area === 'app' ? (current?.tenant_id ?? stored ?? undefined) : undefined, credits.isSuccess); // the bar and the band belong to a client's pages, not to the owner's
  const features = credits.data?.limits.features ?? current?.features ?? [];
  const items = area === 'owner'
    ? OWNER_NAV.filter((i) => !i.ownerOnly || me.platform_role === 'owner').slice(0, wide ? undefined : 5) // a phone's bottom bar holds five
    : CLIENT_NAV.filter((i) => viewing || (current && RANK[current.role] >= RANK[i.min] && (!i.feature || features.includes(i.feature)))); // staff looking in see everything the client's admin could
  // Secondary sections: under the main ones in the side bar, or one scrolling row in the top bar on a phone (whose bottom bar holds five).
  const may = (min: TenantRole, feature?: string) => viewing || (current && RANK[current.role] >= RANK[min] && (!feature || features.includes(feature)));
  const allowed = area === 'owner' ? OWNER_NAV.filter((i) => !i.ownerOnly || me.platform_role === 'owner') : [];
  const more = area === 'owner' ? (wide ? [] : allowed.slice(5)) : MORE_NAV.filter((i) => i.always || may(i.min, i.feature));

  const gArmedAt = useRef(0);
  useEffect(() => {
    const isEditable = (el: EventTarget | null) =>
      el instanceof HTMLElement &&
      (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
    const findSearchInput = (): HTMLInputElement | null => {
      const root = document.getElementById('content');
      if (!root) return null;
      const direct = root.querySelector<HTMLInputElement>('input[type="search"], input[placeholder*="search" i], input[aria-label*="search" i]');
      if (direct && direct.offsetParent !== null) return direct;
      for (const input of root.querySelectorAll<HTMLInputElement>('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')) {
        if (input.offsetParent === null) continue;
        const label = input.labels?.[0]?.textContent ?? '';
        if (/search/i.test(label)) return input;
      }
      return null;
    };
    const allowedAppRoutes: Record<string, string> = {
      h: '/app',
      c: '/app/calls',
      b: '/app/bookings',
      r: '/app/reports',
      s: '/app/settings',
      k: '/app/credits',
      ...(viewing || (current && RANK[current.role] >= RANK.admin) ? { a: '/app/agents' } : {}),
      ...(viewing || (current && RANK[current.role] >= RANK.supervisor) ? { l: '/app/leads' } : {}),
      ...(viewing || (current && RANK[current.role] >= RANK.supervisor && features.includes('campaigns')) ? { p: '/app/campaigns' } : {}),
      ...(viewing || (current && RANK[current.role] >= RANK.telecaller) ? { m: '/app/live', f: '/app/follow-ups' } : {}),
      ...(viewing || (current && RANK[current.role] >= RANK.telecaller && features.includes('whatsapp_chat')) ? { w: '/app/chats' } : {}),
      ...(viewing || (current && RANK[current.role] >= RANK.admin && features.includes('self_improvement')) ? { i: '/app/improve' } : {}),
    };
    const allowedOwnerRoutes: Record<string, string> = {
      o: '/owner',
      c: '/owner/clients',
      n: '/owner/numbers',
      r: '/owner/compliance',
      a: '/owner/audit',
      ...(me.platform_role === 'owner' ? { p: '/owner/plans', m: '/owner/costs' } : {}),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (document.querySelector('dialog[open]')) { gArmedAt.current = 0; return; }
      if (isEditable(e.target)) { gArmedAt.current = 0; return; }
      const key = e.key.toLowerCase();
      if (key === '/' && !e.shiftKey) {
        const search = findSearchInput();
        if (search) {
          e.preventDefault();
          search.focus();
          search.select();
        }
        gArmedAt.current = 0;
        return;
      }
      const now = Date.now();
      if (gArmedAt.current > 0 && now - gArmedAt.current <= 1000) {
        gArmedAt.current = 0;
        const map = area === 'owner' ? allowedOwnerRoutes : allowedAppRoutes;
        const target = map[key];
        if (target) {
          e.preventDefault();
          void nav({ to: target as never });
        }
        return;
      }
      if (key === 'g' && !e.shiftKey) {
        gArmedAt.current = now;
      } else {
        gArmedAt.current = 0;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [area, current, features, me.platform_role, nav, viewing]);
  async function stop() {
    if (!viewing) return;
    await call('DELETE', `/api/v1/owner/support-sessions/${viewing.session_id}`, Ok).catch(() => {}); // if it already ended, nothing is lost
    stopViewing();
    qc.clear();
    void nav({ to: `/owner/clients/${viewing.tenant_id}` });
  }

  return (
    <div className="app">
      <a className="skip" href="#content">{t.nav.skip}</a>
      <nav className="sidebar pane-real" aria-label={t.nav.main}>
        <Brand />
        {items.map((i) => <Link key={i.to} to={i.to} activeOptions={{ exact: true }}>{i.label}</Link>)}
        {wide && more.length > 0 && <div className="nav-more">{more.map((i) => <Link key={i.to} to={i.to}>{i.label}</Link>)}</div>}
        {area === 'app' && wide && <div className="sidebar-credits"><CreditsBar size="side" /></div>}
      </nav>
      <header className="topbar pane-real">
        {(area === 'owner' || me.memberships.length < 2) && <span className="topbar-title">{area === 'owner' ? t.nav.ownerArea : current?.tenant_name}</span>}
        {area === 'app' && me.memberships.length > 1 && (
          <div className="field">
            <select aria-label={t.nav.client} value={current?.tenant_id} onChange={(e) => { setTenantId(e.target.value); void qc.invalidateQueries(); }}>
              {me.memberships.map((m) => <option key={m.tenant_id} value={m.tenant_id}>{m.tenant_name}</option>)}
            </select>
          </div>
        )}
        {!wide && more.length > 0 && <div className="topbar-links">{more.map((i) => <Link key={i.to} to={i.to} className="btn">{i.label}</Link>)}</div>}
        <Button onClick={() => setAccount(true)}><span className="avatar" aria-hidden="true">{(me.full_name || me.email).slice(0, 1).toUpperCase()}</span>{t.account.title}</Button>
      </header>
      <main id="content" className="main" tabIndex={-1}>
        {viewing && (
          <div className="viewing pane row" role="status">
            <span>{t.viewing.banner(viewing.tenant_name, formatWhen(viewing.expires_at))}</span>
            <Button onClick={() => void stop()}>{t.viewing.stop}</Button>
          </div>
        )}
        {area === 'app' && <CreditsBand />}
        {area === 'app' && !wide && <div className="credits-strip"><CreditsBar size="side" /></div>}
        <Outlet />
      </main>
      {area === 'app' && <RequestCredits open={asking} onClose={() => setAsking(false)} />}
      <Dialog open={account} onClose={() => setAccount(false)} title={t.account.title}>
        <p style={{ margin: 0 }}>{t.account.signedInAs} <strong>{me.full_name || me.email}</strong><br /><span className="quiet small">{me.email}</span></p>
        <SelectField label={t.account.look} defaultValue={getTheme()} onChange={(e) => setTheme(e.target.value as Theme)}>
          {(['light', 'dark', 'device'] as const).map((v) => <option key={v} value={v}>{t.account.looks[v]}</option>)}
        </SelectField>
        <div className="row">
          <Button kind="danger" onClick={() => void signOut()}>{t.account.signOut}</Button>
          <Button onClick={() => setAccount(false)}>{t.account.close}</Button>
        </div>
      </Dialog>
    </div>
  );
}
