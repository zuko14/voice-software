import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Business, BusinessPatch } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { UiError, call } from '../../api.ts';
import { getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Check, Field, QueryState } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { formatDay } from '../../ui/format.tsx';

const DAY_NUMS = [1, 2, 3, 4, 5, 6, 7] as const;

export function HoursSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === 'admin' && !getViewing();

  const q = useQuery({
    queryKey: ['business'],
    queryFn: () => call('GET', '/api/v1/business', Business),
  });

  const [workStart, setWorkStart] = useState('09:30');
  const [workEnd, setWorkEnd] = useState('18:30');
  const [workDays, setWorkDays] = useState<number[]>([1, 2, 3, 4, 5, 6]);
  const [closedDates, setClosedDates] = useState<string[]>([]);
  const [newClosed, setNewClosed] = useState('');
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!q.data) return;
    setWorkStart(q.data.work_start);
    setWorkEnd(q.data.work_end);
    setWorkDays(q.data.work_days);
    setClosedDates(q.data.closed_dates);
  }, [q.data]);

  const save = useMutation({
    mutationFn: () =>
      call('PATCH', '/api/v1/business', Ok, {
        work_start: workStart,
        work_end: workEnd,
        work_days: workDays,
        closed_dates: closedDates,
      } satisfies typeof BusinessPatch._input),
    onSuccess: () => {
      setErr('');
      setSaved(true);
      void qc.invalidateQueries({ queryKey: ['business'] });
    },
    onError: (e) => {
      setSaved(false);
      setErr(e instanceof UiError ? e.message : s.settings.hours.invalidHours);
    },
  });

  function toggleDay(day: number) {
    setSaved(false);
    setWorkDays((prev) => (prev.includes(day) ? prev.filter((x) => x !== day) : [...prev, day].sort((a, b) => a - b)));
  }

  function addClosedDate() {
    if (!newClosed || closedDates.includes(newClosed)) return;
    setSaved(false);
    setClosedDates((prev) => [...prev, newClosed].sort());
    setNewClosed('');
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setSaved(false);
    if (workDays.length === 0) {
      setErr(s.settings.hours.needDay);
      return;
    }
    if (workStart >= workEnd) {
      setErr(s.settings.hours.invalidHours);
      return;
    }
    save.mutate();
  }

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h2>{s.settings.hours.title}</h2>
        <p className="quiet" style={{ margin: 0 }}>{s.settings.hours.help}</p>
      </div>

      <QueryState q={q}>
        {(b) => (
          <form className="pane stack" style={{ padding: 'var(--pad)' }} onSubmit={onSubmit}>
            <p className="small quiet" style={{ margin: 0 }}>
              {s.settings.hours.timezone}: <strong>{b.timezone}</strong>
            </p>

            <div className="grid">
              <Field
                label={s.settings.hours.start}
                type="time"
                value={workStart}
                disabled={!isAdmin}
                onChange={(e) => { setSaved(false); setWorkStart(e.target.value); }}
              />
              <Field
                label={s.settings.hours.end}
                type="time"
                value={workEnd}
                disabled={!isAdmin}
                onChange={(e) => { setSaved(false); setWorkEnd(e.target.value); }}
              />
            </div>

            <fieldset>
              <legend>{s.settings.hours.days}</legend>
              <div className="grid">
                {DAY_NUMS.map((d) => (
                  <Check
                    key={d}
                    type="checkbox"
                    label={s.settings.hours.dayNames[String(d)]!}
                    checked={workDays.includes(d)}
                    disabled={!isAdmin}
                    onChange={() => toggleDay(d)}
                  />
                ))}
              </div>
            </fieldset>

            <div className="stack" style={{ gap: 8 }}>
              <strong>{s.settings.hours.closedDates}</strong>
              {isAdmin && (
                <div className="row" style={{ alignItems: 'end' }}>
                  <Field
                    label={s.settings.hours.addClosed}
                    type="date"
                    value={newClosed}
                    onChange={(e) => setNewClosed(e.target.value)}
                  />
                  <Button type="button" onClick={addClosedDate}>{s.settings.hours.addDateBtn}</Button>
                </div>
              )}
              {closedDates.length === 0 ? (
                <p className="quiet small" style={{ margin: 0 }}>{s.settings.hours.noClosed}</p>
              ) : (
                <ul className="list">
                  {closedDates.map((d) => (
                    <li key={d}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="nums">{formatDay(d)} ({d})</span>
                        {isAdmin && (
                          <Button
                            type="button"
                            onClick={() => { setSaved(false); setClosedDates((prev) => prev.filter((x) => x !== d)); }}
                          >
                            {s.settings.hours.removeDate}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
            {saved && <p role="status" className="status status-ok" style={{ margin: 0 }}>{s.settings.hours.saved}</p>}

            {isAdmin && (
              <div>
                <Button type="submit" kind="primary" busy={save.isPending}>{s.settings.hours.save}</Button>
              </div>
            )}
          </form>
        )}
      </QueryState>
    </div>
  );
}
