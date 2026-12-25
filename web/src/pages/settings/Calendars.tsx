import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { CalendarSave, ItemList } from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call } from '../../api.ts';
import { getViewing } from '../../auth.ts';
import { s } from '../../i18n/settings-en.ts';
import { Button, Check, Empty, Field, QueryState } from '../../ui/controls.tsx';
import { useRole } from '../../ui/CreditsBar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';

const CalendarItem = z.object({
  id: z.string(),
  name: z.string(),
  timezone: z.string(),
  slot_minutes: z.number(),
  capacity: z.number(),
  weekly_hours: z.record(z.string(), z.array(z.tuple([z.string(), z.string()]))).default({}),
  closed_dates: z.array(z.string()).default([]),
});
type Cal = z.infer<typeof CalendarItem>;

const DAYS = ['1', '2', '3', '4', '5', '6', '7'] as const;

type DayState = { open: boolean; ranges: Array<[string, string]> };
type WeekForm = Record<string, DayState>;

function defaultWeek(): WeekForm {
  const out: WeekForm = {};
  for (const d of DAYS) {
    out[d] = { open: d !== '7', ranges: [['10:00', '18:00']] };
  }
  return out;
}

function weekFromCalendar(wh: Record<string, Array<[string, string]>>): WeekForm {
  const out: WeekForm = {};
  for (const d of DAYS) {
    const ranges = wh[d];
    out[d] =
      ranges && ranges.length > 0
        ? { open: true, ranges: ranges.map(([a, b]) => [a, b]) }
        : { open: false, ranges: [['10:00', '18:00']] };
  }
  return out;
}

export function CalendarsSettings() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === 'admin' && !getViewing();

  const q = useQuery({
    queryKey: ['calendars'],
    queryFn: async () => {
      const res = await call('GET', '/api/v1/calendars', ItemList);
      return z.array(CalendarItem).parse(res.items);
    },
  });

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Cal | null>(null);
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [slotMinutes, setSlotMinutes] = useState('30');
  const [capacity, setCapacity] = useState('1');
  const [week, setWeek] = useState<WeekForm>(() => defaultWeek());
  const [closedDates, setClosedDates] = useState<string[]>([]);
  const [newClosed, setNewClosed] = useState('');
  const [err, setErr] = useState('');

  const save = useMutation({
    mutationFn: async (payload: z.infer<typeof CalendarSave>) => {
      if (editing) await call('PATCH', `/api/v1/calendars/${editing.id}`, Ok, payload);
      else await call('POST', '/api/v1/calendars', Created, payload);
    },
    onSuccess: () => {
      setOpen(false);
      setErr('');
      void qc.invalidateQueries({ queryKey: ['calendars'] });
      void qc.invalidateQueries({ queryKey: ['calendar-slots'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.settings.calendars.form.needName),
  });

  function openNew() {
    setEditing(null);
    setName('');
    setTimezone('Asia/Kolkata');
    setSlotMinutes('30');
    setCapacity('1');
    setWeek(defaultWeek());
    setClosedDates([]);
    setNewClosed('');
    setErr('');
    setOpen(true);
  }

  function openEdit(c: Cal) {
    setEditing(c);
    setName(c.name);
    setTimezone(c.timezone);
    setSlotMinutes(String(c.slot_minutes));
    setCapacity(String(c.capacity));
    setWeek(weekFromCalendar(c.weekly_hours));
    setClosedDates(c.closed_dates);
    setNewClosed('');
    setErr('');
    setOpen(true);
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (!name.trim()) {
      setErr(s.settings.calendars.form.needName);
      return;
    }
    const weekly_hours: Record<string, Array<[string, string]>> = {};
    for (const d of DAYS) {
      const r = week[d];
      if (!r?.open) continue;
      for (const [start, end] of r.ranges) {
        if (!start || !end || start >= end) {
          setErr(s.settings.calendars.form.invalidRange);
          return;
        }
      }
      weekly_hours[d] = r.ranges.map(([a, b]) => [a, b]);
    }
    save.mutate({
      name: name.trim(),
      timezone: timezone.trim() || 'Asia/Kolkata',
      slot_minutes: Math.min(480, Math.max(5, Number(slotMinutes) || 30)),
      capacity: Math.max(1, Number(capacity) || 1),
      weekly_hours,
      closed_dates: closedDates,
    });
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h2>{s.settings.calendars.title}</h2>
          <p className="quiet" style={{ margin: 0 }}>{s.settings.calendars.help}</p>
        </div>
        {isAdmin && (
          <Button type="button" kind="primary" onClick={openNew}>
            {s.settings.calendars.add}
          </Button>
        )}
      </div>

      <section className="pane stack" style={{ padding: 'var(--pad)' }}>
        <QueryState
          q={q}
          isEmpty={(list) => list.length === 0}
          empty={<Empty>{s.settings.calendars.empty}</Empty>}
        >
          {(list) => (
            <ul className="list">
              {list.map((c) => (
                <li key={c.id}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="stack" style={{ gap: 4 }}>
                      <strong>{c.name}</strong>
                      <span className="small quiet nums">
                        {s.settings.calendars.summary(c.slot_minutes, c.capacity, c.timezone, c.closed_dates.length)}
                      </span>
                    </div>
                    {isAdmin && (
                      <Button type="button" onClick={() => openEdit(c)}>{s.settings.calendars.edit}</Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </section>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={editing ? s.settings.calendars.form.editTitle : s.settings.calendars.form.addTitle}
      >
        <form className="stack" onSubmit={onSubmit}>
          <Field label={s.settings.calendars.form.name} value={name} onChange={(e) => setName(e.target.value)} required />
          <Field label={s.settings.calendars.form.timezone} value={timezone} onChange={(e) => setTimezone(e.target.value)} required />
          <div className="grid">
            <Field label={s.settings.calendars.form.slotMinutes} type="number" min={5} max={480} value={slotMinutes} onChange={(e) => setSlotMinutes(e.target.value)} />
            <Field label={s.settings.calendars.form.capacity} type="number" min={1} value={capacity} onChange={(e) => setCapacity(e.target.value)} />
          </div>

          <fieldset>
            <legend>{s.settings.calendars.form.weeklyHours}</legend>
            <div className="stack" style={{ gap: 8 }}>
              {DAYS.map((d) => {
                const r = week[d]!;
                const dayLabel = s.settings.hours.dayNames[d]!;
                return (
                  <div key={d} className="stack" style={{ gap: 6 }}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <Check
                        type="checkbox"
                        label={dayLabel}
                        checked={r.open}
                        onChange={(e) => setWeek({ ...week, [d]: { ...r, open: e.target.checked } })}
                      />
                      {r.open && (
                        <Button
                          type="button"
                          onClick={() =>
                            setWeek({
                              ...week,
                              [d]: { ...r, ranges: [...r.ranges, ['14:00', '18:00']] },
                            })
                          }
                        >
                          {s.settings.calendars.form.addRange}
                        </Button>
                      )}
                    </div>
                    {r.open && (
                      <div className="stack" style={{ gap: 6, paddingLeft: 28 }}>
                        {r.ranges.map(([start, end], idx) => (
                          <div key={idx} className="row">
                            <input
                              type="time"
                              aria-label={idx === 0 ? `${dayLabel} ${s.settings.calendars.form.from}` : `${dayLabel} ${s.settings.calendars.form.from} ${idx + 1}`}
                              value={start}
                              onChange={(e) => {
                                const next = r.ranges.map((pair, i) => (i === idx ? ([e.target.value, pair[1]] as [string, string]) : pair));
                                setWeek({ ...week, [d]: { ...r, ranges: next } });
                              }}
                            />
                            <input
                              type="time"
                              aria-label={idx === 0 ? `${dayLabel} ${s.settings.calendars.form.to}` : `${dayLabel} ${s.settings.calendars.form.to} ${idx + 1}`}
                              value={end}
                              onChange={(e) => {
                                const next = r.ranges.map((pair, i) => (i === idx ? ([pair[0], e.target.value] as [string, string]) : pair));
                                setWeek({ ...week, [d]: { ...r, ranges: next } });
                              }}
                            />
                            {r.ranges.length > 1 && (
                              <Button
                                type="button"
                                onClick={() =>
                                  setWeek({
                                    ...week,
                                    [d]: { ...r, ranges: r.ranges.filter((_, i) => i !== idx) },
                                  })
                                }
                              >
                                {s.settings.calendars.form.removeRange}
                              </Button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          <div className="row" style={{ alignItems: 'end' }}>
            <Field label={s.settings.calendars.form.addClosed} type="date" value={newClosed} onChange={(e) => setNewClosed(e.target.value)} />
            <Button
              type="button"
              onClick={() => {
                if (newClosed && !closedDates.includes(newClosed)) {
                  setClosedDates([...closedDates, newClosed].sort());
                  setNewClosed('');
                }
              }}
            >
              {s.settings.hours.addDateBtn}
            </Button>
          </div>
          {closedDates.length > 0 && (
            <div className="row">
              {closedDates.map((d) => (
                <Button key={d} type="button" onClick={() => setClosedDates(closedDates.filter((x) => x !== d))}>
                  {d} ×
                </Button>
              ))}
            </div>
          )}

          {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={save.isPending}>{s.settings.calendars.form.save}</Button>
            <Button type="button" onClick={() => setOpen(false)}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
