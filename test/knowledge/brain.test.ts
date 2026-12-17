import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import { ApiError } from '../../src/contracts/common.ts';
import { KnowledgeHits } from '../../src/contracts/api.ts';
import type { Db } from '../../src/db/client.ts';
import { loadBrain, makeBrain, type Fact } from '../../src/knowledge/brain.ts';
import { unlock } from '../../src/knowledge/unlock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();
const { spec: SPEC } = fillTemplate(getTemplate('education')!, { name: 'Sunrise Dance Academy', languages: ['en-IN', 'te-IN'] });

type Tenant = Awaited<ReturnType<typeof seedTenant>>;
/** A client with an agent whose live version has a real spec, as a publish would leave it. */
async function tenant(spec: object = SPEC): Promise<Tenant & { versionId: string }> {
  const t = await seedTenant(shared, { leads: 0 });
  const [v] = await shared.query<{ id: string }>(`insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash) values($1,$2,2,'published',$3::jsonb,'h2') returning id`, [t.tenantId, t.agentId, JSON.stringify(spec)]);
  await shared.query('update agents set live_version_id = $1 where id = $2', [v!.id, t.agentId]);
  return { ...t, versionId: v!.id };
}
const unit = (dims: number, hot: number) => { const v = new Float32Array(dims); v[hot] = 1; return `[${Array.from(v).join(',')}]`; };
type In = { topic: string; class?: string; question?: string; content: string; triggers?: string[]; variants?: string[]; approved?: boolean; hot?: number; spoken?: object };
async function facts(t: Tenant, list: In[]) {
  const ids: string[] = [];
  for (const [i, f] of list.entries()) {
    const [r] = await shared.query<{ id: string }>(
      `insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, triggers, variants, spoken, approved_at, embedding, created_at)
       values($1,$2,$3,$4,$5,$6,$7::text[],$8::text[],$9::jsonb,${f.approved === false ? 'null' : 'now()'},$10::vector, '2026-01-01T00:00:00Z'::timestamptz + $11 * interval '1 minute') returning id`,
      [t.tenantId, t.agentId, f.class ?? 'verified', f.topic, f.question ?? '', f.content, f.triggers ?? [], f.variants ?? [], JSON.stringify(f.spoken ?? {}), f.hot === undefined ? null : unit(1024, f.hot), i]);
    ids.push(r!.id);
  }
  return ids;
}

const FEES: In = { topic: 'fees', class: 'conditional', question: 'What are the fees?', content: 'Dance costs ₹3,500 per month', triggers: ['fees', 'fee', 'ఫీజు', 'फीस'],
  variants: ['fees enta', 'fees entha', 'ఫీజు ఎంత', 'फीस कितनी है', 'how much is the fee'] };
const TIMINGS: In = { topic: 'timings', question: 'When are the classes?', content: 'Classes run daily from 3 PM to 9 PM', variants: ['class timings enti', 'classes ela timings', 'क्लास कब होती है'] };
const ADDRESS: In = { topic: 'address', question: 'Where is the academy?', content: 'We are at 12 Park Road, near the metro station', variants: ['address enti', 'academy ekkada undi'] };
const DISCOUNT: In = { topic: 'discount', class: 'forbidden', content: 'Never offer a discount', triggers: ['discount'] };

// ---------- loading ----------
test('only approved facts are loaded, in a fixed order, with their wording, variants and embedding', async () => {
  const t = await tenant();
  await facts(t, [{ ...TIMINGS, hot: 3, spoken: { 'en-IN': 'Every day, three to nine.' } }, { ...ADDRESS, approved: false }, FEES, DISCOUNT]);
  const brain = await loadBrain(shared, t.tenantId, t.versionId);
  assert.deepEqual(brain.facts.map((f) => f.topic), ['timings', 'fees', 'discount'], 'the unapproved address is not here; the order is the order of creation');
  assert.deepEqual([brain.tenantId, brain.agentId, brain.versionId], [t.tenantId, t.agentId, t.versionId]);
  assert.equal(brain.spec.business.name, 'Sunrise Dance Academy');
  const f1 = brain.facts[0]!;
  assert.deepEqual([f1.class, f1.question, f1.spoken, f1.variants.length], ['verified', 'When are the classes?', { 'en-IN': 'Every day, three to nine.' }, 3]);
  assert.ok(f1.embedding instanceof Float32Array && f1.embedding.length === 1024 && f1.embedding[3] === 1);
  assert.equal(brain.facts[1]!.embedding, null);
  assert.equal(brain.revision, (await shared.query<{ r: number }>('select knowledge_revision as r from agents where id = $1', [t.agentId]))[0]!.r);
});

test('a small Business Brain is tier A, a large one tier B (6,000 tokens of verified facts)', async () => {
  const small = await tenant();
  await facts(small, [TIMINGS, ADDRESS]);
  assert.equal((await loadBrain(shared, small.tenantId, small.versionId)).tier, 'A');
  const big = await tenant();
  await facts(big, [{ topic: 'long', content: 'word '.repeat(5000) }]); // about 6,250 tokens
  assert.equal((await loadBrain(shared, big.tenantId, big.versionId)).tier, 'B');
  const locked = await tenant();
  await facts(locked, [{ topic: 'long', class: 'conditional', triggers: ['long'], content: 'word '.repeat(5000) }, TIMINGS]);
  assert.equal((await loadBrain(shared, locked.tenantId, locked.versionId)).tier, 'A', 'only verified facts are in the prompt, so only they count');
});

test('a changed fact is seen by the next load, and an unchanged one comes from the cache without a database read of facts', async () => {
  const t = await tenant();
  const [id] = await facts(t, [TIMINGS]);
  const counted = { reads: 0 };
  const db: Db = { query: (text, p) => { if (/from knowledge_chunks/.test(text)) counted.reads++; return shared.query(text, p); }, tx: (fn) => shared.tx(fn) };
  const first = await loadBrain(db, t.tenantId, t.versionId);
  assert.equal(await loadBrain(db, t.tenantId, t.versionId), first);
  assert.equal(counted.reads, 1);

  await shared.query(`update knowledge_chunks set content = 'Classes run daily from 4 PM to 9 PM' where id = $1`, [id]);
  const next = await loadBrain(db, t.tenantId, t.versionId);
  assert.notEqual(next, first);
  assert.equal(next.facts[0]!.content, 'Classes run daily from 4 PM to 9 PM');
  assert.ok(next.revision > first.revision);
  assert.equal(counted.reads, 2);
});

test('a brain is never returned for another client, even with a correct version id, even when it is cached', async () => {
  const mine = await tenant();
  const other = await tenant();
  await facts(mine, [TIMINGS]);
  await loadBrain(shared, mine.tenantId, mine.versionId);
  await assert.rejects(loadBrain(shared, other.tenantId, mine.versionId), (e) => e instanceof AppError && e.code === 'not_found');
  await assert.rejects(loadBrain(shared, mine.tenantId, randomUUID()), (e) => e instanceof AppError && e.code === 'not_found');
});

test('loads of one brain at the same moment make one database read', async () => {
  const t = await tenant();
  await facts(t, [TIMINGS, FEES]);
  const reads: string[] = [];
  const db: Db = { query: (text, p) => { reads.push(text); return shared.query(text, p); }, tx: (fn) => shared.tx(fn) };
  const all = await Promise.all(Array.from({ length: 10 }, () => loadBrain(db, t.tenantId, t.versionId)));
  assert.ok(all.every((b) => b === all[0]));
  assert.equal(reads.filter((r) => /from knowledge_chunks/.test(r)).length, 1);
  const alone: string[] = [];
  const t2 = await tenant();
  await loadBrain({ query: (text, p) => { alone.push(text); return shared.query(text, p); }, tx: (fn) => shared.tx(fn) }, t2.tenantId, t2.versionId);
  assert.equal(reads.length, alone.length, 'ten loads read exactly what one load reads');
});

test('the cache keeps 200 brains: the 201st pushes out the one used longest ago', async () => {
  const t = await tenant();
  await facts(t, [TIMINGS]);
  const rows = await shared.query<{ id: string }>(
    `insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash) select $1, $2, 10 + g, 'draft', $3::jsonb, 'h' || g from generate_series(1, 200) g returning id`,
    [t.tenantId, t.agentId, JSON.stringify(SPEC)]);
  const first = await loadBrain(shared, t.tenantId, t.versionId);
  const second = await loadBrain(shared, t.tenantId, rows[0]!.id);
  for (const r of rows.slice(1, 199)) await loadBrain(shared, t.tenantId, r.id); // 200 brains in all
  assert.equal(await loadBrain(shared, t.tenantId, t.versionId), first, 'all 200 are still there, and this use makes the first the newest');
  await loadBrain(shared, t.tenantId, rows[199]!.id); // the 201st
  assert.equal(await loadBrain(shared, t.tenantId, t.versionId), first, 'the newest stays');
  assert.notEqual(await loadBrain(shared, t.tenantId, rows[0]!.id), second, 'the one used longest ago was pushed out and is read again');
});

// ---------- custom actions ----------
test('custom actions named in the spec are loaded when the plan has them, and left out when it has not', async () => {
  const spec = { ...SPEC, actions: ['order_status', 'cancel_order', 'missing_one'] };
  const t = await tenant(spec);
  await shared.query(`insert into custom_actions(tenant_id, key, description, url, params, reply_map, changes_data, enabled) values
    ($1,'order_status','Look up an order by its number','https://shop.example.test/o', $2::jsonb, '{"status":"data.status"}', false, true),
    ($1,'cancel_order','Cancel an order the customer asked to cancel','https://shop.example.test/c', '[]', '{"ok":"ok"}', true, true),
    ($1,'other_action','Not named by this agent','https://shop.example.test/x', '[]', '{"a":"a"}', false, true)`,
  [t.tenantId, JSON.stringify([{ key: 'order_no', label: 'Order number', from: 'customer', required: true }])]);
  await shared.query(`update tenant_limits set features = features || '{custom_actions}' where tenant_id = $1`, [t.tenantId]);
  const brain = await loadBrain(shared, t.tenantId, t.versionId);
  assert.deepEqual(brain.actions.map((a) => [a.key, a.changesData, a.params.length]), [['order_status', false, 1], ['cancel_order', true, 0]]);
  assert.equal(brain.actions[0]!.params[0]!.key, 'order_no');
  assert.match(brain.actions[0]!.description, /order/);

  await shared.query(`update custom_actions set enabled = false where tenant_id = $1 and key = 'cancel_order'`, [t.tenantId]);
  await shared.query(`update agents set knowledge_revision = knowledge_revision + 1 where id = $1`, [t.agentId]); // an action change is a brain change
  assert.deepEqual((await loadBrain(shared, t.tenantId, t.versionId)).actions.map((a) => a.key), ['order_status'], 'a disabled action is left out');

  await shared.query(`update tenant_limits set features = array_remove(features, 'custom_actions') where tenant_id = $1`, [t.tenantId]);
  await shared.query(`update agents set knowledge_revision = knowledge_revision + 1 where id = $1`, [t.agentId]);
  assert.deepEqual((await loadBrain(shared, t.tenantId, t.versionId)).actions, []);
});

// ---------- unlocking ----------
const conditional = async () => {
  const t = await tenant();
  await facts(t, [TIMINGS, FEES, DISCOUNT, { topic: 'refunds', class: 'conditional', content: 'Refunds within 7 days', triggers: ['refund', 'money back'], variants: ['refund kavali'] }]);
  return loadBrain(shared, t.tenantId, t.versionId);
};
const unlocked = (b: Awaited<ReturnType<typeof conditional>>, text: string, already: string[] = []) => unlock(b, text, new Set(already)).map((f) => f.topic);

test('"fees enta", "ఫీజు ఎంత", "फीस कितनी है" and the STT spelling "fis entha" unlock the fee fact; "coffee" does not', async () => {
  const b = await conditional();
  for (const said of ['fees enta', 'ఫీజు ఎంత', 'फीस कितनी है', 'fis entha', 'Hello, what are the FEES?', 'ఫీజులు ఎంత అండి']) assert.deepEqual(unlocked(b, said), ['fees'], said);
  for (const said of ['coffee', 'I feel fine', 'a free trial', 'what time do you open']) assert.deepEqual(unlocked(b, said), [], said);
});

test('unlocking returns only facts that are still locked, and only conditional ones', async () => {
  const b = await conditional();
  const fees = b.facts.find((f) => f.topic === 'fees')!;
  assert.deepEqual(unlocked(b, 'fees enta', [fees.id]), [], 'already unlocked in this call');
  assert.deepEqual(unlocked(b, 'fees and also refund please').sort(), ['fees', 'refunds']);
  assert.deepEqual(unlocked(b, 'class timings enti, and a discount'), [], 'a verified fact is always there, a forbidden one is a rule: neither is "unlocked"');
});

// ---------- search ----------
const search = async () => {
  const t = await tenant();
  await facts(t, [TIMINGS, FEES, ADDRESS, DISCOUNT, { topic: 'parking', content: 'Free parking is behind the building', question: 'Is there parking?', variants: ['parking undha', 'vehicle ekkada petali'] }]);
  return loadBrain(shared, t.tenantId, t.versionId);
};
const top = (b: Awaited<ReturnType<typeof search>>, q: string, vector?: Float32Array) => b.search(q, vector ? { vector } : undefined).map((h) => h.fact.topic);

test('search finds facts by words in the question, the variants and the content, with no vector', async () => {
  const b = await search();
  assert.equal(top(b, 'when are the classes')[0], 'timings');
  assert.equal(top(b, 'where is the academy')[0], 'address');
  assert.equal(top(b, 'metro station')[0], 'address', 'a word that is only in the content');
  assert.equal(top(b, 'parking undha')[0], 'parking', 'a variant');
  assert.equal(top(b, 'క్లాస్ ఏ టైమ్')[0] ?? 'none', 'none', 'nothing to say is nothing');
});

test('search forgives the way a speech engine spells: "fis entha" and "clases timngs"', async () => {
  const b = await search();
  assert.equal(top(b, 'fis entha')[0], 'fees');
  assert.equal(top(b, 'clases timngs')[0], 'timings');
});

test('search returns the best 4 by default, the best k when asked, and every hit has a score', async () => {
  const b = await search();
  const all = b.search('the academy classes fees parking address discount', { k: 10 });
  assert.ok(all.length > 4);
  assert.equal(b.search('the academy classes fees parking address discount').length, 4);
  assert.equal(b.search('the academy classes fees parking address discount', { k: 2 }).length, 2);
  assert.ok(all.every((h, i) => h.score > 0 && (i === 0 || all[i - 1]!.score >= h.score)));
  assert.deepEqual(b.search('   '), []);
});

test('a query vector joins the words: a fact with no words in common is found by its embedding', async () => {
  const t = await tenant();
  await facts(t, [{ ...TIMINGS, hot: 1 }, { ...ADDRESS, hot: 2 }, { ...FEES, hot: 3 }]);
  const b = await loadBrain(shared, t.tenantId, t.versionId);
  const near = new Float32Array(1024); near[2] = 1;
  assert.equal(b.search('zzzz qqqq')[0], undefined, 'no words, no vector: nothing');
  assert.equal(b.search('zzzz qqqq', { vector: near })[0]!.fact.topic, 'address');
  assert.deepEqual(b.search('zzzz', { vector: new Float32Array(3) }), [], 'a vector of the wrong size is ignored');
});

test('makeBrain keeps the order it is given: facts[0] is "f1"', () => {
  const f = (id: string): Fact => ({ id, class: 'verified', topic: id, question: '', content: id, spoken: {}, triggers: [], variants: [], embedding: null });
  const b = makeBrain({ versionId: 'v', revision: 7, tenantId: 't', agentId: 'a', spec: SPEC, actions: [] }, [f('x'), f('a'), f('m')]);
  assert.deepEqual(b.facts.map((x) => x.id), ['x', 'a', 'm']);
  assert.equal(b.revision, 7);
});

// ---------- the search route ----------
const d = fakeDeps({ db: shared });
const server = buildServer(d, { checkReplies: true });
const ask = (t: { tenantId: string }, user: string, agent: string, body: unknown) =>
  server.inject({ method: 'POST', url: `/api/v1/agents/${agent}/search`, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, payload: body as object });

test('POST /agents/:id/search embeds the question as query_embed, finds facts, and marks the locked ones', async () => {
  const t = await tenant();
  await facts(t, [{ ...TIMINGS, hot: 1 }, { ...FEES, hot: 2 }]);
  const seen: Array<{ texts: string[]; cost: unknown }> = [];
  const llm = { ...d.llm, embed: async (texts: string[], cost: unknown) => { seen.push({ texts, cost }); return texts.map(() => { const v = new Float32Array(1024); v[2] = 1; return v; }); } };
  const s = buildServer({ ...d, llm } as typeof d, { checkReplies: true });
  const r = await s.inject({ method: 'POST', url: `/api/v1/agents/${t.agentId}/search`, headers: { authorization: `Bearer ${d.fake.signIn(t.supervisorId)}`, 'x-tenant-id': t.tenantId }, payload: { q: 'ఫీజు ఎంత', language: 'te-IN' } });
  assert.equal(r.statusCode, 200, r.body);
  const out = KnowledgeHits.parse(r.json());
  assert.equal(out.items[0]!.chunk.topic, 'fees');
  assert.equal(out.items[0]!.locked, true);
  assert.equal(out.items.find((h) => h.chunk.topic === 'timings')?.locked ?? false, false);
  assert.deepEqual(seen[0]!.texts, ['ఫీజు ఎంత']);
  assert.deepEqual(seen[0]!.cost, { purpose: 'query_embed', tenantId: t.tenantId, agentId: t.agentId });
  assert.ok(out.took_ms >= 0);
  assert.equal(out.items[0]!.chunk.approved_at !== null, true);
});

test('the search still answers when the embedding fails, and never shows another client\'s agent', async () => {
  const t = await tenant();
  const other = await tenant();
  await facts(t, [TIMINGS]);
  const llm = { ...d.llm, embed: async () => { throw new AppError('provider_error', 'embeddings are down'); } };
  const s = buildServer({ ...d, llm } as typeof d, { checkReplies: true });
  const r = await s.inject({ method: 'POST', url: `/api/v1/agents/${t.agentId}/search`, headers: { authorization: `Bearer ${d.fake.signIn(t.adminId)}`, 'x-tenant-id': t.tenantId }, payload: { q: 'when are the classes', language: 'en-IN' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(KnowledgeHits.parse(r.json()).items[0]!.chunk.topic, 'timings');
  const theirs = await ask(t, t.adminId, other.agentId, { q: 'x', language: 'en-IN' });
  assert.equal(ApiError.parse(theirs.json()).error.code, 'not_found');
  assert.equal((await ask(t, t.adminId, t.agentId, { q: '', language: 'en-IN' })).statusCode, 422);
});
