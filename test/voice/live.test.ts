import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import { LiveCalls } from '../../src/contracts/api.ts';
import { LiveEvent, MonitorEvent } from '../../src/contracts/events.ts';
import type { Db } from '../../src/db/client.ts';
import { withTenant } from '../../src/db/tenant.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import type { Realtime } from '../../src/lib/deps.ts';
import type { Telephony } from '../../src/telephony/plivo.ts';
import { signStream } from '../../src/telephony/stream-token.ts';
import { LiveFeed } from '../../src/voice/live.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { createLiveConnection, createLiveStore } from '../../web/src/live.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let seeded: Awaited<ReturnType<typeof seedTenant>>;
let plivo: FakePlivo;

before(async () => {
  db = await makeDb();
  seeded = await seedTenant(db);
  plivo = new FakePlivo({ authId: `MA_${seeded.accountId.slice(0, 8)}`, authToken: 'secret-plivo-live-xyz' });

  const tpl = getTemplate('education')!;
  const newVerId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-live')`,
    [newVerId, seeded.tenantId, seeded.agentId, JSON.stringify(tpl.spec)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, seeded.agentId]);
  seeded.agentVersionId = newVerId;

  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, seeded.accountId]);
});

after(async () => {
  await plivo.stop().catch(() => {});
});

test('LiveFeed routes state to :live, words only to :monitor, strips phones, caps at 4 msg/s per call, and ignores Realtime errors', () => {
  const sent: Array<{ topic: string; event: string; payload: unknown }> = [];
  let nowMs = 1_700_000_000_000;
  const rt: Realtime = {
    broadcast(topic, event, payload) {
      sent.push({ topic, event, payload });
    },
  };

  const tenantId = randomUUID();
  const callId = randomUUID();
  const feed = new LiveFeed(rt, tenantId, callId, () => nowMs);

  feed.state('in_progress', null);
  feed.turn({ seq: 1, role: 'customer', text: 'Hello fees please', node_id: 'intro' });
  feed.state('speaking', null);
  feed.turn({ seq: 2, role: 'agent', text: 'Fees are 5000 rupees', node_id: 'fees' });

  // 5th and 6th messages within the same 1000 ms window must be dropped
  feed.state('listening', null);
  feed.turn({ seq: 3, role: 'customer', text: 'Okay thank you', node_id: 'fees' });

  assert.equal(sent.length, 4);
  assert.equal(sent[0]!.topic, `tenant:${tenantId}:live`);
  assert.equal(sent[0]!.event, 'call.state');
  LiveEvent.parse(sent[0]!.payload);
  assert.equal(sent[1]!.topic, `tenant:${tenantId}:monitor`);
  assert.equal(sent[1]!.event, 'call.turn');
  MonitorEvent.parse(sent[1]!.payload);

  // Words never appear on :live, and no event contains a phone field
  const livePayloads = sent.filter((m) => m.topic.endsWith(':live')).map((m) => JSON.stringify(m.payload));
  assert.ok(livePayloads.every((s) => !s.includes('Hello') && !s.includes('5000') && !s.includes('phone')));
  assert.ok(sent.every((m) => !('customer_phone' in (m.payload as object)) && !('phone' in (m.payload as object))));

  // Advancing 1000 ms frees the per-call window
  nowMs += 1000;
  feed.state('completed', 'booked');
  assert.equal(sent.length, 5);
  assert.equal((sent[4]!.payload as { status: string; outcome: string }).outcome, 'booked');

  // Realtime failure never throws or delays caller
  const brokenRt: Realtime = {
    broadcast() {
      throw new Error('realtime down');
    },
  };
  const safeFeed = new LiveFeed(brokenRt, tenantId, callId, () => nowMs);
  assert.doesNotThrow(() => {
    safeFeed.state('in_progress', null);
    safeFeed.turn({ seq: 1, role: 'customer', text: 'Hi', node_id: null });
  });
});

test('GET /api/v1/live scopes by tenant, masks phone & blanks last_text for telecaller/viewer, and RLS blocks telecaller from :monitor', async () => {
  const t = await seedTenant(db, { leads: 2 });
  const other = await seedTenant(db, { leads: 1 });
  const [telecaller] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`tc-live-${randomUUID().slice(0, 8)}@example.test`],
  );
  const [viewer] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`vw-live-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(
    `insert into memberships (tenant_id, user_id, role) values ($1, $2, 'telecaller'), ($1, $3, 'viewer')`,
    [t.tenantId, telecaller!.id, viewer!.id],
  );
  await db.query(`update leads set name = 'Kavya Reddy' where id = $1`, [t.leadIds[0]]);

  // Ensure RLS on realtime.messages blocks telecaller from :monitor while allowing :live and supervisor on :monitor
  await db.query(`insert into realtime.messages (extension, payload) values ('broadcast', '{}')`);
  await db.query(`grant select on realtime.messages to authenticated`);
  const hears = (uid: string, topic: string) =>
    withTenant(db, { userId: uid, tenantId: null }, async (tx) => {
      await tx.query(`select set_config('realtime.topic', $1, true)`, [topic]);
      return (await tx.query('select 1 from realtime.messages')).length === 1;
    });
  assert.equal(await hears(telecaller!.id, `tenant:${t.tenantId}:monitor`), false);
  assert.equal(await hears(viewer!.id, `tenant:${t.tenantId}:monitor`), false);
  assert.equal(await hears(t.supervisorId, `tenant:${t.tenantId}:monitor`), true);
  assert.equal(await hears(telecaller!.id, `tenant:${t.tenantId}:live`), true);

  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, 'Spring Intake', 'invite_visit', 'promotional', $2, $3, 'running') returning id`,
    [t.tenantId, t.agentId, t.numberId],
  );

  const [activeCall] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, $6, $7, 'invite_visit', '+919876543210', 'in_progress', now()) returning id`,
    [t.tenantId, camp!.id, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, node_id, started_ms)
     values ($1, $2, 1, 'agent', 'Hello Kavya!', 'intro', 100),
            ($1, $2, 2, 'customer', 'Tell me the timing please', 'timings_node', 1200)`,
    [t.tenantId, activeCall!.id],
  );
  // Transferring call assigned to another user (plus malformed metrics.transfer_user_id) and one assigned to telecaller
  const [otherTxCall] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, transfer_reason, metrics, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919876543288', 'transferring', 'Asked for discount', '{"transfer_summary":"Other caller secret words","transfer_user_id":"not-a-uuid"}'::jsonb, now()) returning id`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  const [ownTxCall] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, transfer_reason, metrics, answered_at
     ) values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919876543277', 'transferring', 'Wants Saturday slot', $6::jsonb, now()) returning id`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, JSON.stringify({ transfer_summary: 'Own transfer summary', transfer_user_id: telecaller!.id })],
  );
  // Completed call must not show in /live
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status
     ) values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919876543299', 'completed')`,
    [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  // Other tenant's active call must not leak
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status
     ) values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919876500000', 'in_progress')`,
    [other.tenantId, other.agentId, other.agentVersionId, other.numberId, other.accountId],
  );

  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${deps.fake.signIn(uid)}`, 'x-tenant-id': t.tenantId });

  const supRes = await app.inject({ method: 'GET', url: '/api/v1/live', headers: h(t.supervisorId) });
  assert.equal(supRes.statusCode, 200, supRes.body);
  const supLive = LiveCalls.parse(supRes.json());
  assert.equal(supLive.active, 3);
  assert.equal(supLive.capacity, 10); // Growth plan max_concurrent_calls
  assert.equal(supLive.items.length, 3);
  const supActive = supLive.items.find((x) => x.id === activeCall!.id)!;
  assert.equal(supActive.customer_phone, '+919876543210');
  assert.equal(supActive.node_id, 'timings_node');
  assert.equal(supActive.last_text, 'Tell me the timing please');
  assert.ok(supActive.answered_at);

  const tcRes = await app.inject({ method: 'GET', url: '/api/v1/live', headers: h(telecaller!.id) });
  assert.equal(tcRes.statusCode, 200, tcRes.body);
  const tcBody = LiveCalls.parse(tcRes.json());
  assert.equal(tcBody.items.length, 3);
  assert.ok(tcBody.items.every((x) => x.last_text === null && x.customer_phone.includes('*')));
  assert.ok(!tcRes.body.includes('9876543210'));
  assert.ok(!tcRes.body.includes('Tell me the timing'));
  assert.ok(!tcRes.body.includes('Other caller secret words'));
  assert.equal(tcBody.items.find((x) => x.id === otherTxCall!.id)!.summary, null);
  assert.equal(tcBody.items.find((x) => x.id === otherTxCall!.id)!.transfer_reason, null);
  assert.equal(tcBody.items.find((x) => x.id === ownTxCall!.id)!.summary, 'Own transfer summary');
  assert.equal(tcBody.items.find((x) => x.id === ownTxCall!.id)!.transfer_reason, 'Wants Saturday slot');

  const vwRes = await app.inject({ method: 'GET', url: '/api/v1/live', headers: h(viewer!.id) });
  assert.equal(vwRes.statusCode, 200, vwRes.body);
  const vwBody = LiveCalls.parse(vwRes.json());
  assert.equal(vwBody.items.length, 3);
  assert.ok(vwBody.items.every((x) => x.last_text === null && x.summary === null && x.transfer_reason === null && x.customer_phone.includes('*')));
  assert.ok(!vwRes.body.includes('Own transfer summary'));
  assert.ok(!vwRes.body.includes('Other caller secret words'));
});

test('voice server emits LiveFeed events during call and never breaks when Realtime throws', async () => {
  const callId = randomUUID();
  const phone = `+9198765${String(Math.floor(Math.random() * 90000) + 10000)}`;
  await db.query(
    `insert into public.calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', 'ringing')`,
    [callId, seeded.tenantId, phone, seeded.accountId, seeded.numberId, seeded.agentId, seeded.agentVersionId],
  );

  const telephony: Telephony = {
    placeCall: async () => ({ requestUuid: 'req-live' }),
    hangUp: async () => {},
    transfer: async () => {},
    record: async () => null,
  };
  const deps = fakeDeps({ db, telephony });
  let shouldThrow = false;
  const origBroadcast = deps.realtime.broadcast;
  deps.realtime.broadcast = (topic, event, payload) => {
    if (shouldThrow) throw new Error('boom');
    origBroadcast(topic, event, payload);
  };

  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    workerId: `voice-live-${randomUUID().slice(0, 6)}`,
    hangupGraceMs: 50,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: (() => ({ write() {}, setLanguage() {}, close() {}, seconds: () => 0 })) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
  });

  const addr = await srv.listen();
  try {
    const token = signStream(deps.env.STREAM_SIGNING_KEY, callId, deps.now());
    const ws = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${token}`, { callId, streamId: 'stream-live-1' });
    await ws.waitFor((list) => list.some((m) => m.event === 'playAudio'));
    await ws.waitFor((list) => list.some((m) => m.event === 'checkpoint'));

    // Even when Realtime fails mid-call, call ends cleanly
    shouldThrow = true;
    ws.sendEvent({ event: 'stop' });
    await new Promise((r) => ws.ws.once('close', r));

    const liveEvents = deps.fake.realtime.filter((m) => m.topic === `tenant:${seeded.tenantId}:live`);
    const monitorEvents = deps.fake.realtime.filter((m) => m.topic === `tenant:${seeded.tenantId}:monitor`);
    assert.ok(liveEvents.some((m) => m.event === 'call.state' && (m.payload as { call_id: string }).call_id === callId));
    assert.ok(liveEvents.every((m) => LiveEvent.safeParse(m.payload).success && !JSON.stringify(m.payload).includes(phone)));
    assert.ok(monitorEvents.every((m) => MonitorEvent.safeParse(m.payload).success && !JSON.stringify(m.payload).includes(phone)));
  } finally {
    await srv.close();
  }
});

test('web/src/live.ts reloads GET /live after a reconnect and continues receiving events', async () => {
  const tenantId = randomUUID();
  const callId1 = randomUUID();
  const callId2 = randomUUID();
  const nowIso = '2026-12-14T10:00:00.000Z';

  const snap1 = LiveCalls.parse({
    capacity: 10,
    active: 1,
    items: [
      {
        id: callId1,
        direction: 'outbound',
        customer_phone: '+919876543210',
        lead_name: 'Asha',
        status: 'in_progress',
        outcome: null,
        language: 'en-IN',
        intent: null,
        interest_score: null,
        summary: null,
        duration_sec: null,
        quality: null,
        agent_name: 'Ira',
        mission: 'invite_visit',
        campaign_name: 'Camp 1',
        created_at: nowIso,
        answered_at: nowIso,
        node_id: 'intro',
        last_text: 'Hello Asha',
      },
    ],
  });
  const snap2 = LiveCalls.parse({
    capacity: 10,
    active: 1,
    items: [
      {
        ...snap1.items[0]!,
        id: callId2,
        lead_name: 'Vikram',
        node_id: 'fees',
        last_text: 'Missed during disconnect',
      },
    ],
  });

  let fetchCount = 0;
  let handlers: { onState(ev: unknown): void; onTurn(ev: unknown): void; onSubscribed(): void; onDisconnected(): void } | null = null;
  let unsubscribed = false;

  const store = createLiveStore();
  const conn = createLiveConnection({
    tenantId,
    canMonitor: true,
    fetchLive: async () => (++fetchCount === 1 ? snap1 : snap2),
    subscribe: (h) => {
      handlers = h;
      h.onSubscribed();
      return () => {
        unsubscribed = true;
      };
    },
    onSnapshot: (d) => store.setSnapshot(d),
    onStateEvent: (e) => store.applyState(e),
    onTurnEvent: (e) => store.applyTurn(e),
    onStatus: (ok) => store.setConnected(ok),
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 1);
  assert.equal(store.snapshot().items[0]!.id, callId1);
  assert.equal(store.snapshot().connected, true);

  handlers!.onTurn({
    type: 'call.turn',
    call_id: callId1,
    seq: 2,
    role: 'customer',
    text: 'Yes tell me',
    node_id: 'details',
    at: nowIso,
  });
  assert.equal(store.snapshot().items[0]!.last_text, 'Yes tell me');
  assert.equal(store.snapshot().items[0]!.node_id, 'details');

  // Drop and reconnect -> must reload GET /live and continue
  handlers!.onDisconnected();
  assert.equal(store.snapshot().connected, false);
  handlers!.onSubscribed();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetchCount, 2);
  assert.equal(store.snapshot().connected, true);
  assert.equal(store.snapshot().items[0]!.id, callId2);
  assert.equal(store.snapshot().items[0]!.last_text, 'Missed during disconnect');

  assert.equal(store.applyState({
    type: 'call.state',
    call_id: callId2,
    status: 'transferring',
    outcome: null,
    at: nowIso,
  }), true);
  assert.equal(store.snapshot().items[0]!.status, 'transferring');
  assert.equal(store.applyState({
    type: 'call.state',
    call_id: callId2,
    status: 'in_progress',
    outcome: null,
    at: nowIso,
  }), true);

  conn.stop();
  assert.equal(unsubscribed, true);
});
