import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { AuditPage, MemberList } from '@contracts/api.ts';
import { call } from '../../api.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Field, QueryState, SelectField } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { When } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';

type KindKey = keyof typeof s.settings.activity.kinds;
type AuditItem = {
  id: number;
  tenant_id: string | null;
  actor_user_id: string | null;
  actor_kind: string;
  action: string;
  target: string | null;
  detail?: unknown;
  created_at: string;
};

const isPlatformActor = (r: AuditItem): boolean =>
  r.actor_kind === 'platform_admin' || r.actor_kind === 'platform';

const isSystemActor = (r: AuditItem): boolean =>
  r.actor_kind === 'system' || r.actor_kind === 'engine' || (!isPlatformActor(r) && !r.actor_user_id);

function kindOf(action: string): KindKey | 'other' {
  if (action.startsWith('support.')) return 'support';
  if (action.startsWith('member.')) return 'team';
  if (action.startsWith('agent.') || action.startsWith('document.') || action.startsWith('chunk.') || action.startsWith('voice.')) return 'agents';
  if (action.startsWith('campaign.') || action.startsWith('call.')) return 'campaigns';
  if (action.startsWith('lead_source.') || action.startsWith('message') || action.startsWith('integration.') || action.startsWith('webhook.')) return 'messages';
  if (action.startsWith('lead') || action.startsWith('dnc') || action.startsWith('dnd') || action.startsWith('batch.') || action.startsWith('ocr.')) return 'leads';
  if (action.startsWith('calendar.') || action.startsWith('appointment.')) return 'bookings';
  if (action.startsWith('business.') || action.startsWith('number.') || action.startsWith('limits.') || action.startsWith('tenant.')) return 'hours';
  if (action.startsWith('credit') || action.startsWith('plan.') || action.startsWith('subscription.')) return 'credits';
  return 'other';
}

function summarizeVal(v: unknown): string {
  if (Array.isArray(v)) return v.join(', ');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function formatDetail(action: string, detail: unknown): string {
  if (!detail || typeof detail !== 'object') return '';
  const d = detail as Record<string, unknown>;
  if ((action === 'support.start' || action === 'support.end') && typeof d.reason === 'string') {
    return d.reason;
  }
  const parts: string[] = [];
  if (typeof d.reason === 'string' && d.reason) parts.push(d.reason);
  if (d.new && typeof d.new === 'object' && !Array.isArray(d.new)) {
    const oldObj = d.old && typeof d.old === 'object' && !Array.isArray(d.old) ? (d.old as Record<string, unknown>) : {};
    const newObj = d.new as Record<string, unknown>;
    for (const [k, v] of Object.entries(newObj)) {
      if (v === undefined) continue;
      const prev = oldObj[k];
      if (prev !== undefined && summarizeVal(prev) === summarizeVal(v)) continue;
      parts.push(prev !== undefined ? `${k}: ${summarizeVal(prev)} -> ${summarizeVal(v)}` : `${k}: ${summarizeVal(v)}`);
      if (parts.length >= 3) break;
    }
  }
  if (parts.length === 0) {
    for (const [k, v] of Object.entries(d)) {
      if (k === 'old' || k === 'new' || v === null || v === undefined || typeof v === 'object') continue;
      parts.push(`${k}: ${String(v)}`);
      if (parts.length >= 3) break;
    }
  }
  if (parts.length > 0) return parts.join(' · ');
  try {
    return JSON.stringify(d).slice(0, 120);
  } catch {
    return '';
  }
}

export function ActivitySettings() {
  const role = useRole();
  const isAdmin = role === 'admin';

  const [person, setPerson] = useState('');
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');

  const membersQ = useQuery({
    queryKey: ['members'],
    enabled: isAdmin,
    queryFn: () => call('GET', '/api/v1/members', MemberList),
  });

  const auditQ = useInfiniteQuery({
    queryKey: ['audit'],
    enabled: isAdmin,
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: '100', ...(pageParam && { cursor: pageParam }) }).toString();
      return call('GET', `/api/v1/audit?${qs}`, AuditPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of membersQ.data?.items ?? []) {
      map.set(m.user_id, m.full_name || m.email);
    }
    return map;
  }, [membersQ.data]);

  if (!isAdmin) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  const all = auditQ.data?.pages.flatMap((p) => p.items) ?? [];
  const needle = search.trim().toLowerCase();

  const whoLabel = (r: AuditItem): string => {
    if (isPlatformActor(r)) return s.settings.activity.supportStaff;
    if (isSystemActor(r)) return s.settings.activity.system;
    return (r.actor_user_id && memberNames.get(r.actor_user_id)) || r.actor_user_id?.slice(0, 8) || s.settings.activity.system;
  };

  const rows = all.filter((r) => {
    if (person === '__platform__' && !isPlatformActor(r)) return false;
    if (person === '__system__' && !isSystemActor(r)) return false;
    if (person && person !== '__platform__' && person !== '__system__' && (isPlatformActor(r) || r.actor_user_id !== person)) return false;
    if (kind && kindOf(r.action) !== kind) return false;
    if (needle) {
      const hay = [r.action, r.target ?? '', whoLabel(r), formatDetail(r.action, r.detail)].join(' ').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const actionLabel = (action: string): string => {
    if (action === 'support.start') return s.settings.activity.supportStart;
    if (action === 'support.end') return s.settings.activity.supportEnd;
    return action;
  };

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h2>{s.settings.activity.title}</h2>
        <p className="quiet" style={{ margin: 0 }}>{s.settings.activity.help}</p>
      </div>

      <section className="pane grid" style={{ padding: 'var(--pad)' }}>
        <SelectField label={s.settings.activity.person} value={person} onChange={(e) => setPerson(e.target.value)}>
          <option value="">{s.settings.activity.allPeople}</option>
          <option value="__platform__">{s.settings.activity.supportStaff}</option>
          <option value="__system__">{s.settings.activity.system}</option>
          {(membersQ.data?.items ?? []).map((m) => (
            <option key={m.user_id} value={m.user_id}>{m.full_name || m.email}</option>
          ))}
        </SelectField>

        <SelectField label={s.settings.activity.kind} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">{s.settings.activity.allKinds}</option>
          {Object.entries(s.settings.activity.kinds).map(([k, label]) => (
            <option key={k} value={k}>{label}</option>
          ))}
        </SelectField>

        <Field
          label={s.settings.activity.search}
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </section>

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={auditQ}
          isEmpty={() => all.length === 0}
          empty={<p className="quiet" style={{ margin: 0 }}>{s.settings.activity.empty}</p>}
        >
          {() => (
            <>
              <Table
                caption={s.settings.activity.caption}
                rowKey={(r) => String(r.id)}
                rows={rows}
                empty={s.settings.activity.noMatch}
                columns={[
                  { key: 'w', header: s.settings.activity.when, cell: (r) => <When at={r.created_at} /> },
                  { key: 'u', header: s.settings.activity.who, cell: (r) => whoLabel(r) },
                  { key: 'a', header: s.settings.activity.what, cell: (r) => actionLabel(r.action) },
                  { key: 'd', header: s.settings.activity.detail, cell: (r) => formatDetail(r.action, r.detail) || r.target || '—' },
                ]}
              />
              {auditQ.hasNextPage && (
                <div>
                  <Button type="button" busy={auditQ.isFetchingNextPage} onClick={() => void auditQ.fetchNextPage()}>
                    {s.common.loadMore}
                  </Button>
                </div>
              )}
            </>
          )}
        </QueryState>
      </section>
    </div>
  );
}
