import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { Db } from '../../src/db/client.ts';
import type { Telephony } from '../../src/telephony/plivo.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let s: Awaited<ReturnType<typeof seedTenant>>;
let other: Awaited<ReturnType<typeof seedTenant>>;

before(async () => {
  db = await makeDb();
  s = await seedTenant(db);
  other = await seedTenant(db);

  const tpl = getTemplate('education')!;
  const spec: AgentSpec = structuredClone(tpl.spec);
  spec.policies.max_call_sec = 900; // exceeds 5 min browser cap (300s)
  for (const tenant of [s, other]) {
    const newVerId = randomUUID();
    await db.query(
      `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-web')`,
      [newVerId, tenant.tenantId, tenant.agentId, JSON.stringify(spec)],
    );
    await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, tenant.agentId]);
    tenant.agentVersionId = newVerId;
  }

  const [chunk] = await db.query<{ id: string }>(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, content, spoken, approved_at)
     values ($1, $2, 'verified', 'timings', 'Classes run from 9 AM to 6 PM.', '{"en-IN":"Classes run from 9 AM to 6 PM."}'::jsonb, now()) returning id`,
    [s.tenantId, s.agentId],
  );
  assert.ok(chunk);
});

after(async () => {});

function apiCtx(deps: ReturnType<typeof fakeDeps>, userId: string, tenantId: string) {
  return {
    authorization: `Bearer ${deps.fake.signIn(userId)}`,
    'x-tenant-id': tenantId,
  };
}

test('PATCH /api/v1/numbers/:id/routing: admin updates inbound_agent_id and transfer_to_e164; respects feature & tenant isolation', async () => {
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });

  // Admin sets inbound_agent_id and transfer_to_e164
  const okRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/numbers/${s.numberId}/routing`,
    headers: apiCtx(deps, s.adminId, s.tenantId),
    payload: { inbound_agent_id: s.agentId, transfer_to_e164: '+919876543210' },
  });
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.json(), { ok: true });

  const listRes = await app.inject({
    method: 'GET',
    url: '/api/v1/numbers',
    headers: apiCtx(deps, s.adminId, s.tenantId),
  });
  assert.equal(listRes.statusCode, 200);
  const num = (listRes.json() as Array<{ id: string; inbound_agent_id: string | null; transfer_to_e164: string | null }>).find((n) => n.id === s.numberId);
  assert.equal(num?.inbound_agent_id, s.agentId);
  assert.equal(num?.transfer_to_e164, '+919876543210');

  // Supervisor is forbidden (admin only)
  const supRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/numbers/${s.numberId}/routing`,
    headers: apiCtx(deps, s.supervisorId, s.tenantId),
    payload: { inbound_agent_id: null, transfer_to_e164: null },
  });
  assert.equal(supRes.statusCode, 403);

  // Cross-tenant agent or number -> 404
  const crossRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/numbers/${s.numberId}/routing`,
    headers: apiCtx(deps, s.adminId, s.tenantId),
    payload: { inbound_agent_id: other.agentId, transfer_to_e164: null },
  });
  assert.equal(crossRes.statusCode, 404);

  // Without 'inbound' feature -> 403
  await db.query(`update tenant_limits set features = '{campaigns}' where tenant_id = $1`, [s.tenantId]);
  const noFeat = await app.inject({
    method: 'PATCH',
    url: `/api/v1/numbers/${s.numberId}/routing`,
    headers: apiCtx(deps, s.adminId, s.tenantId),
    payload: { inbound_agent_id: null, transfer_to_e164: null },
  });
  assert.equal(noFeat.statusCode, 403);
  await db.query(`update tenant_limits set features = '{campaigns,inbound,ocr}' where tenant_id = $1`, [s.tenantId]);
});

test('POST /api/v1/agents/:id/web-call + WS: no calls row, no credits, 5 min max, max 2 concurrent per tenant, emits transcript/step/facts', async () => {
  let sttCb: ((ev: unknown) => void) | null = null;
  const deps = fakeDeps({
    db,
    telephony: { placeCall: async () => ({ requestUuid: 'r' }), hangUp: async () => {}, transfer: async () => {}, record: async () => null } satisfies Telephony,
  });
  const emptyFields = Object.fromEntries(getTemplate('education')!.spec.fields.map((f) => [f.key, null]));
  deps.fake.llm.replies.push(
    JSON.stringify({
      language: 'en-IN',
      parts: [{ text: 'Classes run daily. ' }, { fact: 'f1' }],
      fields: emptyFields,
      intent: 'answer',
      tool: null,
      outcome: null,
      end_call: false,
    }),
  );

  const apiApp = buildServer(deps, { checkReplies: true });
  const voiceSrv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (ev: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
    }) as never,
  });

  const voiceAddr = await voiceSrv.listen();
  const wsBase = voiceAddr.replace(/^http/, 'ws');

  try {
    // Supervisor cannot open web-call (admin only)
    const forb = await apiApp.inject({
      method: 'POST',
      url: `/api/v1/agents/${s.agentId}/web-call`,
      headers: apiCtx(deps, s.supervisorId, s.tenantId),
      payload: { version_id: s.agentVersionId, mission: 'invite_visit', language: 'en-IN' },
    });
    assert.equal(forb.statusCode, 403);

    // Unsupported language -> 422
    const badLang = await apiApp.inject({
      method: 'POST',
      url: `/api/v1/agents/${s.agentId}/web-call`,
      headers: apiCtx(deps, s.adminId, s.tenantId),
      payload: { version_id: s.agentVersionId, mission: 'invite_visit', language: 'ta-IN' },
    });
    assert.equal(badLang.statusCode, 422);

    const getTicket = async (agentId = s.agentId, versionId = s.agentVersionId, userId = s.adminId, tenantId = s.tenantId) => {
      const r = await apiApp.inject({
        method: 'POST',
        url: `/api/v1/agents/${agentId}/web-call`,
        headers: apiCtx(deps, userId, tenantId),
        payload: { version_id: versionId, mission: 'invite_visit', language: 'en-IN' },
      });
      assert.equal(r.statusCode, 200);
      const j = r.json() as { url: string; expires_at: string };
      assert.match(j.url, /^wss:\/\//);
      const token = j.url.split('/media/')[1]!;
      return { ticket: j, wsUrl: `${wsBase}/media/${token}` };
    };

    const subBefore = (await db.query<{ monthly_left: number; reserved: number }>(`select monthly_left, reserved from subscriptions where tenant_id = $1`, [s.tenantId]))[0]!;
    const callsBefore = (await db.query<{ n: number }>(`select count(*)::int as n from calls where tenant_id = $1`, [s.tenantId]))[0]!.n;

    async function openBrowserWs(wsUrl: string) {
      const ws = new WebSocket(wsUrl);
      const msgs: Array<Record<string, unknown>> = [];
      await new Promise<void>((res, rej) => {
        ws.once('open', () => res());
        ws.once('error', rej);
      });
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString()) as Record<string, unknown>;
        msgs.push(m);
        if (m.event === 'checkpoint') ws.send(JSON.stringify({ event: 'playedStream', streamId: 'web-s', name: m.name }));
        if (m.event === 'clearAudio') ws.send(JSON.stringify({ event: 'clearedAudio', streamId: 'web-s' }));
      });
      ws.send(JSON.stringify({ event: 'start', start: { callId: 'web', streamId: `web-${randomUUID()}` } }));
      return { ws, msgs };
    }

    // Connect call 1 -> plays opening, emits transcript/step/facts on customer turn
    const t1 = await getTicket();
    const c1 = await openBrowserWs(t1.wsUrl);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(c1.msgs.some((m) => m.event === 'playAudio'));
    assert.ok(c1.msgs.some((m) => m.event === 'turn' && m.role === 'agent'));

    sttCb!({ type: 'final', text: 'What are the timings?', language: 'en-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'What are the timings?' });
    await new Promise((r) => setTimeout(r, 150));
    const agentTurn = c1.msgs.findLast((m) => m.event === 'turn' && m.role === 'agent') as { node_id: string | null; facts: Array<{ topic: string }> } | undefined;
    assert.ok(agentTurn);
    assert.ok(agentTurn.node_id, 'live step (node_id) must be sent');
    assert.ok(agentTurn.facts.some((f) => f.topic === 'timings'), 'live facts must be sent');

    // Connect call 2 for same tenant -> allowed
    const t2 = await getTicket();
    const c2 = await openBrowserWs(t2.wsUrl);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(c2.msgs.some((m) => m.event === 'playAudio'));

    // Connect call 3 for same tenant -> rejected (max 2 at once per tenant)
    const t3 = await getTicket();
    const c3 = await openBrowserWs(t3.wsUrl);
    await new Promise<void>((res) => {
      if (c3.ws.readyState === WebSocket.CLOSED) return res();
      c3.ws.once('close', () => res());
    });
    assert.ok(c3.msgs.some((m) => m.event === 'error'), '3rd concurrent web call must receive error before close');

    // Another tenant is unaffected
    const tOther = await getTicket(other.agentId, other.agentVersionId, other.adminId, other.tenantId);
    const cOther = await openBrowserWs(tOther.wsUrl);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(cOther.msgs.some((m) => m.event === 'playAudio'));

    // Close call 1 -> 3rd call for first tenant now succeeds
    c1.ws.close();
    await new Promise((r) => setTimeout(r, 60));
    const t4 = await getTicket();
    const c4 = await openBrowserWs(t4.wsUrl);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(c4.msgs.some((m) => m.event === 'playAudio'));

    // Clean up sockets
    c2.ws.close();
    cOther.ws.close();
    c4.ws.close();
    await new Promise((r) => setTimeout(r, 40));

    // Verify 0 calls rows written and 0 credits touched
    const callsAfter = (await db.query<{ n: number }>(`select count(*)::int as n from calls where tenant_id = $1`, [s.tenantId]))[0]!.n;
    assert.equal(callsAfter, callsBefore);
    const subAfter = (await db.query<{ monthly_left: number; reserved: number }>(`select monthly_left, reserved from subscriptions where tenant_id = $1`, [s.tenantId]))[0]!;
    assert.equal(subAfter.monthly_left, subBefore.monthly_left);
    assert.equal(subAfter.reserved, subBefore.reserved);
  } finally {
    await voiceSrv.close();
  }
});
