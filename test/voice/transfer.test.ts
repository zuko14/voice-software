import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { Db } from '../../src/db/client.ts';
import { billCall } from '../../src/dialer/billing.ts';
import { finalizeCall } from '../../src/dialer/finalize.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import type { Telephony } from '../../src/telephony/plivo.ts';
import { signStream } from '../../src/telephony/stream-token.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { chooseTarget } from '../../src/voice/tools/transfer.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let plivo: FakePlivo;

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_TRANSFER_TEST', authToken: 'secret-transfer-token' });
  await plivo.start();
});

after(async () => {
  await plivo.stop().catch(() => {});
});

async function setupSeeded(over?: Parameters<typeof seedTenant>[1] & { transferTo?: string | null }) {
  const s = await seedTenant(db, over);
  const tpl = getTemplate('education')!;
  const spec = AgentSpec.parse({
    ...tpl.spec,
    turn_taking: { ...tpl.spec.turn_taking, hello_wait_ms: 0 },
    transfer: {
      enabled: true,
      to: over?.transferTo !== undefined ? over.transferTo : '+919899999999',
      when: ['customer asks for a human'],
    },
  });
  for (const node of spec.missions[0]!.flow) {
    if (!node.tools.includes('transfer_to_human')) node.tools.push('transfer_to_human');
  }
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(spec), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  const authId = `MA_TX_${s.accountId.slice(0, 8)}`;
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(
    `insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`,
    [cipher],
  );
  await db.query(
    `update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`,
    [authId, sec!.id, s.accountId],
  );

  return { ...s, spec };
}

function makeTurnJson(
  spec: AgentSpec,
  o: {
    parts?: Array<{ line: string } | { text: string }>;
    fields?: Record<string, string | null>;
    intent?: string;
    tool?: { name: string; args: Record<string, string> } | null;
    outcome?: string | null;
    end_call?: boolean;
  },
) {
  const baseFields = Object.fromEntries(spec.fields.map((f) => [f.key, null as string | null]));
  return JSON.stringify({
    language: 'en-IN',
    parts: o.parts ?? [{ text: 'Okay.' }],
    fields: { ...baseFields, ...(o.fields ?? {}) },
    intent: o.intent ?? 'answer',
    tool: o.tool ?? null,
    outcome: o.outcome ?? null,
    end_call: o.end_call ?? false,
  });
}

function fakeSttWithSpeech(phrases: string[]) {
  let idx = 0;
  return (() => {
    let cb: ((e: unknown) => void) | null = null;
    let pushed = 0;
    return {
      write() {
        pushed++;
        if (pushed === 2 && idx < phrases.length && cb) {
          const text = phrases[idx++]!;
          cb({ type: 'speech_start' });
          cb({ type: 'partial', text });
          cb({ type: 'final', text, language: 'en-IN', confidence: 0.95 });
          cb({ type: 'end_of_turn', text });
        }
      },
      setLanguage() {},
      close() {},
      seconds: () => 5,
      onEvent(fn: (e: unknown) => void) { cb = fn; },
    };
  }) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt;
}

test('chooseTarget respects priority order: requested -> longest-idle available telecaller -> number fallback -> agent fallback -> null', async () => {
  const s = await setupSeeded({ leads: 1 });
  const specNoFallback = AgentSpec.parse({
    ...s.spec,
    transfer: { enabled: true, to: null, when: [] },
  });

  // 1. Nothing configured and no available telecaller -> null
  assert.equal(
    await chooseTarget(db, { tenantId: s.tenantId, spec: specNoFallback, phoneNumberId: s.numberId }),
    null,
  );

  // 2. Agent fallback used when number fallback & telecallers absent
  const agentPick = await chooseTarget(db, { tenantId: s.tenantId, spec: s.spec, phoneNumberId: s.numberId });
  assert.deepEqual(agentPick, { to: '+919899999999', userId: null });

  // 3. Number fallback beats agent fallback
  await db.query(`update phone_numbers set transfer_to_e164 = '+919888888888' where id = $1`, [s.numberId]);
  const numPick = await chooseTarget(db, { tenantId: s.tenantId, spec: s.spec, phoneNumberId: s.numberId });
  assert.deepEqual(numPick, { to: '+919888888888', userId: null });

  // 4. Available telecaller beats number & agent fallbacks; longest-idle wins
  const [tc1] = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [`tc1-${randomUUID().slice(0, 6)}@example.test`]);
  const [tc2] = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [`tc2-${randomUUID().slice(0, 6)}@example.test`]);
  const [tc3] = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [`tc3-${randomUUID().slice(0, 6)}@example.test`]);
  await db.query(
    `insert into user_profiles (user_id, full_name, phone_e164, must_change_password)
     values ($1, 'TC One', '+919811111111', false),
            ($2, 'TC Two', '+919822222222', false),
            ($3, 'TC Three', '+919833333333', false)`,
    [tc1!.id, tc2!.id, tc3!.id],
  );
  await db.query(
    `insert into memberships (tenant_id, user_id, role, available_for_transfer)
     values ($1, $2, 'telecaller', true),
            ($1, $3, 'telecaller', true),
            ($1, $4, 'telecaller', false)`,
    [s.tenantId, tc1!.id, tc2!.id, tc3!.id],
  );

  // Give tc1 a recent ended transfer (10:05) and tc2 an older ended transfer (10:00) -> tc2 idle longest!
  await db.query(
    `insert into calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
                        mission, customer_phone, status, transfer_to_e164, ended_at)
     values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919870000001', 'completed', '+919811111111', '2026-12-14T10:05:00Z'),
            ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919870000002', 'completed', '+919822222222', '2026-12-14T10:00:00Z')`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );

  const tcPick = await chooseTarget(db, { tenantId: s.tenantId, spec: s.spec, phoneNumberId: s.numberId });
  assert.deepEqual(tcPick, { to: '+919822222222', userId: tc2!.id });

  // If tc2 is currently on a transferring call, tc1 wins instead
  const [activeTx] = await db.query<{ id: string }>(
    `insert into calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
                        mission, customer_phone, status, transfer_to_e164)
     values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919870000003', 'transferring', '+919822222222') returning id`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  const tcPickBusy = await chooseTarget(db, { tenantId: s.tenantId, spec: s.spec, phoneNumberId: s.numberId });
  assert.deepEqual(tcPickBusy, { to: '+919811111111', userId: tc1!.id });
  await db.query(`update calls set status = 'completed', ended_at = now() where id = $1`, [activeTx!.id]);

  // 5. Requested number beats everything
  const reqPick = await chooseTarget(db, {
    tenantId: s.tenantId,
    spec: s.spec,
    phoneNumberId: s.numberId,
    requested: '+919877777777',
  });
  assert.deepEqual(reqPick, { to: '+919877777777', userId: null });
});

test('full transfer flow: Live summary before answer, playedStream -> Telephony.transfer -> /transfer <Dial> -> /dial-done completed -> single credit settle & transfer_leg cost', async () => {
  const s = await setupSeeded({ leads: 1 });
  const [tc] = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [`tc-live-${randomUUID().slice(0, 6)}@example.test`]);
  await db.query(`insert into user_profiles (user_id, full_name, phone_e164, must_change_password) values ($1, 'Priya', '+919844444444', false)`, [tc!.id]);
  await db.query(`insert into memberships (tenant_id, user_id, role, available_for_transfer) values ($1, $2, 'telecaller', true)`, [s.tenantId, tc!.id]);

  const [callRow] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543299', 'plivo-a-leg-1', 'ringing') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  const callId = callRow!.id;
  await db.query(`select app.reserve_call($1, 300)`, [callId]);

  const transferCalls: Array<{ accountId: string; callUuid: string; callId: string }> = [];
  const telephony: Telephony = {
    placeCall: async () => ({ requestUuid: 'req-tx' }),
    hangUp: async () => {},
    transfer: async (accountId, callUuid, cid) => {
      transferCalls.push({ accountId, callUuid, callId: cid });
    },
    record: async (_acc, uuid) => {
      if (uuid === 'plivo-a-leg-1') {
        return { call_uuid: 'plivo-a-leg-1', bill_duration: 185, total_amount: '1.3300', end_time: new Date().toISOString() };
      }
      if (uuid === 'plivo-b-leg-1') {
        return { call_uuid: 'plivo-b-leg-1', bill_duration: 120, total_amount: '0.7600', end_time: new Date().toISOString() };
      }
      return null;
    },
  };

  const deps = fakeDeps({ db, telephony });
  deps.fake.llm.replies.push(
    makeTurnJson(s.spec, {
      parts: [{ text: 'Sure, let me connect you.' }],
      intent: 'request_human',
      tool: { name: 'transfer_to_human', args: { reason: 'wants fee details from advisor' } },
    }),
  );

  const apiApp = buildServer(deps, { checkReplies: true });
  let sttCb: ((e: unknown) => void) | null = null;
  const srv2 = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 5 };
    }) as never,
  });

  const addr = await srv2.listen();
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: addr };

  try {
    const token = signStream(deps.env.STREAM_SIGNING_KEY, callId, deps.now());
    // Disable autoAck so we can verify Telephony.transfer is NOT called until after playedStream!
    const ws = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${token}`, {
      callId,
      streamId: 'stream-tx-full',
      autoAck: false,
    });
    await ws.waitFor((list) => list.some((m) => m.event === 'checkpoint'));
    // Ack opening
    const openCk = ws.received.find((m) => m.event === 'checkpoint')!;
    if (openCk.event === 'checkpoint') ws.sendEvent({ event: 'playedStream', streamId: 'stream-tx-full', name: openCk.name });

    // Customer asks for a human
    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'partial', text: 'Connect me to a person please' });
    sttCb!({ type: 'final', text: 'Connect me to a person please', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Connect me to a person please' });

    // Wait for the transfer line checkpoint
    await ws.waitFor((list) => list.filter((m) => m.event === 'checkpoint').length >= 3);

    // BEFORE playedStream: Telephony.transfer MUST NOT have been called yet!
    assert.equal(transferCalls.length, 0);

    // Telecaller checks GET /api/v1/live BEFORE answering -> sees transferring + summary!
    const liveRes = await apiApp.inject({
      method: 'GET',
      url: '/api/v1/live',
      headers: { authorization: `Bearer ${deps.fake.signIn(tc!.id)}`, 'x-tenant-id': s.tenantId },
    });
    assert.equal(liveRes.statusCode, 200, liveRes.body);
    const liveJson = liveRes.json() as { items: Array<{ id: string; status: string; summary: string | null; last_text: string | null }> };
    assert.equal(liveJson.items.length, 1);
    assert.equal(liveJson.items[0]!.status, 'transferring');
    assert.ok(liveJson.items[0]!.summary && liveJson.items[0]!.summary.includes('wants fee details'));
    assert.equal(liveJson.items[0]!.last_text, null);

    // Now send playedStream for the pending checkpoints -> Telephony.transfer fires!
    for (const m of ws.received) {
      if (m.event === 'checkpoint') {
        ws.sendEvent({ event: 'playedStream', streamId: 'stream-tx-full', name: m.name });
      }
    }
    const txDeadline = Date.now() + 2000;
    while (Date.now() < txDeadline && transferCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(transferCalls, [{ accountId: s.accountId, callUuid: 'plivo-a-leg-1', callId }]);

    // Wait slightly past hangupGraceMs (40 ms) to verify hangUp fallback does NOT fire during transfer
    await new Promise((r) => setTimeout(r, 80));

    // Plivo hits POST /plivo/:account/transfer?c=:callId -> receives <Dial> with our Plivo number as callerId!
    const [numRow] = await db.query<{ e164: string }>(`select e164 from phone_numbers where id = $1`, [s.numberId]);
    const txXmlRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/transfer?c=${callId}`,
      params: { CallUUID: 'plivo-a-leg-1', From: '+919876543299', To: numRow!.e164 },
    });
    assert.equal(txXmlRes.status, 200);
    assert.match(txXmlRes.headers.get('content-type') ?? '', /application\/xml/);
    assert.match(txXmlRes.text, new RegExp(`<Dial callerId="${numRow!.e164.replace('+', '\\+')}" timeout="25"`));
    assert.match(txXmlRes.text, /<Number>\+919844444444<\/Number>/);
    assert.ok(!txXmlRes.text.includes('+919876543299')); // never customer's phone as callerId!

    // Unknown or ended call -> <Hangup/>
    const unkXmlRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/transfer?c=${randomUUID()}`,
      params: { CallUUID: 'plivo-unknown' },
    });
    assert.equal(unkXmlRes.status, 200);
    assert.equal(unkXmlRes.text, '<Response><Hangup/></Response>');

    // Plivo hits POST /plivo/:account/dial-done?c=:callId with DialStatus=completed and DialBLegUUID
    const doneRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${callId}`,
      params: {
        CallUUID: 'plivo-a-leg-1',
        DialStatus: 'completed',
        DialBLegUUID: 'plivo-b-leg-1',
      },
    });
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.text, '<Response><Hangup/></Response>');

    // Now /transfer on an ended call returns <Hangup/>
    const endedTxRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/transfer?c=${callId}`,
      params: { CallUUID: 'plivo-a-leg-1' },
    });
    assert.equal(endedTxRes.text, '<Response><Hangup/></Response>');

    // Billing settles whole call credits once AND creates transfer_leg cost row
    await db.query(`update telephony_accounts set amount_currency = 'INR' where id = $1`, [s.accountId]);
    const billed = await billCall(deps, callId, 1);
    assert.equal(billed.final, true);
    assert.equal(billed.credits, 7); // ceil(185 / 30) = 7 credits for full call including transfer time

    const costRows = await db.query<{ purpose: string; idempotency_key: string; cost_paise: number }>(
      `select purpose, idempotency_key, cost_paise from provider_cost_events where call_id = $1 order by idempotency_key`,
      [callId],
    );
    assert.ok(costRows.some((r) => r.purpose === 'call' && r.idempotency_key === 'plivo:plivo-a-leg-1'));
    assert.ok(costRows.some((r) => r.purpose === 'transfer_leg' && r.idempotency_key === 'plivo:plivo-b-leg-1' && r.cost_paise === 76));

    await ws.close();
  } finally {
    await srv2.close();
  }
});

test('nobody available: transfer_to_human declines and agent books a callback with a time', async () => {
  const s = await setupSeeded({ leads: 1, transferTo: null });
  await db.query(`update phone_numbers set transfer_to_e164 = null where id = $1`, [s.numberId]);

  const [callRow] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543288', 'plivo-none-1', 'ringing') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  const callId = callRow!.id;
  await db.query(`select app.reserve_call($1, 300)`, [callId]);

  const transferCalls: string[] = [];
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async (_a, u) => { transferCalls.push(u); },
      record: async () => null,
    },
  });
  const futureTime = `${new Date(deps.now().getTime() + 86_400_000).toISOString().slice(0, 10)}T18:00`;
  deps.fake.llm.replies.push(
    // Turn 1: tries to transfer
    makeTurnJson(s.spec, {
      parts: [{ text: 'Let me check if someone is available.' }],
      intent: 'request_human',
      tool: { name: 'transfer_to_human', args: { reason: 'wants advisor' } },
    }),
    // Turn 1 round 2 (after tool returns ok: false): apologises and asks for callback time
    makeTurnJson(s.spec, {
      parts: [{ text: 'No one is available right now. What time can we call you back?' }],
      intent: 'request_human',
      outcome: null,
      end_call: false,
    }),
    // Turn 2: customer gives time -> books callback
    makeTurnJson(s.spec, {
      parts: [{ line: 'team_callback' }],
      fields: { callback_time: futureTime },
      intent: 'request_callback',
      outcome: 'callback',
      end_call: true,
    }),
    // finalizeCall summary JSON
    JSON.stringify({
      intent: 'request_human',
      interest_score: 75,
      sentiment: 'neutral',
      summary: 'Caller asked for a human advisor, none available, requested callback at 6 pm.',
      next_action: 'Call back at 6 pm',
      reread: { ...Object.fromEntries(s.spec.fields.map((f) => [f.key, null])), callback_time: futureTime },
    }),
  );

  let sttCb: ((e: unknown) => void) | null = null;
  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 5 };
    }) as never,
  });
  const addr = await srv.listen();

  try {
    const token = signStream(deps.env.STREAM_SIGNING_KEY, callId, deps.now());
    const ws = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${token}`, { callId, streamId: 'stream-none' });
    await ws.waitFor((list) => list.some((m) => m.event === 'playAudio'));

    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'I want to talk to someone', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'I want to talk to someone' });

    // Wait for tool round 2 reply
    await new Promise((r) => setTimeout(r, 150));
    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'Call me at 6 pm today', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Call me at 6 pm today' });

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const [c] = await db.query<{ status: string }>(`select status from calls where id = $1`, [callId]);
      if (c?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(transferCalls.length, 0);
    const [done] = await db.query<{ outcome: string | null; transfer_to_e164: string | null; fields: Record<string, string> }>(
      `select outcome, transfer_to_e164, fields from calls where id = $1`,
      [callId],
    );
    assert.equal(done!.outcome, 'callback');
    assert.equal(done!.transfer_to_e164, null);
    assert.ok(done!.fields.callback_time?.endsWith('T18:00'));

    await finalizeCall(deps, callId);
    const tasks = await db.query<{ kind: string }>(`select kind from tasks where call_id = $1`, [callId]);
    assert.ok(tasks.some((t) => t.kind === 'hot_lead'));

    await ws.close();
  } finally {
    await srv.close();
  }
});

test('nobody answers in 25 s (dial-done no-answer/busy): resets stream_id = null, reopens conversation with team_callback opening, and books callback', async () => {
  const s = await setupSeeded({ leads: 1 });
  const [callRow] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, fields
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543277', 'plivo-noans-1', 'transferring', '{"area":"Madhapur"}'::jsonb) returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  const callId = callRow!.id;
  await db.query(`update calls set stream_id = 'old-stream', transfer_to_e164 = '+919899999999' where id = $1`, [callId]);
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, language, started_ms)
     values ($1, $2, 1, 'agent', 'Hello!', 'en-IN', 0),
            ($1, $2, 2, 'customer', 'Connect me to someone', 'en-IN', 1200)`,
    [s.tenantId, callId],
  );

  const deps = fakeDeps({
    db,
    telephony: { placeCall: async () => ({ requestUuid: 'r' }), hangUp: async () => {}, transfer: async () => {}, record: async () => null },
  });
  const futureTime2 = `${new Date(deps.now().getTime() + 86_400_000).toISOString().slice(0, 10)}T17:00`;
  deps.fake.llm.replies.push(
    makeTurnJson(s.spec, {
      parts: [{ text: 'I have scheduled a callback for 5 pm tomorrow.' }],
      fields: { callback_time: futureTime2 },
      intent: 'request_callback',
      outcome: 'callback',
      end_call: true,
    }),
  );

  let sttCb: ((e: unknown) => void) | null = null;
  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 5 };
    }) as never,
  });
  const addr = await srv.listen();
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: addr };

  try {
    // 1. Plivo sends dial-done with DialStatus = 'no-answer'
    const res = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${callId}`,
      params: { CallUUID: 'plivo-noans-1', DialStatus: 'no-answer', DialBLegUUID: 'plivo-b-noans' },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/xml/);
    const m = /<Stream[^>]*>([^<]+)<\/Stream>/.exec(res.text);
    assert.ok(m, `Expected <Stream> XML, got: ${res.text}`);
    const wsUrl = m[1]!;

    const [afterDialDone] = await db.query<{ stream_id: string | null; status: string }>(
      `select stream_id, status from calls where id = $1`,
      [callId],
    );
    assert.equal(afterDialDone!.stream_id, null);
    assert.equal(afterDialDone!.status, 'in_progress');

    // 2. Plivo connects the new <Stream> WebSocket
    const ws = await plivo.connectStream(wsUrl, { callId, streamId: 'stream-resumed-1' });
    await ws.waitFor((list) => list.some((x) => x.event === 'checkpoint'));

    // Customer says callback time
    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'Tomorrow at 5 pm', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Tomorrow at 5 pm' });

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const [c] = await db.query<{ status: string }>(`select status from calls where id = $1`, [callId]);
      if (c?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const turns = await db.query<{ seq: number; role: string; text: string }>(
      `select seq, role, text from call_turns where call_id = $1 order by seq asc`,
      [callId],
    );
    // Should contain seq 1, 2 (prior), plus seq 3 (team_callback opening), seq 4 (customer), seq 5 (agent)
    assert.ok(turns.length >= 4);
    assert.equal(turns[2]!.seq, 3);
    assert.equal(turns[2]!.text, s.spec.lines.team_callback!.text['en-IN']);

    const [done] = await db.query<{ outcome: string | null; fields: Record<string, string> }>(
      `select outcome, fields from calls where id = $1`,
      [callId],
    );
    assert.equal(done!.outcome, 'callback');
    assert.equal(done!.fields.area, 'Madhapur');
    assert.ok(done!.fields.callback_time?.endsWith('T17:00'));

    await ws.close();
  } finally {
    await srv.close();
  }
});

test('customer hanging up while ringing ends everything once and never reopens stream', async () => {
  const s = await setupSeeded({ leads: 1 });
  const [callRow] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, transfer_to_e164
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543266', 'plivo-hangring-1', 'transferring', '+919899999999') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  const callId = callRow!.id;

  const deps = fakeDeps({ db });
  const srv = buildVoiceServer(deps, { registry: new CallRegistry(10) });
  const addr = await srv.listen();
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: addr };

  try {
    // /hangup arrives while ringing -> marks terminal and enqueues finalize once
    const hRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/hangup`,
      params: { CallUUID: 'plivo-hangring-1', HangupCauseCode: '4000', Duration: '28' },
    });
    assert.equal(hRes.status, 200);

    // Late dial-done arrives with DialStatus=no-answer + DialBLegUUID -> returns Hangup XML (never reopens stream!) and still saves B-leg UUID
    const ddRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${callId}`,
      params: { CallUUID: 'plivo-hangring-1', DialStatus: 'no-answer', DialBLegUUID: 'plivo-b-late-1' },
    });
    assert.equal(ddRes.status, 200);
    assert.equal(ddRes.text, '<Response><Hangup/></Response>');

    const [c] = await db.query<{ status: string; metrics: { dial_b_leg_uuid?: string } }>(
      `select status, metrics from calls where id = $1`,
      [callId],
    );
    assert.equal(c!.status, 'completed');
    assert.equal(c!.metrics.dial_b_leg_uuid, 'plivo-b-late-1');

    const jobs = await db.query<{ id: string }>(`select id from job_queue where kind = 'calls.finalize' and payload->>'call_id' = $1`, [callId]);
    assert.equal(jobs.length, 1);

    // Also test reverse case: dial-done with DialStatus='cancel' arrives before /hangup
    const [call2] = await db.query<{ id: string }>(
      `insert into calls (
         tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
         mission, customer_phone, provider_call_uuid, status, transfer_to_e164
       ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543267', 'plivo-hangring-2', 'transferring', '+919899999999') returning id`,
      [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
    );
    const dd2 = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${call2!.id}`,
      params: { CallUUID: 'plivo-hangring-2', DialStatus: 'cancel' },
    });
    assert.equal(dd2.status, 200);
    assert.equal(dd2.text, '<Response><Hangup/></Response>');

    const h2 = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/hangup`,
      params: { CallUUID: 'plivo-hangring-2', HangupCauseCode: '1000', Duration: '15' },
    });
    assert.equal(h2.status, 200);

    const jobs2 = await db.query<{ id: string }>(`select id from job_queue where kind = 'calls.finalize' and payload->>'call_id' = $1`, [call2!.id]);
    assert.equal(jobs2.length, 1);
  } finally {
    await srv.close();
  }
});

test('less than 60 s reserved blocks transfer and books callback; customer hangup before playedStream skips Telephony.transfer', async () => {
  // 1. Low credits (< 60 s available) -> refuses transfer and books callback
  const s = await setupSeeded({ leads: 1 });
  await db.query(`update subscriptions set monthly_left = 0, extra_left = 1, reserved = 0 where tenant_id = $1`, [s.tenantId]);
  const [lowCall] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543250', 'plivo-low-1', 'ringing') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  await db.query(`select app.reserve_call($1, 60)`, [lowCall!.id]); // 1 credit = 30s? wait: 2 credits/pulse = 60s -> with 1 credit reserved/left, secs=60

  const txCalled: string[] = [];
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async (_a, u) => { txCalled.push(u); },
      record: async () => null,
    },
  });
  let clockMs = deps.now().getTime();
  deps.now = () => new Date(clockMs);

  const futureTime = `${new Date(clockMs + 86_400_000).toISOString().slice(0, 10)}T16:00`;
  deps.fake.llm.replies.push(
    makeTurnJson(s.spec, {
      parts: [{ text: 'Let me check.' }],
      intent: 'request_human',
      tool: { name: 'transfer_to_human', args: { reason: 'wants human' } },
    }),
    makeTurnJson(s.spec, {
      parts: [{ text: 'Please share a good time for a callback.' }],
      intent: 'request_human',
      outcome: 'callback',
      fields: { callback_time: futureTime },
      end_call: true,
    }),
  );

  let sttCb: ((e: unknown) => void) | null = null;
  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 5 };
    }) as never,
  });
  const addr = await srv.listen();

  try {
    const token = signStream(deps.env.STREAM_SIGNING_KEY, lowCall!.id, deps.now());
    const ws = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${token}`, {
      callId: lowCall!.id,
      streamId: 'stream-low-1',
    });
    await ws.waitFor((l) => l.some((m) => m.event === 'checkpoint'));

    // Customer asks for human with < 60 s reserved (reserve_call returns 60, elapsed=5 -> 55 < 60? Wait: reserve_call uses Date.now inside CallSession #clock, so test < 60s via 0 credits remaining after reserve)
    // Drain extra_left to 0 and set reserved_credits=0 on a second call, or set max_call_seconds=60 and reserve 1 credit -> secs=60 -> elapsed=0 -> wait: make extra_left=0 before reserve?
    // Even simpler: use clockMs? No, CallSession uses DEFAULT_CLOCK for elapsedSec unless passed. Instead, if subscriptions has monthly_left=0, extra_left=0 -> reserve_call returns null (< 60s)!
    await db.query(`update calls set credits_settled_at = now() where id = $1`, [lowCall!.id]); // reserve_call returns null when settled or 0 credits!
    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'Talk to human', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Talk to human' });

    const d1 = Date.now() + 2000;
    while (Date.now() < d1) {
      const [c] = await db.query<{ status: string }>(`select status from calls where id = $1`, [lowCall!.id]);
      if (c?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(txCalled.length, 0);
    const [doneLow] = await db.query<{ outcome: string | null }>(`select outcome from calls where id = $1`, [lowCall!.id]);
    assert.equal(doneLow!.outcome, 'callback');
    await ws.close();

    // 2. Customer sends stop BEFORE playedStream for transfer line -> Telephony.transfer is NOT called
    const [abortCall] = await db.query<{ id: string }>(
      `insert into calls (
         tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
         mission, customer_phone, provider_call_uuid, status
       ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543251', 'plivo-abort-tx', 'ringing') returning id`,
      [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
    );
    await db.query(`update subscriptions set extra_left = 100, reserved = 0 where tenant_id = $1`, [s.tenantId]);
    await db.query(`select app.reserve_call($1, 300)`, [abortCall!.id]);
    deps.fake.llm.replies.push(
      makeTurnJson(s.spec, {
        parts: [{ text: 'Connecting now.' }],
        intent: 'request_human',
        tool: { name: 'transfer_to_human', args: { reason: 'wants human' } },
      }),
    );

    const tok2 = signStream(deps.env.STREAM_SIGNING_KEY, abortCall!.id, deps.now());
    const ws2 = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tok2}`, {
      callId: abortCall!.id,
      streamId: 'stream-abort-tx',
      autoAck: false,
    });
    await ws2.waitFor((l) => l.some((m) => m.event === 'checkpoint'));
    const openCk = ws2.received.find((m) => m.event === 'checkpoint')!;
    if (openCk.event === 'checkpoint') ws2.sendEvent({ event: 'playedStream', streamId: 'stream-abort-tx', name: openCk.name });

    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'Transfer me', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Transfer me' });

    await ws2.waitFor((l) => l.filter((m) => m.event === 'checkpoint').length >= 3);
    // Customer hangs up (stop) BEFORE playedStream for transfer line
    ws2.sendEvent({ event: 'stop', streamId: 'stream-abort-tx' });
    const d2 = Date.now() + 2000;
    while (Date.now() < d2) {
      const [c] = await db.query<{ status: string }>(`select status from calls where id = $1`, [abortCall!.id]);
      if (c?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(txCalled.length, 0);
    await ws2.close();
  } finally {
    await srv.close();
  }
});

test('dial-done completed with CallStatus=completed emits call.transferred; /hangup races resolve accurately', async () => {
  const s = await setupSeeded({ leads: 2 });
  await db.query(`update tenant_limits set features = array_append(features, 'webhooks') where tenant_id = $1`, [s.tenantId]);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('webhook_signing', 'whsec_test') returning id`);
  await db.query(
    `insert into webhook_endpoints (tenant_id, url, events, secret_id, enabled)
     values ($1, 'https://crm.example.test/hook', array['call.transferred'], $2, true)`,
    [s.tenantId, sec!.id],
  );
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, kind, mission, purpose, agent_id, phone_number_id, status)
     values ($1, 'Tx Race Camp', 'bulk', 'invite_visit', 'promotional', $2, $3, 'running') returning id`,
    [s.tenantId, s.agentId, s.numberId],
  );
  const [cl1] = await db.query<{ id: string }>(
    `insert into campaign_leads (tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $2, $3, 'in_call', 1) returning id`,
    [s.tenantId, camp!.id, s.leadIds[0]],
  );
  const [cl2] = await db.query<{ id: string }>(
    `insert into campaign_leads (tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $2, $3, 'in_call', 1) returning id`,
    [s.tenantId, camp!.id, s.leadIds[1]],
  );

  // Case 1: DialStatus='completed' AND CallStatus='completed' (standard Plivo bridged hangup)
  const [c1] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id,
       phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid,
       status, outcome, transfer_to_e164, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, 'invite_visit', '+919876543211', 'plivo-race-1',
               'transferring', 'transferred', '+919899999999', now() - interval '60 seconds') returning id`,
    [s.tenantId, camp!.id, cl1!.id, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  await db.query(`update campaign_leads set last_call_id = $1 where id = $2`, [c1!.id, cl1!.id]);

  // Case 2: /hangup wins race on a completed transfer, then dial-done(completed) arrives
  const [c2] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id,
       phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid,
       status, outcome, transfer_to_e164, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, 'invite_visit', '+919876543212', 'plivo-race-2',
               'transferring', 'transferred', '+919899999999', now() - interval '60 seconds') returning id`,
    [s.tenantId, camp!.id, cl2!.id, s.leadIds[1], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );
  await db.query(`update campaign_leads set last_call_id = $1 where id = $2`, [c2!.id, cl2!.id]);

  // Case 3: Customer hangs up while ringing (outcome was 'transferred' from sink.finish) and /hangup arrives first
  const [c3] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, outcome, transfer_to_e164, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543213', 'plivo-race-3',
               'transferring', 'transferred', '+919899999999', now() - interval '20 seconds') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, s.agentVersionId, s.numberId, s.accountId],
  );

  const deps = fakeDeps({ db });
  const srv = buildVoiceServer(deps, { registry: new CallRegistry(10) });
  const addr = await srv.listen();
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: addr };

  try {
    const r1 = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${c1!.id}`,
      params: { CallUUID: 'plivo-race-1', CallStatus: 'completed', DialStatus: 'completed', DialBLegUUID: 'b-race-1' },
    });
    assert.equal(r1.status, 200);
    const [row1] = await db.query<{ outcome: string | null }>(`select outcome from calls where id = $1`, [c1!.id]);
    assert.equal(row1!.outcome, 'transferred');
    const [cl1After] = await db.query<{ state: string }>(`select state from campaign_leads where id = $1`, [cl1!.id]);
    assert.equal(cl1After!.state, 'done');
    const wh1 = await db.query<{ id: string }>(
      `select id from webhook_deliveries where event = 'call.transferred' and payload->'data'->>'call_id' = $1`,
      [c1!.id],
    );
    assert.equal(wh1.length, 1);

    // Case 2: /hangup arrives first, then dial-done(completed)
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/hangup`,
      params: { CallUUID: 'plivo-race-2', HangupCauseCode: '4000', Duration: '60' },
    });
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${c2!.id}`,
      params: { CallUUID: 'plivo-race-2', CallStatus: 'completed', DialStatus: 'completed', DialBLegUUID: 'b-race-2' },
    });
    const [row2] = await db.query<{ outcome: string | null }>(`select outcome from calls where id = $1`, [c2!.id]);
    assert.equal(row2!.outcome, 'transferred');
    const [cl2After] = await db.query<{ state: string }>(`select state from campaign_leads where id = $1`, [cl2!.id]);
    assert.equal(cl2After!.state, 'done');
    const wh2 = await db.query<{ id: string }>(
      `select id from webhook_deliveries where event = 'call.transferred' and payload->'data'->>'call_id' = $1`,
      [c2!.id],
    );
    assert.equal(wh2.length, 1);

    // Case 3: /hangup arrives while ringing -> outcome must NOT stay 'transferred'
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/hangup`,
      params: { CallUUID: 'plivo-race-3', HangupCauseCode: '1000', Duration: '20' },
    });
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${c3!.id}`,
      params: { CallUUID: 'plivo-race-3', DialStatus: 'cancel' },
    });
    const [row3] = await db.query<{ outcome: string | null }>(`select outcome from calls where id = $1`, [c3!.id]);
    assert.notEqual(row3!.outcome, 'transferred');
  } finally {
    await srv.close();
  }
});

test('supervisor transfer with explicit `to` works even when spec.transfer.enabled is false; customer speech during transfer line does not cancel transfer; warm-brain dial-done resume works', async () => {
  const s = await setupSeeded({ leads: 1, transferTo: null });
  const disabledSpec = AgentSpec.parse({
    ...s.spec,
    transfer: { enabled: false, to: null, when: [] },
  });
  const disabledVerId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 3, 'published', $4, $5)`,
    [disabledVerId, s.tenantId, s.agentId, JSON.stringify(disabledSpec), `h-${disabledVerId.slice(0, 8)}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [disabledVerId, s.agentId]);

  const [callRow] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543241', 'plivo-sup-1', 'ringing') returning id`,
    [s.tenantId, s.leadIds[0], s.agentId, disabledVerId, s.numberId, s.accountId],
  );
  await db.query(`select app.reserve_call($1, 300)`, [callRow!.id]);

  const transferCalls: Array<{ accountId: string; callUuid: string; callId: string }> = [];
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async (a, u, c) => { transferCalls.push({ accountId: a, callUuid: u, callId: c }); },
      record: async () => null,
    },
  });
  const registry = new CallRegistry(10);
  let sttCb: ((e: unknown) => void) | null = null;
  const srv = buildVoiceServer(deps, {
    registry,
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 5 };
    }) as never,
  });
  const addr = await srv.listen();
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: addr };

  try {
    // 1. Supervisor commands transfer with explicit `to` on a spec with transfer.enabled=false
    const tok1 = signStream(deps.env.STREAM_SIGNING_KEY, callRow!.id, deps.now());
    const ws1 = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tok1}`, {
      callId: callRow!.id,
      streamId: 'stream-sup-1',
      autoAck: false,
    });
    await ws1.waitFor((l) => l.some((m) => m.event === 'checkpoint'));
    const ck1 = ws1.received.find((m) => m.event === 'checkpoint')!;
    if (ck1.event === 'checkpoint') ws1.sendEvent({ event: 'playedStream', streamId: 'stream-sup-1', name: ck1.name });

    const session = registry.get(callRow!.id)!;
    assert.equal(session.command({ command: 'transfer', to: '+919800000099' }), 'ok');

    await ws1.waitFor((l) => l.filter((m) => m.event === 'checkpoint').length >= 2);
    // Customer talks (barge-in attempt) while transfer line is playing -> must NOT abort transfer!
    sttCb!({ type: 'partial', text: 'Wait hello are you still there' });
    sttCb!({ type: 'final', text: 'Wait hello are you still there', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Wait hello are you still there' });
    await new Promise((r) => setTimeout(r, 30));

    for (const m of ws1.received) {
      if (m.event === 'checkpoint') ws1.sendEvent({ event: 'playedStream', streamId: 'stream-sup-1', name: m.name });
    }
    const txDeadline = Date.now() + 2000;
    while (Date.now() < txDeadline && transferCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(transferCalls, [{ accountId: s.accountId, callUuid: 'plivo-sup-1', callId: callRow!.id }]);
    await ws1.close();

    // 2. Warm-brain dial-done resumption (warmedBrains already contains disabledVerId from step 1!)
    const ddRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/dial-done?c=${callRow!.id}`,
      params: { CallUUID: 'plivo-sup-1', DialStatus: 'no-answer' },
    });
    const m = /<Stream[^>]*>([^<]+)<\/Stream>/.exec(ddRes.text);
    assert.ok(m);

    const futureTime = `${new Date(deps.now().getTime() + 86_400_000).toISOString().slice(0, 10)}T15:00`;
    deps.fake.llm.replies.push(
      makeTurnJson(disabledSpec, {
        parts: [{ text: 'Callback scheduled for 3 pm tomorrow.' }],
        fields: { callback_time: futureTime },
        intent: 'request_callback',
        outcome: 'callback',
        end_call: true,
      }),
    );

    const ws2 = await plivo.connectStream(m[1]!, { callId: callRow!.id, streamId: 'stream-sup-resumed' });
    await ws2.waitFor((l) => l.some((x) => x.event === 'checkpoint'));
    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'Call me tomorrow at 3 pm', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'Call me tomorrow at 3 pm' });

    const doneDeadline = Date.now() + 2000;
    while (Date.now() < doneDeadline) {
      const [c] = await db.query<{ status: string }>(`select status from calls where id = $1`, [callRow!.id]);
      if (c?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const turns = await db.query<{ seq: number; text: string }>(`select seq, text from call_turns where call_id = $1 order by seq asc`, [callRow!.id]);
    assert.ok(turns.some((t) => t.text === disabledSpec.lines.team_callback!.text['en-IN']), 'warm-brain resume must play and persist team_callback');
    await ws2.close();
  } finally {
    await srv.close();
  }
});
