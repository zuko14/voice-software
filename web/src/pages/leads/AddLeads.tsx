import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { z } from 'zod';
import { BatchRow, CsvPreview, ItemList, LeadSourceCreated, UploadTicket } from '@contracts/api.ts';
import { UiError, call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { l } from '../../i18n/leads-en.ts';
import { Button, Check, Field, SelectField } from '../../ui/controls.tsx';
import { useCreditsSummary, useRole } from '../../ui/CreditsBar.tsx';
import { newKey } from '../owner/common.tsx';
import { ColumnMap } from './ColumnMap.tsx';

type Tab = 'photo' | 'file' | 'paste' | 'ad' | 'one';
type ConsentBasis = 'none' | 'digital_inquiry' | 'explicit' | 'existing_customer';
const MAX_UPLOAD_BYTES = 25_000_000;

const SourceItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  label: z.string(),
  campaign_id: z.string().nullable(),
  field_map: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  has_secret: z.boolean(),
  counts: z.record(z.string(), z.number()),
  last_received_at: z.string().nullable(),
  created_at: z.string(),
});
type SourceItem = z.infer<typeof SourceItemSchema>;

function inferMime(file: File): string {
  if (file.type) return file.type;
  const n = file.name.toLowerCase();
  if (n.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (n.endsWith('.csv')) return 'text/csv';
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.webp')) return 'image/webp';
  if (n.endsWith('.heic')) return 'image/heic';
  return 'image/jpeg';
}

async function uploadLeadFiles(files: File[], onStep?: (done: number, total: number) => void): Promise<string[]> {
  const ticket = await call('POST', '/api/v1/uploads', UploadTicket, {
    purpose: 'lead-uploads',
    files: files.map((f) => ({ name: f.name, size: Math.max(1, f.size), mime: inferMime(f) })),
  });
  const paths: string[] = [];
  for (let i = 0; i < files.length; i++) {
    onStep?.(i + 1, files.length);
    const to = ticket.uploads[i]!;
    const form = new FormData();
    form.append('cacheControl', '3600');
    form.append('', files[i]!);
    const res = await fetch(to.signed_url, { method: 'PUT', body: form }).catch(() => {
      throw new UiError('network', t.errors.network);
    });
    if (!res.ok) throw new UiError('upload_failed', t.errors.generic);
    paths.push(to.path);
  }
  return paths;
}

async function inspectImage(file: File): Promise<{ blurry: boolean; glare: boolean }> {
  try {
    if (typeof createImageBitmap !== 'function') return { blurry: false, glare: false };
    const bmp = await createImageBitmap(file);
    try {
      if (bmp.width < 16 || bmp.height < 16) return { blurry: false, glare: false };
      const scale = Math.min(1, 240 / Math.max(bmp.width, bmp.height));
      const w = Math.max(16, Math.round(bmp.width * scale));
      const h = Math.max(16, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { blurry: false, glare: false };
      ctx.drawImage(bmp, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      const gray = new Float32Array(w * h);
      let bright = 0;
      for (let i = 0; i < w * h; i++) {
        const r = data[i * 4]!;
        const g = data[i * 4 + 1]!;
        const b = data[i * 4 + 2]!;
        gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
        if (r > 248 && g > 248 && b > 248) bright++;
      }
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const idx = y * w + x;
          const lap = gray[idx - 1]! + gray[idx + 1]! + gray[idx - w]! + gray[idx + w]! - 4 * gray[idx]!;
          sum += lap;
          sumSq += lap * lap;
          count++;
        }
      }
      const mean = count ? sum / count : 0;
      const variance = count ? sumSq / count - mean * mean : 0;
      return { blurry: variance < 25, glare: bright / (w * h) > 0.35 };
    } finally {
      bmp.close();
    }
  } catch {
    return { blurry: false, glare: false };
  }
}

function parsePastedLines(text: string): Array<{ phone: string; name: string; attributes: Record<string, string> }> {
  const rows: Array<{ phone: string; name: string; attributes: Record<string, string> }> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\t|,|;| - /).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const d0 = parts[0]!.replace(/\D/g, '').length;
      const d1 = parts[1]!.replace(/\D/g, '').length;
      if (d1 >= 6 && d0 < 6) rows.push({ phone: parts[1]!, name: parts[0]!, attributes: {} });
      else rows.push({ phone: parts[0]!, name: parts.slice(1).join(' '), attributes: {} });
    } else if (/[A-Za-z]/.test(line)) {
      const leadPhone = /^([+\d][\d\s-]{8,16}\d)\s+([^\d].*)$/.exec(line);
      const trailPhone = /^(.+?)\s+([+\d][\d\s-]{8,16}\d)$/.exec(line);
      if (leadPhone) rows.push({ phone: leadPhone[1]!.trim(), name: leadPhone[2]!.trim(), attributes: {} });
      else if (trailPhone) rows.push({ phone: trailPhone[2]!.trim(), name: trailPhone[1]!.trim(), attributes: {} });
      else rows.push({ phone: line, name: '', attributes: {} });
    } else {
      rows.push({ phone: line, name: '', attributes: {} });
    }
  }
  return rows;
}

function ConsentQuestion({
  value,
  onChange,
  note,
  onNoteChange,
}: {
  value: ConsentBasis | null;
  onChange(v: ConsentBasis): void;
  note: string;
  onNoteChange(v: string): void;
}) {
  const selected = l.consent.options.find((o) => o.value === value);
  return (
    <div className="stack">
      <fieldset>
        <legend>{l.consent.title}</legend>
        {l.consent.options.map((opt) => (
          <Check
            key={opt.value}
            type="radio"
            name="consent_basis"
            label={opt.label}
            checked={value === opt.value}
            onChange={() => onChange(opt.value)}
          />
        ))}
      </fieldset>
      {selected && <p className="small quiet" style={{ margin: 0 }}>{selected.help}</p>}
      <Field
        label={l.consent.noteLabel}
        placeholder={l.consent.notePlaceholder}
        maxLength={500}
        value={note}
        onChange={(e) => onNoteChange(e.target.value)}
      />
    </div>
  );
}

function PhotoTab({ onDone }: { onDone(): void }) {
  const qc = useQueryClient();
  const credits = useCreditsSummary().data;
  const hasOcr = !credits || credits.limits.features.includes('ocr');
  const perPage = credits?.terms?.credits_per_ocr_page ?? 3;
  const cameraRef = useRef<HTMLInputElement | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [label, setLabel] = useState('');
  const [consent, setConsent] = useState<ConsentBasis | null>(null);
  const [note, setNote] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [progress, setProgress] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [idemKey, setIdemKey] = useState(newKey);

  const send = useMutation({
    mutationFn: async () => {
      const storage_paths = await uploadLeadFiles(files, (done, total) => setProgress(l.photo.progress(done, total)));
      setProgress('');
      return call('POST', '/api/v1/lead-batches', BatchRow, {
        source: 'photo',
        label: label.trim() || files[0]?.name || 'Register photos',
        storage_paths,
        consent_basis: consent!,
        consent_note: note.trim(),
      }, { idempotencyKey: idemKey });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['lead-batches'] });
      onDone();
    },
    onError: (e) => {
      setProgress('');
      setErrMsg(e instanceof UiError ? e.message : t.errors.generic);
    },
  });

  async function applyFiles(arr: File[]) {
    setErrMsg('');
    setIdemKey(newKey());
    const oversize = arr.find((f) => f.size > MAX_UPLOAD_BYTES);
    if (oversize) {
      setErrMsg(l.photo.tooLarge(oversize.name));
      return;
    }
    if (arr.length > 20) {
      setErrMsg(l.photo.tooMany);
      arr = arr.slice(0, 20);
    }
    setFiles(arr);
    const blurry: string[] = [];
    const glary: string[] = [];
    for (const f of arr) {
      const r = await inspectImage(f);
      if (r.blurry) blurry.push(f.name);
      if (r.glare) glary.push(f.name);
    }
    const next: string[] = [];
    if (blurry.length) next.push(l.photo.warnings.blurry(blurry.join(', ')));
    if (glary.length) next.push(l.photo.warnings.glare(glary.join(', ')));
    setWarnings(next);
  }

  function submit() {
    setErrMsg('');
    if (!hasOcr) return setErrMsg(l.photo.noOcr);
    if (files.length === 0) return setErrMsg(l.photo.needFiles);
    if (!consent) return setErrMsg(l.consent.required);
    send.mutate();
  }

  return (
    <form
      className="stack"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length) void applyFiles([...e.dataTransfer.files]);
      }}
      onSubmit={(e) => { e.preventDefault(); submit(); }}
    >
      {!hasOcr && <p role="alert" className="notice" style={{ margin: 0 }}>{l.photo.noOcr}</p>}
      <div className="row" style={{ alignItems: 'end' }}>
        <div style={{ flex: '1 1 240px' }}>
          <Field
            label={l.photo.label}
            help={l.photo.help}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic"
            multiple
            onChange={(e) => void applyFiles([...(e.target.files ?? [])])}
          />
        </div>
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          style={{ display: 'none' }}
          onChange={(e) => {
            const added = [...(e.target.files ?? [])];
            if (added.length) void applyFiles([...files, ...added]);
            e.target.value = '';
          }}
        />
        <Button type="button" onClick={() => cameraRef.current?.click()}>{l.photo.takePhoto}</Button>
      </div>
      {warnings.map((w, i) => <p key={i} className="small" style={{ margin: 0, color: 'var(--lamp)' }}>{w}</p>)}
      <Field label={l.photo.labelPlaceholder} value={label} onChange={(e) => { setLabel(e.target.value); setIdemKey(newKey()); }} />
      <ConsentQuestion value={consent} onChange={(v) => { setConsent(v); setIdemKey(newKey()); }} note={note} onNoteChange={(v) => { setNote(v); setIdemKey(newKey()); }} />
      {files.length > 0 && <p className="small quiet nums" style={{ margin: 0 }}>{l.photo.credits(files.length, files.length * perPage)}</p>}
      {progress && <p role="status" className="small quiet" style={{ margin: 0 }}>{progress}</p>}
      {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}
      <div className="row">
        <Button type="submit" kind="primary" busy={send.isPending}>{l.photo.submit(files.length)}</Button>
      </div>
    </form>
  );
}

function FileTab({ onDone }: { onDone(): void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [storagePath, setStoragePath] = useState('');
  const [preview, setPreview] = useState<z.infer<typeof CsvPreview> | null>(null);
  const [columnMap, setColumnMap] = useState<Record<string, string>>({});
  const [consent, setConsent] = useState<ConsentBasis | null>(null);
  const [note, setNote] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [idemKey, setIdemKey] = useState(newKey);

  async function onPick(f: File | null) {
    setFile(f);
    setPreview(null);
    setStoragePath('');
    setErrMsg('');
    setIdemKey(newKey());
    if (!f) return;
    if (f.size > MAX_UPLOAD_BYTES) {
      setErrMsg(l.photo.tooLarge(f.name));
      return;
    }
    setLoadingPreview(true);
    try {
      const [path] = await uploadLeadFiles([f]);
      const p = await call('POST', '/api/v1/lead-batches/preview', CsvPreview, { storage_path: path });
      setStoragePath(path!);
      setPreview(p);
      setColumnMap(p.guess);
    } catch (e) {
      setErrMsg(e instanceof UiError ? e.message : t.errors.generic);
    } finally {
      setLoadingPreview(false);
    }
  }

  const send = useMutation({
    mutationFn: () => {
      const isXlsx = file?.name.toLowerCase().endsWith('.xlsx');
      return call('POST', '/api/v1/lead-batches', BatchRow, {
        source: isXlsx ? 'xlsx' : 'csv',
        label: file?.name ?? 'Spreadsheet',
        storage_paths: [storagePath],
        column_map: columnMap,
        consent_basis: consent!,
        consent_note: note.trim(),
      }, { idempotencyKey: idemKey });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['lead-batches'] });
      onDone();
    },
    onError: (e) => setErrMsg(e instanceof UiError ? e.message : t.errors.generic),
  });

  function submit() {
    setErrMsg('');
    if (!storagePath || !preview) return;
    if (!columnMap.phone) return setErrMsg(l.file.noPhone);
    if (!consent) return setErrMsg(l.consent.required);
    send.mutate();
  }

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <Field
        label={l.file.label}
        help={l.file.help}
        type="file"
        accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        onChange={(e) => void onPick(e.target.files?.[0] ?? null)}
      />
      {loadingPreview && <p role="status" className="quiet small" style={{ margin: 0 }}>{l.file.previewing}</p>}
      {preview && <ColumnMap preview={preview} value={columnMap} onChange={(m) => { setColumnMap(m); setIdemKey(newKey()); }} />}
      {preview && <ConsentQuestion value={consent} onChange={(v) => { setConsent(v); setIdemKey(newKey()); }} note={note} onNoteChange={(v) => { setNote(v); setIdemKey(newKey()); }} />}
      {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}
      {preview && (
        <div className="row">
          <Button type="submit" kind="primary" busy={send.isPending}>{l.file.submit}</Button>
        </div>
      )}
    </form>
  );
}

function PasteTab() {
  const qc = useQueryClient();
  const id = useId();
  const [text, setText] = useState('');
  const [consent, setConsent] = useState<ConsentBasis | null>(null);
  const [note, setNote] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [result, setResult] = useState('');
  const rows = parsePastedLines(text);

  const send = useMutation({
    mutationFn: () =>
      call('POST', '/api/v1/lead-batches', BatchRow, {
        source: 'manual',
        label: 'Pasted numbers',
        rows,
        consent_basis: consent!,
        consent_note: note.trim(),
      }, { idempotencyKey: newKey() }),
    onSuccess: async (b) => {
      setText('');
      setResult(l.paste.done(b.counts.accepted ?? 0, b.counts.duplicate ?? 0, b.counts.invalid ?? 0));
      await qc.invalidateQueries({ queryKey: ['lead-batches'] });
      await qc.invalidateQueries({ queryKey: ['leads'] });
    },
    onError: (e) => setErrMsg(e instanceof UiError ? e.message : t.errors.generic),
  });

  function submit() {
    setErrMsg('');
    setResult('');
    if (rows.length === 0) return setErrMsg(l.paste.needRows);
    if (rows.length > 500) return setErrMsg(l.paste.tooMany);
    if (!consent) return setErrMsg(l.consent.required);
    send.mutate();
  }

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="field">
        <label htmlFor={id}>{l.paste.label}</label>
        <textarea id={id} rows={5} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="help">{rows.length > 0 ? l.paste.summary(rows.length) : l.paste.help}</div>
      </div>
      <ConsentQuestion value={consent} onChange={setConsent} note={note} onNoteChange={setNote} />
      {result && <p role="status" className="small" style={{ margin: 0 }}>{result}</p>}
      {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}
      <div className="row">
        <Button type="submit" kind="primary" busy={send.isPending}>{l.paste.submit(rows.length)}</Button>
      </div>
    </form>
  );
}

function OneTab() {
  const qc = useQueryClient();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [attrNote, setAttrNote] = useState('');
  const [consent, setConsent] = useState<ConsentBasis | null>(null);
  const [note, setNote] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [result, setResult] = useState('');

  const send = useMutation({
    mutationFn: () =>
      call('POST', '/api/v1/lead-batches', BatchRow, {
        source: 'manual',
        label: name.trim() || phone.trim(),
        rows: [{ phone: phone.trim(), name: name.trim(), attributes: attrNote.trim() ? { notes: attrNote.trim() } : {} }],
        consent_basis: consent!,
        consent_note: note.trim(),
      }, { idempotencyKey: newKey() }),
    onSuccess: async (b) => {
      setPhone('');
      setName('');
      setAttrNote('');
      setResult(l.paste.done(b.counts.accepted ?? 0, b.counts.duplicate ?? 0, b.counts.invalid ?? 0));
      await qc.invalidateQueries({ queryKey: ['lead-batches'] });
      await qc.invalidateQueries({ queryKey: ['leads'] });
    },
    onError: (e) => setErrMsg(e instanceof UiError ? e.message : t.errors.generic),
  });

  function submit() {
    setErrMsg('');
    setResult('');
    if (!phone.trim()) return setErrMsg(l.one.needPhone);
    if (!consent) return setErrMsg(l.consent.required);
    send.mutate();
  }

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="grid">
        <Field label={l.one.phone} value={phone} onChange={(e) => setPhone(e.target.value)} />
        <Field label={l.one.name} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <Field label={l.one.note} value={attrNote} onChange={(e) => setAttrNote(e.target.value)} />
      <ConsentQuestion value={consent} onChange={setConsent} note={note} onNoteChange={setNote} />
      {result && <p role="status" className="small" style={{ margin: 0 }}>{result}</p>}
      {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}
      <div className="row">
        <Button type="submit" kind="primary" busy={send.isPending}>{l.one.submit}</Button>
      </div>
    </form>
  );
}

function AdFormTab() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === 'admin';
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<'website_form' | 'meta_lead_ads' | 'google_ads' | 'generic'>('website_form');
  const [appSecret, setAppSecret] = useState('');
  const [pageToken, setPageToken] = useState('');
  const [phoneKey, setPhoneKey] = useState('phone');
  const [nameKey, setNameKey] = useState('full_name');
  const [revealedUrl, setRevealedUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  const list = useQuery({
    queryKey: ['lead-sources'],
    enabled: isAdmin,
    queryFn: async () => {
      const res = await call('GET', '/api/v1/lead-sources', ItemList);
      return z.array(SourceItemSchema).parse(res.items);
    },
  });

  const create = useMutation({
    mutationFn: () =>
      call('POST', '/api/v1/lead-sources', LeadSourceCreated, {
        kind,
        label: label.trim(),
        campaign_id: null,
        field_map: { phone: phoneKey.trim() || 'phone', name: nameKey.trim() || 'full_name' },
        ...((kind === 'meta_lead_ads' || kind === 'google_ads') && appSecret.trim() && { app_secret: appSecret.trim() }),
        ...(kind === 'meta_lead_ads' && pageToken.trim() && { page_access_token: pageToken.trim() }),
      }),
    onSuccess: async (res) => {
      setErrMsg('');
      setLabel('');
      setAppSecret('');
      setPageToken('');
      setRevealedUrl(res.ingest_url);
      setCopied(false);
      await qc.invalidateQueries({ queryKey: ['lead-sources'] });
    },
    onError: (e) => setErrMsg(e instanceof UiError ? e.message : t.errors.generic),
  });

  const patch = useMutation({
    mutationFn: (o: { id: string; enabled?: boolean; new_token?: true }) => {
      setErrMsg('');
      return call('PATCH', `/api/v1/lead-sources/${o.id}`, LeadSourceCreated, {
        ...(o.enabled !== undefined && { enabled: o.enabled }),
        ...(o.new_token && { new_token: true as const }),
      });
    },
    onSuccess: async (res) => {
      setErrMsg('');
      if (res.ingest_url) {
        setRevealedUrl(res.ingest_url);
        setCopied(false);
      }
      await qc.invalidateQueries({ queryKey: ['lead-sources'] });
    },
    onError: (e) => setErrMsg(e instanceof UiError ? e.message : t.errors.generic),
  });

  if (!isAdmin) return <p className="quiet" style={{ margin: 0 }}>{l.ad.askAdmin}</p>;

  return (
    <div className="stack">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setErrMsg('');
          if (!label.trim()) return;
          create.mutate();
        }}
      >
        <div className="grid">
          <Field label={l.ad.name} required value={label} onChange={(e) => setLabel(e.target.value)} />
          <SelectField label={l.ad.kind} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            {(['website_form', 'meta_lead_ads', 'google_ads', 'generic'] as const).map((k) => (
              <option key={k} value={k}>{l.ad.kinds[k]}</option>
            ))}
          </SelectField>
        </div>
        {(kind === 'meta_lead_ads' || kind === 'google_ads') && (
          <div className="grid">
            <Field label={l.ad.appSecret} type="password" required value={appSecret} onChange={(e) => setAppSecret(e.target.value)} />
            {kind === 'meta_lead_ads' && (
              <Field label={l.ad.pageToken} type="password" required value={pageToken} onChange={(e) => setPageToken(e.target.value)} />
            )}
          </div>
        )}
        <div className="grid">
          <Field label={l.ad.phoneField} value={phoneKey} onChange={(e) => setPhoneKey(e.target.value)} />
          <Field label={l.ad.nameField} value={nameKey} onChange={(e) => setNameKey(e.target.value)} />
        </div>
        {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}
        <div>
          <Button type="submit" kind="primary" busy={create.isPending}>{l.ad.submit}</Button>
        </div>
      </form>

      {revealedUrl && (
        <div className="pane stack" style={{ padding: 12 }} role="status">
          <strong>{l.ad.createdTitle}</strong>
          <p className="small quiet" style={{ margin: 0 }}>{l.ad.createdHelp}</p>
          <div className="row">
            <code className="addr">{revealedUrl}</code>
            <Button
              type="button"
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard?.writeText(revealedUrl);
                    setCopied(true);
                  } catch {
                    // clipboard blocked in non-secure context; user can copy from <code>
                  }
                })();
              }}
            >
              {copied ? l.ad.copied : l.ad.copy}
            </Button>
          </div>
        </div>
      )}

      <div className="stack">
        <h3 style={{ margin: 0, fontSize: 16 }}>{l.ad.existing}</h3>
        {list.data && list.data.length === 0 && <p className="quiet small" style={{ margin: 0 }}>{l.ad.empty}</p>}
        {list.data && list.data.length > 0 && (
          <ul className="list">
            {list.data.map((s: SourceItem) => (
              <li key={s.id}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span><strong>{s.label}</strong> <span className="small quiet">{l.ad.kinds[s.kind as keyof typeof l.ad.kinds] ?? s.kind}</span></span>
                  <span className="small">{s.enabled ? l.ad.enabled : l.ad.paused}</span>
                </div>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="small quiet nums">{l.ad.stats(s.counts.accepted ?? 0, s.counts.duplicate ?? 0, s.counts.invalid ?? 0)}</span>
                  <span className="row">
                    <Button type="button" onClick={() => patch.mutate({ id: s.id, enabled: !s.enabled })}>
                      {s.enabled ? l.ad.pause : l.ad.enable}
                    </Button>
                    <Button type="button" onClick={() => patch.mutate({ id: s.id, new_token: true })}>
                      {l.ad.rotate}
                    </Button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function AddLeads({ onDone }: { onDone(): void }) {
  const [tab, setTab] = useState<Tab>('photo');
  const tabs: Tab[] = ['photo', 'file', 'paste', 'ad', 'one'];

  return (
    <section className="pane stack" style={{ padding: 'var(--pad)' }} aria-label={l.add}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="tabs" role="tablist" aria-label={l.add}>
          {tabs.map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
            >
              {l.tabs[k]}
            </button>
          ))}
        </div>
        <Button type="button" onClick={onDone}>{l.closeAdd}</Button>
      </div>
      {tab === 'photo' && <PhotoTab onDone={onDone} />}
      {tab === 'file' && <FileTab onDone={onDone} />}
      {tab === 'paste' && <PasteTab />}
      {tab === 'ad' && <AdFormTab />}
      {tab === 'one' && <OneTab />}
    </section>
  );
}
