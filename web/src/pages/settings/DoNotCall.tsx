import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import { DncAdd, DncPage, DndImport, DndImportResult } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { UiError, call } from '../../api.ts';
import { getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Empty, QueryState, SelectField } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { formatPhone, When } from '../../ui/format.tsx';
import { Table } from '../../ui/Table.tsx';

type DncReason = z.infer<typeof DncAdd>['reason'];

export function DoNotCallSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const canSee = role === 'supervisor' || role === 'admin';
  const canEdit = canSee && !getViewing();

  const [phonesText, setPhonesText] = useState('');
  const [reason, setReason] = useState<DncReason>('admin');
  const [addOk, setAddOk] = useState(false);
  const [err, setErr] = useState('');

  const [scrubText, setScrubText] = useState('');
  const [scrubMsg, setScrubMsg] = useState('');
  const [scrubErr, setScrubErr] = useState('');

  const q = useInfiniteQuery({
    queryKey: ['dnc'],
    enabled: canSee,
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: '50', ...(pageParam && { cursor: pageParam }) }).toString();
      return call('GET', `/api/v1/dnc?${qs}`, DncPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const add = useMutation({
    mutationFn: (phones: string[]) => call('POST', '/api/v1/dnc', Ok, { phones, reason }),
    onSuccess: () => {
      setPhonesText('');
      setAddOk(true);
      setErr('');
      void qc.invalidateQueries({ queryKey: ['dnc'] });
    },
    onError: (e) => {
      setAddOk(false);
      setErr(e instanceof UiError ? e.message : s.common.noPermission);
    },
  });

  const importScrub = useMutation({
    mutationFn: (rows: Array<{ phone: string; blocked: boolean }>) =>
      call('POST', '/api/v1/dnd-import', DndImportResult, { rows, checked_at: new Date().toISOString() } satisfies z.infer<typeof DndImport>),
    onSuccess: (res) => {
      setScrubText('');
      setScrubMsg(s.settings.dnc.scrubDone(res.updated, res.ignored));
      setScrubErr('');
      void qc.invalidateQueries({ queryKey: ['dnc'] });
    },
    onError: (e) => setScrubErr(e instanceof UiError ? e.message : s.common.noPermission),
  });

  if (!canSee) {
    return <p className="quiet">{s.common.noPermission}</p>;
  }

  function submitAdd(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setAddOk(false);
    const list = phonesText
      .split(/[\n,]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    if (list.length === 0) return;
    add.mutate(list);
  }

  function submitScrub(e: React.FormEvent) {
    e.preventDefault();
    setScrubErr('');
    setScrubMsg('');
    const rows = scrubText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [phone, flag] = line.split(',').map((x) => x.trim());
        const f = (flag ?? '').toLowerCase();
        return { phone: phone ?? '', blocked: f === 'true' || f === '1' || f === 'yes' };
      })
      .filter((r) => r.phone !== '');
    if (rows.length === 0) {
      setScrubErr(s.settings.dnc.scrubEmpty);
      return;
    }
    importScrub.mutate(rows);
  }

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h2>{s.settings.dnc.title}</h2>
        <p className="quiet" style={{ margin: 0 }}>{s.settings.dnc.help}</p>
      </div>

      {canEdit && (
        <form className="pane stack" style={{ padding: 'var(--pad)' }} onSubmit={submitAdd}>
          <div className="field">
            <label htmlFor="dnc-phones">{s.settings.dnc.phones}</label>
            <textarea
              id="dnc-phones"
              value={phonesText}
              onChange={(e) => setPhonesText(e.target.value)}
              placeholder="+919876543210"
            />
            <div className="help">{s.settings.dnc.phonesHelp}</div>
          </div>
          <SelectField label={s.settings.dnc.reason} value={reason} onChange={(e) => setReason(e.target.value as DncReason)}>
            {Object.entries(s.settings.dnc.reasons).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </SelectField>
          {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
          {addOk && <p role="status" className="status status-ok" style={{ margin: 0 }}>{s.settings.dnc.added}</p>}
          <div>
            <Button type="submit" kind="primary" busy={add.isPending}>{s.settings.dnc.add}</Button>
          </div>
        </form>
      )}

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={q}
          isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
          empty={<Empty>{s.settings.dnc.empty}</Empty>}
        >
          {(d) => {
            const rows = d.pages.flatMap((p) => p.items);
            return (
              <>
                <Table
                  caption={s.settings.dnc.caption}
                  rowKey={(r) => `${r.phone_e164}-${r.created_at}`}
                  rows={rows}
                  columns={[
                    { key: 'p', header: s.settings.dnc.number, cell: (r) => <span className="nums">{formatPhone(r.phone_e164)}</span> },
                    { key: 'r', header: s.settings.dnc.reason, cell: (r) => s.settings.dnc.reasons[r.reason] ?? r.reason },
                    { key: 'w', header: s.settings.dnc.when, cell: (r) => <When at={r.created_at} /> },
                  ]}
                />
                {q.hasNextPage && (
                  <div>
                    <Button type="button" busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                      {s.common.loadMore}
                    </Button>
                  </div>
                )}
              </>
            );
          }}
        </QueryState>
      </section>

      {canEdit && (
        <form className="pane stack" style={{ padding: 'var(--pad)' }} onSubmit={submitScrub}>
          <strong>{s.settings.dnc.scrubTitle}</strong>
          <p className="small quiet" style={{ margin: 0 }}>{s.settings.dnc.scrubHelp}</p>
          <div className="field">
            <label htmlFor="dnd-scrub">{s.settings.dnc.scrubField}</label>
            <textarea
              id="dnd-scrub"
              value={scrubText}
              onChange={(e) => setScrubText(e.target.value)}
            />
          </div>
          {scrubErr && <p role="alert" className="notice" style={{ margin: 0 }}>{scrubErr}</p>}
          {scrubMsg && <p role="status" className="status status-ok" style={{ margin: 0 }}>{scrubMsg}</p>}
          <div>
            <Button type="submit" busy={importScrub.isPending}>{s.settings.dnc.scrubBtn}</Button>
          </div>
        </form>
      )}
    </div>
  );
}
