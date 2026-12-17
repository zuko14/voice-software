import { LANGS, type Lang } from '../contracts/common.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { buildRejectedCsv, findHeaderRow, guessColumns, parseLeadPhone, readTable } from './csv.ts';
import { upsertLeads, type LeadInput } from './dedupe.ts';

const LANG_SET = new Set<string>(LANGS);
const CHUNK_ROWS = 1000;

type BatchDbRow = {
  id: string;
  source: string;
  storage_paths: string[];
  column_map: Record<string, string> | null;
  consent_basis: string;
  consent_note: string;
  status: string;
  created_at: Date;
};

type ExtractedRow = {
  cells: string[];
  input: LeadInput;
};

function emitProgress(deps: Deps, tenantId: string, batchId: string, status: string, counts: Record<string, number>): void {
  deps.realtime.broadcast(`tenant:${tenantId}:live`, 'batch.progress', {
    type: 'batch.progress',
    batch_id: batchId,
    status,
    counts,
  });
}

function makeExtractor(header: string[], map: Record<string, string>) {
  const phoneHeader = map.phone;
  const nameHeader = map.name;
  const langHeader = map.language;

  const phoneIdx = phoneHeader ? header.indexOf(phoneHeader) : -1;
  if (phoneIdx < 0) {
    throw new AppError('validation_failed', 'Could not find a phone number column in the file');
  }
  const nameIdx = nameHeader ? header.indexOf(nameHeader) : -1;
  const langIdx = langHeader ? header.indexOf(langHeader) : -1;

  // Custom attribute mappings: { attrKey: columnHeader }
  const customKeyByCol = new Map<number, string>();
  for (const [target, sourceCol] of Object.entries(map)) {
    if (target === 'phone' || target === 'name' || target === 'language' || target === 'ignore') continue;
    const idx = header.indexOf(sourceCol);
    if (idx >= 0 && idx !== phoneIdx && idx !== nameIdx && idx !== langIdx) {
      customKeyByCol.set(idx, target);
    }
  }

  // Every remaining column (including a second phone column) stays as an attribute; duplicate headers are disambiguated.
  const attrCols: Array<{ idx: number; key: string }> = [];
  const usedKeys = new Set<string>();
  for (let i = 0; i < header.length; i++) {
    if (i === phoneIdx || i === nameIdx || i === langIdx) continue;
    const rawKey = customKeyByCol.get(i) ?? (header[i]?.trim() || `col_${i + 1}`);
    let key = rawKey === header[phoneIdx]?.trim() ? `${rawKey}_2` : rawKey;
    let suffix = 2;
    while (usedKeys.has(key)) key = `${rawKey}_${suffix++}`;
    usedKeys.add(key);
    attrCols.push({ idx: i, key });
  }

  return (cells: string[]): ExtractedRow => {
    const phone = cells[phoneIdx] ?? '';
    const name = nameIdx >= 0 ? (cells[nameIdx] ?? '') : '';
    const rawLang = langIdx >= 0 ? (cells[langIdx] ?? '').trim() : '';
    const language = LANG_SET.has(rawLang) ? (rawLang as Lang) : undefined;
    const attributes: Record<string, string> = {};
    for (const { idx, key } of attrCols) {
      const val = (cells[idx] ?? '').trim();
      if (val !== '') attributes[key] = val;
    }
    return { cells, input: { phone, name, attributes, language } };
  };
}

/** Imports a chunk of rows while enforcing `max_leads` room for new leads (merges do not consume the cap). */
export async function importBoundedRows(
  deps: Deps,
  o: {
    tenantId: string;
    batchId: string;
    consent: { basis: string; at: Date; proof: string };
    header: string[];
    rows: AsyncIterable<ExtractedRow> | Iterable<ExtractedRow>;
  },
): Promise<{
  counts: { found: number; accepted: number; duplicate: number; invalid: number };
  rejected: Array<{ cells: string[]; reason: string }>;
  limitError: string | null;
}> {
  const { db } = deps;
  const [lim] = await db.query<{ max_leads: number }>(
    `select max_leads from public.tenant_limits where tenant_id = $1`,
    [o.tenantId],
  );
  const maxLeads = lim?.max_leads ?? 10_000;
  const [cnt] = await db.query<{ n: number }>(
    `select count(*)::int as n from public.leads where tenant_id = $1 and deleted_at is null`,
    [o.tenantId],
  );
  let room = Math.max(0, maxLeads - (cnt?.n ?? 0));

  let found = 0;
  let accepted = 0;
  let duplicate = 0;
  let invalid = 0;
  let limitError: string | null = null;
  const rejected: Array<{ cells: string[]; reason: string }> = [];
  let chunk: Array<{ cells: string[]; e164: string; input: LeadInput }> = [];

  const flush = async () => {
    if (chunk.length === 0) return;
    const items = chunk;
    chunk = [];

    const uniquePhones = [...new Set(items.map((x) => x.e164))];
    const existingRows = await db.query<{ phone_e164: string }>(
      `select phone_e164 from public.leads where tenant_id = $1 and phone_e164 = any($2::text[])`,
      [o.tenantId, uniquePhones],
    );
    const existing = new Set(existingRows.map((r) => r.phone_e164));

    const allowed: LeadInput[] = [];
    const seenNew = new Set<string>();
    for (const item of items) {
      const isExisting = existing.has(item.e164) || seenNew.has(item.e164);
      if (!isExisting) {
        if (room <= 0) {
          limitError = `Stopped at ${maxLeads} leads: your plan limit was reached. Upgrade your plan to import the remaining rows.`;
          break;
        }
        seenNew.add(item.e164);
        room--;
      }
      allowed.push(item.input);
    }

    if (allowed.length > 0) {
      const res = await upsertLeads(db, {
        tenantId: o.tenantId,
        batchId: o.batchId,
        consent: o.consent,
        rows: allowed,
      });
      accepted += res.created;
      duplicate += res.merged;
    }
  };

  for await (const row of o.rows) {
    found++;
    const check = parseLeadPhone(row.input.phone);
    if (!check.phone) {
      invalid++;
      rejected.push({ cells: row.cells, reason: check.reason ?? 'Invalid phone number' });
      continue;
    }
    chunk.push({ cells: row.cells, e164: check.phone, input: row.input });
    if (chunk.length >= CHUNK_ROWS) {
      await flush();
      if (limitError) break;
    }
  }
  if (!limitError) await flush();

  if (rejected.length > 0) {
    const csv = buildRejectedCsv(o.header, rejected);
    await deps.storage.put('lead-uploads', `${o.tenantId}/rejected-${o.batchId}.csv`, Buffer.from(csv, 'utf8'), 'text/csv');
  }

  return { counts: { found, accepted, duplicate, invalid }, rejected, limitError };
}

/** Worker job `leads.import`: streams CSV/XLSX files from `lead-uploads`, upserts leads, saves rejected CSV, updates batch. */
export async function importLeadBatch(deps: Deps, tenantId: string, batchId: string): Promise<void> {
  const { db } = deps;
  const [batch] = await db.query<BatchDbRow>(
    `select id, source, storage_paths, column_map, consent_basis, consent_note, status, created_at
     from public.lead_batches where tenant_id = $1 and id = $2`,
    [tenantId, batchId],
  );
  if (!batch) return;
  if (batch.status === 'ready') return;

  await db.query(`update public.lead_batches set status = 'processing', error = null where tenant_id = $1 and id = $2`, [
    tenantId,
    batchId,
  ]);
  emitProgress(deps, tenantId, batchId, 'processing', { found: 0, accepted: 0, duplicate: 0, invalid: 0 });

  const kind = batch.source === 'xlsx' ? 'xlsx' : 'csv';
  const totalCounts = { found: 0, accepted: 0, duplicate: 0, invalid: 0 };
  let headerForReject: string[] = ['Phone', 'Name'];
  const allRejected: Array<{ cells: string[]; reason: string }> = [];
  let finalError: string | null = null;

  try {
    for (const path of batch.storage_paths) {
      const bytes = await deps.storage.get('lead-uploads', path);
      if (!bytes) throw new AppError('unsupported_file', 'We could not find the uploaded file. Upload it again.');

      const iter = readTable(bytes, kind)[Symbol.asyncIterator]();
      const headBuf: string[][] = [];
      while (headBuf.length < 15) {
        const next = await iter.next();
        if (next.done) break;
        headBuf.push(next.value);
      }
      if (headBuf.length === 0) continue;

      const { header, rows: initialData } = findHeaderRow(headBuf);
      headerForReject = header;
      const map = batch.column_map && batch.column_map.phone ? batch.column_map : guessColumns(header, initialData.slice(0, 10));
      const extract = makeExtractor(header, map);

      async function* streamFileRows(): AsyncIterable<ExtractedRow> {
        for (const r of initialData) yield extract(r);
        while (true) {
          const next = await iter.next();
          if (next.done) break;
          yield extract(next.value);
        }
      }

      const res = await importBoundedRows(deps, {
        tenantId,
        batchId,
        consent: { basis: batch.consent_basis, at: batch.created_at, proof: batch.consent_note },
        header,
        rows: streamFileRows(),
      });

      totalCounts.found += res.counts.found;
      totalCounts.accepted += res.counts.accepted;
      totalCounts.duplicate += res.counts.duplicate;
      totalCounts.invalid += res.counts.invalid;
      allRejected.push(...res.rejected);
      if (res.limitError) {
        finalError = res.limitError;
        break;
      }
    }

    if (allRejected.length > 0 && batch.storage_paths.length > 1) {
      const csv = buildRejectedCsv(headerForReject, allRejected);
      await deps.storage.put('lead-uploads', `${tenantId}/rejected-${batchId}.csv`, Buffer.from(csv, 'utf8'), 'text/csv');
    }

    await db.query(
      `update public.lead_batches set status = 'ready', counts = $3::jsonb, error = $4 where tenant_id = $1 and id = $2`,
      [tenantId, batchId, JSON.stringify(totalCounts), finalError],
    );
    emitProgress(deps, tenantId, batchId, 'ready', totalCounts);
  } catch (e) {
    if (e instanceof AppError) {
      await db.query(
        `update public.lead_batches set status = 'failed', counts = $3::jsonb, error = $4 where tenant_id = $1 and id = $2`,
        [tenantId, batchId, JSON.stringify(totalCounts), e.message],
      );
      emitProgress(deps, tenantId, batchId, 'failed', totalCounts);
      return;
    }
    throw e;
  }
}
