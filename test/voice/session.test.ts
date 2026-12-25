import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { Lang } from '../../src/contracts/common.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import type { TurnRow } from '../../src/contracts/api.ts';
import type { ToolCall } from '../../src/contracts/turn.ts';
import type { Db } from '../../src/db/client.ts';
import { makeBrain, type Brain, type Fact } from '../../src/knowledge/brain.ts';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { Llm, Msg, Usage } from '../../src/lib/deps.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker } from '../../src/voice/tts/speaker.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import type { z } from 'zod';
import { CallSession, type CallInfo, type CallResult, type CallSink, type Clock, type ToolRunner } from '../../src/voice/session.ts';
import { recentStats } from '../../src/voice/recent.ts';

class FakeClock implements Clock {
  #now = 1_000_000;
  #nextId = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(h: unknown): void {
    if (typeof h === 'number') this.#timers.delete(h);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, entry] of this.#timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.#timers.get(nextId)!;
      this.#timers.delete(nextId);
      this.#now = entry.at;
      entry.fn();
      await flushMicrotasks();
    }
    this.#now = target;
    await flushMicrotasks();
  }

  pendingCount(): number {
    return this.#timers.size;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i++) await new Promise((r) => setImmediate(r));
}

function makeBrainFixture(over?: {
  languages?: Lang[];
  maxCallSec?: number;
  silenceMs?: number;
  bargeinMinWords?: number;
  allowSwitch?: boolean;
  transferEnabled?: boolean;
  transferTo?: string | null;
  facts?: Fact[];
}): Brain {
  const tpl = getTemplate('education')!;
  const spec = structuredClone(tpl.spec);
  spec.turn_taking.hello_wait_ms = 0;
  if (over?.languages) {
    spec.languages = over.languages;
    for (const lang of over.languages) {
      spec.voices[lang] ??= {
        stt: { provider: lang === 'en-IN' && over.languages.length === 1 ? 'deepgram' : 'sarvam', model: lang === 'en-IN' && over.languages.length === 1 ? 'flux-general-en' : 'saaras:v4' },
        tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 },
      };
      for (const line of Object.values(spec.lines)) {
        line.text[lang] ??= line.text['en-IN'] ?? 'Okay.';
      }
    }
  }
  if (over?.maxCallSec !== undefined) spec.policies.max_call_sec = over.maxCallSec;
  if (over?.silenceMs !== undefined) spec.policies.silence_ms = over.silenceMs;
  if (over?.bargeinMinWords !== undefined) spec.turn_taking.bargein_min_words = over.bargeinMinWords;
  if (over?.allowSwitch !== undefined) spec.allow_language_switch = over.allowSwitch;
  if (over?.transferEnabled !== undefined) spec.transfer.enabled = over.transferEnabled;
  if (over?.transferTo !== undefined) spec.transfer.to = over.transferTo;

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
    {
      id: randomUUID(),
      class: 'conditional',
      topic: 'fees',
      question: 'What is the monthly fee?',
      content: 'The monthly fee is ₹1,500.',
      spoken: { 'en-IN': 'The monthly fee is 1500 rupees.' },
      triggers: ['fee', 'fees', 'price', 'cost'],
      variants: ['how much'],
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

function pcmSilence(ms: number): Buffer {
  return Buffer.alloc(ms * 16);
}

function pcmTone(ms: number, amp = 8000): Buffer {
  const samples = ms * 8;
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(i % 2 === 0 ? amp : -amp, i * 2);
  return buf;
}

type HarnessOpts = {
  brain?: Brain;
  info?: Partial<CallInfo>;
  db?: Db;
  streamHandler?: (o: {
    models: string[];
    messages: Msg[];
    schema: object;
    maxTokens: number;
    signal: AbortSignal;
    onUsage?: (u: Usage) => void;
    onCost?: (e: CostEventIn) => void;
  }) => AsyncIterable<string>;
  ttsFetch?: typeof fetch;
  tools?: ToolRunner;
};

function makeHarness(o: HarnessOpts = {}) {
  const clock = new FakeClock();
  const brain = o.brain ?? makeBrainFixture();
  const sent: PlivoOut[] = [];
  let hungUp = 0;
  const turns: Array<z.infer<typeof TurnRow>> = [];
  const states: Array<{ status: string; node: string | null }> = [];
  const results: CallResult[] = [];
  const sttLangs: Array<Lang | 'auto'> = [];
  let sttClosed = 0;
  let sttCb: ((e: SttEvent) => void) | null = null;
  let sttFailoverCb: ((from: string, to: string) => void) | null = null;
  const llmCalls: Array<{ models: string[]; messages: Msg[] }> = [];
  const toolCalls: Array<{ call: ToolCall; committed: boolean }> = [];
  const ttsBodies: Array<{ text: string; voice?: string; model?: string; pace?: number }> = [];

  const ttsFetch: typeof fetch = o.ttsFetch ?? (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; speaker?: string; model?: string; pace?: number };
    ttsBodies.push({ text: body.text ?? '', voice: body.speaker, model: body.model, pace: body.pace });
    // 3200 bytes = 200 ms of 8 kHz s16le mono PCM
    const audio = Buffer.alloc(3200, 1);
    return new Response(JSON.stringify({ audios: [audio.toString('base64')] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const baseDeps = fakeDeps({ db: o.db });
  const llm: Llm = {
    async *stream(opts) {
      llmCalls.push({ models: opts.models, messages: opts.messages });
      if (o.streamHandler) {
        yield* o.streamHandler(opts);
        return;
      }
      const reply = baseDeps.fake.llm.replies.shift();
      const raw = typeof reply === 'string' ? reply : JSON.stringify(reply);
      yield raw;
      const ev: CostEventIn = {
        idempotency_key: `openrouter:gen-${llmCalls.length}`,
        tenant_id: opts.cost.tenantId,
        call_id: opts.cost.callId ?? null,
        campaign_id: opts.cost.campaignId ?? null,
        agent_id: opts.cost.agentId ?? null,
        provider: 'openrouter',
        service: 'llm',
        purpose: opts.cost.purpose,
        model: opts.models[0] ?? 'fake-model',
        tokens_in: 100,
        tokens_cached: 60,
        tokens_out: 20,
        cost_paise: null,
        usd_micros: 15,
        source: 'provider_reported',
        raw_amount: null,
        occurred_at: baseDeps.now().toISOString(),
      };
      if (opts.onCost) opts.onCost(ev);
      else baseDeps.costs.add(ev);
      opts.onUsage?.({ in: 100, cached_in: 60, out: 20, model: opts.models[0] ?? 'fake-model', ms: 20, usd_micros: 15 });
    },
    json: baseDeps.llm.json,
    embed: baseDeps.llm.embed,
    generationCost: baseDeps.llm.generationCost,
  };
  const deps = { ...baseDeps, llm };

  const cache = new LineCache(deps.storage);
  const speaker = new Speaker({
    env: deps.env,
    cache,
    breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId, agentId: brain.agentId },
    sessionId: o.info?.sessionId ?? 'sess-1',
    fetchFn: ttsFetch,
  });

  const openStt = ((opts: {
    onEvent: (e: SttEvent) => void;
    onFailover: (from: string, to: string) => void;
    lang: Lang | 'auto';
  }): SttStream => {
    sttCb = opts.onEvent;
    sttFailoverCb = opts.onFailover;
    sttLangs.push(opts.lang);
    return {
      write() {},
      setLanguage(l) {
        sttLangs.push(l);
      },
      close() {
        sttClosed++;
        opts.onEvent({ type: 'closed', expected: true });
      },
      seconds() {
        return 1;
      },
    };
  }) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt;

  const info: CallInfo = {
    callId: o.info?.callId ?? null,
    sessionId: o.info?.sessionId ?? 'sess-1',
    maxSeconds: o.info?.maxSeconds ?? 300,
    tenantId: brain.tenantId,
    direction: o.info?.direction ?? 'outbound',
    lead: o.info?.lead === undefined ? { id: randomUUID(), name: 'Priya', attributes: {} } : o.info.lead,
    mission: o.info?.mission ?? 'invite_visit',
    brief: o.info?.brief ?? '',
    context: o.info?.context ?? {},
    previous: o.info?.previous ?? null,
    openingLine: o.info?.openingLine ?? 'opening',
    tz: o.info?.tz ?? 'Asia/Kolkata',
  };

  const sink: CallSink = {
    turn(t) {
      turns.push(t);
    },
    state(status, node) {
      states.push({ status, node });
    },
    async finish(r) {
      results.push(r);
    },
  };

  const tools: ToolRunner = o.tools ?? (async (call, c) => {
    toolCalls.push({ call, committed: c.committed });
    return { ok: true, text: 'done' };
  });

  const session = new CallSession({
    brain,
    info,
    deps,
    speaker,
    openStt,
    send: (m) => sent.push(m),
    hangUp: () => { hungUp++; },
    tools,
    sink,
    clock,
  });

  const checkpoints = () => sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').map((m) => m.name);
  const ackLast = async () => {
    const name = checkpoints().at(-1);
    assert.ok(name, 'expected at least one checkpoint');
    session.onPlayed(name);
    await flushMicrotasks();
  };
  const emitStt = async (e: SttEvent) => {
    assert.ok(sttCb, 'stt not opened');
    sttCb(e);
    await flushMicrotasks();
  };
  const sayAndCommit = async (text: string, oSay?: { confidence?: number | null; language?: Lang | null }) => {
    await emitStt({ type: 'speech_start' });
    await emitStt({ type: 'final', text, confidence: oSay?.confidence ?? 0.95, language: oSay?.language ?? null });
    session.onAudio(pcmSilence(1500));
    await flushMicrotasks();
  };

  return {
    clock,
    brain,
    deps,
    fake: baseDeps.fake,
    session,
    speaker,
    sent,
    turns,
    states,
    results,
    sttLangs,
    llmCalls,
    toolCalls,
    ttsBodies,
    get hungUp() { return hungUp; },
    get sttClosed() { return sttClosed; },
    checkpoints,
    ackLast,
    emitStt,
    triggerFailover: (from: string, to: string) => sttFailoverCb?.(from, to),
    sayAndCommit,
  };
}

const makeTurn = (over: Record<string, unknown> = {}) => ({
  language: 'en-IN',
  parts: [{ line: 'ask_age' }],
  fields: {
    location: null,
    child_age: null,
    interest: null,
    preferred_slot: null,
    visit_time: null,
    callback_time: null,
    team_question: null,
    child_name: null,
    amount_due: null,
    promise_date: null,
  },
  intent: 'answer',
  tool: null,
  outcome: null,
  end_call: false,
  ...over,
});

test.beforeEach(() => {
  recentStats.clear();
});

test('1. opening plays on start; customer reply drives an LLM turn', async () => {
  const h = makeHarness();
  h.fake.llm.replies.push(makeTurn({ parts: [{ line: 'ask_location' }] }));
  await flushMicrotasks();

  assert.equal(h.sent[0]?.event, 'playAudio');
  assert.equal(h.checkpoints().length, 1);
  await h.ackLast();

  await h.sayAndCommit('yes sure go ahead');
  assert.equal(h.llmCalls.length, 1);
  assert.equal(h.checkpoints().length, 2);
  await h.ackLast();
  assert.ok(h.turns.some((t) => t.role === 'customer' && t.text === 'yes sure go ahead'));
  assert.ok(h.turns.some((t) => t.role === 'agent' && /area|visakhapatnam/i.test(t.text)));

  await h.session.end('customer');
  assert.equal(h.results.length, 1);
});

test('2. barge-in: real speech over agent sends clearAudio; one-word backchannel does not', async () => {
  const h = makeHarness();
  await flushMicrotasks();

  await h.emitStt({ type: 'partial', text: 'okay' });
  assert.ok(!h.sent.some((m) => m.event === 'clearAudio'));

  // During opening line, bargein_min_words is 1 (05 §4.3); non-backchannel single word interrupts
  await h.emitStt({ type: 'partial', text: 'hello' });
  assert.ok(h.sent.some((m) => m.event === 'clearAudio'));

  // On a regular turn, bargein_min_words is 2
  h.fake.llm.replies.push(makeTurn({ parts: [{ text: 'We have classes every evening for kids aged five to twelve.' }] }));
  await h.sayAndCommit('tell me more');
  const clearBefore = h.sent.filter((m) => m.event === 'clearAudio').length;
  await h.emitStt({ type: 'partial', text: 'hmm' });
  assert.equal(h.sent.filter((m) => m.event === 'clearAudio').length, clearBefore);

  await h.emitStt({ type: 'partial', text: 'sorry wait a second' });
  assert.equal(h.sent.filter((m) => m.event === 'clearAudio').length, clearBefore + 1);
  await h.session.end('customer');
});

test('3. customer speaks again while LLM is thinking: stale reply dropped, merged text answered once', async () => {
  let n = 0;
  let abortedFirst = false;
  const h = makeHarness({
    async *streamHandler({ signal }) {
      const idx = ++n;
      if (idx === 1) {
        await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            abortedFirst = true;
            resolve(undefined);
          });
        });
        yield JSON.stringify(makeTurn({ parts: [{ text: 'STALE REPLY' }] }));
        return;
      }
      yield JSON.stringify(makeTurn({ parts: [{ line: 'ask_age' }] }));
    },
  });
  await flushMicrotasks();
  await h.ackLast();

  await h.sayAndCommit('I stay in MVP colony');
  await h.sayAndCommit('and my daughter is seven');
  await flushMicrotasks();

  assert.equal(abortedFirst, true);
  assert.equal(h.llmCalls.length, 2);
  const lastMsg = h.llmCalls[1]!.messages.at(-1)!.content as string;
  assert.match(lastMsg, /I stay in MVP colony and my daughter is seven/);
  assert.ok(!h.turns.some((t) => t.text.includes('STALE REPLY')));
  assert.equal(h.checkpoints().length, 2);
  await h.session.end('customer');
});

test('4. fallback model succeeds before error line; both failing plays error line and ends', async () => {
  let calls = 0;
  const h1 = makeHarness({
    async *streamHandler({ models }) {
      calls++;
      if (calls === 1) {
        assert.ok(models.length >= 1);
        throw new Error('primary down');
      }
      yield JSON.stringify(makeTurn({ parts: [{ line: 'ask_age' }] }));
    },
  });
  await flushMicrotasks();
  await h1.ackLast();
  await h1.sayAndCommit('hello');
  assert.equal(calls, 2);
  await h1.ackLast();
  assert.ok(h1.turns.some((t) => t.role === 'agent' && /age/i.test(t.text)));
  await h1.session.end('customer');

  const h2 = makeHarness({
    async *streamHandler() {
      throw new Error('boom');
    },
  });
  await flushMicrotasks();
  await h2.ackLast();
  await h2.sayAndCommit('hello yes');
  await h2.ackLast();
  assert.ok(h2.turns.some((t) => t.role === 'agent' && /call you back|team will/i.test(t.text)));
  assert.equal(h2.hungUp, 1);
  assert.equal(h2.results[0]?.outcome, 'error_callback');
  assert.equal(h2.results[0]?.status, 'completed');
  assert.match(h2.results[0]?.error ?? '', /boom/);
});

test('5. silence: one nudge, then polite end', async () => {
  const h = makeHarness({ brain: makeBrainFixture({ silenceMs: 8000 }) });
  await flushMicrotasks();
  await h.ackLast();

  await h.clock.advance(7999);
  assert.equal(h.checkpoints().length, 1);
  await h.clock.advance(1);
  assert.equal(h.checkpoints().length, 2);
  await h.ackLast();
  assert.ok(h.turns.some((t) => t.role === 'agent' && /still there/i.test(t.text)));

  await h.clock.advance(8000);
  assert.equal(h.checkpoints().length, 3);
  await h.ackLast();
  assert.equal(h.hungUp, 1);
  assert.equal(h.results[0]?.outcome, 'no_response');
});

test('6. dnc writes dnc_registry BEFORE playing goodbye line', async () => {
  const db = await makeDb();
  const seeded = await seedTenant(db);
  const callId = randomUUID();
  const phone = '+919876500011';
  await db.query(
    `insert into calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', 'in_progress')`,
    [callId, seeded.tenantId, phone, seeded.accountId, seeded.numberId, seeded.agentId, seeded.agentVersionId],
  );

  const origQuery = db.query.bind(db);
  const events: string[] = [];
  const spyDb: Db = {
    tx: db.tx.bind(db),
    async query(sql, params) {
      if (/insert into public\.dnc_registry/i.test(sql)) events.push('dnc_insert');
      return origQuery(sql, params);
    },
  };

  const brain = makeBrainFixture();
  brain.tenantId = seeded.tenantId;
  brain.agentId = seeded.agentId;

  const h = makeHarness({
    brain,
    db: spyDb,
    info: { callId, context: { phone } },
  });
  const origSend = h.session.command.bind(h.session);
  void origSend;
  // Track when dnc audio is sent relative to dnc_insert
  const h2 = (() => {
    const clock = new FakeClock();
    const sent: PlivoOut[] = [];
    const results: CallResult[] = [];
    let sttCb: ((e: SttEvent) => void) | null = null;
    const baseDeps = fakeDeps({ db: spyDb });
    const cache = new LineCache(baseDeps.storage);
    const speaker = new Speaker({
      env: baseDeps.env,
      cache,
      breakers: { sarvam: new Breaker('sarvam') },
      costs: baseDeps.costs,
      cost: { purpose: 'tts_live', tenantId: brain.tenantId },
      sessionId: 's-dnc',
      fetchFn: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }),
    });
    const session = new CallSession({
      brain,
      info: {
        callId, sessionId: 's-dnc', maxSeconds: 300, tenantId: seeded.tenantId, direction: 'outbound',
        lead: { id: seeded.leadIds[0]!, name: 'Ravi', attributes: { phone } }, mission: 'invite_visit',
        brief: '', context: { phone }, previous: null, openingLine: 'opening', tz: 'Asia/Kolkata',
      },
      deps: baseDeps,
      speaker,
      openStt: ((o: { onEvent: (e: SttEvent) => void }) => {
        sttCb = o.onEvent;
        return { write() {}, setLanguage() {}, close() {}, seconds: () => 1 };
      }) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
      send: (m) => {
        sent.push(m);
        if (m.event === 'checkpoint' && m.name !== 'c1') events.push(`play:${m.name}`);
      },
      hangUp: () => {},
      tools: async () => ({ ok: true, text: '' }),
      sink: { turn() {}, state() {}, async finish(r) { results.push(r); } },
      clock,
    });
    return { clock, sent, results, session, sttCb: () => sttCb! };
  })();

  await flushMicrotasks();
  h2.session.onPlayed('c1');
  await flushMicrotasks();
  h2.sttCb()({ type: 'speech_start' });
  h2.sttCb()({ type: 'final', text: 'please do not call me again', confidence: 0.99, language: 'en-IN' });
  h2.session.onAudio(pcmSilence(1500));
  await flushMicrotasks();

  assert.equal(events[0], 'dnc_insert');
  assert.ok(events[1]?.startsWith('play:'));
  const rows = await db.query<{ phone_e164: string; reason: string }>('select phone_e164, reason from public.dnc_registry where tenant_id = $1', [seeded.tenantId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.phone_e164, phone);
  assert.equal(rows[0]!.reason, 'caller_request');

  // Cannot interrupt the dnc line
  h2.sttCb()({ type: 'partial', text: 'wait stop talking now' });
  assert.ok(!h2.sent.some((m) => m.event === 'clearAudio'));
  const lastCk = h2.sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1)!;
  h2.session.onPlayed(lastCk.name);
  await flushMicrotasks();
  assert.equal(h2.results[0]?.outcome, 'dnc');
  void h;
});

test('7. missing checkpoint from Plivo does not stall the call', async () => {
  const h = makeHarness();
  await flushMicrotasks();
  // Opening is 200 ms (3200 bytes) + 1500 ms grace
  await h.clock.advance(1800);
  // Should be back in Listening and able to accept a turn
  h.fake.llm.replies.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('yes');
  assert.equal(h.llmCalls.length, 1);
  await h.session.end('customer');
});

test('8. speculative turn: matching commit releases and bills voice_turn; mismatch discards and bills voice_speculative_wasted', async () => {
  // Match case
  const h1 = makeHarness();
  h1.fake.llm.replies.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await flushMicrotasks();
  await h1.ackLast();

  await h1.emitStt({ type: 'speech_start' });
  await h1.emitStt({ type: 'eager_end', text: 'uh I stay in MVP Colony' });
  await flushMicrotasks();
  // Nothing sent to Plivo yet while speculative
  assert.equal(h1.checkpoints().length, 1);
  assert.equal(h1.fake.costs.length, 0);

  // Commit with equivalent meaning (punctuation + backchannel removed)
  await h1.emitStt({ type: 'end_of_turn', text: 'I stay in MVP Colony, okay.' });
  await flushMicrotasks();

  assert.equal(h1.llmCalls.length, 1); // no second LLM call
  assert.equal(h1.checkpoints().length, 2);
  const turnCosts = h1.fake.costs.filter((c) => c.purpose === 'voice_turn');
  assert.equal(turnCosts.length, 1);
  assert.equal(h1.fake.costs.filter((c) => c.purpose === 'voice_speculative_wasted').length, 0);
  await h1.session.end('customer');
  assert.equal(h1.results[0]?.metrics.speculative_hit_rate, 1);

  // Mismatch case
  const h2 = makeHarness();
  h2.fake.llm.replies.push(
    makeTurn({ parts: [{ line: 'ask_age' }] }), // speculative
    makeTurn({ parts: [{ line: 'ask_location' }] }), // real commit
  );
  await flushMicrotasks();
  await h2.ackLast();

  await h2.emitStt({ type: 'speech_start' });
  await h2.emitStt({ type: 'eager_end', text: 'my daughter is six' });
  await flushMicrotasks();
  await h2.emitStt({ type: 'end_of_turn', text: 'my daughter is six and we live in Gajuwaka' });
  await flushMicrotasks();

  assert.equal(h2.llmCalls.length, 2);
  assert.equal(h2.fake.costs.filter((c) => c.purpose === 'voice_speculative_wasted').length, 1);
  assert.equal(h2.fake.costs.filter((c) => c.purpose === 'voice_turn').length, 1);
  await h2.session.end('customer');
  assert.equal(h2.results[0]?.metrics.speculative_hit_rate, 0);
});

test('9. side-effect tools never run before commit', async () => {
  const brain = makeBrainFixture();
  brain.spec.missions[0]!.flow[0]!.tools.push('create_ticket');
  const h = makeHarness({ brain });
  h.fake.llm.replies.push(
    makeTurn({
      parts: [{ text: 'Let me note that down.' }],
      tool: { name: 'create_ticket', args: { kind: 'ticket', detail: 'Needs callback' } },
    }),
    makeTurn({ parts: [{ line: 'ask_age' }], tool: null }),
  );
  await flushMicrotasks();
  await h.ackLast();

  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'eager_end', text: 'please open a ticket' });
  await flushMicrotasks();
  assert.equal(h.toolCalls.length, 0, 'side-effect tool must not run during speculation');

  await h.emitStt({ type: 'end_of_turn', text: 'please open a ticket' });
  await flushMicrotasks();
  assert.equal(h.toolCalls.length, 1);
  assert.equal(h.toolCalls[0]!.committed, true);
  await h.session.end('customer');
});

test('10. heard-prefix stored after interruption from playedStream + elapsed time', async () => {
  const h = makeHarness({
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(16000, 1).toString('base64')] }), { status: 200 }), // 1000 ms each
  });
  h.fake.llm.replies.push(
    makeTurn({ parts: [{ text: 'First sentence is complete.' }, { text: 'Second sentence gets cut off halfway.' }] }),
    makeTurn({ parts: [{ line: 'ask_age' }] }),
  );
  await flushMicrotasks();
  await h.ackLast();

  await h.sayAndCommit('hello');
  // First checkpoint confirmed after 1000 ms
  await h.clock.advance(1000);
  const cks = h.checkpoints();
  h.session.onPlayed(cks[1]!);
  await flushMicrotasks();

  // 400 ms into the second 1000 ms sentence -> ~40% of "Second sentence gets cut off halfway."
  await h.clock.advance(400);
  await h.emitStt({ type: 'partial', text: 'wait stop please' });
  await flushMicrotasks();

  const interruptedTurn = h.turns.find((t) => t.role === 'agent' && t.interrupted);
  assert.ok(interruptedTurn, 'interrupted agent turn must be recorded');
  assert.match(interruptedTurn.text, /^First sentence is complete\. Second/);
  assert.ok(!interruptedTurn.text.includes('halfway'), `expected cut prefix, got: ${interruptedTurn.text}`);

  await h.sayAndCommit('sorry continue');
  const nextMsg = h.llmCalls[1]!.messages.at(-1)!.content as string;
  assert.match(nextMsg, /interrupted you after you said/i);
  await h.session.end('customer');
});

test('11. micro-acknowledgement rules: question vs answer, 1-word, 8s cooldown, no repeat, upset', async () => {
  // Moving avg > 250 ms triggers micro-acks on slow turns; suppressions enforced
  const delayMs = 350;
  const replyQueue: unknown[] = [];
  const h = makeHarness({
    brain: makeBrainFixture({ silenceMs: 20_000 }),
    async *streamHandler() {
      await new Promise((r) => h.clock.setTimeout(() => r(undefined), delayMs));
      yield JSON.stringify(replyQueue.shift() ?? makeTurn());
    },
  });
  await flushMicrotasks();
  await h.ackLast();

  // Turn 1: answer (not 1-word) takes 350 ms -> plays ack after 250 ms
  replyQueue.push(makeTurn({ parts: [{ line: 'ask_location' }] }));
  await h.sayAndCommit('my daughter loves classical dance');
  await h.clock.advance(250);
  assert.ok(h.ttsBodies.some((b) => /okay/i.test(b.text)), 'expected ack after 250 ms');
  await h.clock.advance(150);
  await h.ackLast();

  // Wait > 8s, ask a question -> movingAvg is 350 > 250 -> plays ack_question immediately!
  await h.clock.advance(9000);
  const ttsBeforeQ = h.ttsBodies.length;
  replyQueue.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('what are the batch timings?');
  assert.ok(h.ttsBodies.slice(ttsBeforeQ).some((b) => /yes|so/i.test(b.text)), 'expected ack_question');
  await h.clock.advance(400);
  await h.ackLast();

  // Within 8 s -> suppressed
  await h.clock.advance(2000);
  const cksBeforeCooldown = h.checkpoints().length;
  replyQueue.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('she is eight years old now');
  await h.clock.advance(400);
  assert.equal(h.checkpoints().length, cksBeforeCooldown + 1, 'no micro-ack within 8 s');
  await h.ackLast();

  // After 9s, 1-word reply -> suppressed
  await h.clock.advance(9000);
  const cksBefore1Word = h.checkpoints().length;
  replyQueue.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('yes');
  await h.clock.advance(400);
  assert.equal(h.checkpoints().length, cksBefore1Word + 1, 'no micro-ack after 1-word reply');
  await h.ackLast();

  // Upset turn (intent: abusive), then next turn after 9s -> suppressed because last turn was upset
  await h.clock.advance(9000);
  replyQueue.push(makeTurn({ intent: 'abusive', parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('stop wasting my time right now');
  await h.clock.advance(400);
  await h.ackLast();

  await h.clock.advance(9000);
  const cksBeforeAfterUpset = h.checkpoints().length;
  replyQueue.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await h.sayAndCommit('what is the address again');
  await h.clock.advance(400);
  assert.equal(h.checkpoints().length, cksBeforeAfterUpset + 1, 'no micro-ack when customer was upset last turn');

  await h.session.end('customer');
});

test('12. language switch changes voice and lines; 2 low-confidence finals reopen auto', async () => {
  const brain = makeBrainFixture({ languages: ['en-IN', 'te-IN'], allowSwitch: true });
  const h = makeHarness({ brain });
  await flushMicrotasks();
  assert.equal(h.sttLangs[0], 'auto');
  await h.ackLast();

  h.fake.llm.replies.push(
    makeTurn({ language: 'te-IN', parts: [{ line: 'ask_location' }] }),
    makeTurn({ language: 'te-IN', parts: [{ line: 'ask_age' }] }),
  );

  // Two high-conf te-IN finals lock STT to te-IN
  await h.sayAndCommit('నమస్తే', { confidence: 0.9, language: 'te-IN' });
  await h.ackLast();
  assert.ok(h.sttLangs.includes('te-IN'));
  assert.equal(h.ttsBodies.at(-1)?.voice, brain.spec.voices['te-IN']?.tts.voice);

  // Two low-confidence finals reopen auto
  await h.emitStt({ type: 'final', text: '', confidence: 0.2, language: null });
  await h.emitStt({ type: 'final', text: '...', confidence: 0.3, language: null });
  assert.equal(h.sttLangs.at(-1), 'auto');
  await h.session.end('customer');
});

test('13. "one minute" hold waits 45 s once before still_there', async () => {
  const h = makeHarness({ brain: makeBrainFixture({ silenceMs: 8000 }) });
  h.fake.llm.replies.push(makeTurn({ parts: [{ text: 'Sure, please take your time.' }] }));
  await flushMicrotasks();
  await h.ackLast();

  await h.sayAndCommit('one minute please');
  await h.ackLast();

  await h.clock.advance(44_999);
  assert.equal(h.checkpoints().length, 2, 'must not play still_there before 45s');
  await h.clock.advance(1);
  assert.equal(h.checkpoints().length, 3, 'plays still_there at 45s');
  await h.ackLast();

  // Second strike goes back to normal 8s silence_ms
  await h.clock.advance(8000);
  assert.equal(h.checkpoints().length, 4);
  await h.ackLast();
  assert.equal(h.results[0]?.outcome, 'no_response');
});

test('14. call ends politely at min(max_call_sec, maxSeconds) with 20s wrap-up hint', async () => {
  const h = makeHarness({
    brain: makeBrainFixture({ maxCallSec: 120, silenceMs: 20000 }),
    info: { maxSeconds: 90 },
  });
  h.fake.llm.replies.push(
    makeTurn({ parts: [{ line: 'ask_age' }] }),
    makeTurn({ parts: [{ line: 'ask_age' }] }),
    makeTurn({ parts: [{ line: 'ask_age' }] }),
    makeTurn({ parts: [{ line: 'ask_age' }] }),
  );
  await flushMicrotasks();
  await h.ackLast();

  // Keep conversation active past 70s so silence timer doesn't fire
  for (let i = 0; i < 3; i++) {
    await h.clock.advance(18_000);
    await h.sayAndCommit('tell me more');
    await h.ackLast();
  }
  // 3 * 18s = 54s; advance 16s -> 70s (90 - 20) -> time_note added
  await h.clock.advance(16_000);
  await h.sayAndCommit('she is seven');
  const promptText = h.llmCalls.at(-1)!.messages.at(-1)!.content as string;
  assert.match(promptText, /time_note/i);
  await h.ackLast();

  // Advance remaining 20s -> 90s -> time_limit line, outcome callback
  await h.clock.advance(20_000);
  assert.ok(h.turns.some((t) => t.role === 'agent' && /time|call you back|limit/i.test(t.text)));
  await h.ackLast();
  assert.equal(h.hungUp, 1);
  assert.equal(h.results[0]?.outcome, 'callback');
});

test('15. transfer asks app.reserve_call for more time first and becomes callback under 60 s', async () => {
  const db = await makeDb();
  const seeded = await seedTenant(db);
  await db.query('update tenant_limits set max_call_seconds = 300 where tenant_id = $1', [seeded.tenantId]);

  // Helper to create a call with given remaining extra credits
  const setupCall = async (extraCredits: number, phone: string) => {
    await db.query('update subscriptions set monthly_left = 0, extra_left = $1, reserved = 0 where tenant_id = $2', [extraCredits, seeded.tenantId]);
    const callId = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
       values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', 'in_progress')`,
      [callId, seeded.tenantId, phone, seeded.accountId, seeded.numberId, seeded.agentId, seeded.agentVersionId],
    );
    await db.query('select app.reserve_call($1, 120)', [callId]); // reserves 4 credits (120s)
    return callId;
  };

  // Case A: < 60s available after elapsed -> becomes callback, no transfer
  const callLow = await setupCall(4, '+919876500022'); // 0 free left after 120s reserve -> secs=120; advance 70s -> only 50s left (< 60s)
  const brain = makeBrainFixture({ transferEnabled: true, transferTo: '+919876543210', silenceMs: 20000 });
  brain.tenantId = seeded.tenantId;
  brain.agentId = seeded.agentId;
  // Allow transfer_to_human on all flow nodes of mission[0]
  for (const node of brain.spec.missions[0]!.flow) node.tools.push('transfer_to_human');

  const hLow = makeHarness({ brain, db, info: { callId: callLow } });
  hLow.fake.llm.replies.push(
    makeTurn({ parts: [{ line: 'ask_location' }] }),
    makeTurn({ parts: [{ line: 'ask_location' }] }),
    makeTurn({ parts: [{ line: 'ask_location' }] }),
    makeTurn({ parts: [{ text: 'One moment.' }], tool: { name: 'transfer_to_human', args: { reason: 'wants advisor' } } }),
    makeTurn({ parts: [{ line: 'team_callback' }], outcome: 'callback', end_call: true }),
  );
  await flushMicrotasks();
  await hLow.ackLast();
  for (let i = 0; i < 3; i++) {
    await hLow.clock.advance(18_000);
    await hLow.sayAndCommit('yes');
    await hLow.ackLast();
  }
  await hLow.clock.advance(16_000); // 70s elapsed -> 50s remaining (< 60s)
  await hLow.sayAndCommit('let me talk to a person');
  await hLow.ackLast();
  assert.equal(hLow.results[0]?.transfer, null);
  assert.equal(hLow.results[0]?.outcome, 'callback');
  assert.equal(hLow.toolCalls.length, 0);

  // Case B: plenty of credits -> reserves +1800s and transfers
  const callOk = await setupCall(100, '+919876500023');
  const hOk = makeHarness({ brain, db, info: { callId: callOk } });
  hOk.fake.llm.replies.push(
    makeTurn({ parts: [{ text: 'Connecting now.' }], tool: { name: 'transfer_to_human', args: { reason: 'wants advisor' } } }),
  );
  await flushMicrotasks();
  await hOk.ackLast();
  await hOk.sayAndCommit('please connect me to a human');
  await hOk.ackLast();
  assert.equal(hOk.toolCalls.length, 1);
  assert.deepEqual(hOk.results[0]?.transfer, { to: '+919876543210', reason: 'wants advisor' });
  assert.equal(hOk.results[0]?.outcome, 'transferred');
});

test('16. 20 interleaved sessions sharing one Brain with two missions keep isolated state', async () => {
  const brain = makeBrainFixture({ languages: ['en-IN', 'te-IN'], allowSwitch: true });
  brain.spec.missions.push({
    id: 'fees_followup',
    label: 'Fees follow-up',
    direction: 'inbound',
    purpose: 'service',
    objective: 'Answer fee questions.',
    opening: 'opening',
    flow: [{ id: 'ask_area_2', goal: 'Ask area', when: [], collects: ['location'], say: ['ask_location'], tools: [], answer_kind: 'free', max_asks: 2 }],
    outcomes: ['info_given'],
    default_inbound: true,
  });

  const sessions = Array.from({ length: 20 }, (_, i) => {
    const mission = i % 2 === 0 ? 'invite_visit' : 'fees_followup';
    const lang: Lang = i % 2 === 0 ? 'en-IN' : 'te-IN';
    const area = `Area-${i}`;
    const h = makeHarness({ brain, info: { sessionId: `s-${i}`, mission } });
    h.fake.llm.replies.push(makeTurn({
      language: lang,
      parts: [{ text: `Noted ${area}` }],
      fields: {
        location: area,
        child_age: null,
        interest: null,
        preferred_slot: null,
        visit_time: null,
        callback_time: null,
        team_question: null,
        child_name: null,
        amount_due: null,
        promise_date: null,
      },
    }));
    return { h, mission, lang, area };
  });

  await flushMicrotasks();
  for (const s of sessions) await s.h.ackLast();
  await Promise.all(sessions.map((s) => s.h.sayAndCommit(`I stay in ${s.area}`)));
  for (const s of sessions) {
    await s.h.ackLast();
    await s.h.session.end('customer');
    assert.equal(s.h.results[0]?.language, s.lang);
    assert.equal(s.h.results[0]?.fields.location, s.area);
    assert.ok(s.h.turns.some((t) => t.text.includes(s.area)));
    assert.ok(!s.h.turns.some((t) => t.text.includes(`Area-${(sessions.indexOf(s) + 1) % 20}`)));
  }
});

test('17. at most 2 s of unplayed audio queued at Plivo; finish runs once with speaker.done()', async () => {
  // Synthesize 5000 ms (80,000 bytes) in one turn
  const h = makeHarness({
    ttsFetch: async () => new Response(JSON.stringify({ audios: [Buffer.alloc(80_000, 1).toString('base64')] }), { status: 200 }),
  });
  h.fake.llm.replies.push(makeTurn({ parts: [{ text: 'A very long answer that produces five seconds of audio.' }] }));
  await flushMicrotasks();
  await h.ackLast();

  await h.sayAndCommit('tell me everything');
  const sentMs = (list: PlivoOut[]) =>
    list.filter((m): m is Extract<PlivoOut, { event: 'playAudio' }> => m.event === 'playAudio')
      .reduce((sum, m) => sum + Math.round(Buffer.from(m.media.payload, 'base64').length / 16), 0);

  // Opening was 5000 ms too? Wait: opening uses line(), which also calls ttsFetch!
  // Let's measure just the turn's unconfirmed audio: opening was acked, so count from turn start
  const unconfirmedBeforeAck = sentMs(h.sent.slice(h.sent.findIndex((m) => m.event === 'checkpoint') + 1));
  assert.ok(unconfirmedBeforeAck <= 2000, `queued ${unconfirmedBeforeAck}ms exceeds 2000ms cap`);

  // Concurrent end() calls and hangUp run finish() and speaker.done() exactly once
  let doneCalls = 0;
  const origDone = h.speaker.done.bind(h.speaker);
  h.speaker.done = () => {
    doneCalls++;
    origDone();
  };
  await Promise.all([h.session.end('customer'), h.session.end('provider'), h.session.end('system')]);
  assert.equal(h.results.length, 1);
  assert.equal(doneCalls, 1);
  assert.equal(h.sttClosed, 1);
  assert.equal(h.clock.pendingCount(), 0);
});

test('18. speculative kill switch turns off speculation below 50% over 200 turns', async () => {
  const brain = makeBrainFixture();
  for (let i = 0; i < 120; i++) recentStats.recordSpeculative(brain.agentId, false);
  for (let i = 0; i < 80; i++) recentStats.recordSpeculative(brain.agentId, true);
  assert.equal(recentStats.speculationAllowed(brain.agentId), false);

  const h = makeHarness({ brain });
  h.fake.llm.replies.push(makeTurn({ parts: [{ line: 'ask_age' }] }));
  await flushMicrotasks();
  await h.ackLast();

  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'eager_end', text: 'I stay in Ram Nagar' });
  await flushMicrotasks();
  // Speculation disabled -> no LLM call at eager_end
  assert.equal(h.llmCalls.length, 0);

  await h.emitStt({ type: 'end_of_turn', text: 'I stay in Ram Nagar' });
  await flushMicrotasks();
  assert.equal(h.llmCalls.length, 1);
  await h.session.end('customer');
});

test('19. supervisor commands (whisper, say_line, hangup) and ask_if_ai deterministic guard', async () => {
  const h = makeHarness();
  await flushMicrotasks();
  await h.ackLast();

  assert.equal(h.session.command({ command: 'whisper', text: 'offer Saturday morning' }), 'ok');
  h.fake.llm.replies.push(makeTurn({ parts: [{ line: 'ask_location' }] })); // LLM missed i_am_ai on ask_if_ai!
  await h.sayAndCommit('are you a robot?');
  const msg = h.llmCalls[0]!.messages.at(-1)!.content as string;
  assert.match(msg, /offer Saturday morning/);
  await h.ackLast();
  assert.ok(h.turns.some((t) => t.role === 'agent' && /AI assistant/i.test(t.text)), 'must always play i_am_ai');

  assert.equal(h.session.command({ command: 'say_line', line: 'ask_age' }), 'ok');
  await flushMicrotasks();
  await h.ackLast();
  assert.ok(h.turns.some((t) => t.role === 'agent' && /child's age/i.test(t.text)));

  assert.equal(h.session.command({ command: 'hangup' }), 'ok');
  await flushMicrotasks();
  assert.equal(h.results[0]?.ended_by, 'supervisor');
});

// ---------- races found in the audit of 2026-12 ----------
const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };
/** Splits a turn after its first part, so a test can stop the model in the middle of its reply. */
const halves = (turn: unknown, at: string): [string, string] => { const s = JSON.stringify(turn); const i = s.indexOf(at); assert.ok(i > 0); return [s.slice(0, i), s.slice(i)]; };
const agentText = (h: ReturnType<typeof makeHarness>) => h.turns.filter((t) => t.role === 'agent').map((t) => t.text).join(' | ');

test('20. a speculative reply still being written when the caller stops is spoken to its end', async () => {
  const g = gate();
  const [a, b] = halves(makeTurn({ parts: [{ text: 'We teach dance to children.' }, { text: 'Our centre opens each evening.' }] }), ',{"text":"Our');
  const h = makeHarness({ async *streamHandler() { yield a; await g.wait; yield b; } });
  await flushMicrotasks();
  await h.ackLast();
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'eager_end', text: 'tell me about the classes' });
  await h.emitStt({ type: 'end_of_turn', text: 'tell me about the classes' });
  g.open();
  await flushMicrotasks();
  await h.ackLast();
  assert.equal(h.llmCalls.length, 1);
  assert.match(agentText(h), /We teach dance to children\. Our centre opens each evening\./);
  assert.equal(h.hungUp, 0);
  await h.session.end('customer');
});

test('21. a speculative request that failed is asked again when the caller stops, not turned into an error line', async () => {
  let n = 0;
  const h = makeHarness({ async *streamHandler() { if (++n === 1) throw new Error('first try broke'); yield JSON.stringify(makeTurn({ parts: [{ line: 'ask_age' }] })); } });
  await flushMicrotasks();
  await h.ackLast();
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'eager_end', text: 'tell me about the classes' });
  await h.emitStt({ type: 'end_of_turn', text: 'tell me about the classes' });
  await h.ackLast();
  assert.match(agentText(h), /child's age/i);
  await h.session.end('customer');
  assert.equal(h.results[0]?.error, null);
});

test('22. after a "hmm" filler the call goes on listening: the silence nudge still comes', async () => {
  const g = gate();
  const h = makeHarness({ brain: makeBrainFixture({ silenceMs: 8000 }), async *streamHandler() { await g.wait; yield JSON.stringify(makeTurn({ parts: [{ line: 'ask_age' }] })); } });
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('I stay in MVP colony near the beach');
  await h.clock.advance(300); // the filler starts
  assert.equal(h.checkpoints().length, 2, 'a filler plays while the model thinks');
  g.open();
  await flushMicrotasks();
  for (const c of h.checkpoints().slice(1)) h.session.onPlayed(c);
  await flushMicrotasks();
  await h.clock.advance(8000);
  await h.ackLast();
  assert.match(agentText(h), /still there/i);
  await h.session.end('customer');
});

test('23. when speech breaks before anything is heard, the error line is still played before the hang-up', async () => {
  const g = gate();
  let n = 0;
  const h = makeHarness({
    async *streamHandler() { yield JSON.stringify(makeTurn({ parts: [{ text: 'We teach dance to children.' }] })); },
    ttsFetch: async () => {
      if (++n === 2 || n === 3) { await g.wait; return new Response('down', { status: 500 }); } // both voices fail for the reply only
      return new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('tell me about the classes');
  g.open();
  await flushMicrotasks();
  assert.equal(h.hungUp, 0, 'not before the caller has heard why');
  await h.ackLast();
  assert.match(agentText(h), /call you back|team will/i);
  assert.equal(h.hungUp, 1);
});

test('24. a caller who talks over the goodbye before the model finished writing it is listened to, and the call does not hang', async () => {
  const g = gate();
  const [a, b] = halves(makeTurn({ parts: [{ text: 'Thank you so much, goodbye for now.' }], end_call: true }), ',"fields"');
  let n = 0;
  const h = makeHarness({ brain: makeBrainFixture({ silenceMs: 8000 }), async *streamHandler() { if (++n === 1) { yield a; await g.wait; yield b; } else yield JSON.stringify(makeTurn({ parts: [{ line: 'ask_age' }] })); } });
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('okay that is all');
  await h.emitStt({ type: 'partial', text: 'sorry wait a second' });
  g.open();
  await flushMicrotasks();
  assert.equal(h.hungUp, 0);
  await h.sayAndCommit('sorry wait a second');
  assert.equal(h.llmCalls.length, 2, 'the caller gets an answer');
  await h.session.end('customer');
});

test('25. a noise without words does not switch the silence nudge off', async () => {
  const h = makeHarness({ brain: makeBrainFixture({ silenceMs: 8000 }) });
  await flushMicrotasks();
  await h.ackLast();
  await h.clock.advance(3000);
  await h.emitStt({ type: 'speech_start' });
  await h.clock.advance(10_000);
  await h.ackLast();
  assert.match(agentText(h), /still there/i);
  await h.session.end('customer');
});

test('26. a tool is checked against the step that asked for it, also when the same reply fills that step', async () => {
  const brain = makeBrainFixture();
  const flow = brain.spec.missions[0]!.flow;
  flow[0]!.tools = ['create_ticket'];
  flow[0]!.collects = ['location'];
  for (const n of flow.slice(1)) n.tools = [];
  const h = makeHarness({ brain });
  const turn = makeTurn({ parts: [{ line: 'ask_age' }], tool: { name: 'create_ticket', args: { kind: 'question', detail: 'wants a visit' } } });
  h.fake.llm.replies.push({ ...turn, fields: { ...turn.fields, location: 'Gajuwaka' } }, makeTurn());
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('I stay in Gajuwaka');
  assert.deepEqual(h.toolCalls.map((t) => t.call.name), ['create_ticket']);
  await h.session.end('customer');
});

test('27. when every model goes quiet the caller hears the error line after 4 seconds, not silence', async () => {
  const h = makeHarness({ async *streamHandler({ signal }) { await new Promise((r) => { signal.addEventListener('abort', r); }); } });
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('hello');
  await h.clock.advance(3999);
  assert.equal(h.checkpoints().length, 1);
  await h.clock.advance(1);
  await h.ackLast();
  assert.match(agentText(h), /call you back|team will/i);
  assert.equal(h.results[0]?.error, 'llm stalled');
});

test('28. a slow database does not hold back the goodbye of a caller who asks not to be called', async () => {
  const h = makeHarness({ info: { callId: randomUUID() }, db: { query: () => new Promise(() => {}), tx: () => new Promise(() => {}) } });
  await flushMicrotasks();
  await h.ackLast();
  await h.sayAndCommit('do not call me again');
  assert.equal(h.checkpoints().length, 1, 'the row is tried first');
  await h.clock.advance(1500);
  await h.ackLast();
  assert.equal(h.hungUp, 1);
  assert.match(agentText(h), /not call|remove/i);
});

/** A voice that sends 400 ms at a time and waits for `go()` before each further piece; `breakAt` ends the stream with an error there. */
function slowVoice(pieces: number, breakAt = Infinity) {
  let calls = 0;
  const gates: Array<() => void> = [];
  const fetchFn = (async () => {
    const first = ++calls === 1;
    let n = 0;
    return new Response(new ReadableStream({
      async pull(c) {
        if (n > 0 && first) await new Promise<void>((r) => { gates.push(r); });
        if (first && n >= breakAt) { c.error(new Error('voice broke off')); return; }
        if (n >= pieces) { c.close(); return; }
        n++;
        c.enqueue(new Uint8Array(6400));
      },
    }, { highWaterMark: 0 }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, go: async () => { gates.shift()?.(); await flushMicrotasks(); }, calls: () => calls };
}
const playedMs = (h: ReturnType<typeof makeHarness>) => h.sent.reduce((n, m) => n + (m.event === 'playAudio' ? Buffer.from(m.media.payload, 'base64').length / 16 : 0), 0);

test('29. the first words are heard while the rest of the sentence is still being made', async () => {
  const voice = slowVoice(3);
  const h = makeHarness({ ttsFetch: voice.fetchFn });
  await flushMicrotasks();
  assert.ok(playedMs(h) >= 200, 'nothing waits for the whole sentence');
  assert.equal(h.checkpoints().length, 0, 'the part is not over yet');
  assert.equal(h.turns.length, 0);
  await voice.go();
  await voice.go();
  await voice.go();
  assert.equal(h.checkpoints().length, 1);
  assert.equal(playedMs(h), 1300, 'three pieces of 400 ms, the last chunk filled up with silence');
  await h.ackLast();
  assert.equal(h.turns.length, 1);
  await h.session.end('customer');
});

test('30. a caller who cuts in while a sentence is still being made has heard only its beginning', async () => {
  const voice = slowVoice(20);
  const brain = makeBrainFixture();
  const h = makeHarness({ brain, ttsFetch: voice.fetchFn });
  await flushMicrotasks();
  await h.clock.advance(400);
  await h.emitStt({ type: 'partial', text: 'wait wait one second please' });
  await flushMicrotasks();
  const cut = h.turns.find((t) => t.role === 'agent')!;
  assert.equal(cut.interrupted, true);
  const whole = brain.spec.lines.opening!.text['en-IN']!;
  assert.ok(cut.text.length < whole.length / 2, `heard 400 ms, noted: "${cut.text}"`);
  await h.session.end('customer');
});

test('31. a voice that breaks off in the middle of a sentence starts it again instead of ending the call', async () => {
  const voice = slowVoice(3, 1);
  const h = makeHarness({ ttsFetch: voice.fetchFn });
  await flushMicrotasks();
  await voice.go();
  assert.equal(voice.calls(), 2);
  assert.equal(h.hungUp, 0);
  await h.ackLast();
  assert.equal(h.turns.length, 1);
  assert.doesNotMatch(h.turns[0]!.text, /call you back/i);
  await h.session.end('customer');
});
