import sharp from 'sharp';
import { createScanReader } from '../../src/knowledge/scan.ts';
import type { Llm, Msg } from '../../src/lib/deps.ts';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSections } from '../../src/knowledge/extract.ts';
import { safeFetch, type SafeFetchOptions } from '../../src/lib/http.ts';
import { AppError } from '../../src/lib/errors.ts';

const file = (name: string) => readFileSync(new URL(`../fixtures/knowledge/${name}`, import.meta.url));
const SITE = 'https://sunrise.example.test';
const html = (name: string) => ({ type: 'text/html; charset=utf-8', body: file(`site/${name}`) });
const ROUTES: Record<string, { status?: number; type: string; body: Buffer }> = {
  '/': html('index.html'), '/fees.html': html('fees.html'), '/about.html': html('about.html'), '/contact.html': html('contact.html'), '/empty.html': html('empty.html'),
  '/brochure.pdf': { type: 'application/pdf', body: file('fees.pdf') },
};

/** A website in memory. `calls` shows every request, so a test can see what was and was not asked for. */
function web() {
  const calls: Array<{ url: string; o: SafeFetchOptions | undefined }> = [];
  const fetch: typeof safeFetch = async (url, o) => {
    calls.push({ url, o });
    const u = new URL(url);
    const hit = u.origin === SITE ? ROUTES[u.pathname] : undefined;
    if (!hit) return { status: 404, headers: new Headers({ 'content-type': 'text/html' }), body: Buffer.from('not found') };
    return { status: hit.status ?? 200, headers: new Headers({ 'content-type': hit.type }), body: hit.body };
  };
  return { d: { fetch }, calls, paths: () => calls.map((c) => new URL(c.url).pathname) };
}
const none = web().d;
const failsWith = (p: Promise<unknown>, message: RegExp) => assert.rejects(p, (e: unknown) => e instanceof AppError && message.test(e.message) && !/\bat \S+\.ts|undefined|\[object/.test(e.message));

// ---------- text and FAQ ----------
test('text: a short line followed by more text is a heading; a lone short line is text, never lost', async () => {
  const text = 'Fees\nDance costs 3500 a month.\n\nTimings\nWe open at nine in the morning every day.\nWe close at nine in the evening.\n- “Is this a bullet?”';
  assert.deepEqual(await extractSections({ kind: 'text', text }, none), [
    { heading: 'Fees', text: 'Dance costs 3500 a month.', page: null },
    { heading: 'Timings', text: 'We open at nine in the morning every day.\nWe close at nine in the evening.\n- “Is this a bullet?”', page: null },
  ]);
  assert.deepEqual(await extractSections({ kind: 'text', text: 'We open at 9' }, none), [{ heading: '', text: 'We open at 9', page: null }]);
});

test('text: nothing to read is a sentence, not an empty list', async () => {
  await failsWith(extractSections({ kind: 'text', text: '  \n \n' }, none), /no text/i);
  await failsWith(extractSections({ kind: 'text' }, none), /no text/i);
});

test('FAQ: one section per question and answer; a row missing either is left out; no usable row is a sentence', async () => {
  const items = (JSON.parse(file('faq.json').toString()) as { items: Array<{ question: string; answer: string }> }).items;
  assert.deepEqual(await extractSections({ kind: 'faq', items }, none), [
    { heading: 'What are the class timings?', text: 'Classes run daily from 3 PM to 9 PM.', page: null },
    { heading: 'Do you teach gymnastics?', text: 'Yes, for children aged 3 to 15.', page: null },
  ]);
  await failsWith(extractSections({ kind: 'faq', items: items.slice(2) }, none), /question and an answer/i);
});

// ---------- PDF ----------
test('PDF: one section per page with its page number; the first line is a heading', async () => {
  assert.deepEqual(await extractSections({ kind: 'pdf', bytes: file('fees.pdf') }, none), [
    { heading: 'Fee Structure', text: 'Dance: Rs 3500 per month.\nGymnastics: Rs 2700 per month.', page: 1 },
    { heading: 'Timings', text: 'Classes run daily from 3 PM to 9 PM.', page: 2 },
  ]);
  assert.deepEqual((await extractSections({ kind: 'pdf', bytes: file('fees.pdf'), maxPages: 1 }, none)).map((s) => s.page), [1]);
});

test('PDF: the first bytes decide, not the name; an encrypted, empty or damaged PDF each gets a sentence the admin understands', async () => {
  await failsWith(extractSections({ kind: 'pdf', bytes: Buffer.from('PK\x03\x04 pretending to be fees.pdf') }, none), /not a PDF/i);
  await failsWith(extractSections({ kind: 'pdf', bytes: file('locked.pdf') }, none), /password/i);
  await failsWith(extractSections({ kind: 'pdf', bytes: file('blank.pdf') }, none), /could not find any text.*scan/i);
  await failsWith(extractSections({ kind: 'pdf', bytes: Buffer.from('%PDF-1.4\nthis is not a pdf at all') }, none), /could not read this PDF/i);
  await failsWith(extractSections({ kind: 'pdf' }, none), /not a PDF/i);
});

// ---------- website ----------
test('website: the same host only, no repeats, the words of the page and not of nav, footer, script or style; every request is limited', async () => {
  const { d, calls, paths } = web();
  const sections = await extractSections({ kind: 'url', url: `${SITE}/` }, d);
  assert.deepEqual(paths(), ['/', '/fees.html', '/about.html', '/contact.html', '/missing.html', '/privacy.html'], 'no other host, no brochure.pdf, no page twice');
  assert.ok(calls.every((c) => c.url.startsWith(SITE) && !c.url.includes('#')));
  assert.ok(calls.every((c) => c.o?.timeoutMs === 10_000 && c.o?.maxBytes === 2 * 1024 * 1024), 'ten seconds and 2 MB a page');

  assert.deepEqual(sections, [
    { heading: 'Sunrise Dance Academy', text: 'We teach dance and gymnastics to children aged 3 to 15 in Ram Nagar.', page: null },
    { heading: 'Timings', text: 'Classes run daily from 3 PM to 9 PM.\nEach class is one hour.', page: null },
    { heading: 'Fees', text: 'Dance costs ₹3,500 per month & gymnastics costs ₹2,700.', page: null },
    { heading: 'About', text: 'Founded in 2015 by two dancers.\nFees', page: null }, // the words of a link in the body are page text
    { heading: 'Contact', text: 'Visit us in Ram Nagar, Visakhapatnam.', page: null },
  ]);
  const all = JSON.stringify(sections);
  for (const word of ['NAV-TEXT', 'FOOTER-TEXT', 'SCRIPT-TEXT', 'INLINE-SCRIPT', 'color: red']) assert.ok(!all.includes(word), word);
});

test('website: at most max_pages are asked for', async () => {
  const { d, paths } = web();
  const sections = await extractSections({ kind: 'url', url: `${SITE}/`, maxPages: 2 }, d);
  assert.deepEqual(paths(), ['/', '/fees.html']);
  assert.ok(sections.length >= 3);
});

test('website: a 404, a link that is not a web page, a page with no words, an address we refuse and a site that is down each get a sentence', async () => {
  await failsWith(extractSections({ kind: 'url', url: `${SITE}/nothing.html` }, web().d), /could not find that page \(404\)/i);
  await failsWith(extractSections({ kind: 'url', url: `${SITE}/brochure.pdf` }, web().d), /not a web page.*upload the file/i);
  await failsWith(extractSections({ kind: 'url', url: `${SITE}/empty.html` }, web().d), /could not find any text.*paste/i);
  await failsWith(extractSections({ kind: 'url', url: 'http://127.0.0.1:9/' }, { fetch: safeFetch }), /address cannot be used/i); // the real safeFetch: private ranges are refused before any connection
  const down: typeof safeFetch = async () => { throw new AppError('provider_error', 'request failed: ENOTFOUND'); };
  await failsWith(extractSections({ kind: 'url', url: `${SITE}/` }, { fetch: down }), /could not reach that website/i);
  const big: typeof safeFetch = async () => { throw new AppError('payload_too_large', 'response too large'); };
  await failsWith(extractSections({ kind: 'url', url: `${SITE}/` }, { fetch: big }), /too big/i);
});

test('a page made to be slow is read in one pass, and headings, menus and stray "<" still come out right', async () => {
  const page = (html: string) => extractSections({ kind: 'url', url: 'http://a.test/', maxPages: 1 }, {
    fetch: (async () => ({ status: 200, headers: new Headers({ 'content-type': 'text/html' }), body: Buffer.from(html) })) as never,
  });
  const t0 = performance.now();
  for (const unit of ['<!--', '<', '<a ', '<a href=" ', '<script>', '<h1>']) await page(unit.repeat(500_000 / unit.length)).catch(() => {});
  await extractSections({ kind: 'text', text: `${'Ab\n\n'.repeat(100_000)}x.` }, { fetch: null as never });
  assert.ok(performance.now() - t0 < 5_000, 'half a megabyte of each must not take minutes');
  assert.deepEqual(await page('<head><title>T</title></head><!-- no --><h1 class="a">Fees</h1><p>Age 5 < 6 is <b>free</b>.</p><script>if (a<b) x()</script><p>Open'), [
    { heading: 'Fees', text: 'Age 5 < 6 is free.\nOpen', page: null },
  ]);
});

/** A PDF whose pages are pictures: what an office scanner makes. */
async function scannedPdf(jpegs: Buffer[]): Promise<Buffer> {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const at: number[] = [];
  const add = (n: number, head: string, body?: Buffer) => {
    at[n] = parts.reduce((s, p) => s + p.length, 0);
    parts.push(Buffer.from(`${n} 0 obj\n${head}\n`), ...(body ? [Buffer.from('stream\n'), body, Buffer.from('\nendstream\n')] : []), Buffer.from('endobj\n'));
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, `<< /Type /Pages /Count ${jpegs.length} /Kids [${jpegs.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  for (const [i, j] of jpegs.entries()) {
    const n = 3 + i * 3;
    const m = await sharp(j).metadata();
    const draw = Buffer.from('q 595 0 0 842 0 0 cm /Im0 Do Q');
    add(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ${n + 1} 0 R >> >> /Contents ${n + 2} 0 R >>`);
    add(n + 1, `<< /Type /XObject /Subtype /Image /Width ${m.width} /Height ${m.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${j.length} >>`, j);
    add(n + 2, `<< /Length ${draw.length} >>`, draw);
  }
  const start = parts.reduce((s, p) => s + p.length, 0);
  parts.push(Buffer.from(`xref\n0 ${at.length}\n0000000000 65535 f \n${at.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${at.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`));
  return Buffer.concat(parts);
}
const pageJpeg = (words: string) => sharp({ create: { width: 900, height: 1200, channels: 3, background: 'white' } })
  .composite([{ input: Buffer.from(`<svg width="900" height="1200"><text x="80" y="200" font-size="48">${words}</text></svg>`) }]).jpeg().toBuffer();

test('a scanned PDF is read from the pictures of its pages, and a number the two readers do not agree on is left out', async () => {
  const bytes = await scannedPdf([await pageJpeg('Fees'), await pageJpeg('Timings')]);
  const seen: Array<{ model: string; width?: number }> = [];
  const pages: Record<string, string[]> = {
    a: ['Dance class fees\nMonthly fee is 3,500 rupees.\nAdmission fee is 1,000 rupees.', 'Classes run from 5 PM to 7 PM.'],
    b: ['Dance class fees\nMonthly fee is 3500 rupees.\nAdmission fee is 1,600 rupees.', 'Classes run from 5 PM to 7 PM.'],
  };
  const llm = { json: async (o: { models: string[]; messages: Msg[]; schema: { parse(x: unknown): unknown } }) => {
    const img = (o.messages[1]!.content as Array<{ type: string; base64?: string }>).find((p) => p.type === 'image')!;
    const model = o.models[0]!;
    seen.push({ model, width: (await sharp(Buffer.from(img.base64!, 'base64')).metadata()).width });
    return { value: o.schema.parse({ text: pages[model.split('/')[0]!]!.shift() }) };
  } } as unknown as Llm;
  const ocrPage = createScanReader(llm, ['a/one', 'a/two', 'b/one'], { purpose: 'knowledge_builder', tenantId: null });
  const out = await extractSections({ kind: 'pdf', bytes }, { ...none, ocrPage });
  const all = out.map((s) => `${s.page} ${s.heading} ${s.text}`).join('\n');
  assert.match(all, /1 Dance class fees Monthly fee is 3,500/);
  assert.match(all, /2 .*5 PM to 7 PM/);
  assert.doesNotMatch(all, /Admission/, 'one reader saw 1,000 and the other 1,600');
  assert.deepEqual([...new Set(seen.map((s) => s.model))].sort(), ['a/one', 'b/one'], 'two makers, not two models of one');
  assert.equal(seen[0]!.width, 900);
  await failsWith(extractSections({ kind: 'pdf', bytes }, none), /could not find any text/i);
  await assert.rejects(extractSections({ kind: 'pdf', bytes }, { ...none, ocrPage: async () => { throw new Error('model away'); } }), /model away/, 'an outage is tried again, not blamed on the file');
});
