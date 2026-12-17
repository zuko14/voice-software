import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { AgentDetail, AgentList, VersionList } from '../../src/contracts/api.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { specHash } from '../../src/agents/versions.ts';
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
  await shared.query(`update tenants set name = 'Sunrise Dance Academy' where id = $1`, [t.tenantId]); // a digit in the name would fail validateSpec's no-digit rule
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`viewer-${randomUUID().slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, u!.id]);
  return { ...t, viewerId: u!.id };
}
const call = (t: { tenantId: string }, user: string, method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) =>
  server.inject({ method, url, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, ...(body !== undefined ? { payload: body as object } : {}) });
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };

async function newAgent(t: Tenant, template = 'education') {
  const r = await call(t, t.adminId, 'POST', '/api/v1/agents', { name: 'Front desk', direction: 'both', template_key: template });
  assert.equal(r.statusCode, 200, r.body);
  return Created.parse(r.json()).id;
}
const detail = async (t: Tenant, id: string) => AgentDetail.parse((await call(t, t.adminId, 'GET', `/api/v1/agents/${id}`)).json());
const approveFacts = (agentId: string) => shared.query('update knowledge_chunks set approved_at = now() where agent_id = $1', [agentId]);
const save = (t: Tenant, id: string, spec: unknown, base: string) => call(t, t.adminId, 'PATCH', `/api/v1/agents/${id}/draft`, { spec, base_hash: base });
const edit = async (t: Tenant, id: string, f: (s: AgentSpec) => void) => {
  const dt = await detail(t, id);
  const spec = structuredClone((dt.draft ?? dt.live)!.spec);
  f(spec);
  return save(t, id, spec, specHash((dt.draft ?? dt.live)!.spec));
};
const publish = (t: Tenant, id: string) => call(t, t.adminId, 'POST', `/api/v1/agents/${id}/publish`);
const goLive = async (t: Tenant, id: string) => { await approveFacts(id); const r = await publish(t, id); assert.equal(r.statusCode, 200, r.body); return r.json() as { version_id: string; version: number; prewarm_lines: number }; };
const versions = (id: string) => shared.query<{ id: string; version: number; status: string }>('select id, version, status from agent_versions where agent_id = $1 order by version', [id]);
const campaign = (t: Tenant, agentId: string, mission: string, status: string, name = 'Diwali push') => shared.query(
  'insert into campaigns(tenant_id, name, mission, agent_id, phone_number_id, status) values($1,$2,$3,$4,$5,$6)', [t.tenantId, name, mission, agentId, t.numberId, status]);
const audits = async (t: Tenant, action: string) => (await shared.query('select 1 from audit_log where tenant_id = $1 and action = $2', [t.tenantId, action])).length;
const without = (id: string) => (s: AgentSpec) => { s.missions = s.missions.filter((m) => m.id !== id); };

test('specHash: the same spec in any key order has the same hash; any change gives another', () => {
  assert.equal(specHash({ a: 1, b: { c: [1, 2], d: 'x' } } as never), specHash({ b: { d: 'x', c: [1, 2] }, a: 1 } as never));
  assert.notEqual(specHash({ a: 1 } as never), specHash({ a: 2 } as never));
  assert.notEqual(specHash({ a: [1, 2] } as never), specHash({ a: [2, 1] } as never));
});

// ---------- create ----------
test('POST /agents from a template: a draft with the template\'s spec and unapproved example facts, in the client\'s name', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const dt = await detail(t, id);
  assert.equal(dt.agent.status, 'draft');
  assert.equal(dt.live, null);
  assert.ok(dt.draft);
  assert.equal(dt.draft.spec.business.name, 'Sunrise Dance Academy', 'the tenant\'s name, not Pace Creators');
  assert.deepEqual(dt.problems, [], 'a template is publishable as it comes');
  assert.deepEqual(dt.agent.languages, ['en-IN', 'te-IN', 'hi-IN']);
  assert.deepEqual(dt.agent.missions.map((m) => m.id), ['invite_visit', 'fee_reminder', 'answer_phone']);
  const facts = await shared.query<{ approved_at: Date | null; content: string }>('select approved_at, content from knowledge_chunks where agent_id = $1', [id]);
  assert.ok(facts.length >= 3 && facts.every((f) => f.approved_at === null && f.content.includes('[example]')));
  assert.deepEqual((await versions(id)).map((v) => [v.version, v.status]), [[1, 'draft']]);
  assert.equal(await audits(t, 'agent.create'), 1);
  const list = AgentList.parse((await call(t, t.viewerId, 'GET', '/api/v1/agents')).json());
  assert.ok(list.items.some((a) => a.id === id && a.live_version === null && a.calls_7d === 0));
});

test('POST /agents: needs a known template and the admin role; only this client\'s agents are visible', async () => {
  const t = await tenant();
  const other = await tenant();
  assert.equal(await code(call(t, t.adminId, 'POST', '/api/v1/agents', { name: 'x', direction: 'both', template_key: 'nope' })), 'validation_failed');
  assert.equal(await code(call(t, t.adminId, 'POST', '/api/v1/agents', { name: 'x', direction: 'both' })), 'validation_failed');
  assert.equal(await code(call(t, t.viewerId, 'POST', '/api/v1/agents', { name: 'x', direction: 'both', template_key: 'education' })), 'forbidden');
  const id = await newAgent(t);
  assert.equal(await code(call(other, other.adminId, 'GET', `/api/v1/agents/${id}`)), 'not_found');
  assert.equal(await code(call(other, other.adminId, 'POST', `/api/v1/agents/${id}/publish`)), 'not_found');
});

test('max_agents is enforced, archived agents do not count', async () => {
  const t = await tenant();
  await shared.query('update tenant_limits set max_agents = 2 where tenant_id = $1', [t.tenantId]); // the seeded agent is the first
  const a = await newAgent(t);
  assert.equal(await code(call(t, t.adminId, 'POST', '/api/v1/agents', { name: 'x', direction: 'both', template_key: 'healthcare' })), 'limit_reached');
  assert.equal((await call(t, t.adminId, 'PATCH', `/api/v1/agents/${a}`, { archived: true })).statusCode, 200);
  await newAgent(t, 'healthcare');
  assert.equal(await code(call(t, t.adminId, 'PATCH', `/api/v1/agents/${a}`, { archived: false })), 'limit_reached');
});

// ---------- drafts ----------
test('two tabs editing the same draft: the second save is a conflict that carries the current hash', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const first = AgentSpec.parse((await detail(t, id)).draft!.spec);
  const base = specHash(first);
  const a = structuredClone(first); a.persona.style = 'Tab A';
  const b = structuredClone(first); b.persona.style = 'Tab B';
  const ra = await save(t, id, a, base);
  assert.equal(ra.statusCode, 200, ra.body);
  assert.equal(AgentDetail.parse(ra.json()).draft!.spec.persona.style, 'Tab A');
  const rb = await save(t, id, b, base);
  assert.equal(rb.statusCode, 409);
  const err = ApiError.parse(rb.json()).error;
  assert.equal(err.code, 'conflict');
  assert.deepEqual(err.details, { current_hash: specHash(a) });
  assert.equal((await detail(t, id)).draft!.spec.persona.style, 'Tab A', 'tab B changed nothing');
  assert.equal((await versions(id)).length, 1, 'still one draft row');
});

// ---------- publish ----------
test('publishing with problems is validation_failed and lists them; the draft stays a draft', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  await approveFacts(id);
  assert.equal((await edit(t, id, (s) => { delete s.lines.opening; })).statusCode, 200, 'a draft may be incomplete');
  assert.ok((await detail(t, id)).problems.some((p) => p.path === 'lines.opening'));
  const r = await publish(t, id);
  assert.equal(r.statusCode, 422);
  const err = ApiError.parse(r.json()).error;
  assert.equal(err.code, 'validation_failed');
  assert.ok((err.details as { problems: Array<{ path: string }> }).problems.some((p) => p.path === 'lines.opening'));
  assert.deepEqual((await versions(id)).map((v) => v.status), ['draft']);
});

test('publishing needs at least one approved fact', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const r = await publish(t, id);
  assert.equal(r.statusCode, 422);
  assert.match(ApiError.parse(r.json()).error.message, /fact/i);
  await shared.query(`update knowledge_chunks set approved_at = now() where agent_id = $1 and topic = 'about'`, [id]);
  assert.equal((await publish(t, id)).statusCode, 200);
});

test('publish: the draft becomes the live version, a prewarm job is queued once, and the same spec twice makes one version', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const out = await goLive(t, id);
  const spec = (await detail(t, id)).live!.spec;
  const expected = Object.values(spec.lines).reduce((n, l) => n + spec.languages.filter((x) => l.text[x]).length, 0);
  assert.equal(out.version, 1);
  assert.equal(out.prewarm_lines, expected);
  const dt = await detail(t, id);
  assert.equal(dt.agent.status, 'live');
  assert.equal(dt.live!.version_id, out.version_id);
  assert.equal(dt.draft, null);
  const [row] = await shared.query<{ live_version_id: string }>('select live_version_id from agents where id = $1', [id]);
  assert.equal(row!.live_version_id, out.version_id);
  const jobs = await shared.query<{ payload: { agent_version_id: string }; tenant_id: string }>(`select payload, tenant_id from job_queue where kind = 'agent.prewarm' and payload->>'agent_version_id' = $1`, [out.version_id]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.tenant_id, t.tenantId);
  assert.equal(await audits(t, 'agent.publish'), 1);

  // publish again with nothing new, then save the very same spec as a new draft and publish that
  const again = await publish(t, id);
  assert.deepEqual(again.json(), out);
  assert.equal((await save(t, id, spec, specHash(spec))).statusCode, 200);
  assert.equal((await detail(t, id)).draft!.version_id !== out.version_id, true);
  assert.deepEqual((await publish(t, id)).json(), out);
  assert.deepEqual((await versions(id)).map((v) => [v.version, v.status]), [[1, 'published']], 'one version, and the identical draft is gone');
  assert.equal((await shared.query(`select 1 from job_queue where kind = 'agent.prewarm' and payload->>'agent_version_id' = $1`, [out.version_id])).length, 1);
});

test('an edit after publishing is version 2; the old spec is never touched', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const v1 = await goLive(t, id);
  const before = (await detail(t, id)).live!.spec;
  assert.equal((await edit(t, id, (s) => { s.persona.style = 'Calmer'; })).statusCode, 200);
  assert.equal((await detail(t, id)).live!.version_id, v1.version_id, 'still v1 until published');
  const v2 = (await publish(t, id)).json() as { version: number; version_id: string };
  assert.equal(v2.version, 2);
  const rows = await shared.query<{ id: string; spec: unknown; status: string; parent_version_id: string | null }>('select id, spec, status, parent_version_id from agent_versions where agent_id = $1 order by version', [id]);
  assert.deepEqual(rows.map((r) => r.status), ['published', 'published']);
  assert.deepEqual(rows[0]!.spec, before);
  assert.equal(rows[1]!.parent_version_id, v1.version_id);
});

test('a version without a mission that a running or scheduled campaign uses is refused, and the campaign is named', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  await goLive(t, id);
  await campaign(t, id, 'fee_reminder', 'running', 'March fee reminders');
  assert.equal((await edit(t, id, without('fee_reminder'))).statusCode, 200);
  const r = await publish(t, id);
  assert.equal(r.statusCode, 409);
  const err = ApiError.parse(r.json()).error;
  assert.equal(err.code, 'conflict');
  assert.match(err.message, /March fee reminders/);
  assert.match(err.message, /fee_reminder/);
  await shared.query(`update campaigns set status = 'completed' where agent_id = $1`, [id]);
  assert.equal((await publish(t, id)).statusCode, 200, 'a finished campaign no longer holds the mission');
});

test('publishing while a canary runs is refused with a clear message', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const v1 = await goLive(t, id);
  assert.equal((await edit(t, id, (s) => { s.persona.style = 'Candidate'; })).statusCode, 200);
  const cand = (await detail(t, id)).draft!.version_id;
  await shared.query(`insert into experiments(tenant_id, agent_id, control_version_id, candidate_version_id) values($1,$2,$3,$4)`, [t.tenantId, id, v1.version_id, cand]);
  const r = await publish(t, id);
  assert.equal(r.statusCode, 409);
  assert.match(ApiError.parse(r.json()).error.message, /test|canary/i);
  await shared.query(`update experiments set status = 'stopped' where agent_id = $1`, [id]);
  assert.equal((await publish(t, id)).statusCode, 200);
});

// ---------- rollback ----------
test('rollback moves live_version_id and creates no spec; the version left is marked rolled_back', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const v1 = await goLive(t, id);
  await edit(t, id, (s) => { s.persona.style = 'Version two'; });
  const v2 = (await publish(t, id)).json() as { version_id: string };
  const before = await versions(id);
  const r = await call(t, t.adminId, 'POST', `/api/v1/agents/${id}/rollback`, { version_id: v1.version_id, reason: 'Parents found it too slow' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { version_id: v1.version_id, version: 1, prewarm_lines: v1.prewarm_lines });
  assert.equal((await detail(t, id)).live!.version_id, v1.version_id);
  assert.deepEqual((await versions(id)).map((v) => [v.version, v.status]), [[1, 'published'], [2, 'rolled_back']]);
  assert.equal((await versions(id)).length, before.length, 'no new row');
  assert.equal(await audits(t, 'agent.rollback'), 1);
  // and forward again to the version that was rolled back
  assert.equal((await call(t, t.adminId, 'POST', `/api/v1/agents/${id}/rollback`, { version_id: v2.version_id, reason: 'It was fine after all' })).statusCode, 200);
  assert.deepEqual((await versions(id)).map((v) => v.status), ['rolled_back', 'published']);
});

test('rollback: needs a reason, a published version of this agent, and one that is not already live', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const v1 = await goLive(t, id);
  await edit(t, id, (s) => { s.persona.style = 'Draft only'; });
  const draftId = (await detail(t, id)).draft!.version_id;
  const body = (version_id: string, reason = 'A good enough reason') => ({ version_id, reason });
  const post = (b: unknown) => call(t, t.adminId, 'POST', `/api/v1/agents/${id}/rollback`, b);
  assert.equal(await code(post(body(v1.version_id, 'no'))), 'validation_failed');
  assert.equal(await code(post(body(v1.version_id))), 'conflict', 'already live');
  assert.equal(await code(post(body(draftId))), 'not_found', 'a draft was never live');
  assert.equal(await code(post(body(t.agentVersionId))), 'not_found', 'another agent\'s version');
  assert.equal(await code(call(t, t.viewerId, 'POST', `/api/v1/agents/${id}/rollback`, body(v1.version_id))), 'forbidden');
});

test('a rollback is protected like a publish: it cannot take away a mission a campaign runs', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  await edit(t, id, without('fee_reminder'));
  const v1 = await goLive(t, id); // no fee reminders
  const full = (await detail(t, id)).live!.spec;
  const withReminder = fillTemplate(getTemplate('education')!, { name: full.business.name, languages: full.languages }).spec;
  assert.equal((await save(t, id, withReminder, specHash(full))).statusCode, 200);
  const v2 = (await publish(t, id)).json() as { version_id: string };
  await campaign(t, id, 'fee_reminder', 'scheduled', 'Fee reminders for April');
  const r = await call(t, t.adminId, 'POST', `/api/v1/agents/${id}/rollback`, { version_id: v1.version_id, reason: 'Back to the old one' });
  assert.equal(r.statusCode, 409);
  assert.match(ApiError.parse(r.json()).error.message, /Fee reminders for April/);
  assert.equal((await detail(t, id)).live!.version_id, v2.version_id, 'nothing moved');
});

// ---------- archive and rename ----------
test('archiving is refused while a campaign or a number uses the agent, and names it', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const patch = (b: unknown) => call(t, t.adminId, 'PATCH', `/api/v1/agents/${id}`, b);
  await campaign(t, id, 'answer_phone', 'paused', 'Old leads');
  let r = await patch({ archived: true });
  assert.equal(r.statusCode, 409);
  assert.match(ApiError.parse(r.json()).error.message, /Old leads/);
  await shared.query(`update campaigns set status = 'canceled' where agent_id = $1`, [id]);
  await shared.query('update phone_numbers set inbound_agent_id = $2 where id = $1', [t.numberId, id]);
  r = await patch({ archived: true });
  assert.equal(r.statusCode, 409);
  assert.match(ApiError.parse(r.json()).error.message, /\+91140/);
  await shared.query('update phone_numbers set inbound_agent_id = null where id = $1', [t.numberId]);
  assert.equal((await patch({ archived: true, name: 'Retired' })).statusCode, 200);
  assert.equal((await detail(t, id)).agent.status, 'archived');
  assert.equal((await detail(t, id)).agent.name, 'Retired');
  assert.equal(await code(call(t, t.adminId, 'POST', `/api/v1/agents/${id}/publish`)), 'conflict', 'an archived agent is not published');
  assert.equal((await patch({ archived: false })).statusCode, 200);
  assert.equal((await detail(t, id)).agent.status, 'draft');
});

// ---------- version history (ADR-053) ----------
test('detail carries spec_hash, the same value the editor sends back as base_hash', async () => {
  const t = await tenant();
  const id = await newAgent(t);
  const dt = await detail(t, id);
  assert.equal(dt.draft!.spec_hash, specHash(dt.draft!.spec));
  assert.equal((await save(t, id, dt.draft!.spec, dt.draft!.spec_hash)).statusCode, 200);
  await goLive(t, id);
  const live = await detail(t, id);
  assert.equal(live.live!.spec_hash, specHash(live.live!.spec));
});

test('GET /versions: newest first with who published, the draft without a name, and the reason of a rollback; any member may read', async () => {
  const t = await tenant();
  await shared.query(`insert into user_profiles(user_id, full_name, must_change_password) values($1,'Asha Rao',false) on conflict (user_id) do update set full_name = 'Asha Rao'`, [t.adminId]);
  const id = await newAgent(t);
  const v1 = await goLive(t, id);
  await edit(t, id, (s) => { s.persona.style = 'Version two'; });
  await publish(t, id);
  await edit(t, id, (s) => { s.persona.style = 'Version three, a draft'; });
  assert.equal((await call(t, t.adminId, 'POST', `/api/v1/agents/${id}/rollback`, { version_id: v1.version_id, reason: 'Parents found it too slow' })).statusCode, 200);

  const r = await call(t, t.viewerId, 'GET', `/api/v1/agents/${id}/versions`);
  assert.equal(r.statusCode, 200, r.body);
  const { items } = VersionList.parse(r.json());
  assert.deepEqual(items.map((v) => [v.version, v.status]), [[3, 'draft'], [2, 'rolled_back'], [1, 'published']]);
  assert.equal(items[0]!.published_at, null);
  assert.equal(items[0]!.published_by_name, null);
  assert.equal(items[2]!.published_by_name, 'Asha Rao');
  assert.equal(items[2]!.source, 'template');
  assert.equal(items[2]!.reason, 'Parents found it too slow');
  assert.equal(items[1]!.reason, null);
  assert.equal(items[2]!.spec.persona.style, (await detail(t, id)).live!.spec.persona.style);
});

test('GET /versions: another client\'s agent is not found', async () => {
  const a = await tenant();
  const b = await tenant();
  const id = await newAgent(a);
  assert.equal(await code(call(b, b.adminId, 'GET', `/api/v1/agents/${id}/versions`)), 'not_found');
});
