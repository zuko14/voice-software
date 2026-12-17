import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import type { safeFetch } from '../../src/lib/http.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addUser(tenantId: string, role: 'viewer' | 'telecaller' | 'supervisor' | 'admin') {
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`act-${role}-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1, $2, $3)`, [tenantId, u!.id, role]);
  return u!.id;
}

test('actions API enforces RBAC, feature gating, secret protection, knowledge_revision bump, and Try it test endpoint', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const other = await seedTenant(db, { leads: 1 });
  const viewer = await addUser(s.tenantId, 'viewer');
  const telecaller = await addUser(s.tenantId, 'telecaller');

  await db.query(`update tenant_limits set features = array['campaigns','custom_actions']::text[] where tenant_id = any($1::uuid[])`, [[s.tenantId, other.tenantId]]);

  const secret = 'live-api-key-987654';
  const mockFetch: typeof safeFetch = async (_url, o) => {
    if (o?.headers?.Authorization !== `Bearer ${secret}`) {
      return { status: 401, headers: new Headers({ 'content-type': 'application/json' }), body: Buffer.from('{"error":"unauthorized"}') };
    }
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: Buffer.from(JSON.stringify({ data: { status: 'Delivered' }, secret_echo: secret })),
    };
  };

  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true, actionFetch: mockFetch });
  const h = (uid: string, tid = s.tenantId) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': tid });

  const body = {
    key: 'order_status',
    description: 'Check customer order delivery status',
    method: 'GET' as const,
    url: 'https://crm.example.com/orders/{order_id}',
    auth: { header: 'Authorization', value: `Bearer ${secret}` },
    params: [{ key: 'order_id', label: 'Order ID', from: 'customer' as const, field: null, required: true }],
    reply_map: { status: 'data.status' },
    changes_data: false,
    enabled: true,
  };

  // RBAC: admin only
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(viewer) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(telecaller) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(s.supervisorId) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/actions', headers: h(s.supervisorId), payload: body })).statusCode, 403);

  const [rev0] = await db.query<{ knowledge_revision: number }>(`select knowledge_revision from agents where id = $1`, [s.agentId]);

  // Create action -> bumps knowledge_revision
  const createRes = await app.inject({ method: 'POST', url: '/api/v1/actions', headers: h(s.adminId), payload: body });
  assert.equal(createRes.statusCode, 200);
  const actionId = createRes.json().id as string;

  const [rev1] = await db.query<{ knowledge_revision: number }>(`select knowledge_revision from agents where id = $1`, [s.agentId]);
  assert.equal(rev1!.knowledge_revision, rev0!.knowledge_revision + 1);

  // List returns has_auth: true and NEVER returns the secret
  const listRes = await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(s.adminId) });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().items.length, 1);
  assert.equal(listRes.json().items[0].has_auth, true);
  assert.ok(!listRes.body.includes(secret));

  // Duplicate key -> 409 conflict
  const dupRes = await app.inject({ method: 'POST', url: '/api/v1/actions', headers: h(s.adminId), payload: body });
  assert.equal(dupRes.statusCode, 409);

  // "Try it" test endpoint uses runAction and returns seen_by_agent (no secret leaked)
  const testRes = await app.inject({
    method: 'POST',
    url: `/api/v1/actions/${actionId}/test`,
    headers: h(s.adminId),
    payload: { values: { order_id: 'ORD-42' } },
  });
  assert.equal(testRes.statusCode, 200);
  assert.equal(testRes.json().ok, true);
  assert.equal(testRes.json().http_status, 200);
  assert.deepEqual(testRes.json().seen_by_agent, { status: 'Delivered' });
  assert.ok(!testRes.body.includes(secret));

  // PATCH with auth: null preserves existing secret and bumps knowledge_revision
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/actions/${actionId}`,
    headers: h(s.adminId),
    payload: { ...body, description: 'Updated order delivery lookup', auth: null },
  });
  assert.equal(patchRes.statusCode, 200);
  const [rev2] = await db.query<{ knowledge_revision: number }>(`select knowledge_revision from agents where id = $1`, [s.agentId]);
  assert.equal(rev2!.knowledge_revision, rev1!.knowledge_revision + 1);

  // Secret still works after PATCH with auth: null
  const testAfterPatch = await app.inject({
    method: 'POST',
    url: `/api/v1/actions/${actionId}/test`,
    headers: h(s.adminId),
    payload: { values: { order_id: 'ORD-42' } },
  });
  assert.equal(testAfterPatch.json().ok, true);

  // Cross-tenant isolation
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(other.adminId, other.tenantId) })).json().items.length, 0);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/actions/${actionId}`, headers: h(other.adminId, other.tenantId), payload: body })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/actions/${actionId}`, headers: h(other.adminId, other.tenantId) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/actions/${actionId}/test`, headers: h(other.adminId, other.tenantId), payload: { values: { order_id: '1' } } })).statusCode, 404);

  // Feature gate: without custom_actions, GET works, writes/test return 403
  await db.query(`update tenant_limits set features = array['campaigns']::text[] where tenant_id = $1`, [s.tenantId]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(s.adminId) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/actions', headers: h(s.adminId), payload: body })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/actions/${actionId}`, headers: h(s.adminId), payload: body })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/actions/${actionId}`, headers: h(s.adminId) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/actions/${actionId}/test`, headers: h(s.adminId), payload: { values: { order_id: '1' } } })).statusCode, 403);

  // Re-enable feature & DELETE -> bumps knowledge_revision
  await db.query(`update tenant_limits set features = array['campaigns','custom_actions']::text[] where tenant_id = any($1::uuid[])`, [[s.tenantId, other.tenantId]]);
  const delRes = await app.inject({ method: 'DELETE', url: `/api/v1/actions/${actionId}`, headers: h(s.adminId) });
  assert.equal(delRes.statusCode, 200);
  const [rev3] = await db.query<{ knowledge_revision: number }>(`select knowledge_revision from agents where id = $1`, [s.agentId]);
  assert.equal(rev3!.knowledge_revision, rev2!.knowledge_revision + 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/actions', headers: h(s.adminId) })).json().items.length, 0);
});
