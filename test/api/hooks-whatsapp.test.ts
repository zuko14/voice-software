import { UNCONFIRMED } from '../../src/omni/messages.ts';
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { whatsappVerifyToken } from '../../src/api/routes/hooks-whatsapp.ts';
import type { Db } from '../../src/db/client.ts';
import { encrypt, hmacHex } from '../../src/lib/crypto.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

test('integrations omit secrets, templates in use cannot be deleted, and message templates validate DLT', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': s.tenantId });

  // Save WhatsApp integration
  const saveWa = await app.inject({
    method: 'POST',
    url: '/api/v1/integrations',
    headers: h(s.adminId),
    payload: {
      kind: 'whatsapp_cloud',
      phone_number_id: '100200300400',
      access_token: 'super-secret-wa-token',
      app_secret: 'super-secret-app-secret',
    },
  });
  assert.equal(saveWa.statusCode, 200);

  // List integrations never reveals any secret or token
  const listInt = await app.inject({ method: 'GET', url: '/api/v1/integrations', headers: h(s.adminId) });
  assert.equal(listInt.statusCode, 200);
  const rawList = JSON.stringify(listInt.json());
  assert.doesNotMatch(rawList, /super-secret/);
  assert.equal(listInt.json().items.length, 1);
  assert.equal(listInt.json().items[0].kind, 'whatsapp_cloud');

  // Create SMS template without dlt_template_id fails
  const badSms = await app.inject({
    method: 'POST',
    url: '/api/v1/message-templates',
    headers: h(s.adminId),
    payload: {
      channel: 'sms',
      name: 'missed_visit',
      language: 'en',
      body: 'Hi {{1}}',
      variables: ['name'],
      dlt_template_id: null,
    },
  });
  assert.equal(badSms.statusCode, 422);

  // Create valid SMS template and attach it to a campaign
  const tplRes = await app.inject({
    method: 'POST',
    url: '/api/v1/message-templates',
    headers: h(s.adminId),
    payload: {
      channel: 'sms',
      name: 'missed_visit',
      language: 'en',
      body: 'Hi {{1}}, sorry we missed you.',
      variables: ['name'],
      dlt_template_id: '110716000000111',
    },
  });
  assert.equal(tplRes.statusCode, 200);
  const tplId = tplRes.json().id as string;

  await db.query(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, missed_call_template_id)
     values ($1, 'Camp 1', 'invite', 'promotional', $2, $3, $4)`,
    [s.tenantId, s.agentId, s.numberId, tplId],
  );

  // Template in use cannot be deleted
  const delUsed = await app.inject({ method: 'DELETE', url: `/api/v1/message-templates/${tplId}`, headers: h(s.adminId) });
  assert.equal(delUsed.statusCode, 409);

  // Unused template CAN be deleted
  const unusedRes = await app.inject({
    method: 'POST',
    url: '/api/v1/message-templates',
    headers: h(s.adminId),
    payload: {
      channel: 'whatsapp',
      name: 'unused_tpl',
      language: 'en',
      body: 'Hello {{1}}',
      variables: ['name'],
      dlt_template_id: null,
    },
  });
  const delUnused = await app.inject({ method: 'DELETE', url: `/api/v1/message-templates/${unusedRes.json().id}`, headers: h(s.adminId) });
  assert.equal(delUnused.statusCode, 200);
});

test('WhatsApp webhook verifies challenge, checks tenant signature by message id, prevents read->sent downgrade, and handles async 131026 fallback', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const appSecret = 'wa-app-secret-for-webhook';
  await db.query(
    `insert into secrets (tenant_id, kind, ciphertext, hint) values ($1, 'whatsapp_cloud', $2, '5555')`,
    [
      s.tenantId,
      encrypt(JSON.stringify({ phone_number_id: '555555', access_token: 'tok', app_secret: appSecret }), deps.env.ENCRYPTION_KEY),
    ],
  );

  const [waTpl] = await db.query<{ id: string }>(
    `insert into message_templates (tenant_id, channel, name, language, body, variables)
     values ($1, 'whatsapp', 'reminder', 'en', 'Hi {{1}}', '{name}') returning id`,
    [s.tenantId],
  );
  await db.query(
    `insert into message_templates (tenant_id, channel, name, language, body, variables, dlt_template_id)
     values ($1, 'sms', 'reminder', 'en', 'Hi {{1}}', '{name}', '110716000000222')`,
    [s.tenantId],
  );
  await db.query(
    `insert into secrets (tenant_id, kind, ciphertext, hint) values ($1, 'sms_plivo', $2, 'RGHT')`,
    [s.tenantId, encrypt(JSON.stringify({ sender_id: 'BRGHT', dlt_entity_id: '110100000001' }), deps.env.ENCRYPTION_KEY)],
  );
  await db.query(
    `update secrets set ciphertext = $1 where id = (select secret_id from telephony_accounts where id = $2)`,
    [encrypt(JSON.stringify({ auth_token: 'plivo-auth-token-test' }), deps.env.ENCRYPTION_KEY), s.accountId],
  );

  let smsCalled = false;
  const app = buildServer(deps, {
    checkReplies: true,
    msgFetch: async (input) => {
      if (String(input).includes('api.plivo.com')) {
        smsCalled = true;
        return new Response(JSON.stringify({ message_uuid: ['plivo-async-fb-1'] }), { status: 202 });
      }
      throw new Error(`unexpected ${String(input)}`);
    },
  });

  // GET /hooks/whatsapp verify challenge
  const badChallenge = await app.inject({
    method: 'GET',
    url: '/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch123',
  });
  assert.equal(badChallenge.statusCode, 403);

  const goodToken = whatsappVerifyToken(deps.env);
  const goodChallenge = await app.inject({
    method: 'GET',
    url: `/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(goodToken)}&hub.challenge=ch123`,
  });
  assert.equal(goodChallenge.statusCode, 200);
  assert.equal(goodChallenge.body, 'ch123');

  // Seed sent WhatsApp message with provider_message_id
  const [msg] = await db.query<{ id: string }>(
    `insert into messages (tenant_id, template_id, lead_id, channel, to_e164, variables, status, provider_message_id, idempotency_key)
     values ($1, $2, $3, 'whatsapp', '+919876543210', '["Ananya"]'::jsonb, 'sent', 'wamid.cb.1', 'cb-key-1')
     returning id`,
    [s.tenantId, waTpl!.id, s.leadIds[0]],
  );
  // Charge its credit so async 131026 refund can be verified
  await db.query(`select app.consume_credits($1, 'whatsapp', 1, $2, true)`, [s.tenantId, msg!.id]);

  const sendStatus = async (status: string, sigOverride?: string, errors?: Array<{ code: number; message: string }>, over: { id?: string; biz_opaque_callback_data?: string } = {}) => {
    const raw = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '555555' },
                statuses: [{ id: 'wamid.cb.1', status, timestamp: '1700000000', ...(errors ? { errors } : {}), ...over }],
              },
            },
          ],
        },
      ],
    });
    const sig = sigOverride ?? `sha256=${hmacHex(appSecret, raw)}`;
    return app.inject({
      method: 'POST',
      url: '/hooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
      payload: raw,
    });
  };

  // Bad signature rejected
  assert.equal((await sendStatus('delivered', 'sha256=deadbeef')).statusCode, 401);

  // The answer to our request got lost and the message was marked unconfirmed: the receipt names it by our own id
  const [lost] = await db.query<{ id: string }>(
    `insert into messages (tenant_id, template_id, lead_id, channel, to_e164, variables, status, error, idempotency_key)
     values ($1, $2, $3, 'whatsapp', '+919876543210', '["Ananya"]'::jsonb, 'failed', $4, 'cb-key-lost') returning id`,
    [s.tenantId, waTpl!.id, s.leadIds[0], UNCONFIRMED],
  );
  assert.equal((await sendStatus('delivered', undefined, undefined, { id: 'wamid.lost.1', biz_opaque_callback_data: lost!.id })).statusCode, 200);
  assert.deepEqual((await db.query(`select status, error, provider_message_id from messages where id = $1`, [lost!.id]))[0], { status: 'delivered', error: null, provider_message_id: 'wamid.lost.1' });
  assert.equal((await sendStatus('read', undefined, undefined, { id: 'wamid.lost.1' })).statusCode, 200);
  assert.equal((await db.query<{ status: string }>(`select status from messages where id = $1`, [lost!.id]))[0]!.status, 'read');

  // Delivered -> read -> late 'sent' does NOT downgrade read back to sent
  assert.equal((await sendStatus('delivered')).statusCode, 200);
  assert.equal((await sendStatus('read')).statusCode, 200);
  assert.equal((await sendStatus('sent')).statusCode, 200);
  const [afterRead] = await db.query<{ status: string }>(`select status from messages where id = $1`, [msg!.id]);
  assert.equal(afterRead?.status, 'read');

  // Async 131026 on another sent message refunds WhatsApp and triggers SMS fallback
  const [msg2] = await db.query<{ id: string }>(
    `insert into messages (tenant_id, template_id, lead_id, channel, to_e164, variables, status, provider_message_id, idempotency_key)
     values ($1, $2, $3, 'whatsapp', '+919876543211', '["Kiran"]'::jsonb, 'sent', 'wamid.cb.2', 'cb-key-2')
     returning id`,
    [s.tenantId, waTpl!.id, s.leadIds[0]],
  );
  await db.query(`select app.consume_credits($1, 'whatsapp', 1, $2, true)`, [s.tenantId, msg2!.id]);

  const rawFail = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '555555' },
              statuses: [
                {
                  id: 'wamid.cb.2',
                  status: 'failed',
                  timestamp: '1700000001',
                  errors: [{ code: 131026, message: 'Message undeliverable' }],
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const failRes = await app.inject({
    method: 'POST',
    url: '/hooks/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmacHex(appSecret, rawFail)}` },
    payload: rawFail,
  });
  assert.equal(failRes.statusCode, 200);
  assert.equal(smsCalled, true);

  const [refundRow] = await db.query<{ credits: number }>(
    `select credits from credit_ledger where tenant_id = $1 and kind = 'refund' and ref = $2`,
    [s.tenantId, `refund:whatsapp:${msg2!.id}`],
  );
  assert.equal(refundRow?.credits, 1);
});

test('another client that typed the same phone_number_id, or a secret we cannot read, does not block the real owner of the number', async () => {
  const [squatter, broken, owner] = [await seedTenant(db), await seedTenant(db), await seedTenant(db, { leads: 1 })];
  const deps = fakeDeps({ db });
  const secret = (app_secret: string) => encrypt(JSON.stringify({ phone_number_id: '777000777', access_token: 'tok', app_secret }), deps.env.ENCRYPTION_KEY);
  await db.query(`insert into secrets (tenant_id, kind, ciphertext) values ($1, 'whatsapp_cloud', $2), ($3, 'whatsapp_cloud', 'v1:not-readable'), ($4, 'whatsapp_cloud', $5)`,
    [squatter.tenantId, secret('wrong'), broken.tenantId, owner.tenantId, secret('right')]);
  await db.query(`update tenant_limits set features = array_append(features, 'whatsapp_chat') where tenant_id = $1`, [owner.tenantId]);
  await db.query(`update phone_numbers set inbound_agent_id = $1 where id = $2`, [owner.agentId, owner.numberId]);
  const app = buildServer(deps, { checkReplies: true });
  const post = (key: string) => {
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '777000777' }, messages: [{ id: `wamid.sq.${key}`, from: '919812312312', type: 'text', text: { body: 'stop' } }] } }] }] });
    return app.inject({ method: 'POST', url: '/hooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmacHex(key, raw)}` }, payload: raw });
  };
  assert.equal((await post('right')).statusCode, 200);
  const dnc = await db.query<{ tenant_id: string }>(`select tenant_id from dnc_registry where phone_e164 = '+919812312312'`);
  assert.deepEqual(dnc.map((r) => r.tenant_id), [owner.tenantId]);
  assert.equal((await post('forged')).statusCode, 401);
});
