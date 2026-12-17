import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import { ChunkPage, ChunkRow, ChunkSave, DocumentCreate, DocumentList, KnowledgeHits, KnowledgeSearch, UploadRequest, UploadTicket } from '../../src/contracts/api.ts';
import { Created, Ok } from '../../src/contracts/common.ts';
import { numbers } from '../../src/knowledge/ingest.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

// The Business Brain screen against a faked API and a faked Realtime socket. The fake keeps the server's two rules (a fact said only when asked needs a trigger; two approved
// facts on one topic may not say different numbers) and checks every body against its contract. Made-up people and a made-up academy only.
type Chunk = z.infer<typeof ChunkRow>;
type Status = 'pending' | 'processing' | 'review' | 'ready' | 'failed';
type Doc = { id: string; kind: string; title: string; status: Status; error: string | null };
type Fake = { docs: Doc[]; chunks: Chunk[]; log: { method: string; path: string; body: unknown }[]; bad: string[]; uploaded: { form: string }[] };

const AGENT = randomUUID();
const NOW = '2026-12-13T09:00:00+05:30';
const FEES = 'test/fixtures/knowledge/fees.pdf';
const T = `tenant:${T1}:live`;

// What reading a fee list brings back: ten facts, each with the sentence it came from, and a class the builder suggests.
type Proposed = { topic: string; class: Chunk['class']; content: string; quote: string; triggers: string[] };
const PROPOSED: Proposed[] = [
  { topic: 'timings', class: 'verified', content: 'Classes run every day from 3 PM to 9 PM.', quote: 'Classes run daily from 3 PM to 9 PM.', triggers: [] },
  { topic: 'fees_dance', class: 'conditional', content: 'Dance costs Rs 3500 a month.', quote: 'Dance: Rs 3500 per month.', triggers: ['fees'] },
  { topic: 'fees_gymnastics', class: 'conditional', content: 'Gymnastics costs Rs 2700 a month.', quote: 'Gymnastics: Rs 2700 per month.', triggers: ['fees'] },
  { topic: 'age', class: 'verified', content: 'Gymnastics is for children aged 3 to 15.', quote: 'Yes, for children aged 3 to 15.', triggers: [] },
  { topic: 'address', class: 'verified', content: 'The academy is at 12 Beach Road.', quote: 'Visit us at 12 Beach Road.', triggers: [] },
  { topic: 'refund', class: 'forbidden', content: 'Fees are not refunded after the first week.', quote: 'No refunds after the first week.', triggers: [] },
  { topic: 'discount', class: 'conditional', content: 'Brothers and sisters get 10 percent off.', quote: 'Sibling discount of 10 percent.', triggers: [] },
  { topic: 'trial', class: 'verified', content: 'The first class is free.', quote: 'First class is free.', triggers: [] },
  { topic: 'uniform', class: 'conditional', content: 'The uniform costs Rs 600.', quote: 'Uniform: Rs 600.', triggers: ['uniform'] },
  { topic: 'contact', class: 'verified', content: 'Ask for Mr Rao.', quote: 'Ask for Mr Rao.', triggers: [] },
];

const chunk = (o: Partial<Chunk> & Pick<Chunk, 'content'>): Chunk => ({ id: randomUUID(), document_id: null, class: 'verified', topic: 'general', question: '', spoken: {}, triggers: [], variants: [], source_quote: o.content, approved_at: null, ...o });
const fake = (o: Partial<Fake> = {}): Fake => ({ docs: [], chunks: [], log: [], bad: [], uploaded: [], ...o });
const doc = (f: Fake, title: string, status: Status = 'review', error: string | null = null): Doc => { const d: Doc = { id: randomUUID(), kind: 'pdf', title, status, error }; f.docs.push(d); return d; };
/** The worker has read the document: its facts are there, none approved. */
const read = (f: Fake, d: Doc, only = PROPOSED) => { d.status = 'review'; f.chunks.push(...only.map((p) => chunk({ document_id: d.id, topic: p.topic, class: p.class, content: p.content, source_quote: p.quote, triggers: p.triggers }))); };
const approved = (o: Partial<Chunk> & Pick<Chunk, 'content'>) => chunk({ approved_at: NOW, ...o });
const docRow = (f: Fake, d: Doc) => { const mine = f.chunks.filter((c) => c.document_id === d.id); return { id: d.id, kind: d.kind, title: d.title, status: d.status, error: d.error, chunks: mine.length, pending_review: mine.filter((c) => !c.approved_at).length, created_at: NOW }; };
const sent = (f: Fake, method: string, re: RegExp) => f.log.filter((l) => l.method === method && re.test(l.path));
const push = (rt: Awaited<ReturnType<typeof realtime>>, d: Doc) => rt.push(T, 'document.updated', { type: 'document.updated', agent_id: AGENT, document_id: d.id, status: d.status });

async function install(page: Page, f: Fake) {
  await page.route('**/api/v1/credits', (r) => json(r, ENOUGH));
  await page.route('https://storage.example.test/**', (r) => {            // the signed address: a browser asks first, then sends the file
    const req = r.request(), cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': '*' };
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    const body = req.postDataBuffer();
    f.uploaded.push({ form: req.postDataBuffer()?.toString('latin1') ?? '' });   // the browser's file part arrives empty in this view of the request: its name and type are what can be checked
    return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' });
  });
  await page.route(/\/api\/v1\/(agents|documents|chunks|uploads)/, async (r) => {
    const req = r.request(), method = req.method(), path = new URL(req.url()).pathname.replace('/api/v1', '');
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, body });
    const err = (status: number, code: string, message: string) => json(r, { error: { code, message, request_id: 'req-1' } }, status);
    const need = <S extends z.ZodType>(s: S): z.infer<S> | null => { const x = s.safeParse(body); if (!x.success) { f.bad.push(`${method} ${path}: ${x.error.message}`); return null; } return x.data; };
    const m = (re: RegExp) => re.exec(path);

    if (method === 'POST' && path === '/uploads') {
      const b = need(UploadRequest); if (!b) return err(422, 'validation_failed', 'bad');
      if (b.files.some((x) => x.mime !== 'application/pdf')) return err(422, 'unsupported_file', 'Only PDF files can be added to the Business Brain. For anything else, paste the text.');
      return json(r, UploadTicket.parse({ uploads: b.files.map(() => ({ path: `${T1}/${randomUUID()}.pdf`, signed_url: `https://storage.example.test/object/upload/sign/knowledge/x.pdf?token=t`, expires_at: NOW })) }));
    }
    if (method === 'GET' && m(/^\/agents\/[^/]+\/documents$/)) return json(r, DocumentList.parse({ items: f.docs.map((d) => docRow(f, d)) }));
    if (method === 'POST' && m(/^\/agents\/[^/]+\/documents$/)) {
      const b = need(DocumentCreate); if (!b) return err(422, 'validation_failed', 'bad');
      const d = doc(f, b.title, 'pending'); d.kind = b.kind;
      return json(r, Created.parse({ id: d.id }));
    }
    const d = m(/^\/documents\/([^/]+)$/);
    if (method === 'DELETE' && d) { f.docs = f.docs.filter((x) => x.id !== d[1]); f.chunks = f.chunks.filter((c) => c.document_id !== d[1]); return json(r, Ok.parse({ ok: true })); }
    if (method === 'GET' && m(/^\/agents\/[^/]+\/chunks$/)) return json(r, ChunkPage.parse({ items: f.chunks, next_cursor: null }));
    const c = m(/^\/chunks\/([^/]+)$/), mine = f.chunks.find((x) => x.id === c?.[1]);
    if (method === 'DELETE' && c) { if (!mine) return err(404, 'not_found', 'Not found'); f.chunks = f.chunks.filter((x) => x !== mine); return json(r, Ok.parse({ ok: true })); }
    if (method === 'PATCH' && c) {
      const b = need(ChunkSave); if (!b || !mine) return err(mine ? 422 : 404, mine ? 'validation_failed' : 'not_found', 'bad');
      if (b.class === 'conditional' && b.triggers.length === 0) { f.bad.push(`PATCH ${path}: conditional without a trigger`); return err(422, 'validation_failed', 'A fact that is said only when asked needs at least one trigger word.'); }
      const clash = b.approve && f.chunks.find((x) => x !== mine && x.approved_at && x.topic === b.topic && numbers(x.content).length > 0 && numbers(b.content).length > 0 && numbers(x.content).join() !== numbers(b.content).join());
      if (clash) { f.bad.push(`PATCH ${path}: approved against a conflict`); return err(409, 'conflict', `An approved fact about "${b.topic}" already says: "${clash.content}". Change or un-approve one of them first.`); }
      Object.assign(mine, { class: b.class, topic: b.topic, question: b.question, content: b.content, spoken: b.content === mine.content ? b.spoken : {}, triggers: b.triggers, approved_at: b.approve ? NOW : null });
      return json(r, Ok.parse({ ok: true }));
    }
    if (method === 'POST' && m(/^\/agents\/[^/]+\/search$/)) {
      const b = need(KnowledgeSearch); if (!b) return err(422, 'validation_failed', 'bad');
      const words = b.q.toLowerCase().replace(/[^a-z ]/g, '').split(' ').filter(Boolean);
      const hit = (x: Chunk) => !!x.approved_at && (words.includes('much') ? x.class === 'conditional' && /fee/.test(x.topic) : words.includes('time') && x.topic === 'timings');
      return json(r, KnowledgeHits.parse({ items: f.chunks.filter(hit).map((x) => ({ chunk: x, score: 0.8, locked: x.class === 'conditional' })), took_ms: 12 }));
    }
    return err(404, 'not_found', `unfaked ${method} ${path}`);
  });
}

async function brain(page: Page, f: Fake) {
  await boot(page, world({ memberships: [club(T1, 'Sea View Clinic')] }));
  await install(page, f);
  const rt = await realtime(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto(`/app/agents/${AGENT}/knowledge`);
  await expect(page.getByRole('heading', { name: 'Business Brain' })).toBeVisible();
  return rt;
}
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const card = (page: Page, text: RegExp | string) => page.getByRole('article', { name: text });

// ---------- documents and their states ----------
test('upload the fee list: it waits, is read, and its facts arrive with the sentence they came from (Realtime)', async ({ page }) => {
  const f = fake();
  const rt = await brain(page, f);
  await page.getByRole('button', { name: 'Add knowledge' }).click();
  await page.getByLabel('PDF file').setInputFiles(FEES);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const sources = region(page, 'Sources');
  await expect(sources.getByText('fees.pdf')).toBeVisible();
  await expect(sources.getByText('Waiting')).toBeVisible();
  expect(f.uploaded).toHaveLength(1);
  expect(f.uploaded[0]!.form).toContain('filename="fees.pdf"');
  expect(f.uploaded[0]!.form).toContain('Content-Type: application/pdf');
  expect(sent(f, 'POST', /documents$/)[0]!.body).toMatchObject({ kind: 'pdf', title: 'fees.pdf' });

  const d = f.docs[0]!;
  await expect.poll(() => rt.connected()).toBe(true);
  d.status = 'processing'; push(rt, d);
  await expect(sources.getByText('Reading')).toBeVisible();
  read(f, d); push(rt, d);
  await expect(sources.getByText('10 facts to check')).toBeVisible();

  const first = card(page, /Dance costs Rs 3500/);
  await expect(first).toContainText('“Dance: Rs 3500 per month.”');
  await expect(first.getByRole('link', { name: 'fees.pdf' })).toBeVisible();
  await expect(first).toContainText('Only if asked');                                    // what the builder suggests
  expect(f.bad).toEqual([]);
});

test('without Realtime the state still changes: the page asks again every 5 seconds', async ({ page }) => {
  const f = fake();
  const d = doc(f, 'Prospectus', 'processing');
  await brain(page, f);
  await expect(region(page, 'Sources').getByText('Reading')).toBeVisible();
  read(f, d);                                                                             // no message arrives
  await expect(region(page, 'Sources').getByText('10 facts to check')).toBeVisible({ timeout: 9000 });
  await expect(card(page, /Dance costs/)).toBeVisible();
});

test('every state of a document is said in words; a failed one gives its reason and "Try again"', async ({ page }) => {
  const f = fake();
  doc(f, 'Fee list', 'pending');
  doc(f, 'Our website', 'processing');
  const big = doc(f, 'Prospectus');
  f.chunks.push(...Array.from({ length: 24 }, (_, i) => chunk({ document_id: big.id, topic: `item_${i}`, content: `Prospectus item number ${i}.` })));
  const one = doc(f, 'Notice');
  f.chunks.push(chunk({ document_id: one.id, content: 'The academy is shut on Sundays.' }));
  const done = doc(f, 'Questions', 'ready');
  f.chunks.push(approved({ document_id: done.id, content: 'We teach dance.' }));
  doc(f, 'Old brochure', 'failed', 'This PDF has no text that can be read. Paste the text instead.');
  await brain(page, f);
  const s = region(page, 'Sources');
  const line = (title: string) => s.getByRole('listitem').filter({ hasText: title });
  await expect(line('Fee list')).toContainText('Waiting');
  await expect(line('Our website')).toContainText('Reading');
  await expect(line('Prospectus')).toContainText('24 facts to check');
  await expect(line('Notice')).toContainText('1 fact to check');
  await expect(line('Questions')).toContainText('Ready');
  await expect(line('Old brochure')).toContainText('This PDF has no text that can be read');

  await line('Old brochure').getByRole('button', { name: 'Try again' }).click();         // the source is not kept in the browser: the failed one goes and the form opens again
  expect(sent(f, 'DELETE', /^\/documents\//)).toHaveLength(1);
  await expect(line('Old brochure')).toHaveCount(0);
  await expect(page.getByLabel('Title')).toHaveValue('Old brochure');
});

test('add a website and some text; a file that is not a PDF is turned away in the server\'s words', async ({ page }) => {
  const f = fake();
  await brain(page, f);
  await page.getByRole('button', { name: 'Add knowledge' }).click();
  await page.getByLabel('What are you adding?').selectOption({ label: 'Website' });
  await page.getByLabel('Title').fill('Our website');
  await page.getByLabel('Website address').fill('https://seaview.example.test');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(region(page, 'Sources').getByText('Our website')).toBeVisible();
  expect(sent(f, 'POST', /documents$/)[0]!.body).toEqual({ kind: 'url', title: 'Our website', url: 'https://seaview.example.test', max_pages: 10 });

  await page.getByRole('button', { name: 'Add knowledge' }).click();
  await page.getByLabel('What are you adding?').selectOption({ label: 'Pasted text' });
  await page.getByLabel('Title').fill('Opening hours');
  await page.getByLabel('Text', { exact: true }).fill('We are open from 3 PM to 9 PM every day.');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(region(page, 'Sources').getByText('Opening hours')).toBeVisible();
  expect(sent(f, 'POST', /documents$/)[1]!.body).toEqual({ kind: 'text', title: 'Opening hours', text: 'We are open from 3 PM to 9 PM every day.' });

  await page.getByRole('button', { name: 'Add knowledge' }).click();
  await page.getByLabel('What are you adding?').selectOption({ label: 'PDF file' });
  await page.getByLabel('PDF file').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('some notes') });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Only PDF files can be added to the Business Brain');
  expect(f.uploaded).toHaveLength(0);
  expect(f.bad).toEqual([]);
});

// ---------- facts ----------
test('a fact shows its sentence, the document it came from, the languages that are ready and when it was approved', async ({ page }) => {
  const f = fake();
  const d = doc(f, 'Fee list', 'ready');
  f.chunks.push(approved({ document_id: d.id, topic: 'timings', content: 'Classes run every day from 3 PM to 9 PM.', source_quote: 'Classes run daily from 3 PM to 9 PM.', spoken: { 'en-IN': 'We run classes every day.', 'te-IN': 'మేము ప్రతిరోజూ తరగతులు నడుపుతాము.' } }));
  f.chunks.push(approved({ document_id: d.id, class: 'forbidden', topic: 'refund', content: 'Fees are not refunded after the first week.' }));
  await brain(page, f);
  const can = card(page, /Classes run every day/);
  await expect(region(page, 'Can say').getByRole('article')).toHaveCount(1);
  await expect(can).toContainText('“Classes run daily from 3 PM to 9 PM.”');
  await expect(can.getByRole('link', { name: 'Fee list' })).toBeVisible();
  await expect(can).toContainText('Ready in: English, Telugu');
  await expect(can).toContainText('Approved');
  await expect(region(page, 'Never').getByRole('article', { name: /not refunded/ })).toContainText('Wording is being prepared');
  await expect(region(page, 'Only if asked').getByText('Nothing here yet.')).toBeVisible();
});

test('ten facts are sorted with the keyboard in under 20 seconds; fees land in "Only if asked"; a fact with no trigger gets its topic', async ({ page }) => {
  const f = fake();
  read(f, doc(f, 'Fee list', 'processing'));
  await brain(page, f);
  const tray = region(page, 'To check');
  await expect(tray.getByRole('article')).toHaveCount(10);

  const started = Date.now();
  await card(page, /Classes run every day/).focus();
  for (const key of ['1', '2', '2', '1', '1', '3', '2', '1', '2', 'x']) await page.keyboard.press(key);      // focus moves to the next fact by itself
  await expect(tray.getByText('Nothing left to check.')).toBeVisible();
  expect(Date.now() - started).toBeLessThan(20_000);

  await expect(region(page, 'Can say').getByRole('article')).toHaveCount(4);
  await expect(region(page, 'Only if asked').getByRole('article')).toHaveCount(4);
  await expect(region(page, 'Only if asked').getByRole('article', { name: /Dance costs Rs 3500/ })).toBeVisible();
  await expect(region(page, 'Only if asked').getByRole('article', { name: /Gymnastics costs Rs 2700/ })).toBeVisible();
  await expect(region(page, 'Never').getByRole('article', { name: /not refunded/ })).toBeVisible();
  await expect(page.getByText('Ask for Mr Rao.')).toHaveCount(0);

  await expect.poll(() => sent(f, 'PATCH', /^\/chunks\//).length).toBe(9);
  expect(sent(f, 'DELETE', /^\/chunks\//)).toHaveLength(1);
  const discount = sent(f, 'PATCH', /^\/chunks\//).map((l) => l.body as { topic: string; class: string; approve: boolean; triggers: string[] }).find((b) => b.topic === 'discount')!;
  expect(discount).toMatchObject({ class: 'conditional', approve: true, triggers: ['discount'] });
  expect(f.chunks.filter((c) => c.approved_at)).toHaveLength(9);
  expect(f.bad).toEqual([]);
});

test('two facts that disagree are shown side by side and neither is used until one is chosen', async ({ page }) => {
  const f = fake();
  const a = doc(f, 'Fee list'), b = doc(f, 'Notice board');
  f.chunks.push(chunk({ document_id: a.id, class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 3500.' }));
  f.chunks.push(chunk({ document_id: b.id, class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 4000.' }));
  f.chunks.push(chunk({ document_id: a.id, topic: 'timings', content: 'Classes start at 3 PM.' }));
  await brain(page, f);
  const clash = region(page, 'Facts that disagree');
  await expect(clash).toContainText('These facts disagree about fees');
  await expect(clash.getByRole('article')).toHaveCount(2);
  await expect(clash.getByRole('link', { name: 'Fee list' })).toBeVisible();
  await expect(clash.getByRole('link', { name: 'Notice board' })).toBeVisible();
  await expect(region(page, 'To check').getByRole('article')).toHaveCount(1);          // only the timing is left to sort
  expect(f.chunks.filter((c) => c.approved_at)).toHaveLength(0);

  await clash.getByRole('article', { name: /Rs 4000/ }).getByRole('button', { name: 'Use this one' }).click();
  await expect(clash).toHaveCount(0);
  await expect(region(page, 'Only if asked').getByRole('article', { name: /Rs 4000/ })).toBeVisible();
  await expect(page.getByText('The monthly fee is Rs 3500.')).toHaveCount(0);
  expect(f.chunks.filter((c) => c.approved_at).map((c) => c.content)).toEqual(['The monthly fee is Rs 4000.']);
  expect(sent(f, 'DELETE', /^\/chunks\//)).toHaveLength(1);
  expect(f.bad).toEqual([]);
});

test('a fact that clashes with an approved one is held back by the screen: no key can send it', async ({ page }) => {
  const f = fake();
  f.chunks.push(approved({ class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 3500.' }));
  const d = doc(f, 'Notice board');
  f.chunks.push(chunk({ document_id: d.id, class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 4000.' }));
  await brain(page, f);
  const clash = region(page, 'Facts that disagree');
  await expect(clash.getByRole('article')).toHaveCount(2);
  await expect(region(page, 'To check').getByText('Nothing left to check.')).toBeVisible();
  await page.keyboard.press('2');
  expect(sent(f, 'PATCH', /^\/chunks\//)).toHaveLength(0);                                // the server would refuse it with a 409; the screen never asks
});

test('"Ask a question" shows which fact would answer and whether it is locked', async ({ page }) => {
  const f = fake();
  f.chunks.push(approved({ class: 'conditional', topic: 'fees_dance', triggers: ['fees'], content: 'Dance costs Rs 3500 a month.' }));
  f.chunks.push(approved({ topic: 'timings', content: 'Classes run every day from 3 PM to 9 PM.' }));
  await brain(page, f);
  const ask = region(page, 'Test what the agent knows');
  await ask.getByLabel('Ask a question').fill('how much?');
  await ask.getByRole('button', { name: 'Ask' }).click();
  const hits = ask.getByRole('list', { name: 'Answers' });
  await expect(hits.getByRole('listitem')).toHaveCount(1);
  await expect(hits).toContainText('Dance costs Rs 3500 a month.');
  await expect(hits).toContainText('Locked: the agent says this only when the caller asks about it.');
  expect(sent(f, 'POST', /search$/)[0]!.body).toEqual({ q: 'how much?', language: 'en-IN' });

  await ask.getByLabel('Ask a question').fill('what time are classes?');
  await ask.getByRole('button', { name: 'Ask' }).click();
  await expect(hits).toContainText('Classes run every day from 3 PM to 9 PM.');
  await expect(hits).toContainText('The agent can say this.');

  await ask.getByLabel('Ask a question').fill('what is the weather');
  await ask.getByRole('button', { name: 'Ask' }).click();
  await expect(ask).toContainText('No fact answers this. The agent would say it does not know.');
  expect(f.bad).toEqual([]);
});

test('E edits a fact in the tray, "Save and approve" makes it live; a live fact can be edited or removed', async ({ page }) => {
  const f = fake();
  const d = doc(f, 'Fee list');
  read(f, d, PROPOSED.slice(0, 1));
  const s = doc(f, 'Opening hours', 'ready');
  f.chunks.push(approved({ document_id: s.id, topic: 'trial', content: 'The first class is free.' }));
  await brain(page, f);
  await card(page, /Classes run every day/).focus();
  await page.keyboard.press('e');
  const dialog = page.getByRole('dialog', { name: 'Edit fact' });
  await dialog.getByLabel('Fact').fill('Classes run every day from 3 PM to 8 PM.');
  await dialog.getByRole('button', { name: 'Save and approve' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(region(page, 'Can say').getByRole('article', { name: /3 PM to 8 PM/ })).toBeVisible();
  expect(sent(f, 'PATCH', /^\/chunks\//)[0]!.body).toMatchObject({ content: 'Classes run every day from 3 PM to 8 PM.', approve: true, class: 'verified' });

  await card(page, /first class is free/).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog', { name: 'Remove this fact?' }).getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('The first class is free.')).toHaveCount(0);
  expect(sent(f, 'DELETE', /^\/chunks\//)).toHaveLength(1);

  await region(page, 'Sources').getByRole('listitem').filter({ hasText: 'Opening hours' }).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog', { name: 'Remove this source?' }).getByRole('button', { name: 'Remove' }).click();
  await expect(region(page, 'Sources').getByText('Opening hours')).toHaveCount(0);
  expect(sent(f, 'DELETE', /^\/documents\//)).toHaveLength(1);
  expect(f.bad).toEqual([]);
});

test('the screen fits a 360 px phone without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const f = fake();
  read(f, doc(f, 'Fee list'));
  f.chunks.push(approved({ class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 3500, paid in advance by UPI or at the front desk.', source_quote: 'The monthly fee is Rs 3500, paid in advance.' }));
  f.chunks.push(chunk({ class: 'conditional', topic: 'fees', triggers: ['fees'], content: 'The monthly fee is Rs 4000.' }));
  await brain(page, f);
  await expect(region(page, 'Facts that disagree')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
