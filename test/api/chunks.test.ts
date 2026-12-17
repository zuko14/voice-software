import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError, Created, Ok } from '../../src/contracts/common.ts';
import { ChunkPage } from '../../src/contracts/api.ts';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();
const d = fakeDeps({ db: shared });
const server = buildServer(d, { checkReplies: true });

type Tenant = Awaited<ReturnType<typeof seedTenant>> & { viewerId: string };
async function tenant(): Promise<Tenant> {
  const t = await seedTenant(shared, { leads: 0 });
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`viewer-${randomUUID().slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, u!.id]);
  return { ...t, viewerId: u!.id };
}
const call = (t: { tenantId: string }, user: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) =>
  server.inject({ method, url, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, ...(body !== undefined ? { payload: body as object } : {}) });
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const save = (over: object = {}) => ({ class: 'verified', topic: 'timings', question: 'When are classes?', content: 'Classes run daily from 3 PM to 9 PM', spoken: {}, triggers: [], approve: false, ...over });
const create = (t: Tenant, body: object, as = t.adminId, agent = t.agentId) => call(t, as, 'POST', `/api/v1/agents/${agent}/chunks`, body);
const make = async (t: Tenant, body: object = save()) => Created.parse((await create(t, body)).json()).id;
const patch = (t: Tenant, id: string, body: object, as = t.adminId) => call(t, as, 'PATCH', `/api/v1/chunks/${id}`, body);
const row = async (id: string) => (await shared.query<{ content: string; approved_at: Date | null; approved_by: string | null; spoken: Record<string, string>; document_id: string | null; source_quote: string; triggers: string[]; embedding: unknown }>(
  'select content, approved_at, approved_by, spoken, document_id, source_quote, triggers, embedding from knowledge_chunks where id = $1', [id]))[0];
const enrichJobs = async (t: Tenant) => (await shared.query<{ payload: { chunk_ids: string[] } }>(`select payload from job_queue where kind = 'knowledge.enrich' and tenant_id = $1 order by id`, [t.tenantId])).flatMap((j) => j.payload.chunk_ids);
const revision = async (t: Tenant) => (await shared.query<{ knowledge_revision: number }>('select knowledge_revision from agents where id = $1', [t.agentId]))[0]!.knowledge_revision;

test('a fact written by hand is saved without a document or quote, unapproved unless asked, and everyone may read the list', async () => {
  const t = await tenant();
  const r = await create(t, save({ spoken: { 'en-IN': 'We teach every day from 3 PM.' } }));
  assert.equal(r.statusCode, 200, r.body);
  const id = Created.parse(r.json()).id;
  const c = await row(id);
  assert.deepEqual([c!.approved_at, c!.approved_by, c!.document_id, c!.source_quote, c!.spoken], [null, null, null, '', { 'en-IN': 'We teach every day from 3 PM.' }]);
  assert.deepEqual(await enrichJobs(t), [], 'nothing to enrich until it is approved');

  const list = await call(t, t.viewerId, 'GET', `/api/v1/agents/${t.agentId}/chunks`);
  assert.equal(list.statusCode, 200, list.body);
  const page = ChunkPage.parse(list.json());
  assert.deepEqual([page.items.length, page.items[0]!.id, page.items[0]!.approved_at, page.items[0]!.topic], [1, id, null, 'timings']);
});

test('approving at creation records who and when, and queues the spoken wording, variants and embedding', async () => {
  const t = await tenant();
  const id = await make(t, save({ approve: true }));
  const c = await row(id);
  assert.equal(c!.approved_by, t.adminId);
  assert.ok(c!.approved_at);
  assert.deepEqual(await enrichJobs(t), [id]);
});

test('the list is paged and ordered, and a client sees only its own agent', async () => {
  const t = await tenant();
  const other = await tenant();
  for (const [i, topic] of ['a_one', 'b_two', 'c_three'].entries()) { // creation times can tie; the order of a page must not depend on luck
    const id = await make(t, save({ topic, content: `Fact ${topic}` }));
    await shared.query(`update knowledge_chunks set created_at = '2026-01-01T00:00:00Z'::timestamptz + $2 * interval '1 minute' where id = $1`, [id, i]);
  }
  await make(other, save({ topic: 'theirs' }));
  const first = ChunkPage.parse((await call(t, t.viewerId, 'GET', `/api/v1/agents/${t.agentId}/chunks?limit=2`)).json());
  assert.deepEqual(first.items.map((c) => c.topic), ['a_one', 'b_two']);
  assert.ok(first.next_cursor);
  const second = ChunkPage.parse((await call(t, t.viewerId, 'GET', `/api/v1/agents/${t.agentId}/chunks?limit=2&cursor=${first.next_cursor}`)).json());
  assert.deepEqual([second.items.map((c) => c.topic), second.next_cursor], [['c_three'], null]);
  assert.equal(await code(call(t, t.viewerId, 'GET', `/api/v1/agents/${other.agentId}/chunks`)), 'not_found');
});

test('only admins write facts, only into an agent of their own client, and a conditional fact needs a trigger', async () => {
  const t = await tenant();
  const other = await tenant();
  assert.equal(await code(create(t, save(), t.supervisorId)), 'forbidden');
  assert.equal(await code(create(t, save(), t.viewerId)), 'forbidden');
  assert.equal(await code(create(t, save(), t.adminId, other.agentId)), 'not_found');
  assert.equal(await code(create(t, save({ class: 'conditional', triggers: [] }))), 'validation_failed');
  assert.equal(await code(create(t, save({ class: 'conditional', triggers: ['fees', 'fee'] }))), 200);
  assert.equal(await code(create(t, save({ topic: 'Not A Key' }))), 'validation_failed');
});

test('editing an approved fact un-approves it unless the edit says approve: true', async () => {
  const t = await tenant();
  const id = await make(t, save({ approve: true }));
  assert.equal(await code(patch(t, id, save({ content: 'Classes run daily from 4 PM to 9 PM', approve: false }))), 200);
  assert.equal((await row(id))!.approved_at, null);
  assert.equal((await row(id))!.approved_by, null);

  const kept = await make(t, save({ topic: 'address', content: 'We are at 12 Park Road', approve: true }));
  assert.equal(await code(patch(t, kept, save({ topic: 'address', content: 'We are at 14 Park Road', approve: true }))), 200);
  assert.ok((await row(kept))!.approved_at);
  assert.equal((await row(kept))!.content, 'We are at 14 Park Road');
  assert.ok((await enrichJobs(t)).filter((x) => x === kept).length >= 2, 'approving again asks for fresh wording');
});

test('a changed fact does not keep the old spoken wording or embedding; a changed wording written with it is kept', async () => {
  const t = await tenant();
  const id = await make(t, save({ spoken: { 'en-IN': 'From 3 PM to 9 PM.' }, approve: true }));
  await shared.query(`update knowledge_chunks set embedding = ('[' || array_to_string(array_fill(0.1::float, array[1024]), ',') || ']')::vector where id = $1`, [id]);
  assert.equal(await code(patch(t, id, save({ content: 'Classes run daily from 4 PM to 9 PM', spoken: { 'en-IN': 'From 3 PM to 9 PM.' }, approve: true }))), 200);
  const stale = await row(id);
  assert.deepEqual([stale!.spoken, stale!.embedding], [{}, null], 'the price or time changed, so the old wording must not be spoken');

  assert.equal(await code(patch(t, id, save({ content: 'Classes run daily from 5 PM to 9 PM', spoken: { 'en-IN': 'From 5 PM to 9 PM.' }, approve: true }))), 200);
  assert.deepEqual((await row(id))!.spoken, { 'en-IN': 'From 5 PM to 9 PM.' });
});

test('every change to a fact bumps the agent\'s knowledge revision, so a live call reloads its brain', async () => {
  const t = await tenant();
  const before = await revision(t);
  const id = await make(t);
  const afterCreate = await revision(t);
  await patch(t, id, save({ content: 'x 1' }));
  const afterPatch = await revision(t);
  await call(t, t.adminId, 'DELETE', `/api/v1/chunks/${id}`);
  assert.ok(before < afterCreate && afterCreate < afterPatch && afterPatch < await revision(t));
});

test('two facts on one topic with different numbers cannot both be approved; the refusal names the other', async () => {
  const t = await tenant();
  const a = await make(t, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹3,500 per month', approve: true }));
  const b = await make(t, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹4,000 per month' }));
  const r = await patch(t, b, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹4,000 per month', approve: true }));
  assert.equal(r.statusCode, 409);
  assert.match(r.body, /3,500/);
  assert.equal((await row(b))!.approved_at, null);
  assert.equal(await code(create(t, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹5,000 per month', approve: true }))), 'conflict');

  assert.equal(await code(patch(t, a, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹3,500 per month', approve: false }))), 200, 'when the first is withdrawn');
  assert.equal(await code(patch(t, b, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'Dance costs ₹4,000 per month', approve: true }))), 200, 'the other may be approved');
  assert.equal(await code(create(t, save({ topic: 'fees', class: 'conditional', triggers: ['fees'], content: 'A month of dance costs ₹4,000', approve: true }))), 200, 'same number, no conflict');
  assert.equal(await code(create(t, save({ topic: 'timings', content: 'Classes run daily from 3 PM to 9 PM', approve: true }))), 200, 'another topic');
});

test('a fact is changed or removed by an admin of its own client only', async () => {
  const t = await tenant();
  const other = await tenant();
  const id = await make(t);
  assert.equal(await code(patch(t, id, save(), t.supervisorId)), 'forbidden');
  assert.equal(await code(call(t, t.viewerId, 'DELETE', `/api/v1/chunks/${id}`)), 'forbidden');
  assert.equal(await code(patch(other, id, save())), 'not_found');
  assert.equal(await code(call(other, other.adminId, 'DELETE', `/api/v1/chunks/${id}`)), 'not_found');
  assert.equal(await code(patch(t, randomUUID(), save())), 'not_found');
  assert.ok(await row(id));

  const r = await call(t, t.adminId, 'DELETE', `/api/v1/chunks/${id}`);
  assert.equal(Ok.parse(r.json()).ok, true);
  assert.equal(await row(id), undefined);
});
