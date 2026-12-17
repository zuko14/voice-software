import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GoldenSave } from '../../src/contracts/api.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const db = await makeDb();
const d = fakeDeps({ db });
const server = buildServer(d, { checkReplies: true });

async function tenant() {
  const t = await seedTenant(db, { leads: 1 });
  await db.query(`update tenants set name = 'Sunrise Dance Academy' where id = $1`, [t.tenantId]);
  const [u] = await db.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`sup-${randomUUID().slice(0, 8)}@example.test`]);
  return { ...t, outsiderId: u!.id };
}

const call = (t: { tenantId: string }, user: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) =>
  server.inject({
    method,
    url,
    headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId },
    ...(body !== undefined ? { payload: body as object } : {}),
  });

const validBody = {
  name: 'Asks about fees',
  mode: 'scripted' as const,
  language: 'en-IN' as const,
  script: {
    lead: {},
    mission: 'invite_visit',
    direction: 'outbound' as const,
    now: '2026-12-14T11:00:00+05:30',
    utterances: ['Yes', 'What is the fee?'],
    max_turns: 10,
  },
  expectations: [
    { type: 'outcome' as const, one_of: ['visit_booked'] },
    { type: 'never_says' as const, pattern: 'discount|free' },
  ],
  critical: true,
  enabled: true,
};

test('golden CRUD: create, list, patch, delete, role & tenant isolation', async () => {
  const t = await tenant();
  const other = await tenant();

  // Supervisor cannot create/list (admin only)
  assert.equal((await call(t, t.supervisorId, 'GET', `/api/v1/agents/${t.agentId}/golden`)).statusCode, 403);
  assert.equal((await call(t, t.supervisorId, 'POST', `/api/v1/agents/${t.agentId}/golden`, validBody)).statusCode, 403);

  // Create
  const created = await call(t, t.adminId, 'POST', `/api/v1/agents/${t.agentId}/golden`, validBody);
  assert.equal(created.statusCode, 200, created.body);
  const { id } = Created.parse(created.json());

  // List
  const list = await call(t, t.adminId, 'GET', `/api/v1/agents/${t.agentId}/golden`);
  assert.equal(list.statusCode, 200);
  const items = (list.json() as { items: Array<{ id: string; name: string; critical: boolean }> }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]!.id, id);
  assert.equal(items[0]!.name, 'Asks about fees');

  // Cross-tenant isolation
  assert.equal((await call(other, other.adminId, 'GET', `/api/v1/agents/${t.agentId}/golden`)).statusCode, 404);
  assert.equal((await call(other, other.adminId, 'PATCH', `/api/v1/golden/${id}`, { ...validBody, name: 'Hacked' })).statusCode, 404);
  assert.equal((await call(other, other.adminId, 'DELETE', `/api/v1/golden/${id}`)).statusCode, 404);

  // Patch
  const patched = await call(t, t.adminId, 'PATCH', `/api/v1/golden/${id}`, { ...validBody, name: 'Updated name', critical: false });
  assert.equal(patched.statusCode, 200);
  const list2 = (await call(t, t.adminId, 'GET', `/api/v1/agents/${t.agentId}/golden`)).json() as { items: Array<{ name: string; critical: boolean }> };
  assert.equal(list2.items[0]!.name, 'Updated name');
  assert.equal(list2.items[0]!.critical, false);

  // Delete
  assert.equal((await call(t, t.adminId, 'DELETE', `/api/v1/golden/${id}`)).statusCode, 200);
  const list3 = (await call(t, t.adminId, 'GET', `/api/v1/agents/${t.agentId}/golden`)).json() as { items: unknown[] };
  assert.equal(list3.items.length, 0);
});

test('slow or invalid regex patterns are refused when saved or patched', async () => {
  const t = await tenant();
  const created = await call(t, t.adminId, 'POST', `/api/v1/agents/${t.agentId}/golden`, validBody);
  const { id } = Created.parse(created.json());

  for (const bad of ['[unclosed', '(a+)+', '([a-z0-9]+)*', '(a|aa)+']) {
    const rPost = await call(t, t.adminId, 'POST', `/api/v1/agents/${t.agentId}/golden`, {
      ...validBody,
      expectations: [{ type: 'never_says', pattern: bad }],
    });
    assert.equal(rPost.statusCode, 422, `POST should refuse ${bad}`);
    assert.equal(ApiError.parse(rPost.json()).error.code, 'validation_failed');

    const rPatch = await call(t, t.adminId, 'PATCH', `/api/v1/golden/${id}`, {
      ...validBody,
      expectations: [{ type: 'mentions', pattern: bad, after_utterance: 0 }],
    });
    assert.equal(rPatch.statusCode, 422, `PATCH should refuse ${bad}`);
  }
});

test('POST /agents/:id/golden/from-call saves a scrubbed scripted golden from a real call', async () => {
  const t = await tenant();
  const leadId = t.leadIds[0]!;
  await db.query(`update leads set name = 'Sita Devi', phone_e164 = '+919988776655', attributes = '{"address":"House 12, Jubilee Hills 500033"}'::jsonb where id = $1`, [leadId]);
  const callId = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, outcome, language)
     values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919988776655','completed','callback','en-IN')`,
    [callId, t.tenantId, leadId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms) values
     ($1,$2,1,'customer','Hi this is Sita Devi, call 9988776655 at House 12, Jubilee Hills 500033 later','en-IN',1000)`,
    [t.tenantId, callId],
  );

  const r = await call(t, t.adminId, 'POST', `/api/v1/agents/${t.agentId}/golden/from-call`, { call_id: callId, name: 'Real callback' });
  assert.equal(r.statusCode, 200, r.body);
  const { id } = Created.parse(r.json());

  const [row] = await db.query<{ name: string; source_call_id: string; script: unknown; expectations: unknown }>(
    'select name, source_call_id, script, expectations from golden_calls where id = $1',
    [id],
  );
  assert.equal(row!.name, 'Real callback');
  assert.equal(row!.source_call_id, callId);
  const s = JSON.stringify(row!.script);
  assert.equal(s.includes('Sita'), false);
  assert.equal(s.includes('9988776655'), false);
  assert.equal(s.includes('Jubilee Hills'), false);
});

test('creating and publishing an agent from a template copies its goldens to the agent', async () => {
  const t = await tenant();
  const createRes = await call(t, t.adminId, 'POST', '/api/v1/agents', {
    name: 'Academy Desk',
    direction: 'both',
    template_key: 'education',
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const { id: agentId } = Created.parse(createRes.json());

  await db.query('update knowledge_chunks set approved_at = now() where agent_id = $1', [agentId]);
  const pubRes = await call(t, t.adminId, 'POST', `/api/v1/agents/${agentId}/publish`);
  assert.equal(pubRes.statusCode, 200, pubRes.body);

  const list = await call(t, t.adminId, 'GET', `/api/v1/agents/${agentId}/golden`);
  assert.equal(list.statusCode, 200);
  const items = (list.json() as { items: unknown[] }).items;
  assert.ok(items.length >= 10, `expected template goldens copied, got ${items.length}`);
  for (const item of items) GoldenSave.parse(item);
});

test('self_improvement feature gate blocks golden writes on Starter plan', async () => {
  const t = await tenant();
  await db.query(`update tenant_limits set features = array['campaigns','inbound']::text[] where tenant_id = $1`, [t.tenantId]);
  const r = await call(t, t.adminId, 'POST', `/api/v1/agents/${t.agentId}/golden`, validBody);
  assert.equal(r.statusCode, 403);
});
