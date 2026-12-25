import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { AgentSpec } from '@contracts/agent-spec.ts';
import { AgentDetail, PublishResult } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { call, UiError } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, QueryState } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { ErrorLine, newKey } from '../owner/common.tsx';
import { Conversation } from './Conversation.tsx';
import { Goal } from './Goal.tsx';
import { Jobs } from './Jobs.tsx';
import { langName, Lines, lineLabel } from './Lines.tsx';
import { Rules } from './Rules.tsx';
import { TestPanel } from './TestPanel.tsx';
import { areasChanged, Versions } from './Versions.tsx';

type Detail = z.infer<typeof AgentDetail>;
type Problem = Detail['problems'][number];
type Save = 'saved' | 'saving' | 'unsaved' | 'failed' | 'conflict';
const TABS = ['who', 'jobs', 'conversation', 'lines', 'rules', 'versions'] as const;
type TabKey = (typeof TABS)[number];

/** What the tabs and the test panel get: the working copy, a way to change it, and the facts about saving. */
export type Studio = {
  id: string; name: string; spec: AgentSpec; liveVersionId: string | null;
  edit(change: (draft: AgentSpec) => void): void;      // the draft saves by itself 800 ms later
  flush(): Promise<void>;                              // save now, if there is anything to save
  version(): string;                                   // the draft being edited, or the live version before the first edit
  rename(name: string): Promise<void>; reload(): Promise<void>;
};

const shown = (d: Detail) => (d.draft ?? d.live)!;

/** A problem in a person's words, and where to fix it. The server's sentences name fields; these do not. */
function explain(p: Problem, spec: AgentSpec): { text: string; tab: TabKey; field: string } {
  const P = w.problems;
  const lang = (l: string | undefined) => langName(l ?? '');
  let m = /^lines\.([a-z0-9_]+)\.text\.([\w-]+)$/.exec(p.path);
  if (m) {
    const name = lineLabel(spec, m[1]!);
    return { tab: 'lines', field: p.path, text: /digit/.test(p.message) ? P.digit(name, lang(m[2])) : /script/.test(p.message) ? P.script(name, lang(m[2])) : P.line(name, lang(m[2])) };
  }
  m = /^missions\[(\d+)\]\.opening$/.exec(p.path);
  const job = m ? spec.missions[+m[1]!] : undefined;
  const missing = /no text for ([\w-]+)/.exec(p.message)?.[1];
  if (job && missing) return { tab: 'lines', field: `lines.${job.opening}.text.${missing}`, text: P.line(lineLabel(spec, job.opening), lang(missing)) };
  if (p.path === 'missions' || p.path.endsWith('.default_inbound')) return { tab: 'jobs', field: p.path, text: P.answers };
  m = /^missions\[(\d+)\]/.exec(p.path);
  if (m) return { tab: p.path.includes('.flow') ? 'conversation' : 'jobs', field: p.path, text: P.job(spec.missions[+m[1]!]?.label ?? '') };
  m = /^languages\[(\d+)\]/.exec(p.path);
  if (m) return { tab: 'who', field: 'languages', text: P.lang(lang(spec.languages[+m[1]!])) };
  m = /^voices\.([\w-]+)$/.exec(p.path);
  if (m) return { tab: 'who', field: 'languages', text: P.voice(lang(m[1])) };
  if (p.path === 'policies.max_call_sec') return { tab: 'rules', field: p.path, text: P.longest };
  if (/^(policies|transfer|turn_taking)/.test(p.path)) return { tab: 'rules', field: p.path, text: P.rules };
  return { tab: 'who', field: p.path, text: P.area(w.areas.who) };
}

export function AgentStudio() {
  const { id } = useParams({ strict: false }) as { id: string };
  const q = useQuery({ queryKey: ['agent', id], queryFn: () => call('GET', `/api/v1/agents/${id}`, AgentDetail), staleTime: Infinity, refetchOnWindowFocus: false }); // the editor owns the copy; it reloads on purpose
  return <QueryState q={q}>{(d) => <Editor key={id} id={id} initial={d} />}</QueryState>;
}

function Editor({ id, initial }: { id: string; initial: Detail }) {
  const qc = useQueryClient();
  const [d, setD] = useState(initial);
  const [spec, setSpec] = useState(shown(initial).spec);
  const [save, setSave] = useState<Save>('saved');
  const [saveError, setSaveError] = useState<unknown>(null);
  const [tab, setTab] = useState<TabKey>('who');
  const [focus, setFocus] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ theirs: Detail } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // What the asynchronous parts need to see: the newest copy, the hash it started from, and whether a save is on its way.
  const r = useRef({ spec: shown(initial).spec, base: shown(initial).spec_hash, version: shown(initial).version_id, dirty: false, saving: null as Promise<void> | null, timer: 0, conflict: false });

  const adopt = (x: Detail) => { const v = shown(x); Object.assign(r.current, { spec: v.spec, base: v.spec_hash, version: v.version_id, dirty: false, conflict: false }); setSpec(v.spec); setD(x); setSave('saved'); setSaveError(null); };
  const reload = async () => { adopt(await call('GET', `/api/v1/agents/${id}`, AgentDetail)); };

  async function flush(): Promise<void> {
    clearTimeout(r.current.timer);
    while (r.current.saving) await r.current.saving;
    if (!r.current.dirty || r.current.conflict) return;
    const sent = r.current.spec;
    r.current.saving = (async () => {
      setSave('saving');
      try {
        const x = await call('PATCH', `/api/v1/agents/${id}/draft`, AgentDetail, { spec: sent, base_hash: r.current.base });
        r.current.base = x.draft!.spec_hash; r.current.version = x.draft!.version_id;
        setD(x); setSaveError(null);
        if (r.current.spec === sent) { r.current.dirty = false; setSave('saved'); } else setSave('unsaved'); // typed again meanwhile: the next save is already waiting
      } catch (e) {
        if (e instanceof UiError && e.code === 'conflict') {
          r.current.conflict = true; setSave('conflict'); setDismissed(false);
          void call('GET', `/api/v1/agents/${id}`, AgentDetail).then((theirs) => setConflict({ theirs }));
        } else { setSave('failed'); setSaveError(e); }
      } finally { r.current.saving = null; }
    })();
    await r.current.saving;
  }
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const edit = (change: (draft: AgentSpec) => void) => {
    const next = structuredClone(r.current.spec);
    change(next);
    Object.assign(r.current, { spec: next, dirty: true });
    setSpec(next); setNotice(null);
    if (!r.current.conflict) { setSave((s) => (s === 'saving' ? s : 'unsaved')); clearTimeout(r.current.timer); r.current.timer = window.setTimeout(() => void flushRef.current(), 800); }
  };
  useEffect(() => { const c = r.current; return () => { clearTimeout(c.timer); void flushRef.current(); }; }, []); // leaving saves what is waiting
  useEffect(() => { const h = (e: BeforeUnloadEvent) => { if (r.current.dirty || r.current.saving) e.preventDefault(); }; window.addEventListener('beforeunload', h); return () => window.removeEventListener('beforeunload', h); }, []);

  const useTheirs = () => { adopt(conflict!.theirs); setConflict(null); };
  const useMine = () => { r.current.base = shown(conflict!.theirs).spec_hash; r.current.conflict = false; setConflict(null); setSave('unsaved'); void flush(); };

  async function publish() {
    setPublishing(true); setNotice(null); setPublishError(null);
    try {
      await flush();
      if (r.current.conflict || r.current.dirty) return; // not saved: the reason is on the screen
      const out = await call('POST', `/api/v1/agents/${id}/publish`, PublishResult, undefined, { idempotencyKey: newKey() });
      await reload();
      void qc.invalidateQueries({ queryKey: ['agent', id, 'versions'] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      setNotice(w.published(out.version));
    } catch (e) { setPublishError(e); } finally { setPublishing(false); }
  }
  async function rename(name: string) {
    await call('PATCH', `/api/v1/agents/${id}`, Ok, { name });
    setD((x) => ({ ...x, agent: { ...x.agent, name } }));
    void qc.invalidateQueries({ queryKey: ['agents'] });
  }

  useEffect(() => { // a problem leads to its field: open the tab, then focus the nearest field that exists
    if (!focus) return;
    for (let f = focus; f; f = f.replace(/(\.[^.[]+|\[\d+\])$/, '')) {
      const el = document.querySelector<HTMLElement>(`[data-path="${CSS.escape(f)}"]`);
      if (el) { el.focus(); break; }
    }
    setFocus(null);
  }, [focus, tab]);

  const s: Studio = { id, name: d.agent.name, spec, liveVersionId: d.live?.version_id ?? null, edit, flush, version: () => r.current.version, rename, reload };
  const problems = d.problems.map((p) => ({ p, e: explain(p, spec) }));
  const body: Record<TabKey, React.ReactNode> = { who: <Goal s={s} />, jobs: <Jobs s={s} />, conversation: <Conversation s={s} />, lines: <Lines s={s} />, rules: <Rules s={s} />, versions: <Versions s={s} /> };
  const word = w.save;
  const differs = conflict ? areasChanged(spec, shown(conflict.theirs).spec) : [];

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{d.agent.name}</h1>
        <div className="row">
          <Link to="/app/agents/$id/knowledge" params={{ id }} className="small">{w.brain.link}</Link>
          <span role="status" className="small quiet">{word[save === 'conflict' ? 'conflict' : save]}</span>
          {save === 'failed' && <Button onClick={() => void flush()}>{word.retry}</Button>}
          {save === 'conflict' && <Button onClick={() => setDismissed(false)}>{word.choose}</Button>}
          <Button kind="primary" busy={publishing} disabled={problems.length > 0 || save === 'conflict'} onClick={() => void publish()}>{w.publish}</Button>
        </div>
      </div>
      {notice && <p role="status" style={{ margin: 0 }}>{notice}</p>}
      <ErrorLine error={publishError ?? saveError} />
      {publishError instanceof UiError && /fact/i.test(publishError.message) && <Link to="/app/agents/$id/knowledge" params={{ id }}>{w.brain.openIt}</Link>}
      {problems.length > 0 && (
        <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={w.fix.title}>
          <p style={{ margin: 0 }}>{w.fix.line}</p>
          <ul className="list">{problems.map(({ e }, i) => <li key={i}><button type="button" className="linkish" onClick={() => { setTab(e.tab); setFocus(e.field); }}>{e.text}</button></li>)}</ul>
        </section>
      )}
      <div className="studio">
        <div className="stack" style={{ minWidth: 0 }}>
          <div className="tabs" role="tablist" aria-label={w.tabsLabel}>
            {TABS.map((k) => <button key={k} role="tab" type="button" aria-selected={tab === k} onClick={() => setTab(k)}>{w.tabs[k]}</button>)}
          </div>
          <div role="tabpanel" className="pane" style={{ padding: 'var(--pad)' }}>{body[tab]}</div>
        </div>
        <TestPanel s={s} />
      </div>
      <Dialog open={conflict !== null && !dismissed} onClose={() => setDismissed(true)} title={w.conflict.title}>
        <p style={{ margin: 0 }}>{w.conflict.line}</p>
        {differs.length > 0 && <p style={{ margin: 0 }}>{w.conflict.differs(differs.join(', '))}</p>}
        <div className="row"><Button onClick={useTheirs}>{w.conflict.theirs}</Button><Button kind="primary" onClick={useMine}>{w.conflict.mine}</Button></div>
      </Dialog>
    </div>
  );
}
