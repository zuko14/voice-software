import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';
import { parse } from 'csv-parse';
import { LANGS, type Lang } from '../contracts/common.ts';
import { AppError } from '../lib/errors.ts';
import { normalizePhone } from '../lib/phone.ts';

const SCI_NOTATION = /^\s*[+-]?\d+(?:\.\d+)?[eE][+-]?\d+\s*$/;
const TRAILING_ZERO_DEC = /^(\s*[+\d\s\-()]+?)\.0+\s*$/;
const LANG_SET = new Set<string>(LANGS);
const MAX_XLSX_UNCOMPRESSED = 64 * 1024 * 1024;
const MAX_XLSX_ENTRIES = 2000;
const RATIO_CHECK_MIN_BYTES = 10 * 1024 * 1024;
const MAX_XLSX_RATIO = 100;

type ZipEntry = {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  lfhOffset: number;
};

function findEocd(bytes: Buffer): number {
  const minOff = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      return i;
    }
  }
  return -1;
}

/** Inspects ZIP headers before inflating an `.xlsx` so decompression bombs fail fast without OOM. */
export function assertSafeXlsxZip(bytes: Buffer): void {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] === undefined || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }

  const eocd = findEocd(bytes);
  if (eocd >= 0) {
    const entries = bytes.readUInt16LE(eocd + 10);
    const cdSize = bytes.readUInt32LE(eocd + 12);
    const cdOffset = bytes.readUInt32LE(eocd + 16);
    if (entries > MAX_XLSX_ENTRIES) {
      throw new AppError('payload_too_large', 'That Excel workbook contains too many entries.');
    }
    let totalUncompressed = 0;
    let pos = cdOffset;
    const end = Math.min(bytes.length, cdOffset + cdSize);
    for (let n = 0; n < entries && pos + 46 <= end; n++) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) break;
      const compSize = bytes.readUInt32LE(pos + 20);
      const uncompSize = bytes.readUInt32LE(pos + 24);
      const nameLen = bytes.readUInt16LE(pos + 28);
      const extraLen = bytes.readUInt16LE(pos + 30);
      const commentLen = bytes.readUInt16LE(pos + 32);
      if (uncompSize > MAX_XLSX_UNCOMPRESSED || (uncompSize > RATIO_CHECK_MIN_BYTES && compSize > 0 && uncompSize / compSize > MAX_XLSX_RATIO)) {
        throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
      }
      totalUncompressed += uncompSize;
      if (totalUncompressed > MAX_XLSX_UNCOMPRESSED) {
        throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }

  const localUncomp = bytes.readUInt32LE(22);
  const localComp = bytes.readUInt32LE(18);
  if (localUncomp > MAX_XLSX_UNCOMPRESSED || (localUncomp > RATIO_CHECK_MIN_BYTES && localComp > 0 && localUncomp / localComp > MAX_XLSX_RATIO)) {
    throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
  }
}

function indexZipEntries(bytes: Buffer): Map<string, ZipEntry> {
  assertSafeXlsxZip(bytes);
  const eocd = findEocd(bytes);
  if (eocd < 0) {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }
  const count = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > eocd) {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }

  const map = new Map<string, ZipEntry>();
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  for (let i = 0; i < count && pos + 46 <= end; i++) {
    if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) {
      throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
    }
    const method = bytes.readUInt16LE(pos + 10);
    const compSize = bytes.readUInt32LE(pos + 20);
    const uncompSize = bytes.readUInt32LE(pos + 24);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const lfhOffset = bytes.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > end) break;
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    map.set(name, { name, method, compSize, uncompSize, lfhOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

function readZipEntry(bytes: Buffer, entry: ZipEntry, remainingBudget: number): Buffer {
  const off = entry.lfhOffset;
  if (off + 30 > bytes.length || bytes[off] !== 0x50 || bytes[off + 1] !== 0x4b || bytes[off + 2] !== 0x03 || bytes[off + 3] !== 0x04) {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }
  const lfhNameLen = bytes.readUInt16LE(off + 26);
  const lfhExtraLen = bytes.readUInt16LE(off + 28);
  const dataStart = off + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > bytes.length) {
    throw new AppError('unsupported_file', 'That file is not a valid .xlsx Excel workbook.');
  }
  const raw = bytes.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (raw.length > remainingBudget) {
      throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
    }
    return raw;
  }
  if (entry.method !== 8) {
    throw new AppError('unsupported_file', 'Unsupported Excel compression format.');
  }

  let out: Buffer;
  try {
    // maxOutputLength bounds actual inflated bytes even when ZIP headers lie about uncompSize.
    out = inflateRawSync(raw, { maxOutputLength: remainingBudget });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
    }
    throw new AppError('unsupported_file', 'Could not read Excel file: invalid compressed stream.');
  }
  if (out.length > RATIO_CHECK_MIN_BYTES && raw.length > 0 && out.length / raw.length > MAX_XLSX_RATIO) {
    throw new AppError('payload_too_large', 'That Excel workbook is too large when uncompressed.');
  }
  return out;
}

function decodeXmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    const cp = Number.parseInt(ent.slice(1), 10);
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}

function getAttr(tagOpen: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(tagOpen);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? '') : null;
}

function colRefToIndex(ref: string): number {
  let idx = 0;
  for (let i = 0; i < ref.length; i++) {
    const ch = ref.charCodeAt(i);
    if (ch >= 65 && ch <= 90) idx = idx * 26 + (ch - 64);
    else if (ch >= 97 && ch <= 122) idx = idx * 26 + (ch - 96);
    else break;
  }
  return idx > 0 ? idx - 1 : -1;
}

function extractTextTags(xmlChunk: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < xmlChunk.length) {
    const open = xmlChunk.indexOf('<t', pos);
    if (open < 0) break;
    const after = xmlChunk[open + 2];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\n' && after !== '\r') {
      pos = open + 2;
      continue;
    }
    const gt = xmlChunk.indexOf('>', open + 2);
    if (gt < 0) break;
    if (xmlChunk[gt - 1] === '/') {
      pos = gt + 1;
      continue;
    }
    const close = xmlChunk.indexOf('</t>', gt + 1);
    if (close < 0) break;
    parts.push(decodeXmlEntities(xmlChunk.slice(gt + 1, close)));
    pos = close + 4;
  }
  return parts.join('');
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf('<si', pos);
    if (start < 0) break;
    const ch = xml[start + 3];
    if (ch !== '>' && ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      pos = start + 3;
      continue;
    }
    const gt = xml.indexOf('>', start + 3);
    if (gt < 0) break;
    if (xml[gt - 1] === '/') {
      out.push('');
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf('</si>', gt + 1);
    if (end < 0) break;
    // Strip phonetic guide runs (<rPh>...</rPh>) if present before collecting <t> text.
    const inner = xml.slice(gt + 1, end).replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    out.push(extractTextTags(inner));
    pos = end + 5;
  }
  return out;
}

function resolveFirstSheetPath(entries: Map<string, ZipEntry>, readEntry: (name: string) => string | null): string | null {
  const wbXml = readEntry('xl/workbook.xml');
  const relsXml = readEntry('xl/_rels/workbook.xml.rels');
  if (wbXml && relsXml) {
    const sheetM = /<sheet\b([^>]*)\/?>/.exec(wbXml);
    const rid = sheetM ? (getAttr(sheetM[1]!, 'r:id') ?? getAttr(sheetM[1]!, 'id')) : null;
    if (rid) {
      for (const rm of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
        if (getAttr(rm[1]!, 'Id') === rid) {
          const target = getAttr(rm[1]!, 'Target');
          if (target) {
            const clean = target.replace(/^\/+/, '');
            const full = clean.startsWith('xl/') ? clean : `xl/${clean}`;
            if (entries.has(full)) return full;
          }
        }
      }
    }
  }
  if (entries.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  for (const name of entries.keys()) {
    if (/^xl\/worksheets\/sheet[^/]*\.xml$/i.test(name)) return name;
  }
  return null;
}

function parseXmlTagText(cellBody: string, tag: string): string | null {
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`);
  const m = openRe.exec(cellBody);
  if (!m) return null;
  if (m[0].endsWith('/>')) return '';
  const start = m.index + m[0].length;
  const end = cellBody.indexOf(`</${tag}>`, start);
  if (end < 0) return null;
  return decodeXmlEntities(cellBody.slice(start, end));
}

function* iterateXlsxRows(sheetXml: string, sharedStrings: string[]): Generator<string[]> {
  let pos = 0;
  while (pos < sheetXml.length) {
    const rowStart = sheetXml.indexOf('<row', pos);
    if (rowStart < 0) break;
    const ch = sheetXml[rowStart + 4];
    if (ch !== '>' && ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      pos = rowStart + 4;
      continue;
    }
    const rowGt = sheetXml.indexOf('>', rowStart + 4);
    if (rowGt < 0) break;
    if (sheetXml[rowGt - 1] === '/') {
      pos = rowGt + 1;
      continue;
    }
    const rowEnd = sheetXml.indexOf('</row>', rowGt + 1);
    if (rowEnd < 0) break;
    const rowBody = sheetXml.slice(rowGt + 1, rowEnd);
    pos = rowEnd + 6;

    const cells: string[] = [];
    let cPos = 0;
    let implicitCol = 0;
    while (cPos < rowBody.length) {
      const cStart = rowBody.indexOf('<c', cPos);
      if (cStart < 0) break;
      const cCh = rowBody[cStart + 2];
      if (cCh !== '>' && cCh !== ' ' && cCh !== '\t' && cCh !== '\n' && cCh !== '\r') {
        cPos = cStart + 2;
        continue;
      }
      const cGt = rowBody.indexOf('>', cStart + 2);
      if (cGt < 0) break;
      const attrs = rowBody.slice(cStart + 2, cGt);
      const refAttr = getAttr(attrs, 'r');
      const colIdx = refAttr ? colRefToIndex(refAttr) : implicitCol;
      const resolvedCol = colIdx >= 0 ? colIdx : implicitCol;
      implicitCol = resolvedCol + 1;

      let cellBody = '';
      if (rowBody[cGt - 1] === '/') {
        cPos = cGt + 1;
      } else {
        const cEnd = rowBody.indexOf('</c>', cGt + 1);
        if (cEnd < 0) break;
        cellBody = rowBody.slice(cGt + 1, cEnd);
        cPos = cEnd + 4;
      }

      const typeAttr = getAttr(attrs, 't');
      let val = '';
      if (typeAttr === 's') {
        const rawIdx = parseXmlTagText(cellBody, 'v');
        const idx = rawIdx !== null ? Number.parseInt(rawIdx.trim(), 10) : -1;
        val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]!.trim() : '';
      } else if (typeAttr === 'inlineStr') {
        const isStart = cellBody.indexOf('<is');
        if (isStart >= 0) {
          const isEnd = cellBody.indexOf('</is>', isStart);
          const isChunk = isEnd >= 0 ? cellBody.slice(isStart, isEnd) : cellBody.slice(isStart);
          val = extractTextTags(isChunk).trim();
        }
      } else if (typeAttr === 'b') {
        const rawBool = parseXmlTagText(cellBody, 'v');
        val = rawBool?.trim() === '1' ? 'true' : rawBool?.trim() === '0' ? 'false' : '';
      } else if (typeAttr === 'str' || typeAttr === 'e') {
        val = (parseXmlTagText(cellBody, 'v') ?? '').trim();
      } else {
        const vText = parseXmlTagText(cellBody, 'v');
        if (vText !== null) {
          val = vText.trim();
        } else {
          const fText = parseXmlTagText(cellBody, 'f');
          if (fText !== null) val = `=${fText.trim()}`;
        }
      }

      while (cells.length <= resolvedCol) cells.push('');
      cells[resolvedCol] = val;
    }

    if (cells.some((c) => c !== '')) yield cells;
  }
}

/** Validates and repairs a CSV/Excel phone string (repairs trailing `.0`, rejects scientific notation). */
export function parseLeadPhone(raw: string): { phone: string | null; reason?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { phone: null, reason: 'Phone number is missing' };
  if (SCI_NOTATION.test(trimmed)) {
    return {
      phone: null,
      reason: 'Phone number was damaged by Excel scientific notation (format the column as text before exporting)',
    };
  }
  const repaired = trimmed.replace(TRAILING_ZERO_DEC, '$1');
  const phone = normalizePhone(repaired);
  if (!phone) return { phone: null, reason: 'Not a valid 10-digit Indian mobile number' };
  return { phone };
}

/** Decodes UTF-8 (with/without BOM), UTF-16LE/BE, or Windows-1252 CSV bytes into a string. */
function decodeCsvBytes(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  // Heuristic for BOM-less UTF-16: many zero bytes on odd or even offsets in ASCII range
  const probe = Math.min(bytes.length, 256);
  if (probe >= 4) {
    let oddZero = 0;
    let evenZero = 0;
    for (let i = 0; i + 1 < probe; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] !== 0) evenZero++;
      if (bytes[i + 1] === 0 && bytes[i] !== 0) oddZero++;
    }
    const pairs = Math.floor(probe / 2);
    if (oddZero > pairs * 0.4) return new TextDecoder('utf-16le').decode(bytes);
    if (evenZero > pairs * 0.4) return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Picks the most likely delimiter (`,`, `;`, `\t`, or `|`) from the first non-empty lines. */
function detectSeparator(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 10);
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestScore = 0;
  for (const sep of candidates) {
    let total = 0;
    for (const line of lines) {
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (!inQuotes && ch === sep) total++;
      }
    }
    if (total > bestScore) {
      bestScore = total;
      best = sep;
    }
  }
  return best;
}

/** Streams rows as string arrays from CSV or XLSX bytes without loading huge tables into one object graph. */
export async function* readTable(
  bytes: Buffer,
  kind: 'csv' | 'xlsx',
  o?: { limit?: number },
): AsyncIterable<string[]> {
  const limit = o?.limit ?? Infinity;
  if (limit <= 0) return;
  let yielded = 0;

  if (kind === 'csv') {
    const text = decodeCsvBytes(bytes);
    const delimiter = detectSeparator(text);
    const parser = Readable.from([text]).pipe(
      parse({
        delimiter,
        relax_column_count: true,
        skip_empty_lines: true,
        bom: true,
      }),
    );
    try {
      for await (const record of parser) {
        const row = (record as unknown[]).map((c) => String(c ?? '').trim());
        if (row.every((c) => c === '')) continue;
        yield row;
        yielded++;
        if (yielded >= limit) break;
      }
    } catch (e) {
      throw new AppError('unsupported_file', `Could not read CSV file: ${e instanceof Error ? e.message : 'invalid format'}`);
    } finally {
      parser.destroy();
    }
    return;
  }

  try {
    const entries = indexZipEntries(bytes);
    let remainingBudget = MAX_XLSX_UNCOMPRESSED;
    const readEntry = (name: string): string | null => {
      const entry = entries.get(name);
      if (!entry) return null;
      const buf = readZipEntry(bytes, entry, remainingBudget);
      remainingBudget = Math.max(0, remainingBudget - buf.length);
      return buf.toString('utf8');
    };

    const sheetPath = resolveFirstSheetPath(entries, readEntry);
    if (!sheetPath) return;
    const sharedXml = readEntry('xl/sharedStrings.xml');
    const sharedStrings = sharedXml ? parseSharedStrings(sharedXml) : [];
    const sheetXml = readEntry(sheetPath);
    if (!sheetXml) return;

    for (const cells of iterateXlsxRows(sheetXml, sharedStrings)) {
      yield cells;
      yielded++;
      if (yielded >= limit) return;
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError('unsupported_file', `Could not read Excel file: ${e instanceof Error ? e.message : 'invalid workbook'}`);
  }
}

const PHONE_KEYWORDS = [
  'phone', 'mobile', 'mob', 'cell', 'contact', 'whatsapp', 'tel', 'telephone', 'number', 'msisdn',
  'ఫోన్', 'మొబైల్', 'నంబర్', 'फोन', 'मोबाइल', 'नंबर',
];
const SECONDARY_HINT = /\b(alt|alternate|secondary|other|backup|parent|guardian|home|office|work|2)\b/i;
const NAME_KEYWORDS = ['name', 'student', 'parent', 'customer', 'lead', 'contact_name', 'full_name', 'fullname', 'పేరు', 'नाम'];
const LANG_KEYWORDS = ['language', 'lang', 'భాష', 'भाषा'];

function hasKeyword(header: string, words: string[]): boolean {
  const lower = header.toLowerCase();
  return words.some((w) => lower.includes(w));
}

/** Skips a leading title/banner row above the real header row if present. */
export function findHeaderRow(rows: string[][]): { headerIndex: number; header: string[]; rows: string[][] } {
  if (rows.length === 0) return { headerIndex: 0, header: [], rows: [] };
  if (rows.length === 1) return { headerIndex: 0, header: rows[0]!, rows: [] };

  const nonEmpty = (r: string[]) => r.filter((c) => c.trim() !== '').length;
  const maxCheck = Math.min(rows.length - 1, 4);

  for (let i = 0; i < maxCheck; i++) {
    const cur = rows[i]!;
    const next = rows[i + 1]!;
    const curHasPhoneValue = cur.some((c) => parseLeadPhone(c).phone !== null);
    if (curHasPhoneValue) {
      return { headerIndex: i, header: cur, rows: rows.slice(i + 1) };
    }
    const curKnown = cur.some((c) => hasKeyword(c, PHONE_KEYWORDS) || hasKeyword(c, NAME_KEYWORDS));
    const nextKnown = next.some((c) => hasKeyword(c, PHONE_KEYWORDS) || hasKeyword(c, NAME_KEYWORDS));
    const curCount = nonEmpty(cur);
    const nextCount = nonEmpty(next);
    if ((curCount === 1 && nextCount >= 2) || (!curKnown && nextKnown && nextCount >= curCount)) {
      continue;
    }
    return { headerIndex: i, header: cur, rows: rows.slice(i + 1) };
  }

  return { headerIndex: 0, header: rows[0]!, rows: rows.slice(1) };
}

/** Guesses primary phone, name, and language columns by header names and valid-mobile share. */
export function guessColumns(header: string[], sample: string[][]): Record<string, string> {
  if (header.length === 0) return {};

  let bestPhoneIdx = -1;
  let bestPhoneScore = 0;

  for (let i = 0; i < header.length; i++) {
    const h = header[i] ?? '';
    const lower = h.toLowerCase();
    let headerScore = 0;
    if (hasKeyword(h, PHONE_KEYWORDS)) {
      headerScore = SECONDARY_HINT.test(lower) ? 0.45 : 0.9;
      if (/^(phone|mobile|contact|ఫోన్|नंबर)$/i.test(h.trim())) headerScore = 1.0;
    }

    let nonEmpty = 0;
    let validPhones = 0;
    for (const row of sample) {
      const cell = (row[i] ?? '').trim();
      if (!cell) continue;
      nonEmpty++;
      if (parseLeadPhone(cell).phone) validPhones++;
    }
    const share = nonEmpty > 0 ? validPhones / nonEmpty : 0;
    const score = headerScore * 0.6 + share * 0.6;
    if ((headerScore > 0 || share >= 0.5) && score > bestPhoneScore) {
      bestPhoneScore = score;
      bestPhoneIdx = i;
    }
  }

  let bestNameIdx = -1;
  let bestNameScore = 0;
  for (let i = 0; i < header.length; i++) {
    if (i === bestPhoneIdx) continue;
    const h = header[i] ?? '';
    if (!hasKeyword(h, NAME_KEYWORDS)) continue;
    let score = /^(name|full.?name|student.?name|పేరు|नाम)$/i.test(h.trim()) ? 1.0 : 0.7;
    if (h.toLowerCase().includes('course') || h.toLowerCase().includes('batch')) score -= 0.3;
    if (score > bestNameScore) {
      bestNameScore = score;
      bestNameIdx = i;
    }
  }

  let bestLangIdx = -1;
  for (let i = 0; i < header.length; i++) {
    if (i === bestPhoneIdx || i === bestNameIdx) continue;
    const h = header[i] ?? '';
    const hasLangCode = sample.some((r) => LANG_SET.has((r[i] ?? '').trim()));
    if (hasKeyword(h, LANG_KEYWORDS) || hasLangCode) {
      bestLangIdx = i;
      break;
    }
  }

  const guess: Record<string, string> = {};
  if (bestPhoneIdx >= 0 && header[bestPhoneIdx]) guess.phone = header[bestPhoneIdx]!;
  if (bestNameIdx >= 0 && header[bestNameIdx]) guess.name = header[bestNameIdx]!;
  if (bestLangIdx >= 0 && header[bestLangIdx]) guess.language = header[bestLangIdx]!;
  return guess;
}

/** Escapes one CSV field per RFC 4180 while keeping original cell text verbatim. */
export function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

export function buildRejectedCsv(
  header: string[],
  rejected: Array<{ cells: string[]; reason: string }>,
): string {
  const width = Math.max(header.length, ...rejected.map((r) => r.cells.length));
  const paddedHeader = Array.from({ length: width }, (_, i) => header[i] ?? `col_${i + 1}`);
  const lines = [[...paddedHeader, 'Reason'].map(csvCell).join(',')];
  for (const r of rejected) {
    const cells = Array.from({ length: width }, (_, i) => r.cells[i] ?? '');
    lines.push([...cells, r.reason].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}
