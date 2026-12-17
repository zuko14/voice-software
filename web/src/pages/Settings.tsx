import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { meQuery } from '../api.ts';
import { getTenantId } from '../auth.ts';
import { s } from '../i18n/settings-en.ts';
import { useCreditsSummary, useRole } from '../ui/CreditsBar.tsx';
import { ActionsSettings } from './settings/Actions.tsx';
import { ActivitySettings } from './settings/Activity.tsx';
import { CalendarsSettings } from './settings/Calendars.tsx';
import { ConnectionsSettings } from './settings/Connections.tsx';
import { DoNotCallSettings } from './settings/DoNotCall.tsx';
import { HoursSettings } from './settings/Hours.tsx';
import { MessagesSettings } from './settings/Messages.tsx';
import { NumbersSettings } from './settings/Numbers.tsx';
import { TeamSettings } from './settings/Team.tsx';

type Section = 'team' | 'hours' | 'calendars' | 'numbers' | 'messages' | 'connections' | 'actions' | 'dnc' | 'activity';

function normalizeSection(raw: string | undefined): Section {
  if (raw === 'do-not-call') return 'dnc';
  if (raw === 'team' || raw === 'hours' || raw === 'calendars' || raw === 'numbers' || raw === 'messages' || raw === 'connections' || raw === 'actions' || raw === 'dnc' || raw === 'activity') {
    return raw;
  }
  return 'team';
}

export function SettingsPage() {
  const nav = useNavigate();
  const { section: raw } = useParams({ strict: false }) as { section?: string };
  const section = normalizeSection(raw);
  const role = useRole();
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];

  const isAdmin = role === 'admin';
  const isSupOrAdmin = role === 'supervisor' || role === 'admin';
  const hasMessages = features.includes('whatsapp') || features.includes('sms');
  const hasConnections = isAdmin && (features.includes('api_ingest') || features.includes('webhooks'));
  const hasActions = isAdmin && features.includes('custom_actions');

  const tabs: Section[] = [
    'team',
    'hours',
    'calendars',
    ...(isSupOrAdmin ? (['numbers'] as const) : []),
    ...(hasMessages ? (['messages'] as const) : []),
    ...(hasConnections ? (['connections'] as const) : []),
    ...(hasActions ? (['actions'] as const) : []),
    ...(isSupOrAdmin ? (['dnc'] as const) : []),
    ...(isAdmin ? (['activity'] as const) : []),
  ];

  const panels: Record<Section, ReactNode> = {
    team: <TeamSettings />,
    hours: <HoursSettings />,
    calendars: <CalendarsSettings />,
    numbers: <NumbersSettings />,
    messages: <MessagesSettings />,
    connections: <ConnectionsSettings />,
    actions: <ActionsSettings />,
    dnc: <DoNotCallSettings />,
    activity: <ActivitySettings />,
  };

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{s.settings.title}</h1>
        <Link to="/app/credits" className="btn">{s.settings.creditsLink}</Link>
      </div>

      <div role="tablist" className="tabs">
        {tabs.map((k) => (
          <button
            key={k}
            role="tab"
            type="button"
            aria-selected={section === k}
            onClick={() => void nav({ to: '/app/settings/$section', params: { section: k } })}
          >
            {s.settings.tabs[k]}
          </button>
        ))}
      </div>

      <div role="tabpanel">{panels[section]}</div>
    </div>
  );
}
