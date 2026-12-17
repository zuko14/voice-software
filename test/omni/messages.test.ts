import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import { queueMessage, retryMessage, sendMessageJob } from '../../src/omni/messages.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { runTool } from '../../src/voice/tools/index.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function seedMessaging(
  tenantId: string,
  envKey: string,
  o: { whatsapp?: boolean; sms?: boolean; accountId: string; numberId: string } = { whatsapp: true, sms: true, accountId: '', numberId: '' },
) {
  if (o.whatsapp !== false) {
    const cipher = encrypt(
      JSON.stringify({ phone_number_id: '100200300400', access_token: 'wa-secret-token-9999', app_secret: 'wa-app-secret-1234' }),
      envKey,
    );
    await db.query(
      `insert into secrets (tenant_id, kind, ciphertext, hint) values ($1, 'whatsapp_cloud', $2, '0400')`,
      [tenantId, cipher],
    );
  }
  if (o.sms !== false) {
    const cipher = encrypt(JSON.stringify({ sender_id: 'BRGHT', dlt_entity_id: '110100000001' }), envKey);
    await db.query(
      `insert into secrets (tenant_id, kind, ciphertext, hint) values ($1, 'sms_plivo', $2, 'RGHT')`,
      [tenantId, cipher],
    );
    if (o.accountId) {
      const plivoCipher = encrypt(JSON.stringify({ auth_token: 'plivo-auth-token-test' }), envKey);
      await db.query(
        `update secrets set ciphertext = $1 where id = (select secret_id from telephony_accounts where id = $2)`,
        [plivoCipher, o.accountId],
      );
    }
  }
}

async function createTemplate(
  tenantId: string,
  o: { channel: 'whatsapp' | 'sms'; name: string; body?: string; variables?: string[]; dlt?: string | null },
) {
  const [row] = await db.query<{ id: string }>(
    `insert into message_templates (tenant_id, channel, name, language, body, variables, dlt_template_id)
     values ($1, $2, $3, 'en', $4, $5, $6)
     returning id`,
    [
      tenantId,
      o.channel,
      o.name,
      o.body ?? 'Hi {{1}}, your visit on {{2}} is confirmed.',
      o.variables ?? ['name', 'date'],
      o.channel === 'sms' ? (o.dlt ?? '110716000000001') : (o.dlt ?? null),
    ],
  );
  return row!.id;
}

test('queueMessage blocks missing variable values, enforces DNC except when asked on call, and dedupes per call and template', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const deps = fakeDeps({ db });
  const waTpl = await createTemplate(s.tenantId, { channel: 'whatsapp', name: 'booking_confirm' });

  // Missing value stops message with clear error, never sends "{{1}}"
  await assert.rejects(
    () =>
      queueMessage(db, {
        tenantId: s.tenantId,
        templateId: waTpl,
        leadId: s.leadIds[0]!,
        values: { name: 'Ananya' }, // missing `date`
        key: `k:${randomUUID()}`,
      }),
    /date|missing/i,
  );

  // DNC lead does not get unrequested / automated messages
  const [lead0] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [s.leadIds[0]]);
  await db.query(`insert into dnc_registry (tenant_id, phone_e164, reason) values ($1, $2, 'caller_request')`, [
    s.tenantId,
    lead0!.phone_e164,
  ]);
  const blockedId = await queueMessage(db, {
    tenantId: s.tenantId,
    templateId: waTpl,
    leadId: s.leadIds[0]!,
    values: { name: 'Ananya', date: '16 Dec' },
    key: `auto:${randomUUID()}`,
  });
  assert.equal(blockedId, null);

  // DNC lead DOES get a message they asked for on a connected call (send_message voice tool)
  const [callRow] = await db.query<{ id: string }>(
    `insert into calls(tenant_id,direction,lead_id,agent_id,agent_version_id,phone_number_id,telephony_account_id,mission,customer_phone,status,answered_at)
     values($1,'outbound',$2,$3,$4,$5,$6,'invite',$7,'in_progress',now()) returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId, lead0!.phone_e164],
  );

  const r1 = await runTool(
    { name: 'send_message', args: { template: 'booking_confirm' } },
    {
      tenantId: s.tenantId,
      callId: callRow!.id,
      leadId: s.leadIds[0]!,
      committed: true,
      deps,
      phone: lead0!.phone_e164,
      fields: { date: '16 Dec' },
    },
  );
  assert.equal(r1.ok, true);

  // Repeating send_message in the same call for the same template sends only once
  const r2 = await runTool(
    { name: 'send_message', args: { template: 'booking_confirm' } },
    {
      tenantId: s.tenantId,
      callId: callRow!.id,
      leadId: s.leadIds[0]!,
      committed: true,
      deps,
      phone: lead0!.phone_e164,
      fields: { date: '16 Dec' },
    },
  );
  assert.equal(r2.ok, true);

  const msgCount = await db.query<{ n: number }>(
    `select count(*)::int as n from messages where tenant_id = $1 and call_id = $2 and template_id = $3`,
    [s.tenantId, callRow!.id, waTpl],
  );
  assert.equal(msgCount[0]?.n, 1);
});

test('sendMessageJob charges credits once, records msg:<id> cost, refunds on refusal, falls back to SMS, and retries after no credits', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const deps = fakeDeps({ db });
  await seedMessaging(s.tenantId, deps.env.ENCRYPTION_KEY, { accountId: s.accountId, numberId: s.numberId });

  const waTpl = await createTemplate(s.tenantId, { channel: 'whatsapp', name: 'visit_confirm' });
  await createTemplate(s.tenantId, { channel: 'sms', name: 'visit_confirm', dlt: '110716000000099' });

  // 1) Normal WhatsApp send: charges 1 credit, records msg:<id> cost (purpose 'message'), idempotent on repeat
  const msgId1 = await queueMessage(db, {
    tenantId: s.tenantId,
    templateId: waTpl,
    leadId: s.leadIds[0]!,
    values: { name: 'Ravi', date: '16 Dec' },
    key: `wa-ok:${randomUUID()}`,
  });
  assert.ok(msgId1);

  const [balBefore] = await db.query<{ left: number }>(`select monthly_left as left from subscriptions where tenant_id = $1`, [s.tenantId]);
  let waCalls = 0;
  const okFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('graph.facebook.com')) {
      waCalls++;
      return new Response(JSON.stringify({ messages: [{ id: `wamid.test.${waCalls}` }] }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  await sendMessageJob(deps, s.tenantId, msgId1, { fetchFn: okFetch });
  // Repeating job does not send or charge twice
  await sendMessageJob(deps, s.tenantId, msgId1, { fetchFn: okFetch });

  assert.equal(waCalls, 1);
  const [balAfter] = await db.query<{ left: number }>(`select monthly_left as left from subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(balBefore!.left - balAfter!.left, 1);

  const costEvents = deps.fake.costs.filter((e) => e.idempotency_key === `msg:${msgId1}`);
  assert.equal(costEvents.length, 1);
  assert.equal(costEvents[0]?.purpose, 'message');
  assert.equal(costEvents[0]?.service, 'message');

  // 2) "Not on WhatsApp" (131026) -> refunds WhatsApp credit and falls back to SMS template
  const msgId2 = await queueMessage(db, {
    tenantId: s.tenantId,
    templateId: waTpl,
    leadId: s.leadIds[1]!,
    values: { name: 'Sita', date: '17 Dec' },
    key: `wa-fallback:${randomUUID()}`,
  });
  assert.ok(msgId2);

  let smsSentBody: Record<string, unknown> | null = null;
  const fallbackFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('graph.facebook.com')) {
      return new Response(
        JSON.stringify({ error: { code: 131026, message: 'Message undeliverable: recipient not on WhatsApp' } }),
        { status: 400 },
      );
    }
    if (url.includes('api.plivo.com')) {
      smsSentBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ message_uuid: ['plivo-msg-1'], api_id: 'api-1' }), { status: 202 });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  await sendMessageJob(deps, s.tenantId, msgId2, { fetchFn: fallbackFetch });

  const [waRow2] = await db.query<{ status: string }>(`select status from messages where id = $1`, [msgId2]);
  assert.equal(waRow2?.status, 'failed');
  const [smsRow] = await db.query<{ id: string; channel: string; status: string; provider_message_id: string }>(
    `select id, channel, status, provider_message_id from messages where idempotency_key = $1`,
    [`fallback:${msgId2}`],
  );
  assert.equal(smsRow?.channel, 'sms');
  assert.equal(smsRow?.status, 'sent');
  assert.equal(smsRow?.provider_message_id, 'plivo-msg-1');
  assert.ok(smsSentBody);
  assert.equal((smsSentBody as { text?: string }).text, 'Hi Sita, your visit on 17 Dec is confirmed.');

  // Net credit spend for msgId2: WhatsApp charged + refunded (0 net) + SMS charged (1 net) => balAfter - 1
  const [balAfterFallback] = await db.query<{ left: number; extra: number }>(
    `select monthly_left as left, extra_left as extra from subscriptions where tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(balAfterFallback!.left + balAfterFallback!.extra, balAfter!.left - 1);

  // 3) Zero credits: fails with "no credits" without sending, and can be sent again after topup
  await db.query(`update subscriptions set monthly_left = 0, extra_left = 0 where tenant_id = $1`, [s.tenantId]);
  const msgId3 = await queueMessage(db, {
    tenantId: s.tenantId,
    templateId: waTpl,
    leadId: s.leadIds[0]!,
    callId: (
      await db.query<{ id: string }>(
        `insert into calls(tenant_id,direction,lead_id,agent_id,agent_version_id,phone_number_id,telephony_account_id,mission,customer_phone,status,answered_at)
         values($1,'outbound',$2,$3,$4,$5,$6,'invite','+919999999999','in_progress',now()) returning id`,
        [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
      )
    )[0]!.id,
    values: { name: 'Ravi', date: '18 Dec' },
    key: `wa-nocred:${randomUUID()}`,
  });
  assert.ok(msgId3);

  let calledWhenEmpty = false;
  await sendMessageJob(deps, s.tenantId, msgId3, {
    fetchFn: async () => {
      calledWhenEmpty = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(calledWhenEmpty, false);
  const [failedNoCred] = await db.query<{ status: string; error: string }>(`select status, error from messages where id = $1`, [msgId3]);
  assert.equal(failedNoCred?.status, 'failed');
  assert.equal(failedNoCred?.error, 'no credits');

  // Grant credits and retry -> sends successfully
  await db.query(`select app.grant_credits($1, 'topup', 5, 0, 'topup-retry-test')`, [s.tenantId]);
  await retryMessage(db, s.tenantId, msgId3);
  await sendMessageJob(deps, s.tenantId, msgId3, { fetchFn: okFetch });
  const [sentAfterTopup] = await db.query<{ status: string; error: string | null }>(`select status, error from messages where id = $1`, [msgId3]);
  assert.equal(sentAfterTopup?.status, 'sent');
  assert.equal(sentAfterTopup?.error, null);
});
