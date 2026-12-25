import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { AppointmentPage, AppointmentSave, ItemList, SlotList } from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call } from '../api.ts';
import { getViewing } from '../auth.ts';
import { s } from '../i18n/settings-en.ts';
import { Button, Empty, Field, QueryState, SelectField, Status } from '../ui/controls.tsx';
import { useRole } from '../ui/CreditsBar.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { formatPhone } from '../ui/format.tsx';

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
type Appt = z.infer<typeof AppointmentPage>['items'][number];

function safeTz(tz?: string): string {
  if (!tz) return 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'Asia/Kolkata';
  }
}

function partsInZone(d: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz(tz),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const h = get('hour');
  return { year: get('year'), month: get('month'), day: get('day'), hour: h === 24 ? 0 : h, minute: get('minute') };
}

function dayInZone(at: Date | string, tz: string): string {
  const d = typeof at === 'string' ? new Date(at) : at;
  const p = partsInZone(d, tz);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function wallToUtcIso(day: string, hhmm: string, tz: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const targetWallMs = Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0, 0);
  const zone = safeTz(tz);
  let utcMs = targetWallMs;
  for (let i = 0; i < 2; i++) {
    const p = partsInZone(new Date(utcMs), zone);
    const seenWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    utcMs += targetWallMs - seenWallMs;
  }
  return new Date(utcMs).toISOString();
}

function formatDayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' });
}

function formatTimeInZone(iso: string, tz: string): string {
  return new Date(iso)
    .toLocaleTimeString('en-IN', { timeZone: safeTz(tz), hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(/\s?([ap]m)/i, ' $1')
    .toLowerCase();
}

function statusTone(st: string): 'ok' | 'wait' | 'person' | 'bad' {
  if (st === 'confirmed' || st === 'completed') return 'ok';
  if (st === 'held') return 'wait';
  if (st === 'no_show') return 'person';
  return 'bad';
}

export function BookingsPage() {
  const qc = useQueryClient();
  const role = useRole();
  const canEdit = (role === 'supervisor' || role === 'admin') && !getViewing();
  const viewerMasked = role === 'viewer';

  const [view, setView] = useState<'day' | 'week'>('day');
  const [day, setDay] = useState(() => dayInZone(new Date(), 'Asia/Kolkata'));
  const [calId, setCalId] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [moveAppt, setMoveAppt] = useState<Appt | null>(null);

  const [form, setForm] = useState({
    calendarId: '',
    startsAt: '',
    customDate: day,
    customTime: '10:00',
    phone: '',
    name: '',
    partySize: '1',
    note: '',
  });
  const [idemKey, setIdemKey] = useState('');
  const [moveTarget, setMoveTarget] = useState('');
  const [err, setErr] = useState('');

  const calsQ = useQuery({
    queryKey: ['calendars'],
    queryFn: async () => {
      const res = await call('GET', '/api/v1/calendars', ItemList);
      return z.array(CalendarItem).parse(res.items);
    },
  });

  const cals = calsQ.data ?? [];
  const activeCal: Cal | undefined = cals.find((c) => c.id === calId) ?? cals[0];
  const tz = safeTz(activeCal?.timezone);

  const days = useMemo(
    () => (view === 'day' ? [day] : Array.from({ length: 7 }, (_, i) => addDays(day, i))),
    [day, view],
  );
  const rangeFrom = useMemo(() => wallToUtcIso(day, '00:00', tz), [day, tz]);
  const rangeTo = useMemo(
    () => wallToUtcIso(addDays(day, view === 'day' ? 1 : 7), '00:00', tz),
    [day, view, tz],
  );

  const slotsQ = useQuery({
    queryKey: ['calendar-slots', activeCal?.id, rangeFrom, rangeTo],
    enabled: Boolean(activeCal?.id),
    queryFn: () =>
      call(
        'GET',
        `/api/v1/calendars/${activeCal!.id}/slots?from=${encodeURIComponent(rangeFrom)}&to=${encodeURIComponent(rangeTo)}`,
        SlotList,
      ),
  });

  const addCal = cals.find((c) => c.id === form.calendarId) ?? activeCal;
  const addTz = safeTz(addCal?.timezone);
  const addRangeFrom = useMemo(() => wallToUtcIso(day, '00:00', addTz), [day, addTz]);
  const addRangeTo = useMemo(
    () => wallToUtcIso(addDays(day, view === 'day' ? 1 : 7), '00:00', addTz),
    [day, view, addTz],
  );
  const addSlotsQ = useQuery({
    queryKey: ['calendar-slots', addCal?.id, addRangeFrom, addRangeTo],
    enabled: addOpen && Boolean(addCal?.id),
    queryFn: () =>
      call(
        'GET',
        `/api/v1/calendars/${addCal!.id}/slots?from=${encodeURIComponent(addRangeFrom)}&to=${encodeURIComponent(addRangeTo)}`,
        SlotList,
      ),
  });

  const moveDet = (moveAppt?.details ?? {}) as Record<string, unknown>;
  const moveCal =
    (typeof moveDet.calendar_id === 'string' ? cals.find((c) => c.id === moveDet.calendar_id) : undefined) ??
    activeCal;
  const moveTz = safeTz(moveCal?.timezone);
  const moveRangeFrom = useMemo(() => wallToUtcIso(day, '00:00', moveTz), [day, moveTz]);
  const moveRangeTo = useMemo(
    () => wallToUtcIso(addDays(day, view === 'day' ? 1 : 7), '00:00', moveTz),
    [day, view, moveTz],
  );
  const moveSlotsQ = useQuery({
    queryKey: ['calendar-slots', moveCal?.id, moveRangeFrom, moveRangeTo],
    enabled: Boolean(moveAppt) && Boolean(moveCal?.id),
    queryFn: () =>
      call(
        'GET',
        `/api/v1/calendars/${moveCal!.id}/slots?from=${encodeURIComponent(moveRangeFrom)}&to=${encodeURIComponent(moveRangeTo)}`,
        SlotList,
      ),
  });

  const apptsQ = useInfiniteQuery({
    queryKey: ['appointments'],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: '200', ...(pageParam && { cursor: pageParam }) }).toString();
      return call('GET', `/api/v1/appointments?${qs}`, AppointmentPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const allAppts = apptsQ.data?.pages.flatMap((p) => p.items) ?? [];
  const daySet = useMemo(() => new Set(days), [days]);

  const visibleAppts = useMemo(
    () =>
      allAppts.filter((a) => {
        const d = dayInZone(a.starts_at, tz);
        if (!daySet.has(d)) return false;
        const det = (a.details ?? {}) as Record<string, unknown>;
        if (activeCal && typeof det.calendar_id === 'string' && det.calendar_id !== activeCal.id) {
          return false;
        }
        return true;
      }),
    [allAppts, daySet, activeCal, tz],
  );

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['appointments'] });
    void qc.invalidateQueries({ queryKey: ['calendar-slots'] });
  };

  const patchAppt = useMutation({
    mutationFn: ({ id, body }: { id: string; body: { status?: 'confirmed' | 'canceled' | 'no_show' | 'completed'; starts_at?: string } }) =>
      call('PATCH', `/api/v1/appointments/${id}`, Ok, body),
    onSuccess: () => {
      setMoveAppt(null);
      setErr('');
      refreshAll();
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.bookings.form.needTime),
  });

  const createAppt = useMutation({
    mutationFn: (payload: z.infer<typeof AppointmentSave>) =>
      call('POST', '/api/v1/appointments', Created, payload, { idempotencyKey: idemKey }),
    onSuccess: () => {
      setAddOpen(false);
      setErr('');
      refreshAll();
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : s.bookings.form.needPhone),
  });

  const slots = slotsQ.data?.items ?? [];
  const slotsByDay = useMemo(() => {
    const map = new Map<string, Array<{ starts_at: string; free: number }>>();
    for (const d of days) map.set(d, []);
    for (const sl of slots) {
      const d = dayInZone(sl.starts_at, tz);
      const list = map.get(d);
      if (list) list.push(sl);
    }
    return map;
  }, [days, slots, tz]);

  const addSlots = addSlotsQ.data?.items ?? [];
  const openAddSlots = useMemo(() => addSlots.filter((x) => x.free > 0), [addSlots]);

  useEffect(() => {
    if (!addOpen) return;
    if (openAddSlots.length === 0) {
      if (form.startsAt) setForm((f) => ({ ...f, startsAt: '' }));
      return;
    }
    if (!openAddSlots.some((x) => x.starts_at === form.startsAt)) {
      setForm((f) => ({ ...f, startsAt: openAddSlots[0]!.starts_at }));
    }
  }, [addOpen, openAddSlots, form.startsAt]);

  const moveSlots = useMemo(() => {
    if (!moveAppt) return [];
    const list = moveSlotsQ.data?.items ?? slots;
    return list.filter((x) => x.free >= moveAppt.party_size || x.starts_at === moveAppt.starts_at);
  }, [moveAppt, moveSlotsQ.data, slots]);

  useEffect(() => {
    if (!moveAppt) return;
    if (!moveSlots.some((x) => x.starts_at === moveTarget)) {
      const alt = moveSlots.find((x) => x.starts_at !== moveAppt.starts_at)?.starts_at ?? moveAppt.starts_at;
      setMoveTarget(alt);
    }
  }, [moveAppt, moveSlots, moveTarget]);

  function openAdd(preSlot?: string) {
    setErr('');
    setIdemKey(crypto.randomUUID());
    const defaultSlot = preSlot ?? slots.find((x) => x.free > 0)?.starts_at ?? '';
    setForm({
      calendarId: activeCal?.id ?? '',
      startsAt: defaultSlot,
      customDate: day,
      customTime: '10:00',
      phone: '',
      name: '',
      partySize: '1',
      note: '',
    });
    setAddOpen(true);
  }

  function submitAdd(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    const targetCal = form.calendarId || activeCal?.id || '';
    const targetTz = safeTz(cals.find((c) => c.id === targetCal)?.timezone ?? tz);
    const startsAt =
      openAddSlots.length > 0 && form.startsAt
        ? form.startsAt
        : form.customDate && form.customTime
          ? wallToUtcIso(form.customDate, form.customTime, targetTz)
          : '';
    if (!targetCal || !startsAt) {
      setErr(s.bookings.form.needTime);
      return;
    }
    if (!form.phone.trim()) {
      setErr(s.bookings.form.needPhone);
      return;
    }
    createAppt.mutate({
      calendar_id: targetCal,
      starts_at: startsAt,
      party_size: Math.max(1, Number(form.partySize) || 1),
      phone: form.phone.trim(),
      name: form.name.trim(),
      note: form.note.trim(),
    });
  }

  function openMove(a: Appt) {
    setErr('');
    const otherSlot =
      slots.find((x) => x.free >= a.party_size && x.starts_at !== a.starts_at)?.starts_at ?? a.starts_at;
    setMoveTarget(otherSlot);
    setMoveAppt(a);
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 4 }}>
          <h1>{s.bookings.title}</h1>
          <p className="quiet" style={{ margin: 0 }}>{s.bookings.summary(visibleAppts.length, view)}</p>
        </div>
        {canEdit && activeCal && (
          <Button kind="primary" type="button" onClick={() => openAdd()}>
            {s.bookings.add}
          </Button>
        )}
      </div>

      <QueryState
        q={calsQ}
        isEmpty={(list) => list.length === 0}
        empty={
          <section className="pane" style={{ padding: 'var(--pad)' }}>
            <Empty action={<Link className="btn" to="/app/settings/calendars">{s.bookings.openCalendars}</Link>}>
              {s.bookings.noCalendars}
            </Empty>
          </section>
        }
      >
        {() => (
          <>
            <section className="pane row" style={{ padding: 'var(--pad)', justifyContent: 'space-between' }}>
              <div className="row">
                <SelectField label={s.bookings.calendar} value={activeCal?.id ?? ''} onChange={(e) => setCalId(e.target.value)}>
                  {cals.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({s.bookings.capacitySummary(c.capacity, c.slot_minutes)})
                    </option>
                  ))}
                </SelectField>
                <Field label={s.bookings.date} type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
              </div>

              <div className="row">
                <Button type="button" onClick={() => setDay(addDays(day, view === 'day' ? -1 : -7))}>{s.bookings.prev}</Button>
                <Button type="button" onClick={() => setDay(dayInZone(new Date(), tz))}>{s.bookings.today}</Button>
                <Button type="button" onClick={() => setDay(addDays(day, view === 'day' ? 1 : 7))}>{s.bookings.next}</Button>
                <Button type="button" kind={view === 'day' ? 'primary' : 'plain'} onClick={() => setView('day')}>{s.bookings.day}</Button>
                <Button type="button" kind={view === 'week' ? 'primary' : 'plain'} onClick={() => setView('week')}>{s.bookings.week}</Button>
              </div>
            </section>

            <section className="pane stack" style={{ padding: 'var(--pad)' }}>
              <h2>{s.bookings.slotsTitle}</h2>
              <QueryState q={slotsQ}>
                {() => (
                  <div className="grid">
                    {days.map((d) => {
                      const daySlots = slotsByDay.get(d) ?? [];
                      return (
                        <div key={d} className="stack" style={{ gap: 8 }}>
                          <strong>{formatDayLabel(d)}</strong>
                          {daySlots.length === 0 ? (
                            <p className="quiet small" style={{ margin: 0 }}>{s.bookings.noSlots}</p>
                          ) : (
                            <ul className="list">
                              {daySlots.map((sl) => (
                                <li key={sl.starts_at}>
                                  <div className="row" style={{ justifyContent: 'space-between' }}>
                                    <span className="nums" style={{ fontWeight: 600 }}>{formatTimeInZone(sl.starts_at, tz)}</span>
                                    <span className="small nums">
                                      {sl.free > 0
                                        ? s.bookings.freeOf(sl.free, activeCal?.capacity ?? sl.free)
                                        : s.bookings.full}
                                    </span>
                                  </div>
                                  {canEdit && sl.free > 0 && (
                                    <div>
                                      <Button type="button" onClick={() => openAdd(sl.starts_at)}>
                                        {s.bookings.actions.bookHere}
                                      </Button>
                                    </div>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </QueryState>
            </section>

            <section className="pane stack" style={{ padding: 'var(--pad)' }}>
              <h2>{s.bookings.appointmentsTitle}</h2>
              {err && !addOpen && !moveAppt && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
              <QueryState q={apptsQ}>
                {() => (
                  <>
                    {visibleAppts.length === 0 ? (
                      <Empty>{s.bookings.empty}</Empty>
                    ) : (
                      <ul className="list">
                        {visibleAppts.map((a) => {
                          const det = (a.details ?? {}) as Record<string, unknown>;
                          const note = typeof det.note === 'string' ? det.note : '';
                          const activeStatus = a.status === 'held' || a.status === 'confirmed';
                          const apptDay = dayInZone(a.starts_at, tz);
                          const apptTime = formatTimeInZone(a.starts_at, tz);
                          return (
                            <li key={a.id}>
                              <div className="row" style={{ justifyContent: 'space-between' }}>
                                <span>
                                  <strong>{a.lead_name || s.bookings.unknownPerson}</strong>
                                  {a.phone && (
                                    <>
                                      {' · '}
                                      <span className="nums">{formatPhone(a.phone, viewerMasked)}</span>
                                    </>
                                  )}
                                </span>
                                <Status tone={statusTone(a.status)}>
                                  {s.bookings.statuses[a.status as keyof typeof s.bookings.statuses] ?? a.status}
                                </Status>
                              </div>
                              <div className="row small quiet">
                                <time dateTime={a.starts_at}>{formatDayLabel(apptDay)}, {apptTime}</time>
                                <span className="nums">· {s.bookings.seats(a.party_size)}</span>
                                {note && <span>· {note}</span>}
                              </div>
                              {canEdit && activeStatus && (
                                <div className="row">
                                  {a.status === 'held' && (
                                    <Button
                                      type="button"
                                      busy={patchAppt.isPending}
                                      onClick={() => patchAppt.mutate({ id: a.id, body: { status: 'confirmed' } })}
                                    >
                                      {s.bookings.actions.confirm}
                                    </Button>
                                  )}
                                  <Button
                                    type="button"
                                    busy={patchAppt.isPending}
                                    onClick={() => patchAppt.mutate({ id: a.id, body: { status: 'completed' } })}
                                  >
                                    {s.bookings.actions.arrived}
                                  </Button>
                                  <Button
                                    type="button"
                                    busy={patchAppt.isPending}
                                    onClick={() => patchAppt.mutate({ id: a.id, body: { status: 'no_show' } })}
                                  >
                                    {s.bookings.actions.notArrived}
                                  </Button>
                                  <Button type="button" onClick={() => openMove(a)}>
                                    {s.bookings.actions.move}
                                  </Button>
                                  <Button
                                    type="button"
                                    kind="danger"
                                    busy={patchAppt.isPending}
                                    onClick={() => patchAppt.mutate({ id: a.id, body: { status: 'canceled' } })}
                                  >
                                    {s.bookings.actions.cancel}
                                  </Button>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {apptsQ.hasNextPage && (
                      <div>
                        <Button type="button" busy={apptsQ.isFetchingNextPage} onClick={() => void apptsQ.fetchNextPage()}>
                          {s.common.loadMore}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </QueryState>
            </section>
          </>
        )}
      </QueryState>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title={s.bookings.form.title}>
        <form className="stack" onSubmit={submitAdd}>
          <SelectField
            label={s.bookings.form.calendar}
            value={form.calendarId}
            onChange={(e) => setForm({ ...form, calendarId: e.target.value, startsAt: '' })}
          >
            {cals.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </SelectField>
          {openAddSlots.length > 0 ? (
            <SelectField label={s.bookings.form.slot} value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })}>
              {openAddSlots.map((sl) => (
                <option key={sl.starts_at} value={sl.starts_at}>
                  {formatDayLabel(dayInZone(sl.starts_at, addTz))} · {formatTimeInZone(sl.starts_at, addTz)} ({s.bookings.freeOf(sl.free, addCal?.capacity ?? sl.free)})
                </option>
              ))}
            </SelectField>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              <p className="small quiet" style={{ margin: 0 }}>{s.bookings.form.noOpenSlots}</p>
              <div className="grid">
                <Field label={s.bookings.date} type="date" value={form.customDate} onChange={(e) => setForm({ ...form, customDate: e.target.value })} />
                <Field label={s.bookings.form.slot} type="time" value={form.customTime} onChange={(e) => setForm({ ...form, customTime: e.target.value })} />
              </div>
            </div>
          )}
          <Field label={s.bookings.form.phone} type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} required />
          <Field label={s.bookings.form.name} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Field label={s.bookings.form.partySize} type="number" min={1} max={500} value={form.partySize} onChange={(e) => setForm({ ...form, partySize: e.target.value })} />
          <Field label={s.bookings.form.note} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
          <div className="row">
            <Button type="submit" kind="primary" busy={createAppt.isPending}>{s.bookings.form.save}</Button>
            <Button type="button" onClick={() => setAddOpen(false)}>{s.common.cancel}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={moveAppt !== null} onClose={() => setMoveAppt(null)} title={s.bookings.form.moveTitle}>
        {moveAppt && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (!moveTarget) return;
              patchAppt.mutate({ id: moveAppt.id, body: { starts_at: moveTarget } });
            }}
          >
            <SelectField label={s.bookings.form.newTime} value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)}>
              {moveSlots.map((sl) => (
                <option key={sl.starts_at} value={sl.starts_at}>
                  {formatDayLabel(dayInZone(sl.starts_at, moveTz))} · {formatTimeInZone(sl.starts_at, moveTz)} ({s.bookings.freeOf(sl.free, moveCal?.capacity ?? sl.free)})
                </option>
              ))}
            </SelectField>
            {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}
            <div className="row">
              <Button type="submit" kind="primary" busy={patchAppt.isPending}>{s.bookings.form.moveSave}</Button>
              <Button type="button" onClick={() => setMoveAppt(null)}>{s.common.cancel}</Button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
