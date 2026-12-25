import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import { MemberInvite, MemberList, MemberPatch } from '@contracts/api.ts';
import { Created, Ok, type TenantRole } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../../api.ts';
import { getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';

type Member = z.infer<typeof MemberList>['items'][number];
const ROLES: TenantRole[] = ['admin', 'supervisor', 'telecaller', 'viewer'];

export function TeamSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const me = useQuery(meQuery).data;
  const viewing = getViewing();
  const isAdmin = role === 'admin' && !viewing;
  const viewerMasked = role === 'viewer';

  const [inviteOpen, setInviteOpen] = useState(false);
  const [form, setForm] = useState({ full_name: '', email: '', phone: '', role: 'telecaller' as TenantRole });
  const [err, setErr] = useState('');
  const [inviteErr, setInviteErr] = useState('');

  const q = useQuery({
    queryKey: ['members'],
    queryFn: () => call('GET', '/api/v1/members', MemberList),
  });

  const patch = useMutation({
    mutationFn: ({ userId, body }: { userId: string; body: z.infer<typeof MemberPatch> }) =>
      call('PATCH', `/api/v1/members/${userId}`, Ok, body),
    onSuccess: () => {
      setErr('');
      void qc.invalidateQueries({ queryKey: ['members'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  const invite = useMutation({
    mutationFn: (body: z.infer<typeof MemberInvite>) => call('POST', '/api/v1/members', Created, body),
    onSuccess: () => {
      setInviteOpen(false);
      setInviteErr('');
      setForm({ full_name: '', email: '', phone: '', role: 'telecaller' });
      void qc.invalidateQueries({ queryKey: ['members'] });
    },
    onError: (e) => setInviteErr(e instanceof UiError ? e.message : s.settings.team.inviteDialog.needFields),
  });

  function submitInvite(e: React.FormEvent) {
    e.preventDefault();
    setInviteErr('');
    if (!form.full_name.trim() || !form.email.trim()) {
      setInviteErr(s.settings.team.inviteDialog.needFields);
      return;
    }
    const rawPhone = form.phone.replace(/[\s-]/g, '').trim();
    const cleanPhone = /^[6-9]\d{9}$/.test(rawPhone) ? `+91${rawPhone}` : rawPhone;
    invite.mutate({
      full_name: form.full_name.trim(),
      email: form.email.trim(),
      role: form.role,
      ...(cleanPhone && { phone_e164: cleanPhone }),
    });
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2>{s.settings.team.title}</h2>
        {isAdmin && (
          <Button type="button" kind="primary" onClick={() => { setInviteErr(''); setInviteOpen(true); }}>
            {s.settings.team.invite}
          </Button>
        )}
      </div>

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <strong>{s.settings.team.rolesTitle}</strong>
        <ul className="list">
          {ROLES.map((r) => (
            <li key={r} className="small">{s.settings.team.roles[r]}</li>
          ))}
        </ul>
      </section>

      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={q}
          isEmpty={(d) => d.items.length === 0}
          empty={<Empty>{s.settings.team.empty}</Empty>}
        >
          {(d) => {
            const activeAdmins = d.items.filter((m) => m.role === 'admin' && !m.disabled).length;
            return (
              <Table<Member>
                caption={s.settings.team.caption}
                rowKey={(m) => m.user_id}
                rows={d.items}
                columns={[
                  {
                    key: 'person',
                    header: s.settings.team.person,
                    cell: (m) => (
                      <div className="stack" style={{ gap: 2 }}>
                        <strong>{m.full_name || m.email}</strong>
                        <span className="small quiet">{m.email}</span>
                        {m.phone_e164 && <span className="small quiet nums">{formatPhone(m.phone_e164, viewerMasked)}</span>}
                      </div>
                    ),
                  },
                  {
                    key: 'role',
                    header: s.settings.team.role,
                    cell: (m) => {
                      const isLastAdmin = m.role === 'admin' && !m.disabled && activeAdmins <= 1;
                      if (!isAdmin) return s.settings.team.roleLabels[m.role];
                      return (
                        <div className="stack" style={{ gap: 4 }}>
                          <select
                            aria-label={s.settings.team.roleFor(m.full_name || m.email)}
                            value={m.role}
                            disabled={isLastAdmin || patch.isPending}
                            onChange={(e) => patch.mutate({ userId: m.user_id, body: { role: e.target.value as TenantRole } })}
                          >
                            {ROLES.map((r) => (
                              <option key={r} value={r}>{s.settings.team.roleLabels[r]}</option>
                            ))}
                          </select>
                          {isLastAdmin && <span className="small quiet">{s.settings.team.lastAdminHelp}</span>}
                        </div>
                      );
                    },
                  },
                  {
                    key: 'transfer',
                    header: s.settings.team.transfer,
                    cell: (m) => {
                      const canToggle = !viewing && !m.disabled && (isAdmin || (me?.user_id === m.user_id && m.role !== 'viewer'));
                      if (!canToggle) return m.available_for_transfer ? 'Yes' : 'No';
                      return (
                        <Check
                          type="checkbox"
                          label={s.settings.team.transfer}
                          checked={m.available_for_transfer}
                          disabled={patch.isPending}
                          onChange={(e) => patch.mutate({ userId: m.user_id, body: { available_for_transfer: e.target.checked } })}
                        />
                      );
                    },
                  },
                  {
                    key: 'state',
                    header: s.settings.team.state,
                    cell: (m) => (
                      <Status tone={m.disabled ? 'bad' : 'ok'}>
                        {m.disabled ? s.settings.team.disabled : s.settings.team.active}
                      </Status>
                    ),
                  },
                  ...(isAdmin
                    ? [
                        {
                          key: 'action',
                          header: '',
                          cell: (m: Member) => {
                            const isLastAdmin = m.role === 'admin' && !m.disabled && activeAdmins <= 1;
                            return (
                              <Button
                                type="button"
                                kind={m.disabled ? 'plain' : 'danger'}
                                disabled={isLastAdmin || patch.isPending}
                                onClick={() => patch.mutate({ userId: m.user_id, body: { disabled: !m.disabled } })}
                              >
                                {m.disabled ? s.settings.team.enable : s.settings.team.disable}
                              </Button>
                            );
                          },
                        },
                      ]
                    : []),
                ]}
              />
            );
          }}
        </QueryState>
      </section>

      <Dialog open={inviteOpen} onClose={() => setInviteOpen(false)} title={s.settings.team.inviteDialog.title}>
        <form className="stack" onSubmit={submitInvite}>
          <Field
            label={s.settings.team.inviteDialog.fullName}
            value={form.full_name}
            onChange={(e) => setForm({ ...form, full_name: e.target.value })}
            required
          />
          <Field
            label={s.settings.team.inviteDialog.email}
            type="email"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            required
          />
          <Field
            label={s.settings.team.inviteDialog.phone}
            type="tel"
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
          />
          <SelectField
            label={s.settings.team.inviteDialog.role}
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value as TenantRole })}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>{s.settings.team.roleLabels[r]}</option>
            ))}
          </SelectField>
          <p className="small quiet" style={{ margin: 0 }}>{s.settings.team.roles[form.role]}</p>
          {inviteErr && <p role="alert" className="notice" style={{ margin: 0 }}>{inviteErr}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={invite.isPending}>{s.settings.team.inviteDialog.submit}</Button>
            <Button type="button" onClick={() => setInviteOpen(false)}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
