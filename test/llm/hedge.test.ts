import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { TurnRow } from '../../src/contracts/api.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import { makeBrain, type Brain } from '../../src/knowledge/brain.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import { HedgeTracker, hedged } from '../../src/llm/hedge.ts';
import { CallSession, type CallResult, type Clock } from '../../src/voice/session.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker, cacheKey } from '../../src/voice/tts/speaker.ts';
import { ttsRoutesFor } from '../../src/voice/tts/types.ts';
import { fakeDeps } from '../helpers/fakes.ts';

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
}

test('hedged: no second request when first part arrives before delayMs', async () => {
  const started: string[] = [];
  const out: string[] = [];

  for await (const item of hedged({
    models: ['model-a', 'model-b'],
    delayMs: 100,
    signal: new AbortController().signal,
    async *run(model: string) {
      started.push(model);
      yield 'part1 ';
      yield 'part2';
    },
    isFirstPart: (x) => x.includes('part1'),
  })) {
    out.push(item);
  }

  assert.deepEqual(started, ['model-a']);
  assert.deepEqual(out, ['part1 ', 'part2']);
});

test('hedged: slow primary triggers second model; winner yields, loser aborted and never emitted', async () => {
  const started: string[] = [];
  const aborted: string[] = [];
  const out: string[] = [];

  for await (const item of hedged({
    models: ['slow-model', 'fast-model'],
    delayMs: 25,
    signal: new AbortController().signal,
    async *run(model: string, signal: AbortSignal) {
      started.push(model);
      signal.addEventListener('abort', () => aborted.push(model));
      if (model === 'slow-model') {
        yield 'preface '; // not first part yet
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve());
        });
        yield 'WIN:LOSER_TEXT';
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
      yield 'WIN:FAST_1 ';
      yield 'TAIL_2';
    },
    isFirstPart: (x) => x.startsWith('WIN:'),
  })) {
    out.push(item);
  }

  assert.deepEqual(started, ['slow-model', 'fast-model']);
  assert.deepEqual(aborted, ['slow-model']);
  assert.deepEqual(out, ['WIN:FAST_1 ', 'TAIL_2']);
});

test('hedged: both failing yields exactly one error', async () => {
  await assert.rejects(
    async () => {
      for await (const _x of hedged({
        models: ['m1', 'm2'],
        delayMs: 10,
        signal: new AbortController().signal,
        isFirstPart: () => false,
        async *run(model: string) {
          throw new Error(`${model} failed`);
        },
      })) {
        // nothing
      }
    },
    (err: Error) => /failed/.test(err.message),
  );
});

test('HedgeTracker: computes clamped p90 [500, 1200] over last 200 turns and switches off at >10% in 5 min with one alert', () => {
  const deps = fakeDeps();
  const tracker = new HedgeTracker();

  // 200 samples with 90% at 300ms -> clamped to 500ms
  for (let i = 0; i < 180; i++) tracker.recordSample(300);
  for (let i = 0; i < 20; i++) tracker.recordSample(400);
  assert.equal(tracker.delayMs(), 500);

  // Push high latency samples -> clamped to 1200ms
  for (let i = 0; i < 200; i++) tracker.recordSample(2000);
  assert.equal(tracker.delayMs(), 1200);

  // Push intermediate samples -> exact p90 (180 at 500, 20 at 850 -> p90 <= 850)
  const t2 = new HedgeTracker();
  for (let i = 0; i < 18; i++) t2.recordSample(600);
  for (let i = 0; i < 2; i++) t2.recordSample(900);
  assert.equal(t2.delayMs(), 600);
  t2.recordSample(900); // 18 at 600, 3 at 900 -> 90% of 21 is 19th -> 900
  assert.equal(t2.delayMs(), 900);

  // 10% switch-off & 1 alert
  const tRate = new HedgeTracker();
  for (let i = 0; i < 9; i++) tRate.recordTurn(false, deps);
  tRate.recordTurn(true, deps); // 1/10 = 10% (not > 10%)
  assert.equal(tRate.allowed(deps.now().getTime()), true);
  assert.equal(deps.fake.realtime.length, 0);

  // Next hedged turn pushes over 10% (2/11 = 18.2%) -> disabled + 1 alert
  tRate.recordTurn(true, deps);
  assert.equal(tRate.allowed(deps.now().getTime()), false);
  assert.equal(deps.fake.realtime.length, 1);
  assert.equal(deps.fake.realtime[0]!.topic, 'platform:live');
  assert.equal(deps.fake.realtime[0]!.event, 'alert');

  // Additional turns do NOT emit a second alert
  tRate.recordTurn(true, deps);
  tRate.recordTurn(true, deps);
  assert.equal(deps.fake.realtime.length, 1);
});

test('CallSession hedged turn: aborts loser, keeps loser out of parser, counts both tokens, emits voice_turn and voice_hedge', async () => {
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
  const brain: Brain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec, actions: [] },
    [],
  );

  const clock = new FakeClock();
  const deps = fakeDeps();
  const cache = new LineCache(deps.storage);
  const route = ttsRoutesFor(spec, 'en-IN', 1)[0]!;
  for (const key of ['opening', 'ask_age', 'ask_location']) {
    const raw = spec.lines[key]!.text['en-IN']!.replace('{name}', 'Priya');
    cache.setMem(cacheKey({ text: verbalize(raw, 'en-IN', spec), lang: 'en-IN', model: route.model, voice: route.voice, pace: route.pace }), Buffer.alloc(1600, 1));
  }

  const speaker = new Speaker({
    env: deps.env,
    cache,
    breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 'sess-hedge',
    fetchFn: (async () => new Response(JSON.stringify({ audios: [Buffer.alloc(1600, 2).toString('base64')] }), { status: 200 })) as typeof fetch,
  });

  const emptyFields = {
    location: null, child_age: null, interest: null, preferred_slot: null,
    visit_time: null, callback_time: null, team_question: null, child_name: null,
    amount_due: null, promise_date: null,
  };
  let loserAborted = false;
  deps.llm = {
    ...deps.llm,
    async *stream(o) {
      const model = o.models[0]!;
      const isPrimary = model === deps.env.LLM_TURN_MODELS[0];
      if (isPrimary) {
        // Yield partial prefix (not yet a complete part), then stall past delayMs until aborted
        yield '{"language":"en-IN","parts":[{"text":"';
        await new Promise<void>((resolve) => {
          o.signal.addEventListener('abort', () => {
            loserAborted = true;
            resolve();
          });
        });
        o.onUsage?.({ in: 100, cached_in: 40, out: 5, model, ms: 900, usd_micros: 50 });
        o.onCost?.({
          idempotency_key: 'or-loser-1',
          tenant_id: brain.tenantId,
          call_id: null,
          campaign_id: null,
          agent_id: brain.agentId,
          provider: 'openrouter',
          service: 'llm',
          purpose: o.cost.purpose,
          model,
          tokens_in: 100,
          tokens_cached: 40,
          tokens_out: 5,
          cost_paise: null,
          usd_micros: 50,
          source: 'provider_reported',
          raw_amount: null,
          occurred_at: deps.now().toISOString(),
        });
        yield 'LOSER_SHOULD_NOT_PARSE"}]}';
        return;
      }

      // Secondary wins immediately once launched!
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ text: 'Winner answered clearly.' }],
        fields: emptyFields,
        intent: 'answer',
        tool: null,
        outcome: null,
        end_call: false,
      });
      o.onUsage?.({ in: 120, cached_in: 50, out: 20, model, ms: 50, usd_micros: 80 });
      o.onCost?.({
        idempotency_key: 'or-winner-2',
        tenant_id: brain.tenantId,
        call_id: null,
        campaign_id: null,
        agent_id: brain.agentId,
        provider: 'openrouter',
        service: 'llm',
        purpose: o.cost.purpose,
        model,
        tokens_in: 120,
        tokens_cached: 50,
        tokens_out: 20,
        cost_paise: null,
        usd_micros: 80,
        source: 'provider_reported',
        raw_amount: null,
        occurred_at: deps.now().toISOString(),
      });
    },
  };

  let sttCb: ((e: SttEvent) => void) | null = null;
  const sent: PlivoOut[] = [];
  const turns: Array<ReturnType<typeof TurnRow.parse>> = [];
  const results: CallResult[] = [];
  const tracker = new HedgeTracker();
  for (let i = 0; i < 20; i++) tracker.recordSample(600); // p90 = 600ms

  const session = new CallSession({
    brain,
    info: {
      callId: null,
      sessionId: 'sess-hedge',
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
    sink: { turn(t) { turns.push(t); }, state() {}, async finish(r) { results.push(r); } },
    clock,
    hedgeTracker: tracker,
  });

  await flushMicrotasks();
  const ck1 = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1)!;
  session.onPlayed(ck1.name);
  await flushMicrotasks();

  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'Tell me about your classes', confidence: 0.95, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();

  // Advance FakeClock past 600ms p90 so hedge fires
  await clock.advance(650);
  const ck2 = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1)!;
  session.onPlayed(ck2.name);
  await flushMicrotasks();

  await session.end('customer');

  assert.equal(loserAborted, true);
  const agentTurn = turns.find((t) => t.role === 'agent' && t.seq > 1);
  assert.ok(agentTurn);
  assert.match(agentTurn.text, /Winner answered clearly/);
  assert.doesNotMatch(agentTurn.text, /LOSER_SHOULD_NOT_PARSE/);
  assert.equal(agentTurn.latency?.hedged, true);

  assert.equal(results.length, 1);
  const m = results[0]!.metrics;
  assert.equal(m.hedges, 1);
  assert.equal(m.llm_in, 220);
  assert.equal(m.llm_cached_in, 90);
  assert.equal(m.llm_out, 25);

  const costEvents = deps.fake.costs as CostEventIn[];
  const turnCost = costEvents.find((c) => c.idempotency_key === 'or-winner-2');
  const hedgeCost = costEvents.find((c) => c.idempotency_key === 'or-loser-1');
  assert.equal(turnCost?.purpose, 'voice_turn');
  assert.equal(hedgeCost?.purpose, 'voice_hedge');
});
