import { useId, useState, type KeyboardEvent } from 'react';
import type { z } from 'zod';
import type { ChunkRow } from '@contracts/api.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Field, SelectField } from '../../ui/controls.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { When } from '../../ui/format.tsx';
import { ErrorLine } from '../owner/common.tsx';
import { langName } from './Lines.tsx';

export type Chunk = z.infer<typeof ChunkRow>;
export type Class = Chunk['class'];
export const CLASSES: Class[] = ['verified', 'conditional', 'forbidden'];
const KEY: Record<string, Class> = { '1': 'verified', '2': 'conditional', '3': 'forbidden' };
const b = w.brain;

/** The sentence a fact came from, and the document it is in. */
function Source({ c, doc }: { c: Chunk; doc: { id: string; title: string } | undefined }) {
  return (
    <>
      {c.source_quote && c.source_quote !== c.content && <blockquote>“{c.source_quote}”</blockquote>}
      {doc && <p className="small"><a href={`#doc-${doc.id}`}>{doc.title}</a></p>}
    </>
  );
}

type Actions = { onSort(c: Chunk, to: Class): void; onEdit(c: Chunk): void; onDrop(c: Chunk): void };

/** A fact waiting to be checked: 1, 2 or 3 puts it in a column, E edits, X deletes; the next fact takes the focus, so ten facts take a few seconds. */
export function TrayCard({ c, doc, first, ...a }: { c: Chunk; doc: { id: string; title: string } | undefined; first: boolean } & Actions) {
  function key(e: KeyboardEvent<HTMLElement>) {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return; // typing in a box or pressing a button inside is not a shortcut
    const el = e.currentTarget, k = e.key.toLowerCase(), next = (el.nextElementSibling ?? el.previousElementSibling) as HTMLElement | null;
    if (k === 'arrowdown' || k === 'arrowup') { e.preventDefault(); ((k === 'arrowdown' ? el.nextElementSibling : el.previousElementSibling) as HTMLElement | null)?.focus(); return; }
    const to = KEY[k];
    if (!to && k !== 'x' && k !== 'e') return;
    e.preventDefault();
    if (k === 'e') return a.onEdit(c);
    (next ?? el.closest('section')?.querySelector<HTMLElement>('h2'))?.focus(); // moved before the list changes, so the next key lands on the next fact
    if (to) a.onSort(c, to); else a.onDrop(c);
  }
  return (
    <article className="fact" aria-label={c.content} tabIndex={first ? 0 : -1} onKeyDown={key} aria-keyshortcuts="1 2 3 E X">
      <p>{c.content}</p>
      <Source c={c} doc={doc} />
      <p className="small quiet">{b.tray.suggested(b.classes[c.class]!)}</p>
      <div className="row">
        {CLASSES.map((k, i) => <Button key={k} aria-keyshortcuts={String(i + 1)} onClick={() => a.onSort(c, k)}>{b.classes[k]}</Button>)}
        <Button onClick={() => a.onEdit(c)}>{b.edit}</Button>
        <Button kind="danger" onClick={() => a.onDrop(c)}>{b.tray.delete}</Button>
      </div>
    </article>
  );
}

/** A fact the agent may use: where it came from, which languages are ready, and who may change it. */
export function LiveCard({ c, doc, onEdit, onRemove }: { c: Chunk; doc: { id: string; title: string } | undefined; onEdit(c: Chunk): void; onRemove(c: Chunk): void }) {
  const langs = Object.keys(c.spoken).map(langName);
  return (
    <article className="fact" aria-label={c.content}>
      <p>{c.content}</p>
      <Source c={c} doc={doc} />
      <p className="small quiet">{langs.length ? b.ready(langs.join(', ')) : b.preparing}{c.approved_at && <> · {b.approved} <When at={c.approved_at} /></>}</p>
      <div className="row"><Button onClick={() => onEdit(c)}>{b.edit}</Button><Button onClick={() => onRemove(c)}>{b.remove}</Button></div>
    </article>
  );
}

/** One of two facts that disagree. */
export function ClashCard({ c, doc, onUse, busy }: { c: Chunk; doc: { id: string; title: string } | undefined; onUse(c: Chunk): void; busy: boolean }) {
  return (
    <article className="fact" aria-label={c.content}>
      <p>{c.content}</p>
      <Source c={c} doc={doc} />
      <div><Button kind="primary" busy={busy} onClick={() => onUse(c)}>{b.clash.use}</Button></div>
    </article>
  );
}

const TOPIC = /^[a-z][a-z0-9_]{0,39}$/;
/** Changing a fact. A person who has just read and changed it may approve it at once, or leave it to check later; nothing the model wrote goes live on its own. */
export function EditFact({ c, onSave, onClose }: { c: Chunk; onSave(over: Pick<Chunk, 'class' | 'topic' | 'content' | 'triggers'>, approve: boolean): Promise<void>; onClose(): void }) {
  const id = useId();
  const [content, setContent] = useState(c.content);
  const [topic, setTopic] = useState(c.topic);
  const [cls, setCls] = useState<Class>(c.class);
  const [when, setWhen] = useState(c.triggers.join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const bad = !content.trim() || !TOPIC.test(topic);
  async function save(approve: boolean) {
    if (bad) return;
    setBusy(true); setError(null);
    const triggers = cls === 'conditional' ? when.split(',').map((x) => x.trim()).filter(Boolean) : [];
    try { await onSave({ class: cls, topic, content: content.trim(), triggers }, approve); onClose(); } catch (e) { setError(e); setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title={b.editor.title}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(true); }}>
        <div className="field"><label htmlFor={id}>{b.editor.fact}</label><textarea id={id} rows={4} maxLength={1200} value={content} onChange={(e) => setContent(e.target.value)} /></div>
        <Field label={b.editor.topic} help={b.editor.topicHelp} value={topic} error={TOPIC.test(topic) ? undefined : b.editor.topicHelp} onChange={(e) => setTopic(e.target.value)} />
        <SelectField label={b.editor.kind} value={cls} onChange={(e) => setCls(e.target.value as Class)}>{CLASSES.map((k) => <option key={k} value={k}>{b.classes[k]}</option>)}</SelectField>
        {cls === 'conditional' && <Field label={b.editor.when} help={b.editor.whenHelp} value={when} onChange={(e) => setWhen(e.target.value)} />}
        <ErrorLine error={error} />
        <div className="row">
          <Button type="submit" kind="primary" busy={busy} disabled={bad}>{b.editor.approve}</Button>
          <Button type="button" disabled={busy || bad} onClick={() => void save(false)}>{b.editor.later}</Button>
          <Button type="button" onClick={onClose}>{b.cancel}</Button>
        </div>
      </form>
    </Dialog>
  );
}
