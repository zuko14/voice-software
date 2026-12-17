import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { encrypt, hmacHex } from '../../src/lib/crypto.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function seedChatApi(opts: { feature?: boolean } = {}) {
  const s = await seedTenant(db, { leads: 2 });
  const features = ['campaigns', 'inbound', 'ocr', 'whatsapp', 'sms', 'webhooks', 'api_ingest'];
  if (opts.feature !== false) features.push('whatsapp_chat');
  await db.query(`update tenant_limits set features = $2 where tenant_id = $1`, [s.tenantId, features]);

  const [telecaller] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`tc-${randomUUID().slice(0, 8)}@example.test`],
  );
  const [viewer] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`vw-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(
    `insert into memberships (tenant_id, user_id, role) values ($1, $2, 'telecaller'), ($1, $3, 'viewer')`,
    [s.tenantId, telecaller!.id, viewer!.id],
  );

  // Assign lead0 to telecaller, leave lead1 unassigned
  await db.query(`update leads set assigned_to = $2 where id = $1`, [s.leadIds[0], telecaller!.id]);
  const { spec } = fillTemplate(getTemplate('education')!, { name: 'Bright Steps', languages: ['en-IN'] });
  const [ver] = await db.query<{ id: string }>(
    `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, 2, 'published', $3::jsonb, $4) returning id`,
    [s.tenantId, s.agentId, JSON.stringify(spec), `h-${randomUUID()}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [ver!.id, s.agentId]);
  await db.query(`update phone_numbers set inbound_agent_id = $1 where id = $2`, [s.agentId, s.numberId]);

  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-14T10:00:00Z'));
  const appSecret = 'wa-chat-api-secret';
  await db.query(
    `insert into secrets (tenant_id, kind, ciphertext, hint) values ($1, 'whatsapp_cloud', $2, '6666')`,
    [
      s.tenantId,
      encrypt(
        JSON.stringify({ phone_number_id: '666666', access_token: 'wa-token-secret', app_secret: appSecret }),
        deps.env.ENCRYPTION_KEY,
      ),
    ],
  );

  return { ...s, telecallerId: telecaller!.id, viewerId: viewer!.id, deps, appSecret };
}

test('POST /hooks/whatsapp verifies signature, opens chat, dedupes incoming messages, and queues chat.reply', async () => {
  const t = await seedChatApi();
  const [lead] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [t.leadIds[0]]);
  const app = buildServer(t.deps, { checkReplies: true });

  const payload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '666666' },
              messages: [
                {
                  from: lead!.phone_e164.replace(/^\+/, ''),
                  id: 'wamid.in.hook.1',
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: 'Hi, what are the batch timings?' },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  const badSig = await app.inject({
    method: 'POST',
    url: '/hooks/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
    payload,
  });
  assert.equal(badSig.statusCode, 401);

  const goodSig = `sha256=${hmacHex(t.appSecret, payload)}`;
  for (let i = 0; i < 3; i++) {
    const ok = await app.inject({
      method: 'POST',
      url: '/hooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': goodSig },
      payload,
    });
    assert.equal(ok.statusCode, 200);
  }

  const msgs = await db.query<{ text: string }>(`select text from chat_messages where tenant_id = $1`, [t.tenantId]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.text, 'Hi, what are the batch timings?');

  const jobs = await db.query<{ kind: string }>(
    `select kind from job_queue where tenant_id = $1 and kind = 'chat.reply'`,
    [t.tenantId],
  );
  assert.equal(jobs.length, 1);
});

test('chats routes enforce RBAC, telecaller own-lead scope, feature gate, and server-side 24h free-text block', async () => {
  const t = await seedChatApi();
  const sentCalls: Array<{ to: string; body: string }> = [];
  const app = buildServer(t.deps, {
    checkReplies: true,
    msgFetch: async (_u, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { to: string; text?: { body?: string } };
      sentCalls.push({ to: b.to, body: b.text?.body ?? '' });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.person.${sentCalls.length}` }] }), { status: 200 });
    },
  });

  const h = (uid: string) => ({ authorization: `Bearer ${t.deps.fake.signIn(uid)}`, 'x-tenant-id': t.tenantId });

  const [chat0] = await db.query<{ id: string }>(
    `insert into chats (tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values ($1, $2, $3, 'invite', 'agent', $4) returning id`,
    [t.tenantId, t.leadIds[0], t.agentId, t.deps.now()],
  );
  const [chat1] = await db.query<{ id: string }>(
    `insert into chats (tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values ($1, $2, $3, 'invite', 'agent', $4) returning id`,
    [t.tenantId, t.leadIds[1], t.agentId, t.deps.now()],
  );
  await db.query(
    `insert into chat_messages (tenant_id, chat_id, role, text, created_at)
     values ($1, $2, 'customer', 'Hello on assigned lead', $4),
            ($1, $3, 'customer', 'Hello on unassigned lead', $4)`,
    [t.tenantId, chat0!.id, chat1!.id, t.deps.now()],
  );

  // Viewer cannot access chats
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/chats', headers: h(t.viewerId) })).statusCode, 403);

  // Telecaller sees ONLY assigned lead's chat
  const tcList = await app.inject({ method: 'GET', url: '/api/v1/chats', headers: h(t.telecallerId) });
  assert.equal(tcList.statusCode, 200, tcList.body);
  assert.equal(tcList.json().items.length, 1);
  assert.equal(tcList.json().items[0].id, chat0!.id);

  // Telecaller cannot read/patch/send on unassigned lead's chat
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/chats/${chat1!.id}`, headers: h(t.telecallerId) })).statusCode, 403);
  assert.equal(
    (await app.inject({ method: 'PATCH', url: `/api/v1/chats/${chat1!.id}`, headers: h(t.telecallerId), payload: { status: 'human' } })).statusCode,
    403,
  );

  // Supervisor sees all chats and can take over + reply within 24h
  const supList = await app.inject({ method: 'GET', url: '/api/v1/chats', headers: h(t.supervisorId) });
  assert.equal(supList.statusCode, 200);
  assert.equal(supList.json().items.length, 2);

  const takeover = await app.inject({
    method: 'PATCH',
    url: `/api/v1/chats/${chat0!.id}`,
    headers: h(t.supervisorId),
    payload: { status: 'human' },
  });
  assert.equal(takeover.statusCode, 200);

  const sendOk = await app.inject({
    method: 'POST',
    url: `/api/v1/chats/${chat0!.id}/messages`,
    headers: { ...h(t.telecallerId), 'idempotency-key': 'chat-send-123456' },
    payload: { text: 'Hi, Ravi here from Bright Steps!' },
  });
  assert.equal(sendOk.statusCode, 200, sendOk.body);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0]!.body, 'Hi, Ravi here from Bright Steps!');

  // Idempotency replay does not send twice
  const sendReplay = await app.inject({
    method: 'POST',
    url: `/api/v1/chats/${chat0!.id}/messages`,
    headers: { ...h(t.telecallerId), 'idempotency-key': 'chat-send-123456' },
    payload: { text: 'Hi, Ravi here from Bright Steps!' },
  });
  assert.equal(sendReplay.statusCode, 200);
  assert.equal(sentCalls.length, 1);

  const detail = await app.inject({ method: 'GET', url: `/api/v1/chats/${chat0!.id}`, headers: h(t.telecallerId) });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().messages.length, 2);
  assert.equal(detail.json().messages[1].role, 'person');

  // After 24h: server refuses free text
  t.deps.fake.clock.set(new Date(t.deps.now().getTime() + 24 * 3_600_000 + 1000));
  const sendLate = await app.inject({
    method: 'POST',
    url: `/api/v1/chats/${chat0!.id}/messages`,
    headers: h(t.telecallerId),
    payload: { text: 'Following up after 24h' },
  });
  assert.equal(sendLate.statusCode, 422);
  assert.equal(sentCalls.length, 1);

  // Feature gate: without whatsapp_chat, writes are forbidden (403) while reads still work
  const noFeat = await seedChatApi({ feature: false });
  const appNoFeat = buildServer(noFeat.deps, { checkReplies: true });
  const [nfChat] = await db.query<{ id: string }>(
    `insert into chats (tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values ($1, $2, $3, 'invite', 'agent', $4) returning id`,
    [noFeat.tenantId, noFeat.leadIds[0], noFeat.agentId, noFeat.deps.now()],
  );
  const nfHeaders = { authorization: `Bearer ${noFeat.deps.fake.signIn(noFeat.adminId)}`, 'x-tenant-id': noFeat.tenantId };
  assert.equal((await appNoFeat.inject({ method: 'GET', url: '/api/v1/chats', headers: nfHeaders })).statusCode, 200);
  assert.equal(
    (await appNoFeat.inject({ method: 'PATCH', url: `/api/v1/chats/${nfChat!.id}`, headers: nfHeaders, payload: { status: 'human' } })).statusCode,
    403,
  );
  assert.equal(
    (await appNoFeat.inject({ method: 'POST', url: `/api/v1/chats/${nfChat!.id}/messages`, headers: nfHeaders, payload: { text: 'Hi' } })).statusCode,
    403,
  );

  // Reopening a closed chat when another open chat exists returns 409 conflict (not 500)
  const [closedChat] = await db.query<{ id: string }>(
    `insert into chats (tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values ($1, $2, $3, 'invite', 'closed', $4) returning id`,
    [t.tenantId, t.leadIds[0], t.agentId, t.deps.now()],
  );
  const reopen = await app.inject({
    method: 'PATCH',
    url: `/api/v1/chats/${closedChat!.id}`,
    headers: h(t.supervisorId),
    payload: { status: 'agent' },
  });
  assert.equal(reopen.statusCode, 409);

  // Microsecond keyset paging across chats does not skip rows
  const page1 = await app.inject({ method: 'GET', url: '/api/v1/chats?limit=1', headers: h(t.supervisorId) });
  assert.equal(page1.statusCode, 200);
  const b1 = page1.json();
  assert.equal(b1.items.length, 1);
  assert.ok(b1.next_cursor);
  const page2 = await app.inject({
    method: 'GET',
    url: `/api/v1/chats?limit=1&cursor=${encodeURIComponent(b1.next_cursor)}`,
    headers: h(t.supervisorId),
  });
  assert.equal(page2.statusCode, 200);
  const b2 = page2.json();
  assert.equal(b2.items.length, 1);
  assert.notEqual(b2.items[0].id, b1.items[0].id);
});
