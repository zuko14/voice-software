import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { PlivoCallback } from '../../src/contracts/plivo.ts';
import type { Db } from '../../src/db/client.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import type { Telephony } from '../../src/telephony/plivo.ts';
import { resolveInbound } from '../../src/voice/inbound.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

let db: Db;
let plivo: FakePlivo;

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_INBOUND_TEST', authToken: 'inbound-secret-token-xyz' });
});

after(async () => {
  await plivo.stop().catch(() => {});
});

async function setupTenant(over: {
  features?: string[];
  maxConcurrent?: number;
  reservedLines?: number;
  credits?: number;
  zeroMode?: 'grace' | 'message';
  graceCredits?: number;
  tenantStatus?: 'active' | 'suspended';
  assignInboundAgent?: boolean;
  createAgent?: boolean;
  specMutate?: (spec: AgentSpec) => void;
} = {}) {
  const s = await seedTenant(db, { leads: 2 });
  const inboundNumber = `+9140${String(Math.floor(10000000 + Math.random() * 89999999))}`;

  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [`MA_${s.accountId.slice(0, 8)}`, sec!.id, s.accountId]);

  // Configure education template with both an outbound-capable & inbound-default mission
  const tpl = getTemplate('education')!;
  const spec: AgentSpec = structuredClone(tpl.spec);
  // Ensure invite_visit is direction: both and default_inbound: false, and add a dedicated inbound mission with default_inbound: true
  spec.missions[0]!.direction = 'both';
  spec.missions[0]!.default_inbound = false;
  spec.missions.push({
    id: 'general_enquiry',
    label: 'General enquiry',
    direction: 'inbound',
    purpose: 'service',
    objective: 'Answer caller questions about classes and timings',
    opening: 'opening',
    flow: [{ id: 'help_caller', goal: 'Ask how we can help today', when: [], collects: [], say: [], tools: [], answer_kind: 'free', max_asks: 2 }],
    outcomes: ['visit_booked', 'callback'],
    default_inbound: true,
  });
  // Add lines_busy in en-IN and te-IN so language tests can distinguish them
  spec.lines.lines_busy = {
    who: 'engine',
    text: {
      'en-IN': 'All our lines are busy right now. We will call you back soon.',
      'te-IN': 'ప్రస్తుతం మా లైన్లు అన్నీ బిజీగా ఉన్నాయి. మేము త్వరలో తిరిగి కాల్ చేస్తాము.',
      'hi-IN': 'अभी हमारी सभी लाइनें व्यस्त हैं। हम जल्द ही वापस कॉल करेंगे।',
    },
  };
  over.specMutate?.(spec);

  if (over.createAgent === false) {
    await db.query(`update agents set live_version_id = null where id = $1`, [s.agentId]);
    await db.query(`delete from agent_versions where agent_id = $1`, [s.agentId]);
    await db.query(`delete from agents where id = $1`, [s.agentId]);
  } else {
    const newVerId = randomUUID();
    await db.query(
      `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-inb')`,
      [newVerId, s.tenantId, s.agentId, JSON.stringify(spec)],
    );
    await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, s.agentId]);
    s.agentVersionId = newVerId;
  }

  const [num] = await db.query<{ id: string }>(
    `insert into phone_numbers (telephony_account_id, tenant_id, e164, series, purpose, inbound_agent_id)
     values ($1, $2, $3, 'landline', 'inbound', $4) returning id`,
    [s.accountId, s.tenantId, inboundNumber, over.assignInboundAgent === false || over.createAgent === false ? null : s.agentId],
  );

  if (over.tenantStatus) {
    await db.query(`update tenants set status = $1 where id = $2`, [over.tenantStatus, s.tenantId]);
  }
  await db.query(
    `update tenant_limits set
       max_concurrent_calls = coalesce($2, max_concurrent_calls),
       inbound_reserved_lines = coalesce($3, inbound_reserved_lines),
       features = coalesce($4, features)
     where tenant_id = $1`,
    [s.tenantId, over.maxConcurrent ?? null, over.reservedLines ?? null, over.features ?? null],
  );
  if (over.credits !== undefined || over.zeroMode !== undefined || over.graceCredits !== undefined) {
    await db.query(
      `update subscriptions set
         monthly_left = coalesce($2, monthly_left),
         extra_left = case when $2 is not null then 0 else extra_left end,
         inbound_zero_mode = coalesce($3, inbound_zero_mode),
         inbound_grace_credits = coalesce($4, inbound_grace_credits)
       where tenant_id = $1`,
      [s.tenantId, over.credits ?? null, over.zeroMode ?? null, over.graceCredits ?? null],
    );
  }

  return { ...s, inboundNumber, inboundNumberId: num!.id, spec };
}

function makeCallback(from: string, to: string, callUuid = `cu-${randomUUID()}`): PlivoCallback {
  return { CallUUID: callUuid, From: from, To: to, Direction: 'inbound', CallStatus: 'in-progress' };
}

test('resolveInbound: mission selection follows 05 §3.1 (7-day outbound both non-dnc vs default_inbound)', async () => {
  const t = await setupTenant();
  const deps = fakeDeps({ db, now: () => new Date('2026-12-13T10:00:00Z') });

  // Lead 0: called 2 days ago on 'invite_visit' (direction: both, outcome: 'callback') -> uses 'invite_visit'
  const lead0Phone = `+919876500101`;
  const [lead0] = await db.query<{ id: string }>(
    `insert into leads (tenant_id, phone_e164, name, language) values ($1, $2, 'Asha', 'te-IN') returning id`,
    [t.tenantId, lead0Phone],
  );
  await db.query(
    `insert into calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, summary, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', $7, 'completed', 'callback', 'Asked to call back after checking schedule', '2026-12-11T10:00:00Z')`,
    [t.tenantId, lead0!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId, lead0Phone],
  );
  const r0 = await resolveInbound(deps, t.accountId, makeCallback(lead0Phone, t.inboundNumber));
  assert.equal(r0.busy, null);
  assert.equal(r0.mission, 'invite_visit');
  assert.ok(r0.maxSeconds >= 60);

  // Lead 1: called 9 days ago -> falls back to default_inbound ('general_enquiry')
  const lead1Phone = `+919876500102`;
  const [lead1] = await db.query<{ id: string }>(
    `insert into leads (tenant_id, phone_e164, name) values ($1, $2, 'Ravi') returning id`,
    [t.tenantId, lead1Phone],
  );
  await db.query(
    `insert into calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', $7, 'completed', 'callback', '2026-12-04T10:00:00Z')`,
    [t.tenantId, lead1!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId, lead1Phone],
  );
  const r1 = await resolveInbound(deps, t.accountId, makeCallback(lead1Phone, t.inboundNumber));
  assert.equal(r1.busy, null);
  assert.equal(r1.mission, 'answer_phone');

  // Lead 2: called 1 day ago, outcome 'dnc' -> falls back to default_inbound
  const lead2Phone = `+919876500103`;
  const [lead2] = await db.query<{ id: string }>(
    `insert into leads (tenant_id, phone_e164, name) values ($1, $2, 'Kiran') returning id`,
    [t.tenantId, lead2Phone],
  );
  await db.query(
    `insert into calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', $7, 'completed', 'dnc', '2026-12-12T10:00:00Z')`,
    [t.tenantId, lead2!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId, lead2Phone],
  );
  const r2 = await resolveInbound(deps, t.accountId, makeCallback(lead2Phone, t.inboundNumber));
  assert.equal(r2.mission, 'answer_phone');
});

test('resolveInbound: new caller creates digital_inquiry lead; hidden caller id still gets conversation; repeated answer creates one row', async () => {
  const t = await setupTenant();
  const deps = fakeDeps({ db });

  // New caller
  const newPhone = '+919876500201';
  const callUuid = `cu-repeat-${randomUUID()}`;
  const r1 = await resolveInbound(deps, t.accountId, makeCallback(newPhone, t.inboundNumber, callUuid));
  assert.equal(r1.busy, null);
  const [lead] = await db.query<{ id: string; consent_basis: string; consent_proof: string }>(
    `select id, consent_basis, consent_proof from leads where tenant_id = $1 and phone_e164 = $2`,
    [t.tenantId, newPhone],
  );
  assert.ok(lead);
  assert.equal(lead.consent_basis, 'digital_inquiry');
  assert.equal(lead.consent_proof, `inbound call ${r1.callId}`);

  // Repeated answer with same CallUUID -> same callId, single calls row
  const r2 = await resolveInbound(deps, t.accountId, makeCallback(newPhone, t.inboundNumber, callUuid));
  assert.equal(r2.callId, r1.callId);
  const calls = await db.query<{ id: string }>(`select id from calls where provider_call_uuid = $1`, [callUuid]);
  assert.equal(calls.length, 1);

  // Hidden caller id ('anonymous' / empty)
  const rAnon = await resolveInbound(deps, t.accountId, makeCallback('anonymous', t.inboundNumber));
  assert.equal(rAnon.busy, null);
  const [anonCall] = await db.query<{ customer_phone: string; lead_id: string | null }>(
    `select customer_phone, lead_id from calls where id = $1`,
    [rAnon.callId],
  );
  assert.equal(anonCall!.customer_phone, 'anonymous');
  assert.equal(anonCall!.lead_id, null);
});

test('resolveInbound: reserved lines serve inbound callers; exceeding max_concurrent_calls gives capacity + callback task', async () => {
  const t = await setupTenant({ maxConcurrent: 3, reservedLines: 1 });
  const deps = fakeDeps({ db });

  // 2 active outbound calls leave 1 reserved inbound line free
  for (let i = 0; i < 2; i++) {
    await db.query(
      `insert into calls (tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
       values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', $6, 'in_progress')`,
      [t.tenantId, t.agentId, t.agentVersionId, t.numberId, t.accountId, `+91987650030${i}`],
    );
  }
  const okRes = await resolveInbound(deps, t.accountId, makeCallback('+919876500310', t.inboundNumber));
  assert.equal(okRes.busy, null);

  // Now 3 active calls (2 outbound + 1 inbound) == max_concurrent_calls -> capacity busy
  const capRes = await resolveInbound(deps, t.accountId, makeCallback('+919876500311', t.inboundNumber));
  assert.equal(capRes.busy, 'capacity');
  const tasks = await db.query<{ kind: string; call_id: string }>(`select kind, call_id from tasks where tenant_id = $1 and call_id = $2`, [t.tenantId, capRes.callId]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.kind, 'callback');
});

test('resolveInbound: grace credits serve caller then lines_busy at 0 credits; suspended and missing inbound feature -> busy + callback task', async () => {
  // Grace mode: 0 credits, grace = 10 -> 1st inbound call served, once reserved >= 10 -> credits busy
  const tGrace = await setupTenant({ credits: 0, zeroMode: 'grace', graceCredits: 10 });
  const deps = fakeDeps({ db });

  const inGrace = await resolveInbound(deps, tGrace.accountId, makeCallback('+919876500401', tGrace.inboundNumber));
  assert.equal(inGrace.busy, null);
  assert.ok(inGrace.maxSeconds >= 60);

  // That call reserved 10 credits (full 300s @ 1 credit/30s = 10), so next call exceeds grace -> credits busy, 0 credits used
  const outGrace = await resolveInbound(deps, tGrace.accountId, makeCallback('+919876500402', tGrace.inboundNumber));
  assert.equal(outGrace.busy, 'credits');
  const [cRow] = await db.query<{ credits_used: number | null }>(`select credits_used from calls where id = $1`, [outGrace.callId]);
  assert.equal(cRow!.credits_used, 0);
  const tRow = await db.query<{ kind: string }>(`select kind from tasks where call_id = $1`, [outGrace.callId]);
  assert.equal(tRow[0]?.kind, 'callback');

  // Suspended tenant -> suspended
  const tSusp = await setupTenant({ tenantStatus: 'suspended' });
  const rSusp = await resolveInbound(deps, tSusp.accountId, makeCallback('+919876500403', tSusp.inboundNumber));
  assert.equal(rSusp.busy, 'suspended');
  assert.equal((await db.query(`select 1 from tasks where call_id = $1 and kind = 'callback'`, [rSusp.callId])).length, 1);

  // Plan without 'inbound' feature -> no_agent
  const tNoFeat = await setupTenant({ features: ['campaigns'] });
  const rNoFeat = await resolveInbound(deps, tNoFeat.accountId, makeCallback('+919876500404', tNoFeat.inboundNumber));
  assert.equal(rNoFeat.busy, 'no_agent');
  assert.equal((await db.query(`select 1 from tasks where call_id = $1 and kind = 'callback'`, [rNoFeat.callId])).length, 1);
});

test('voice server inbound end-to-end: known caller gets name/summary/language; busy plays lines_busy in caller language within 10s', async () => {
  const t = await setupTenant({ credits: 0, zeroMode: 'message' });
  const callerPhone = '+919876500501';
  const [lead] = await db.query<{ id: string }>(
    `insert into leads (tenant_id, phone_e164, name, language) values ($1, $2, 'Sita', 'te-IN') returning id`,
    [t.tenantId, callerPhone],
  );
  await db.query(
    `insert into calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, summary, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', $7, 'completed', 'callback', 'Interested in weekend batch', now() - interval '1 day')`,
    [t.tenantId, lead!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId, callerPhone],
  );

  const ttsBodies: string[] = [];
  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => null,
    },
  });
  const emptyFields = Object.fromEntries(t.spec.fields.map((f) => [f.key, null]));
  deps.fake.llm.replies.push(
    JSON.stringify({ language: 'te-IN', parts: [{ text: 'తప్పకుండా అండి.' }], fields: emptyFields, intent: 'answer', tool: null, outcome: null, end_call: false }),
  );

  let sttCb: ((ev: unknown) => void) | null = null;
  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async (_url, init) => {
      ttsBodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 });
    },
    openStt: ((o: { onEvent: (ev: unknown) => void }) => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
    }) as never,
  });
  const addr = await srv.listen();
  const wsBase = addr.replace(/^http/, 'ws');

  try {
    // 1. Busy (credits=0, zeroMode='message') -> answers with <Stream>, speaks Telugu lines_busy, closes < 10s (even without autoAck)
    const busyAns = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${t.accountId}/answer`,
      publicUrl: `https://voice.example.test/plivo/${t.accountId}/answer`,
      params: { CallUUID: 'cu-busy-1', From: callerPhone, To: t.inboundNumber, Direction: 'inbound' },
    });
    assert.equal(busyAns.status, 200);
    assert.match(busyAns.text, /<Stream[^>]*>wss:\/\/[^/]+\/media\/([^<]+)<\/Stream>/);
    const busyTok = /\/media\/([^<]+)/.exec(busyAns.text)![1]!;
    const t0 = Date.now();
    const wsBusy = await plivo.connectStream(`${wsBase}/media/${busyTok}`, { callId: 'cu-busy-1', autoAck: false });
    await wsBusy.waitFor((l) => l.some((m) => m.event === 'checkpoint'));
    assert.ok(wsBusy.audioBytes > 0);
    await new Promise((r) => wsBusy.ws.once('close', r));
    assert.ok(Date.now() - t0 < 10_000, 'busy call must end within 10s');
    assert.ok(ttsBodies.some((b) => b.includes(t.spec.lines.lines_busy!.text['te-IN']!)), 'lines_busy must be in caller language te-IN');

    // 2. Give credits and call again -> normal conversation with lead name, previous summary, calling back context, and te-IN language
    await db.query(`update subscriptions set monthly_left = 100 where tenant_id = $1`, [t.tenantId]);
    ttsBodies.length = 0;
    const okAns = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${t.accountId}/answer`,
      publicUrl: `https://voice.example.test/plivo/${t.accountId}/answer`,
      params: { CallUUID: 'cu-ok-1', From: callerPhone, To: t.inboundNumber, Direction: 'inbound' },
    });
    assert.equal(okAns.status, 200);
    const okTok = /\/media\/([^<]+)/.exec(okAns.text)![1]!;
    const wsOk = await plivo.connectStream(`${wsBase}/media/${okTok}`, { callId: 'cu-ok-1' });
    await wsOk.waitFor((l) => l.some((m) => m.event === 'playAudio'));
    assert.ok(ttsBodies.some((b) => b.includes('te-IN') || b.includes(t.spec.lines.opening!.text['te-IN']!)));

    // Trigger one customer turn so LLM sees CallInfo context
    sttCb!({ type: 'final', text: 'అవును చెప్పండి.', language: 'te-IN', confidence: 0.95 });
    sttCb!({ type: 'end_of_turn', text: 'అవును చెప్పండి.' });
    await new Promise((r) => setTimeout(r, 120));
    const call0 = deps.fake.llm.calls.find(
      (c) => (c as { cost?: { purpose?: string } }).cost?.purpose === 'voice_turn',
    ) as { messages: Array<{ content: string }> } | undefined;
    assert.ok(call0, 'expected LLM stream call');
    const joined = call0.messages.map((m) => String(m.content)).join('\n');
    assert.match(joined, /Sita/);
    assert.match(joined, /Interested in weekend batch/);
    assert.match(joined, /calling back about/i);
    await wsOk.close();
  } finally {
    await srv.close();
  }
});
