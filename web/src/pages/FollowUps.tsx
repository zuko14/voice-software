import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { AgentList, ChunkSave, MemberList, TaskKind, TaskPage, TaskPatch, TaskRow } from '@contracts/api.ts';
import { Created, Ok } from '@contracts/common.ts';
import { UiError, call } from '../api.ts';
import { getViewing } from '../auth.ts';
import { f } from '../i18n/followups-en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../ui/controls.tsx';
import { useRole } from '../ui/CreditsBar.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Phone, When } from '../ui/format.tsx';

type Task = z.infer<typeof TaskRow>;
type TaskKindT = z.infer<typeof TaskKind>;
type ChunkClass = z.infer<typeof ChunkSave>['class'];

const TOPIC_RE = /^[a-z][a-z0-9_]{0,39}$/;

function topicFromTask(task: Task): string {
  const words = (task.detail || task.title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return words && /^[a-z]/.test(words) ? words : 'caller_question';
}

export function FollowUpsPage() {
  const qc = useQueryClient();
  const role = useRole();
  const viewing = Boolean(getViewing());
  const isAdmin = role === 'admin' && !viewing;
  const canReassign = (role === 'admin' || role === 'supervisor') && !viewing;
  const isSupOrAdmin = role === 'admin' || role === 'supervisor';

  const [statusFilter, setStatusFilter] = useState<'open' | 'done' | 'dismissed'>('open');
  const [kindFilter, setKindFilter] = useState<string>('');
  const [mineOnly, setMineOnly] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');

  const [undoItem, setUndoItem] = useState<{ id: string; name: string } | null>(null);
  const undoTimer = useRef<number | undefined>(undefined);

  const [teachTask, setTeachTask] = useState<Task | null>(null);
  const [teachAgentId, setTeachAgentId] = useState('');
  const [teachContent, setTeachContent] = useState('');
  const [teachTopic, setTeachTopic] = useState('caller_question');
  const [teachClass, setTeachClass] = useState<ChunkClass>('verified');
  const [teachTriggers, setTeachTriggers] = useState('');
  const [teachErr, setTeachErr] = useState('');

  useEffect(() => () => window.clearTimeout(undoTimer.current), []);

  const tasksQ = useInfiniteQuery({
    queryKey: ['tasks', statusFilter, kindFilter, mineOnly],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({
        status: statusFilter,
        limit: '50',
        ...(kindFilter && { kind: kindFilter }),
        ...(isSupOrAdmin && mineOnly && { mine: 'true' }),
        ...(pageParam && { cursor: pageParam }),
      }).toString();
      return call('GET', `/api/v1/tasks?${qs}`, TaskPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const membersQ = useQuery({
    queryKey: ['members'],
    enabled: canReassign,
    queryFn: () => call('GET', '/api/v1/members', MemberList),
  });

  const agentsQ = useQuery({
    queryKey: ['agents'],
    enabled: isAdmin,
    queryFn: () => call('GET', '/api/v1/agents', AgentList),
  });

  const patchTask = useMutation({
    mutationFn: ({ id, body }: { id: string; body: z.infer<typeof TaskPatch> }) =>
      call('PATCH', `/api/v1/tasks/${id}`, Ok, body),
    onSuccess: () => {
      setErr('');
      void qc.invalidateQueries({ queryKey: ['tasks'] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : 'Could not update follow-up.'),
  });

  const agents = agentsQ.data?.items ?? [];
  const effectiveAgentId = teachAgentId || agents[0]?.id || '';

  const saveFact = useMutation({
    mutationFn: async () => {
      if (!teachTask) return;
      if (!effectiveAgentId) throw new UiError('validation_failed', f.followUps.teach.needAgent);
      if (!teachContent.trim()) throw new UiError('validation_failed', f.followUps.teach.needFact);
      if (!TOPIC_RE.test(teachTopic)) throw new UiError('validation_failed', f.followUps.teach.topicHelp);
      const triggers =
        teachClass === 'conditional'
          ? teachTriggers
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean)
          : [];
      if (teachClass === 'conditional' && triggers.length === 0) {
        triggers.push(teachTopic);
      }
      return call('POST', `/api/v1/agents/${effectiveAgentId}/chunks`, Created, {
        class: teachClass,
        topic: teachTopic,
        question: (teachTask.detail || teachTask.title).slice(0, 500),
        content: teachContent.trim(),
        spoken: {},
        triggers,
        approve: true,
      });
    },
    onSuccess: () => {
      setTeachTask(null);
      setTeachErr('');
      setNotice(f.followUps.teach.saved);
    },
    onError: (e) => setTeachErr(e instanceof UiError ? e.message : f.followUps.teach.needFact),
  });

  function markDone(task: Task) {
    setErr('');
    setNotice('');
    patchTask.mutate(
      { id: task.id, body: { status: 'done' } },
      {
        onSuccess: () => {
          window.clearTimeout(undoTimer.current);
          setUndoItem({ id: task.id, name: task.lead?.name ?? '' });
          undoTimer.current = window.setTimeout(() => setUndoItem(null), 10_000);
        },
      },
    );
  }

  function undoDone() {
    if (!undoItem || patchTask.isPending) return;
    const target = undoItem;
    patchTask.mutate(
      { id: target.id, body: { status: 'open' } },
      {
        onSuccess: () => {
          window.clearTimeout(undoTimer.current);
          setUndoItem(null);
        },
      },
    );
  }

  function openTeach(task: Task) {
    setTeachTask(task);
    setTeachErr('');
    setTeachContent('');
    setTeachTopic(topicFromTask(task));
    setTeachClass('verified');
    setTeachTriggers('');
    setTeachAgentId(agents[0]?.id ?? '');
  }

  const assignees = (membersQ.data?.items ?? []).filter((m) => !m.disabled && m.role !== 'viewer');

  function renderActions(task: Task, primaryCall: boolean) {
    return (
      <div className="row">
        {task.lead && (
          <>
            <a className={`btn ${primaryCall ? 'btn-primary' : ''}`} href={`tel:${task.lead.phone_e164}`}>
              {f.followUps.actions.call}
            </a>
            <a
              className="btn"
              href={`https://wa.me/${task.lead.phone_e164.replace(/\D/g, '')}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {f.followUps.actions.whatsapp}
            </a>
          </>
        )}
        {!viewing && task.status === 'open' && (
          <Button type="button" onClick={() => markDone(task)}>
            {f.followUps.actions.done}
          </Button>
        )}
        {!viewing && task.status !== 'open' && (
          <Button type="button" onClick={() => patchTask.mutate({ id: task.id, body: { status: 'open' } })}>
            {f.followUps.actions.reopen}
          </Button>
        )}
        {isAdmin && task.kind === 'question' && (
          <Button type="button" onClick={() => openTeach(task)}>
            {f.followUps.actions.teach}
          </Button>
        )}
        {task.call_id && (
          <Link className="small" to="/app/calls/$id" params={{ id: task.call_id }}>
            {f.followUps.actions.openCall}
          </Link>
        )}
      </div>
    );
  }

  function renderTaskMeta(task: Task) {
    return (
      <>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span>
            {task.lead ? (
              task.lead.name ? (
                <>
                  <strong>{task.lead.name}</strong> ·{' '}
                  <span className="small quiet"><Phone e164={task.lead.phone_e164} /></span>
                </>
              ) : (
                <strong><Phone e164={task.lead.phone_e164} /></strong>
              )
            ) : (
              <strong>{f.followUps.kinds[task.kind] ?? task.kind}</strong>
            )}
          </span>
          <Status tone={task.urgent ? 'person' : 'wait'}>
            {f.followUps.kinds[task.kind] ?? task.kind}
            {task.urgent ? ` · ${f.followUps.urgent}` : ''}
          </Status>
        </div>

        <p style={{ margin: 0 }}>{task.title}</p>
        {task.detail && (
          <p className="small quiet" style={{ margin: 0 }}>{task.detail}</p>
        )}
        <p className="small quiet" style={{ margin: 0 }}>
          {f.followUps.due} <When at={task.due_at} />
        </p>

        {canReassign && (
          <div style={{ maxWidth: 260 }}>
            <SelectField
              label={f.followUps.actions.assign}
              value={task.assigned_to ?? ''}
              onChange={(e) => patchTask.mutate({ id: task.id, body: { assigned_to: e.target.value || null } })}
            >
              <option value="">{f.followUps.actions.unassigned}</option>
              {assignees.map((m) => (
                <option key={m.user_id} value={m.user_id}>{m.full_name || m.email}</option>
              ))}
            </SelectField>
          </div>
        )}
      </>
    );
  }

  const allItems = tasksQ.data?.pages.flatMap((p) => p.items) ?? [];
  const urgentCount = allItems.filter((x) => x.urgent).length;
  const first = statusFilter === 'open' ? allItems[0] : undefined;
  const rest = first ? allItems.slice(1) : allItems;

  const filtersBar = (
    <div className="row">
      <SelectField
        label={f.followUps.filters.status}
        value={statusFilter}
        onChange={(e) => setStatusFilter(e.target.value as 'open' | 'done' | 'dismissed')}
      >
        <option value="open">{f.followUps.statuses.open}</option>
        <option value="done">{f.followUps.statuses.done}</option>
        <option value="dismissed">{f.followUps.statuses.dismissed}</option>
      </SelectField>

      <SelectField
        label={f.followUps.filters.kind}
        value={kindFilter}
        onChange={(e) => setKindFilter(e.target.value)}
      >
        <option value="">{f.followUps.filters.allKinds}</option>
        {TaskKind.options.map((k: TaskKindT) => (
          <option key={k} value={k}>{f.followUps.kinds[k] ?? k}</option>
        ))}
      </SelectField>

      {isSupOrAdmin && (
        <div style={{ alignSelf: 'end' }}>
          <Check
            type="checkbox"
            label={f.followUps.filters.mineOnly}
            checked={mineOnly}
            onChange={(e) => setMineOnly(e.target.checked)}
          />
        </div>
      )}
    </div>
  );

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h1>{f.followUps.title}</h1>
        {tasksQ.isSuccess && (
          <p className="quiet" style={{ margin: 0 }}>
            {statusFilter === 'open'
              ? f.followUps.summary(allItems.length, urgentCount)
              : `${allItems.length.toLocaleString('en-IN')} ${f.followUps.statuses[statusFilter]?.toLowerCase() ?? statusFilter}.`}
          </p>
        )}
      </div>

      {undoItem && (
        <div role="status" className="pane row" style={{ padding: '12px 16px', justifyContent: 'space-between', borderColor: 'var(--reef)' }}>
          <span>{f.followUps.undoBanner(undoItem.name)}</span>
          <Button type="button" onClick={undoDone}>{f.followUps.undo}</Button>
        </div>
      )}

      {notice && (
        <p role="status" className="small" style={{ margin: 0, color: 'var(--reef)' }}>{notice}</p>
      )}
      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      {statusFilter !== 'open' && filtersBar}

      <QueryState
        q={tasksQ}
        isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
        empty={
          <div className="stack">
            {statusFilter === 'open' && filtersBar}
            <section className="pane" style={{ padding: 'var(--pad)' }}><Empty>{f.followUps.empty}</Empty></section>
          </div>
        }
      >
        {() => (
          <div className="stack">
            {first && (
              <section aria-label={f.followUps.nextRegion} className="pane stack" style={{ padding: 14, gap: 10 }}>
                {renderTaskMeta(first)}
                {renderActions(first, true)}
              </section>
            )}

            {statusFilter === 'open' && filtersBar}

            {rest.length > 0 && (
              <section className="pane stack" style={{ padding: 'var(--pad)' }}>
                {first && <h2 className="small quiet">{f.followUps.moreHeading}</h2>}
                <ul className="list">
                  {rest.map((task) => (
                    <li key={task.id}>
                      {renderTaskMeta(task)}
                      {renderActions(task, false)}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {tasksQ.hasNextPage && (
              <div>
                <Button type="button" busy={tasksQ.isFetchingNextPage} onClick={() => void tasksQ.fetchNextPage()}>
                  {f.followUps.loadMore}
                </Button>
              </div>
            )}
          </div>
        )}
      </QueryState>

      <Dialog open={Boolean(teachTask)} onClose={() => setTeachTask(null)} title={f.followUps.teach.title}>
        {teachTask && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              saveFact.mutate();
            }}
          >
            <p className="small quiet" style={{ margin: 0 }}>
              <strong>{f.followUps.teach.asked}:</strong> {teachTask.detail || teachTask.title}
            </p>
            {agents.length === 0 && !agentsQ.isPending ? (
              <p className="small notice" style={{ margin: 0 }}>{f.followUps.teach.noAgents}</p>
            ) : (
              <SelectField
                label={f.followUps.teach.agent}
                value={effectiveAgentId}
                onChange={(e) => setTeachAgentId(e.target.value)}
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </SelectField>
            )}
            <div className="field">
              <label htmlFor="teach-fact-input">{f.followUps.teach.fact}</label>
              <textarea
                id="teach-fact-input"
                rows={4}
                maxLength={1200}
                value={teachContent}
                onChange={(e) => setTeachContent(e.target.value)}
                required
              />
            </div>
            <Field
              label={f.followUps.teach.topic}
              help={f.followUps.teach.topicHelp}
              value={teachTopic}
              onChange={(e) => setTeachTopic(e.target.value)}
              error={TOPIC_RE.test(teachTopic) ? undefined : f.followUps.teach.topicHelp}
            />
            <SelectField
              label={f.followUps.teach.cls}
              value={teachClass}
              onChange={(e) => setTeachClass(e.target.value as ChunkClass)}
            >
              <option value="verified">{f.followUps.teach.classes.verified}</option>
              <option value="conditional">{f.followUps.teach.classes.conditional}</option>
              <option value="forbidden">{f.followUps.teach.classes.forbidden}</option>
            </SelectField>
            {teachClass === 'conditional' && (
              <Field
                label={f.followUps.teach.triggers}
                help={f.followUps.teach.triggersHelp}
                value={teachTriggers}
                onChange={(e) => setTeachTriggers(e.target.value)}
              />
            )}
            {teachErr && <p role="alert" className="notice" style={{ margin: 0 }}>{teachErr}</p>}
            <div className="row">
              <Button type="submit" kind="primary" busy={saveFact.isPending}>{f.followUps.teach.save}</Button>
              <Button type="button" onClick={() => setTeachTask(null)}>{f.followUps.teach.cancel}</Button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
