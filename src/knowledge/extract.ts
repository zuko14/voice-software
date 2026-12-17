import { extractText, getDocumentProxy } from 'unpdf';
import { AppError } from '../lib/errors.ts';
import type { safeFetch } from '../lib/http.ts';

export type Section = { heading: string; text: string; page: number | null };

// Every failure is a sentence an admin can act on: the ingest job stores it as the document's `error`.
const fail = (message: string) => new AppError('unsupported_file', message);

const PAGE_LIMITS = { timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 } as const; // 05 §5.1: 10 s and 2 MB a page
const PDF_SECONDS = 30; // 03 §9
const DEFAULT_PDF_PAGES = 100;

/** Lines in, sections out. A heading starts a section; text before the first heading has the heading "". */
function build(lines: Array<[text: string, heading: boolean]>, page: number | null): Section[] {
  const out: Section[] = [];
  let heading = '';
  let body: string[] = [];
  const flush = () => { const text = body.join('\n').trim(); if (text) out.push({ heading, text, page }); body = []; };
  for (const [text, isHeading] of lines) {
    if (isHeading) { flush(); heading = text; } else body.push(text);
  }
  flush();
  return out;
}

// Plain text has no markup: a short line without a full stop, with more text after it, is a heading. A run of short lines is a list, not headings.
function fromText(text: string, page: number | null): Section[] {
  const lines = text.split('\n').map((l) => l.trim());
  let started = false; // a heading has been seen
  let since = false;   // text has come since the last heading
  return build(lines.map((l, i): [string, boolean] => {
    const heading = l.length > 0 && l.length <= 80 && !/[.?!।:,;]$/.test(l) && !/^[-*•“"'‘]/.test(l) && (since || !started) && lines.slice(i + 1).some(Boolean);
    if (heading) { started = true; since = false; } else if (l) since = true;
    return [l, heading];
  }), page);
}

// ---------- web pages ----------
const DROPPED = /<(script|style|nav|footer|noscript|svg|head|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const entities = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const n = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

function fromHtml(html: string): Section[] {
  const text = html.replace(/<!--[\s\S]*?-->/g, '').replace(DROPPED, '').replace(/\s+/g, ' ')
    .replace(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]\s*>/gi, '\n\u0001$1\n')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[4-6]|\/section|\/article|\/table|\/ul|\/ol)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return build(entities(text).split('\n').map((l): [string, boolean] => [l.replace(/^\u0001/, '').replace(/\s+/g, ' ').trim(), l.startsWith('\u0001')]).filter(([l]) => l), null);
}

const NOT_A_PAGE = /\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|css|js|json|xml|mp[34]|docx?|xlsx?|pptx?)$/i;
function linksOf(html: string, from: URL): string[] {
  const out: string[] = [];
  for (const m of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    try {
      const u = new URL(entities(m[1] ?? m[2] ?? m[3] ?? ''), from);
      u.hash = '';
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.host === from.host && !NOT_A_PAGE.test(u.pathname)) out.push(u.href);
    } catch { /* not a link we can follow */ }
  }
  return out;
}

function firstPageProblem(e: unknown): AppError {
  const code = e instanceof AppError ? e.code : '';
  if (code === 'validation_failed') return fail('That address cannot be used. Use the public link of your website.');
  if (code === 'payload_too_large') return fail('That page is too big to read.');
  return fail('We could not reach that website. Check the address and try again.');
}

// shortcut: pages are read as UTF-8 whatever their charset, and a redirect to another host is followed without notice; upgrade when a client's site shows broken letters.
async function fromSite(start: string, maxPages: number, get: typeof safeFetch): Promise<Section[]> {
  const first = new URL(start);
  const queue = [first.href];
  const seen = new Set(queue);
  const out: Section[] = [];
  for (let n = 0; queue.length && n < maxPages; n++) {
    const url = new URL(queue.shift()!);
    let res;
    try { res = await get(url.href, PAGE_LIMITS); } catch (e) { if (n === 0) throw firstPageProblem(e); continue; }
    if (res.status >= 400) {
      if (n > 0) continue;
      throw fail(res.status === 404 || res.status === 410 ? 'We could not find that page (404). Check the link and try again.'
        : `We could not open that page (the site answered ${res.status}). Try again later, or paste the text instead.`);
    }
    if (!/html/i.test(res.headers.get('content-type') ?? '')) {
      if (n > 0) continue;
      throw fail('That link is not a web page. If it is a PDF, download it and upload the file instead.');
    }
    const html = res.body.toString('utf8');
    out.push(...fromHtml(html));
    for (const link of linksOf(html, url)) if (!seen.has(link)) { seen.add(link); queue.push(link); }
  }
  if (out.length === 0) throw fail('We could not find any text on that page. If the site draws its words with scripts, paste the text instead.');
  return out;
}

// ---------- PDF ----------
const LOCKED = 'This PDF is protected with a password. Remove the password and upload it again.';

// shortcut: a page with no text is skipped, not read by OCR: drawing it needs a canvas library we do not have (ADR needed), so `ocrPage` is not called yet.
// The time limit does not stop PDF.js, it only stops us waiting; upgrade to a worker thread if one slow file ever blocks the worker.
async function fromPdf(bytes: Buffer | undefined, maxPages: number | undefined): Promise<Section[]> {
  if (!bytes || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail('This file is not a PDF. Upload a PDF, or paste the text instead.');
  if (bytes.includes('/Encrypt')) throw fail(LOCKED);
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(fail('This PDF took too long to read. Try a smaller file, or paste the text instead.')), PDF_SECONDS * 1000); });
  const read = async (): Promise<string[]> => {
    const doc = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: 16_777_216, verbosity: 0 });
    try {
      const pages = Array.from({ length: Math.min(doc.numPages, maxPages ?? DEFAULT_PDF_PAGES) }, (_, i) => i + 1);
      return (await extractText(doc, { mergePages: false, pages })).text;
    } finally { await doc.loadingTask.destroy(); }
  };
  let pages: string[];
  try {
    pages = await Promise.race([read(), tooSlow]);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw fail((e as Error).name === 'PasswordException' ? LOCKED : 'We could not read this PDF. Save it again as a PDF, or paste the text instead.');
  } finally { clearTimeout(timer); }
  const sections = pages.flatMap((t, i) => fromText(t, i + 1));
  if (sections.length === 0) throw fail('We could not find any text in this PDF. If it is a scan, type or paste the text instead.');
  return sections;
}

/** Turns what a client gave us into sections of text for the fact builder (05 §5.1). Throws an AppError whose message says what is wrong, in plain words. */
export async function extractSections(
  o: { kind: 'pdf' | 'url' | 'text' | 'faq'; bytes?: Buffer; url?: string; maxPages?: number; text?: string; items?: Array<{ question: string; answer: string }> },
  d: { fetch: typeof safeFetch; ocrPage?(png: Buffer): Promise<string> },
): Promise<Section[]> {
  if (o.kind === 'pdf') return fromPdf(o.bytes, o.maxPages);
  if (o.kind === 'url') return fromSite(o.url ?? '', o.maxPages ?? 10, d.fetch);
  if (o.kind === 'faq') {
    const rows = (o.items ?? []).map((i) => ({ q: i.question.trim(), a: i.answer.trim() })).filter((r) => r.q && r.a);
    if (rows.length === 0) throw fail('Each row needs a question and an answer. None of these rows has both.');
    return rows.map((r) => ({ heading: r.q, text: r.a, page: null }));
  }
  const text = o.text?.trim();
  if (!text) throw fail('There is no text to read. Type or paste some text first.');
  return fromText(text, null);
}
