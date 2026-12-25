import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useRef, useState, useEffect } from 'react';
import type { z } from 'zod';
import { ChunkPage, DocumentList, KnowledgeHits } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Field, QueryState, Status } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { ErrorLine } from '../owner/common.tsx';
import { AddKnowledge, type Kind } from './AddKnowledge.tsx';
import { CLASSES, ClashCard, EditFact, LiveCard, TrayCard, type Chunk, type Class } from './FactCard.tsx';

type Doc = z.infer<typeof DocumentList>['items'][number];
const b = w.brain;

// ---------- two facts that disagree (the same rule the server uses to refuse the second approval, ADR-051) ----------
const numbers = (s: string) => (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(',', ''));
function differ(x: Chunk, y: Chunk): boolean {
  const p = [...new Set(numbers(x.content))], q = [...new Set(numbers(y.content))];
  return x.topic === y.topic && p.length > 0 && q.length > 0 && !(p.length === q.length && p.every((n) => q.includes(n)));
}
function clashes(all: Chunk[]): { topic: string; items: Chunk[] }[] {
  return [...new Set(all.map((c) => c.topic))].flatMap((topic) => {
    const same = all.filter((c) => c.topic === topic), items = same.filter((c) => same.some((o) => o !== c && differ(c, o)));
    return items.length ? [{ topic, items }] : [];
  });
}

/** The whole fact, as the server wants it; a fact said only when asked always has a trigger, so its topic is one when nothing else was written. */
function body(c: Chunk, over: Partial<Pick<Chunk, 'class' | 'topic' | 'content' | 'triggers'>>, approve: boolean) {
  const m = { ...c, ...over };
  return { class: m.class, topic: m.topic, question: m.question, content: m.content, spoken: m.spoken, triggers: m.class === 'conditional' && m.triggers.length === 0 ? [m.topic] : m.triggers, approve };
}

function state(d: Doc): { tone: 'ok' | 'wait' | 'person' | 'bad'; text: string } {
  if (d.status === 'pending') return { tone: 'wait', text: b.states.waiting };
  if (d.status === 'processing') return { tone: 'wait', text: b.states.reading };
  if (d.status === 'failed') return { tone: 'bad', text: b.states.failed };
  return d.pending_review > 0 ? { tone: 'person', text: b.states.check(d.pending_review) } : { tone: 'ok', text: b.states.ready };
}

function Confirm({ title, line, onYes, onClose }: { title: string; line: string; onYes(): void; onClose(): void }) {
  return (
    <Dialog open onClose={onClose} title={title}>
      <p style={{ margin: 0 }}>{line}</p>
      <div className="row"><Button kind="danger" onClick={() => { onYes(); onClose(); }}>{b.remove}</Button><Button onClick={onClose}>{b.cancel}</Button></div>
    </Dialog>
  );
}

function Ask({ id }: { id: string }) {
  const [q, setQ] = useState('');
  const ask = useMutation({ mutationFn: (text: string) => call('POST', `/api/v1/agents/${id}/search`, KnowledgeHits, { q: text, language: 'en-IN' }) });
  return (
    <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.ask.region}>
      <h2>{b.ask.title}</h2>
      <form className="row" style={{ alignItems: 'start' }} onSubmit={(e) => { e.preventDefault(); if (q.trim()) ask.mutate(q.trim()); }}>
        <div style={{ flex: '1 1 240px' }}><Field label={b.ask.label} help={b.ask.help} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <Button type="submit" kind="primary" busy={ask.isPending} style={{ marginTop: 28 }}>{b.ask.button}</Button>{/* level with the input: under its 24 px label and 4 px gap, not with the help text */}
      </form>
      <ErrorLine error={ask.error} />
      {ask.data && (ask.data.items.length === 0 ? <p style={{ margin: 0 }}>{b.ask.none}</p> : (
        <ul className="list" aria-label={b.ask.answers}>
          {ask.data.items.map(({ chunk, locked }) => <li key={chunk.id}><span>{chunk.content}</span><span className="small quiet">{locked ? b.ask.locked : b.ask.open}</span></li>)}
        </ul>
      ))}
    </section>
  );
}

export function KnowledgePage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const docs = useQuery({
    queryKey: ['documents', id], queryFn: () => call('GET', `/api/v1/agents/${id}/documents`, DocumentList),
    refetchInterval: (q) => (q.state.data?.items.some((d) => d.status === 'pending' || d.status === 'processing') ? 5000 : false), // Realtime tells us sooner; this is the fallback
  });
  const chunks = useQuery({
    queryKey: ['chunks', id],
    queryFn: async () => { // shortcut: all pages at once; a Business Brain has hundreds of facts, not tens of thousands
      const items: Chunk[] = [];
      for (let cursor = '', n = 0; n < 50; n++) {
        const p = await call('GET', `/api/v1/agents/${id}/chunks?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, ChunkPage);
        items.push(...p.items);
        if (!p.next_cursor) break;
        cursor = p.next_cursor;
      }
      return items;
    },
  });
  // A document that was read, or lost its facts, has changed what the facts list should say.
  const sig = docs.data?.items.map((d) => `${d.id}${d.status}${d.chunks}`).join();
  const was = useRef(sig);
  useEffect(() => { if (was.current !== undefined && was.current !== sig) void qc.invalidateQueries({ queryKey: ['chunks', id] }); was.current = sig; }, [sig, id, qc]);

  const [error, setError] = useState<unknown>(null);
  const [add, setAdd] = useState<{ title: string; kind: Kind } | null>(null);
  const [editing, setEditing] = useState<Chunk | null>(null);
  const [removing, setRemoving] = useState<{ chunk: Chunk } | { doc: Doc } | null>(null);
  const setChunks = (f: (x: Chunk[]) => Chunk[]) => qc.setQueryData<Chunk[]>(['chunks', id], (x) => (x ? f(x) : x));
  const failed = (e: unknown) => { setError(e); void qc.invalidateQueries({ queryKey: ['chunks', id] }); };
  const counted = () => void qc.invalidateQueries({ queryKey: ['documents', id] });

  // Sorting and deleting show at once and are sent behind it: ten facts in a few seconds. A refusal brings the fact back with the server's sentence.
  function sort(c: Chunk, to: Class) {
    setError(null);
    const out = body(c, { class: to }, true);
    setChunks((xs) => xs.map((x) => (x.id === c.id ? { ...x, class: out.class, triggers: out.triggers, approved_at: new Date().toISOString() } : x)));
    call('PATCH', `/api/v1/chunks/${c.id}`, Ok, out).catch(failed).finally(counted);
  }
  function drop(c: Chunk) {
    setError(null);
    setChunks((xs) => xs.filter((x) => x.id !== c.id));
    call('DELETE', `/api/v1/chunks/${c.id}`, Ok).catch(failed).finally(counted);
  }
  async function saveEdit(c: Chunk, over: Pick<Chunk, 'class' | 'topic' | 'content' | 'triggers'>, approve: boolean) {
    await call('PATCH', `/api/v1/chunks/${c.id}`, Ok, body(c, over, approve));
    await qc.invalidateQueries({ queryKey: ['chunks', id] });
    counted();
  }
  const choose = useMutation({
    mutationFn: async ({ keep, others }: { keep: Chunk; others: Chunk[] }) => {
      for (const o of others) await call('DELETE', `/api/v1/chunks/${o.id}`, Ok);
      if (!keep.approved_at) await call('PATCH', `/api/v1/chunks/${keep.id}`, Ok, body(keep, {}, true));
    },
    onError: setError,
    onSettled: async () => { await qc.invalidateQueries({ queryKey: ['chunks', id] }); counted(); },
  });
  const removeDoc = useMutation({
    mutationFn: (d: Doc) => call('DELETE', `/api/v1/documents/${d.id}`, Ok),
    onError: setError,
    onSettled: async () => { await qc.invalidateQueries({ queryKey: ['documents', id] }); void qc.invalidateQueries({ queryKey: ['chunks', id] }); },
  });
  const again = (d: Doc) => removeDoc.mutate(d, { onSuccess: () => setAdd({ title: d.title, kind: d.kind === 'url' || d.kind === 'text' ? d.kind : 'pdf' }) }); // the source is not kept here, so it goes and the form opens again

  return (
    <div className="stack brain">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{b.title}</h1>
        <Link to="/app/agents/$id" params={{ id }}>{b.back}</Link>
      </div>
      <p className="quiet" style={{ margin: 0 }}>{b.line}</p>
      <ErrorLine error={error} />
      <QueryState q={docs}>
        {(d) => (
          <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.sources}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h2>{b.sources}</h2>
              <Button onClick={() => setAdd(add ?? { title: '', kind: 'pdf' })}>{b.add}</Button>
            </div>
            {d.items.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{b.noSources}</p> : (
              <ul className="list">
                {d.items.map((x) => {
                  const s = state(x);
                  return (
                    <li key={x.id} id={`doc-${x.id}`}>
                      <div className="row" style={{ justifyContent: 'space-between' }}><span><strong>{x.title}</strong> <span className="small quiet">{b.kinds[x.kind] ?? ''}</span></span><Status tone={s.tone}>{s.text}</Status></div>
                      {x.status === 'failed' && x.error && <p className="small" style={{ margin: 0 }}>{x.error}</p>}
                      <div className="row">
                        {x.status === 'failed' && <Button onClick={() => again(x)}>{b.again}</Button>}
                        <Button aria-label={`${b.remove} ${x.title}`} onClick={() => setRemoving({ doc: x })}>{b.remove}</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </QueryState>
      {add && <AddKnowledge key={add.title + add.kind} agentId={id} start={add} onDone={() => setAdd(null)} />}
      <Ask id={id} />
      <QueryState q={chunks}>
        {(all) => {
          const title = new Map((docs.data?.items ?? []).map((x) => [x.id, { id: x.id, title: x.title }]));
          const docOf = (c: Chunk) => (c.document_id ? title.get(c.document_id) : undefined);
          const clash = clashes(all), held = new Set(clash.flatMap((x) => x.items.map((c) => c.id)));
          const tray = all.filter((c) => !c.approved_at && !held.has(c.id));
          return (
            <>
              {clash.map(({ topic, items }) => (
                <section key={topic} className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.clash.region}>
                  <h2>{b.clash.title(topic.replaceAll('_', ' '))}</h2>
                  <p className="quiet" style={{ margin: 0 }}>{b.clash.line}</p>
                  <div className="brain-cols">{items.map((c) => <ClashCard key={c.id} c={c} doc={docOf(c)} busy={choose.isPending} onUse={(keep) => choose.mutate({ keep, others: items.filter((o) => o !== keep) })} />)}</div>
                </section>
              ))}
              <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.tray.title}>
                <h2 tabIndex={-1}>{b.tray.title}</h2>
                {tray.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{b.tray.done}</p> : (
                  <>
                    <p className="small quiet" style={{ margin: 0 }}>{b.tray.help}</p>
                    <div className="stack">{tray.map((c, i) => <TrayCard key={c.id} c={c} doc={docOf(c)} first={i === 0} onSort={sort} onEdit={setEditing} onDrop={drop} />)}</div>
                  </>
                )}
              </section>
              <div className="brain-cols">
                {CLASSES.map((k) => {
                  const mine = all.filter((c) => c.approved_at && c.class === k);
                  return (
                    <section key={k} className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.classes[k]}>
                      <h2>{b.classes[k]}</h2>
                      {mine.length === 0 ? <p className="quiet" style={{ margin: 0 }}>{b.empty}</p> : <div className="stack">{mine.map((c) => <LiveCard key={c.id} c={c} doc={docOf(c)} onEdit={setEditing} onRemove={(x) => setRemoving({ chunk: x })} />)}</div>}
                    </section>
                  );
                })}
              </div>
            </>
          );
        }}
      </QueryState>
      {editing && <EditFact key={editing.id} c={editing} onSave={(over, approve) => saveEdit(editing, over, approve)} onClose={() => setEditing(null)} />}
      {removing && 'chunk' in removing && <Confirm title={b.removeFact} line={b.removeFactLine} onYes={() => drop(removing.chunk)} onClose={() => setRemoving(null)} />}
      {removing && 'doc' in removing && <Confirm title={b.removeSource} line={b.removeSourceLine} onYes={() => removeDoc.mutate(removing.doc)} onClose={() => setRemoving(null)} />}
    </div>
  );
}
