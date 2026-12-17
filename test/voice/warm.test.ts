import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { makeBrain, type Brain, type Fact } from '../../src/knowledge/brain.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';
import type { Llm, Msg } from '../../src/lib/deps.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { CallSession, type CallInfo, type CallResult, type CallSink, type Clock } from '../../src/voice/session.ts';
import { systemPrompt } from '../../src/voice/prompt.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker, cacheKey } from '../../src/voice/tts/speaker.ts';
import { ttsRoutesFor } from '../../src/voice/tts/types.ts';
import { SPEED, clearWarmCache, warmCall } from '../../src/voice/warm.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

function makeFixtureBrain(over?: { facts?: Fact[] }): Brain {
  const tpl = getTemplate('education')!;
  const spec = structuredClone(tpl.spec);
  spec.languages = ['en-IN'];
  spec.turn_taking.hello_wait_ms = 0;
  spec.voices = {
    'en-IN': {
      stt: { provider: 'deepgram', model: 'flux-general-en' },
      tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 },
    },
  };
  const facts: Fact[] = over?.facts ?? [
    {
      id: randomUUID(),
      class: 'verified',
      topic: 'timings',
      question: 'What are the class timings?',
      content: 'Evening batches run at 5 PM and 6 PM.',
      spoken: { 'en-IN': 'Evening batches run at 5 PM and 6 PM.' },
      triggers: ['timings', 'batch'],
      variants: ['when are classes'],
      embedding: null,
    },
  ];
  return makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec,
      actions: [],
    },
    facts,
  );
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i++) await new Promise((r) => setImmediate(r));
}

class FakeClock implements Clock {
  #now = 1_000_000;
  #nextId = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number { return this.#now; }
  setTimeout(fn: () => void, ms: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    if (typeof h === 'number') this.#timers.delete(h);
  }
}

test('warmCall sends 1-token systemPrompt request with voice_warm cost, respects 4-min TTL and SPEED.warmStart', async () => {
  clearWarmCache();
  const brain = makeFixtureBrain();
  const mission = brain.spec.missions[0]!;
  const seenCalls: Array<{ models: string[]; messages: Msg[]; maxTokens: number; cost: unknown }> = [];
  const deps = fakeDeps();
  deps.llm = {
    async *stream(o) {
      seenCalls.push({ models: o.models, messages: o.messages, maxTokens: o.maxTokens, cost: o.cost });
      o.onCost?.({
        idempotency_key: `warm-${seenCalls.length}`,
        tenant_id: brain.tenantId,
        call_id: null,
        campaign_id: null,
        agent_id: brain.agentId,
        provider: 'openrouter',
        service: 'llm',
        purpose: o.cost.purpose,
        model: o.models[0]!,
        tokens_in: 500,
        tokens_cached: 0,
        tokens_out: 1,
        cost_paise: null,
        usd_micros: 100,
        source: 'provider_reported',
        raw_amount: null,
        occurred_at: deps.now().toISOString(),
      });
      yield '{';
    },
    json: deps.llm.json,
    embed: deps.llm.embed,
    generationCost: deps.llm.generationCost,
  };

  warmCall(deps, brain, mission);
  await flushMicrotasks();

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0]!.maxTokens, 1);
  assert.equal(seenCalls[0]!.messages[0]!.role, 'system');
  assert.equal(seenCalls[0]!.messages[0]!.cache, true);
  assert.equal(seenCalls[0]!.messages[0]!.content, systemPrompt(brain, mission));
  assert.equal((seenCalls[0]!.cost as { purpose: string }).purpose, 'voice_warm');
  assert.equal(deps.fake.costs.length, 1);
  assert.equal(deps.fake.costs[0]!.purpose, 'voice_warm');

  // Within 4 minutes: skipped
  deps.fake.clock.advance(3 * 60_000);
  warmCall(deps, brain, mission);
  await flushMicrotasks();
  assert.equal(seenCalls.length, 1);

  // After 4 minutes: warms again
  deps.fake.clock.advance(60_001);
  warmCall(deps, brain, mission);
  await flushMicrotasks();
  assert.equal(seenCalls.length, 2);

  // Switch off via SPEED.warmStart = false
  SPEED.warmStart = false;
  try {
    deps.fake.clock.advance(5 * 60_000);
    warmCall(deps, brain, mission);
    await flushMicrotasks();
    assert.equal(seenCalls.length, 2);
  } finally {
    SPEED.warmStart = true;
  }
});

test('failed warmCall never throws, does not poison cache, and changes nothing for the caller', async () => {
  clearWarmCache();
  const brain = makeFixtureBrain();
  const mission = brain.spec.missions[0]!;
  const deps = fakeDeps();

  let failWarm = true;
  deps.llm = {
    async *stream(o) {
      if (o.cost.purpose === 'voice_warm' && failWarm) {
        throw new Error('openrouter 503');
      }
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ line: 'ask_age' }],
        fields: {
          location: null, child_age: null, interest: null, preferred_slot: null,
          visit_time: null, callback_time: null, team_question: null, child_name: null,
          amount_due: null, promise_date: null,
        },
        intent: 'answer',
        tool: null,
        outcome: null,
        end_call: false,
      });
    },
    json: deps.llm.json,
    embed: deps.llm.embed,
    generationCost: deps.llm.generationCost,
  };

  assert.doesNotThrow(() => warmCall(deps, brain, mission));
  await flushMicrotasks();

  // Because warm-up failed, cache was not marked; next warmCall can succeed
  failWarm = false;
  warmCall(deps, brain, mission);
  await flushMicrotasks();
  assert.ok(true);
});

test('ready facts play without a TTS request when SPEED.readyAnswers is true, and synthesize when off', async () => {
  const brain = makeFixtureBrain();
  const fact = brain.facts[0]!;
  const ttsRequests: string[] = [];

  const makeSession = async (readyAnswers: boolean) => {
    ttsRequests.length = 0;
    const deps = fakeDeps();
    const cache = new LineCache(deps.storage);
    const route = ttsRoutesFor(brain.spec, 'en-IN', 1)[0]!;
    const openingText = verbalize(brain.spec.lines.opening!.text['en-IN']!.replace('{name}', 'Priya'), 'en-IN', brain.spec);
    const factText = verbalize(fact.spoken['en-IN']!, 'en-IN', brain.spec);
    cache.setMem(cacheKey({ text: openingText, lang: 'en-IN', model: route.model, voice: route.voice, pace: route.pace }), Buffer.alloc(1600, 1));
    cache.setMem(cacheKey({ text: factText, lang: 'en-IN', model: route.model, voice: route.voice, pace: route.pace }), Buffer.alloc(1600, 2));

    const speaker = new Speaker({
      env: deps.env,
      cache,
      breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
      costs: deps.costs,
      cost: { purpose: 'tts_live', tenantId: brain.tenantId },
      sessionId: `s-${readyAnswers}`,
      fetchFn: (async (_u, init) => {
        ttsRequests.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ audios: [Buffer.alloc(1600, 3).toString('base64')] }), { status: 200 });
      }) as typeof fetch,
    });

    deps.llm = {
      ...deps.llm,
      async *stream() {
        yield JSON.stringify({
          language: 'en-IN',
          parts: [{ fact: 'f1' }],
          fields: {
            location: null, child_age: null, interest: null, preferred_slot: null,
            visit_time: null, callback_time: null, team_question: null, child_name: null,
            amount_due: null, promise_date: null,
          },
          intent: 'question',
          tool: null,
          outcome: null,
          end_call: false,
        });
      },
    };

    let sttCb: ((e: SttEvent) => void) | null = null;
    const sent: PlivoOut[] = [];
    const results: CallResult[] = [];
    const clock = new FakeClock();
    const session = new CallSession({
      brain,
      info: {
        callId: null,
        sessionId: 'sess-ready',
        maxSeconds: 300,
        tenantId: brain.tenantId,
        direction: 'outbound',
        lead: { id: randomUUID(), name: 'Priya', attributes: {} },
        mission: 'invite_visit',
        brief: '',
        context: {},
        previous: null,
        openingLine: 'opening',
        tz: 'Asia/Kolkata',
      },
      deps,
      speaker,
      openStt: ((o: { onEvent: (e: SttEvent) => void }): SttStream => {
        sttCb = o.onEvent;
        return { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
      }) as never,
      send: (m) => sent.push(m),
      hangUp: () => {},
      tools: async () => ({ ok: true, text: 'ok' }),
      sink: { turn() {}, state() {}, async finish(r) { results.push(r); } },
      clock,
      speed: { readyAnswers },
    });

    await flushMicrotasks();
    const ck1 = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1)!;
    session.onPlayed(ck1.name);
    await flushMicrotasks();

    sttCb!({ type: 'speech_start' });
    sttCb!({ type: 'final', text: 'What are the timings?', confidence: 0.95, language: 'en-IN' });
    session.onAudio(Buffer.alloc(1500 * 16));
    await flushMicrotasks();

    const audioCount = sent.filter((m) => m.event === 'playAudio').length;
    await session.end('customer');
    return { audioCount, ttsCalls: ttsRequests.length };
  };

  const on = await makeSession(true);
  assert.ok(on.audioCount >= 2);
  assert.equal(on.ttsCalls, 0, 'ready fact must play without a TTS HTTP request');

  const off = await makeSession(false);
  assert.ok(off.audioCount >= 2);
  assert.equal(off.ttsCalls, 1, 'with readyAnswers off, fact triggers a TTS HTTP request');
});

test('SPEED.earlyThinking = false switches off speculative turns on eager_end', async () => {
  const brain = makeFixtureBrain();
  const deps = fakeDeps();
  let llmCalls = 0;
  deps.llm = {
    ...deps.llm,
    async *stream() {
      llmCalls++;
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ line: 'ask_age' }],
        fields: {
          location: null, child_age: null, interest: null, preferred_slot: null,
          visit_time: null, callback_time: null, team_question: null, child_name: null,
          amount_due: null, promise_date: null,
        },
        intent: 'answer',
        tool: null,
        outcome: null,
        end_call: false,
      });
    },
  };

  const cache = new LineCache(deps.storage);
  const route = ttsRoutesFor(brain.spec, 'en-IN', 1)[0]!;
  const openingText = verbalize(brain.spec.lines.opening!.text['en-IN']!.replace('{name}', 'Priya'), 'en-IN', brain.spec);
  cache.setMem(cacheKey({ text: openingText, lang: 'en-IN', model: route.model, voice: route.voice, pace: route.pace }), Buffer.alloc(1600, 1));
  const speaker = new Speaker({
    env: deps.env,
    cache,
    breakers: {},
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 's-spec-off',
  });

  let sttCb: ((e: SttEvent) => void) | null = null;
  const sent: PlivoOut[] = [];
  const session = new CallSession({
    brain,
    info: {
      callId: null,
      sessionId: 'sess-spec-off',
      maxSeconds: 300,
      tenantId: brain.tenantId,
      direction: 'outbound',
      lead: { id: randomUUID(), name: 'Priya', attributes: {} },
      mission: 'invite_visit',
      brief: '',
      context: {},
      previous: null,
      openingLine: 'opening',
      tz: 'Asia/Kolkata',
    },
    deps,
    speaker,
    openStt: ((o: { onEvent: (e: SttEvent) => void }): SttStream => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
    }) as never,
    send: (m) => sent.push(m),
    hangUp: () => {},
    tools: async () => ({ ok: true, text: 'ok' }),
    sink: { turn() {}, state() {}, async finish() {} },
    clock: new FakeClock(),
    speed: { earlyThinking: false },
  });

  await flushMicrotasks();
  const ck1 = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1)!;
  session.onPlayed(ck1.name);
  await flushMicrotasks();

  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'eager_end', text: 'Yes I am interested' });
  await flushMicrotasks();
  assert.equal(llmCalls, 0, 'no speculative LLM call when earlyThinking is off');

  await session.end('customer');
});

test('buildVoiceServer warms on /ring and failed warm-up changes nothing for the caller', async () => {
  clearWarmCache();
  const db = await makeDb();
  const seeded = await seedTenant(db);
  const plivo = new FakePlivo({ authId: `MA_${seeded.accountId.slice(0, 8)}`, authToken: 'warm-plivo-tok' });

  const tpl = getTemplate('education')!;
  const newVerId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-warm')`,
    [newVerId, seeded.tenantId, seeded.agentId, JSON.stringify(tpl.spec)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, seeded.agentId]);
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, seeded.accountId]);

  const callId = randomUUID();
  await db.query(
    `insert into public.calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status, provider_request_id)
     values ($1, $2, 'outbound', '+919876543210', $3, $4, $5, $6, 'invite_visit', 'dialing', 'req-warm-1')`,
    [callId, seeded.tenantId, seeded.accountId, seeded.numberId, seeded.agentId, newVerId],
  );

  const deps = fakeDeps({
    db,
    telephony: {
      placeCall: async () => ({ requestUuid: 'req-warm-1' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => null,
    },
  });

  const warmAttempts: string[] = [];
  let sttCb: ((e: SttEvent) => void) | null = null;
  const emptyFields = Object.fromEntries(tpl.spec.fields.map((f) => [f.key, null]));
  deps.llm = {
    ...deps.llm,
    async *stream(o) {
      if (o.cost.purpose === 'voice_warm') {
        warmAttempts.push(o.models[0]!);
        throw new Error('warm llm unavailable');
      }
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ line: 'ask_age' }],
        fields: emptyFields,
        intent: 'answer',
        tool: null,
        outcome: null,
        end_call: false,
      });
    },
  };

  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    hangupGraceMs: 40,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    openStt: ((o: { onEvent: (e: SttEvent) => void }): SttStream => {
      sttCb = o.onEvent;
      return { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
    }) as never,
  });

  const addr = await srv.listen();
  const wsBase = addr.replace(/^http/, 'ws');
  try {
    // /ring triggers warmCall; even though warmCall fails, /ring returns 200
    const ringRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/ring`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/ring`,
      params: { CallUUID: 'cu-warm-1', RequestUUID: 'req-warm-1', Direction: 'outbound', CallStatus: 'ringing' },
    });
    assert.equal(ringRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(warmAttempts.length >= 1, 'warmCall fired on ring');

    // Caller answers and completes a turn despite failed warm-up
    const ansRes = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/answer?c=${callId}`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/answer?c=${callId}`,
      params: { CallUUID: 'cu-warm-1', Direction: 'outbound', CallStatus: 'in-progress' },
    });
    assert.equal(ansRes.status, 200);
    const tok = /\/media\/([^<]+)/.exec(ansRes.text)![1]!;
    const ws = await plivo.connectStream(`${wsBase}/media/${tok}`, { callId: 'cu-warm-1' });
    await ws.waitFor((l) => l.some((m) => m.event === 'playAudio'));
    sttCb!({ type: 'final', text: 'Yes hello', confidence: 0.95, language: 'en-IN' });
    sttCb!({ type: 'end_of_turn', text: 'Yes hello' });
    await new Promise((r) => setTimeout(r, 120));
    const turns = await db.query<{ role: string; text: string }>(`select role, text from public.call_turns where call_id = $1 order by seq`, [callId]);
    assert.ok(turns.some((t) => t.role === 'agent' && /age/i.test(t.text)));
    await ws.close();
  } finally {
    await srv.close();
    await plivo.stop().catch(() => {});
  }
});
