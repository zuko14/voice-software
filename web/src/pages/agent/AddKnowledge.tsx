import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { UploadTicket } from '@contracts/api.ts';
import { Created } from '@contracts/common.ts';
import { UiError, call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, Field, SelectField } from '../../ui/controls.tsx';
import { ErrorLine } from '../owner/common.tsx';

export type Kind = 'pdf' | 'url' | 'text';
const b = w.brain;

/** A PDF goes to storage on a signed address and is then named in a document; a website or text is sent as it is. */
async function upload(file: File): Promise<string> {
  const ticket = await call('POST', '/api/v1/uploads', UploadTicket, { purpose: 'knowledge', files: [{ name: file.name, size: file.size, mime: file.type }] });
  const to = ticket.uploads[0]!;
  const form = new FormData();
  form.append('cacheControl', '3600'); // what the storage service expects of an upload to a signed address
  form.append('', file);
  const res = await fetch(to.signed_url, { method: 'PUT', body: form }).catch(() => { throw new UiError('network', t.errors.network); });
  if (!res.ok) throw new UiError('upload_failed', b.uploadFailed);
  return to.path;
}

export function AddKnowledge({ agentId, start, onDone }: { agentId: string; start: { title: string; kind: Kind }; onDone(): void }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<Kind>(start.kind);
  const [title, setTitle] = useState(start.title);
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [pages, setPages] = useState(10);
  const [text, setText] = useState('');
  const add = useMutation({
    mutationFn: async () => {
      const name = title.trim() || file?.name || '';
      const body = kind === 'pdf' ? { kind, title: name, storage_path: await upload(file!) } : kind === 'url' ? { kind, title: name || new URL(url).hostname, url, max_pages: pages } : { kind, title: name, text };
      return call('POST', `/api/v1/agents/${agentId}/documents`, Created, body);
    },
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['documents', agentId] }); onDone(); },
  });
  return (
    <form className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={b.add} onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
      <SelectField label={b.adding} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>{(['pdf', 'url', 'text'] as const).map((k) => <option key={k} value={k}>{b.kinds[k]}</option>)}</SelectField>
      {kind === 'pdf' && <Field label={b.file} type="file" accept="application/pdf" required onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f && !title) setTitle(f.name); }} />}
      <Field label={b.docTitle} value={title} required={kind !== 'pdf'} onChange={(e) => setTitle(e.target.value)} />
      {kind === 'url' && <Field label={b.address} type="url" required value={url} onChange={(e) => setUrl(e.target.value)} />}
      {kind === 'url' && <Field label={b.pages} help={b.pagesHelp} type="number" min={1} max={30} value={pages} onChange={(e) => setPages(Number(e.target.value))} />}
      {kind === 'text' && <div className="field"><label htmlFor="add-text">{b.text}</label><textarea id="add-text" rows={6} required maxLength={100_000} value={text} onChange={(e) => setText(e.target.value)} /></div>}
      <ErrorLine error={add.error} />
      <div className="row"><Button type="submit" kind="primary" busy={add.isPending}>{b.addDo}</Button><Button type="button" onClick={onDone}>{b.cancel}</Button></div>
    </form>
  );
}
