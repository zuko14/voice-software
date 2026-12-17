import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentDetail, DraftHelpReply } from '../../src/contracts/api.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();
const d = fakeDeps({ db: shared });
const server = buildServer(d, { checkReplies: true });
const TE = 'నమస్కారం';
const BRIEF = 'Our classes run daily from 3 PM to 9 PM. Dance: ₹3,500 per month. Do not offer any unapproved discounts.';

type Tenant = Awaited<ReturnType<typeof seedTenant>> & { viewerId: string };
async function tenant(): Promise<Tenant> {
  const t = await seedTenant(shared, { leads: 0 });
  await shared.query(`update tenants set name = 'Sunrise Dance Academy' where id = $1`, [t.tenantId]);
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`viewer-${randomUUID().slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, u!.id]);
  return { ...t, viewerId: u!.id };
}
const call = (t: { tenantId: string }, user: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  server.inject({ method, url, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, ...(body !== undefined ? { payload: body as object } : {}) });
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const create = (t: Tenant, prompt: string | null = BRIEF) => call(t, t.adminId, 'POST', '/api/v1/agents', { name: 'Front desk', direction: 'both', template_key: 'education', prompt });
const detail = async (t: Tenant, id: string) => AgentDetail.parse((await call(t, t.adminId, 'GET', `/api/v1/agents/${id}`)).json());
const help = (t: Tenant, id: string, body: unknown) => call(t, t.adminId, 'POST', `/api/v1/agents/${id}/draft-help`, body);
const asked = () => d.fake.llm.calls as Array<{ models: string[]; cost: { purpose: string; tenantId: string; agentId: string } }>;
const scripted = (...r: unknown[]) => { d.fake.llm.replies.length = 0; d.fake.llm.calls.length = 0; d.fake.llm.replies.push(...r); };
const slots = (t: Tenant) => shared.query<{ n: number }>(`select count(*)::int as n from audit_log where tenant_id = $1 and action = 'agent.draft_ai'`, [t.tenantId]).then((r) => r[0]!.n);
const burn = (t: Tenant, n: number) => shared.query(`insert into audit_log(tenant_id, action, target) select $1, 'agent.draft_ai', 'x' from generate_series(1, $2::int)`, [t.tenantId, n]);

const answers = { id: 'answer', label: 'Answer questions', direction: 'both', purpose: 'service', objective: 'Answer questions about classes', opening: 'opening_inbound',
  flow: [{ id: 'help', goal: 'Help the caller' }], outcomes: ['visit_booked'] };
const drafted = (over: object = {}) => ({
  missions: [{ id: 'visit', label: 'Invite to visit', direction: 'outbound', purpose: 'promotional', objective: 'Invite parents to see the academy',
    flow: [{ id: 'invite', goal: 'Invite them to visit', collects: ['visit_time'] }], outcomes: ['visit_booked'] }, answers],
  facts: [
    { class: 'verified', topic: 'timings', content: 'Classes run daily from 3 PM to 9 PM', source_quote: 'Our classes run daily from 3 PM to 9 PM', triggers: [] },
    { class: 'verified', topic: 'fees', content: 'Dance costs ₹3,500 per month', source_quote: 'Dance: ₹3,500 per month', triggers: ['fee'] },
    { class: 'forbidden', topic: 'discounts', content: 'Do not offer any unapproved discounts', source_quote: 'Do not offer any unapproved discounts', triggers: [] },
    { class: 'verified', topic: 'invented', content: 'There is a pool', source_quote: 'There is a pool', triggers: [] },
  ],
  questions: ['What are your opening hours on Sunday?'], ...over,
});
const jobReply = (over: object = {}) => ({ mission: { id: 'remind_parents', label: 'Remind parents', direction: 'outbound', purpose: 'service', objective: 'Remind parents the fee is due',
  flow: [{ id: 'say_due', goal: 'Say the fee is due', say: ['due_note'] }], outcomes: ['already_paid'] },
  lines: { due_note: { text: { 'en-IN': 'Your fee is due soon', 'te-IN': `${TE} మీ ఫీజు త్వరలో చెల్లించాలి`, 'hi-IN': 'आपकी फ़ीस जल्द देय है' } } }, questions: [], ...over });

// ---------- POST /agents with a prompt ----------
test('POST /agents with a prompt: the agent is made from the template, then the draft takes the brief\'s jobs; its facts wait, unapproved, with their quotes', async () => {
  const t = await tenant();
  scripted(drafted());
  const r = await create(t);
  assert.equal(r.statusCode, 200, r.body);
  const id = Created.parse(r.json()).id;

  assert.equal(asked().length, 1);
  assert.deepEqual(asked()[0]!.models, [d.env.LLM_BUILDER_MODEL]);
  assert.deepEqual(asked()[0]!.cost, { purpose: 'agent_draft', tenantId: t.tenantId, agentId: id });

  const dt = await detail(t, id);
  assert.deepEqual(dt.draft!.spec.missions.map((m) => m.id), ['visit', 'answer']);
  assert.deepEqual(dt.problems, []);
  assert.equal(dt.draft!.spec.business.name, 'Sunrise Dance Academy');

  const chunks = await shared.query<{ topic: string; class: string; approved_at: Date | null; source_quote: string; document_id: string }>(
    'select topic, class, approved_at, source_quote, document_id from knowledge_chunks where tenant_id = $1 and agent_id = $2 and document_id is not null order by topic', [t.tenantId, id]);
  assert.deepEqual(chunks.map((c) => [c.topic, c.class, c.approved_at]), [['discounts', 'forbidden', null], ['fees', 'conditional', null], ['timings', 'verified', null]], 'the invented fact is gone');
  assert.ok(chunks.every((c) => c.source_quote.length > 0));

  const [doc] = await shared.query<{ id: string; kind: string; storage_path: string; status: string }>('select id, kind, storage_path, status from knowledge_documents where tenant_id = $1 and agent_id = $2', [t.tenantId, id]);
  assert.equal(doc!.kind, 'prompt');
  assert.equal(doc!.id, chunks[0]!.document_id);
  assert.equal(doc!.status, 'review');
  assert.equal((await d.storage.get('knowledge', doc!.storage_path))?.toString(), BRIEF, 'the brief is kept as it was written');
  assert.equal(await slots(t), 1);
});

test('POST /agents without a prompt makes no model call and no document', async () => {
  const t = await tenant();
  scripted();
  const id = Created.parse((await create(t, null)).json()).id;
  assert.equal(asked().length, 0);
  assert.equal((await shared.query('select 1 from knowledge_documents where agent_id = $1', [id])).length, 0);
  assert.equal(await slots(t), 0);
});

test('POST /agents: when the model fails the agent exists with the template, the brief is kept, and the reply is still 200', async () => {
  const t = await tenant();
  scripted(); // the fake throws: no reply left
  const r = await create(t);
  assert.equal(r.statusCode, 200, r.body);
  const dt = await detail(t, Created.parse(r.json()).id);
  assert.deepEqual(dt.draft!.spec.missions.map((m) => m.id), ['invite_visit', 'fee_reminder', 'answer_phone']);
  const [doc] = await shared.query<{ status: string }>('select status from knowledge_documents where agent_id = $1', [dt.agent.id]);
  assert.equal(doc!.status, 'ready', 'a note, with nothing to review');
  assert.equal(await slots(t), 1, 'a failed try still counts');
});

test('POST /agents: a draft that cannot pass validateSpec after one retry leaves the template and the brief as a note', async () => {
  const t = await tenant();
  const bad = drafted({ missions: [{ ...drafted().missions[0], outcomes: ['nope'] }, answers], facts: [] });
  scripted(bad, bad);
  const r = await create(t);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(asked().length, 2);
  const dt = await detail(t, Created.parse(r.json()).id);
  assert.deepEqual(dt.draft!.spec.missions.map((m) => m.id), ['invite_visit', 'fee_reminder', 'answer_phone']);
  assert.deepEqual(dt.problems, []);
  assert.equal((await shared.query('select 1 from knowledge_documents where agent_id = $1 and kind = \'prompt\'', [dt.agent.id])).length, 1);
});

// ---------- POST /agents/:id/draft-help ----------
test('draft-help saves nothing: no new version, no changed draft, no fact, no document', async () => {
  const t = await tenant();
  const id = Created.parse((await create(t, null)).json()).id;
  const state = async () => JSON.stringify([await shared.query('select id, version, spec_hash, status from agent_versions where agent_id = $1 order by version', [id]),
    await shared.query('select id from knowledge_chunks where agent_id = $1 order by id', [id]), await shared.query('select id from knowledge_documents where agent_id = $1', [id])]);
  const before = await state();

  scripted(jobReply());
  const r = await help(t, id, { kind: 'job', text: 'remind parents three days before the fee is due' });
  assert.equal(r.statusCode, 200, r.body);
  const out = DraftHelpReply.parse(r.json());
  assert.equal(out.mission?.id, 'remind_parents');
  assert.deepEqual(Object.keys(out.texts).sort(), ['lines.due_note.text.en-IN', 'lines.due_note.text.te-IN', 'lines.due_note.text.hi-IN'].sort());
  assert.deepEqual(asked()[0]!.cost, { purpose: 'agent_draft', tenantId: t.tenantId, agentId: id });
  assert.deepEqual(asked()[0]!.models, [d.env.LLM_BUILDER_MODEL]);

  scripted({ texts: { a: `${TE} {name}` } });
  const tr = await help(t, id, { kind: 'translate', from: 'en-IN', to: 'te-IN', texts: { a: 'Hello {name}' } });
  assert.deepEqual(DraftHelpReply.parse(tr.json()).texts, { a: `${TE} {name}` });

  assert.equal(await state(), before);
  assert.equal(await slots(t), 2);
});

test('draft-help is for admins; a viewer, an unknown agent and another client\'s agent are refused', async () => {
  const t = await tenant();
  const other = await tenant();
  const id = Created.parse((await create(t, null)).json()).id;
  scripted();
  assert.equal(await code(call(t, t.viewerId, 'POST', `/api/v1/agents/${id}/draft-help`, { kind: 'job', text: 'remind parents' })), 'forbidden');
  assert.equal(await code(help(t, randomUUID(), { kind: 'job', text: 'remind parents' })), 'not_found');
  assert.equal(await code(help(other, id, { kind: 'job', text: 'remind parents' })), 'not_found');
  assert.equal(await code(help(t, id, { kind: 'job', text: 'x' })), 'validation_failed');
  assert.equal(asked().length, 0);
});

// ---------- 60 an hour per client, both routes together ----------
test('at most 60 drafts an hour per client, POST /agents with a prompt and draft-help together; other clients are not counted', async () => {
  const t = await tenant();
  const other = await tenant();
  await burn(other, 60);
  await burn(t, 58);
  scripted(drafted({ facts: [] }), jobReply());
  assert.equal((await create(t)).statusCode, 200);                                                   // the 59th
  const id = (await shared.query<{ id: string }>('select id from agents where tenant_id = $1', [t.tenantId]))[0]!.id;
  assert.equal((await help(t, id, { kind: 'job', text: 'remind parents three days before' })).statusCode, 200); // the 60th

  scripted();
  assert.equal(await code(help(t, id, { kind: 'job', text: 'remind parents three days before' })), 'rate_limited');
  const agents = async () => (await shared.query('select 1 from agents where tenant_id = $1', [t.tenantId])).length;
  const had = await agents();
  assert.equal(await code(create(t)), 'rate_limited');
  assert.equal(await agents(), had, 'nothing is created when the hour is used up');
  assert.equal(asked().length, 0, 'and no model is asked');

  assert.equal((await create(t, null)).statusCode, 200, 'an agent without a brief costs no draft');
  scripted(drafted({ facts: [] }));
  assert.equal((await create(other)).statusCode, 429 /* other has 60 too */);
});
