import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import { makeBrain, type Brain } from '../../src/knowledge/brain.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';
import type { Msg } from '../../src/lib/deps.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import { Manners } from '../../src/voice/manners.ts';
import { turnMessage } from '../../src/voice/prompt.ts';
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

function makeBrainFixture(over?: { helloWaitMs?: number; silenceMs?: number; languages?: Array<'en-IN' | 'te-IN'> }): Brain {
  const tpl = getTemplate('education')!;
  const spec = structuredClone(tpl.spec);
  const langs = over?.languages ?? ['en-IN', 'te-IN'];
  spec.languages = langs;
  if (over?.helloWaitMs !== undefined) spec.turn_taking.hello_wait_ms = over.helloWaitMs;
  if (over?.silenceMs !== undefined) spec.policies.silence_ms = over.silenceMs;
  for (const l of langs) {
    spec.voices[l] ??= {
      stt: { provider: 'sarvam', model: 'saaras:v4' },
      tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: l === 'te-IN' ? 'kavitha_te_conversation' : 'simran_en_customer', pace: 1 },
    };
  }
  return makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec, actions: [] },
    [],
  );
}

const emptyFields = () => ({
  location: null, child_age: null, interest: null, preferred_slot: null,
  visit_time: null, callback_time: null, team_question: null, child_name: null,
  amount_due: null, promise_date: null,
});

function makeSessionHarness(over?: {
  direction?: 'inbound' | 'outbound';
  helloWaitMs?: number;
  silenceMs?: number;
  languages?: Array<'en-IN' | 'te-IN'>;
}) {
  const brain = makeBrainFixture({
    helloWaitMs: over?.helloWaitMs ?? 0,
    silenceMs: over?.silenceMs ?? 8000,
    languages: over?.languages ?? ['en-IN', 'te-IN'],
  });
  const clock = new FakeClock();
  const deps = fakeDeps();
  const ttsBodies: Array<{ text: string; pace?: number }> = [];
  const llmCalls: Array<{ messages: Msg[] }> = [];
  const sent: PlivoOut[] = [];
  const turns: Array<{ role: string; text: string; node_id: string | null }> = [];
  const results: CallResult[] = [];
  let sttCb: ((e: SttEvent) => void) | null = null;

  const cache = new LineCache(deps.storage);
  const speaker = new Speaker({
    env: deps.env,
    cache,
    breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 'sess-manners',
    fetchFn: (async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string; pace?: number };
      ttsBodies.push(body);
      return new Response(JSON.stringify({ audios: [Buffer.alloc(1600, 1).toString('base64')] }), { status: 200 });
    }) as typeof fetch,
  });

  deps.llm = {
    ...deps.llm,
    async *stream(o) {
      llmCalls.push({ messages: o.messages });
      const next = deps.fake.llm.replies.shift();
      yield typeof next === 'string' ? next : JSON.stringify(next);
    },
  };

  const session = new CallSession({
    brain,
    info: {
      callId: null,
      sessionId: 'sess-manners',
      maxSeconds: 300,
      tenantId: brain.tenantId,
      direction: over?.direction ?? 'outbound',
      lead: { id: randomUUID(), name: 'Priya', attributes: {} },
      mission: 'invite_visit',
      brief: '',
      context: {},
      previous: null,
      openingLine: over?.direction === 'inbound' ? 'opening_inbound' : 'opening',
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
    sink: {
      turn(t) { turns.push({ role: t.role, text: t.text, node_id: t.node_id }); },
      state() {},
      async finish(r) { results.push(r); },
    },
    clock,
  });

  return {
    brain,
    clock,
    deps,
    sent,
    ttsBodies,
    llmCalls,
    turns,
    results,
    session,
    emitStt: async (e: SttEvent) => { sttCb!(e); await flushMicrotasks(); },
    ackLast: async () => {
      const ck = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1);
      if (ck) session.onPlayed(ck.name);
      await flushMicrotasks();
    },
  };
}

test('Manners: slow mode triggers ("కొంచెం నెమ్మదిగా చెప్పండి", 2 repeats, 2 cut-offs) and stays on', () => {
  const m1 = new Manners();
  assert.equal(m1.slow, false);
  m1.heard({ text: 'కొంచెం నెమ్మదిగా చెప్పండి', lang: 'te-IN', cutOff: false, askedRepeat: false });
  assert.equal(m1.slow, true);
  // Normal subsequent speech keeps slow mode on
  m1.heard({ text: 'సరే అండి', lang: 'te-IN', cutOff: false, askedRepeat: false });
  assert.equal(m1.slow, true);

  const m2 = new Manners();
  m2.heard({ text: 'what?', lang: 'en-IN', cutOff: false, askedRepeat: true });
  assert.equal(m2.slow, false);
  m2.heard({ text: 'pardon?', lang: 'en-IN', cutOff: false, askedRepeat: true });
  assert.equal(m2.slow, true);

  const m3 = new Manners();
  m3.heard({ text: '', lang: 'en-IN', cutOff: true, askedRepeat: false });
  assert.equal(m3.slow, false);
  m3.heard({ text: '', lang: 'en-IN', cutOff: true, askedRepeat: false });
  assert.equal(m3.slow, true);
});

test('Manners: ack skips 1-word and upset turns, alternates ack/ack_2, respects 8s cooldown', () => {
  let now = 10_000;
  const m = new Manners({ now: () => now });

  // 1-word answer -> null
  assert.equal(m.ack({ intent: 'answer', words: 1, lastIntent: null }), null);
  // Upset now or last turn -> null
  assert.equal(m.ack({ intent: 'abusive', words: 5, lastIntent: null }), null);
  assert.equal(m.ack({ intent: 'not_interested', words: 5, lastIntent: null }), null);
  assert.equal(m.ack({ intent: 'answer', words: 5, lastIntent: 'abusive' }), null);

  // Valid answer -> ack, then within 8s -> null
  assert.equal(m.ack({ intent: 'answer', words: 4, lastIntent: null }), 'ack');
  now += 4000;
  assert.equal(m.ack({ intent: 'answer', words: 4, lastIntent: null }), null);

  // After 8s -> alternates to ack_2
  now += 5000;
  assert.equal(m.ack({ intent: 'answer', words: 4, lastIntent: null }), 'ack_2');

  // After 8s, question -> ack_question; never ack_question twice in a row
  now += 9000;
  assert.equal(m.ack({ intent: 'question', words: 5, lastIntent: 'answer' }), 'ack_question');
  now += 9000;
  assert.equal(m.ack({ intent: 'question', words: 5, lastIntent: 'question' }), null);
});

test('Manners: tooSimilar catches >80% identical sentences and allows distinct wording', () => {
  const m = new Manners();
  assert.equal(m.tooSimilar('Our evening batches run from 5 PM to 6 PM daily.'), false);
  assert.equal(m.tooSimilar('Our evening batches run from 5 PM to 6 PM daily!'), true);
  assert.equal(m.tooSimilar('Our evening batches run from 5 PM to 7 PM daily.'), true);
  assert.equal(m.tooSimilar('Classes are held in the evening between five and six.'), false);
});

test('05 §2.7 row 1: outbound waits for "hello" (opening 200ms after it ends), silence at 1200ms, inbound at once', async () => {
  // 1. Outbound with "hello" at 900 ms ending at 1050 ms -> opening starts 200 ms later (1250 ms)
  const hHello = makeSessionHarness({ direction: 'outbound', helloWaitMs: 1200 });
  await flushMicrotasks();
  assert.equal(hHello.sent.filter((m) => m.event === 'playAudio').length, 0);

  await hHello.clock.advance(900);
  await hHello.emitStt({ type: 'speech_start' });
  assert.equal(hHello.sent.filter((m) => m.event === 'playAudio').length, 0);

  await hHello.clock.advance(150); // t = 1050 ms
  await hHello.emitStt({ type: 'final', text: 'Hello', confidence: 0.95, language: 'en-IN' });
  await hHello.clock.advance(199); // 199 ms after hello ended (1249 ms, already past 1200 ms!)
  assert.equal(hHello.sent.filter((m) => m.event === 'playAudio').length, 0, 'must wait full 200 ms after hello ends');

  await hHello.clock.advance(1); // 200 ms after hello ended (1250 ms)
  assert.ok(hHello.sent.some((m) => m.event === 'playAudio'), 'opening must play 200 ms after hello ends');
  await hHello.session.end('customer');

  // 2. Outbound silence -> starts at 1200 ms
  const hSilence = makeSessionHarness({ direction: 'outbound', helloWaitMs: 1200 });
  await flushMicrotasks();
  await hSilence.clock.advance(1199);
  assert.equal(hSilence.sent.filter((m) => m.event === 'playAudio').length, 0);
  await hSilence.clock.advance(1);
  assert.ok(hSilence.sent.some((m) => m.event === 'playAudio'), 'opening must start at 1200 ms on silence');
  await hSilence.session.end('customer');

  // 3. Inbound -> starts at once (0 ms)
  const hIn = makeSessionHarness({ direction: 'inbound', helloWaitMs: 1200 });
  await flushMicrotasks();
  assert.ok(hIn.sent.some((m) => m.event === 'playAudio'), 'inbound opening must play at once');
  await hIn.session.end('customer');
});

test('05 §2.7 row 2: "కొంచెం నెమ్మదిగా చెప్పండి" turns slow mode on (0.88 pace, 1.25x silence, prompt note) and stays on', async () => {
  const h = makeSessionHarness({ silenceMs: 8000 });
  await flushMicrotasks();
  await h.ackLast();

  h.deps.fake.llm.replies.push(
    { language: 'te-IN', parts: [{ line: 'ask_location' }], fields: emptyFields(), intent: 'answer', tool: null, outcome: null, end_call: false },
    { language: 'te-IN', parts: [{ line: 'ask_age' }], fields: emptyFields(), intent: 'answer', tool: null, outcome: null, end_call: false },
  );

  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'కొంచెం నెమ్మదిగా చెప్పండి', confidence: 0.95, language: 'te-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await h.ackLast();

  const slowBody = h.ttsBodies.at(-1)!;
  assert.equal(slowBody.pace, 0.88, 'speaking pace must be 0.88 in slow mode');

  // Silence timer should now be 8000 * 1.25 = 10000 ms (not fired at 8500 ms)
  const cksBeforeSilence = h.sent.filter((m) => m.event === 'checkpoint').length;
  await h.clock.advance(8500);
  assert.equal(h.sent.filter((m) => m.event === 'checkpoint').length, cksBeforeSilence, 'silence limit must be 1.25x in slow mode');
  await h.clock.advance(1500); // total 10000 ms
  assert.equal(h.sent.filter((m) => m.event === 'checkpoint').length, cksBeforeSilence + 1);
  await h.ackLast();

  // Next turn still in slow mode and carries prompt note
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'రామ్ నగర్', confidence: 0.95, language: 'te-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  const promptText = String(h.llmCalls.at(-1)!.messages.at(-1)!.content);
  assert.match(promptText, /very short sentences, one idea each/i);
  assert.equal(h.ttsBodies.at(-1)!.pace, 0.88, 'slow mode stays on for the rest of the call');
  await h.session.end('customer');
});

test('05 §2.7 rows 3 & 4: hesitation waits without finishing sentence; cut-off passes "sorry, go on" note', async () => {
  const h = makeSessionHarness();
  await flushMicrotasks();
  await h.ackLast();

  // Row 3: "my number is… um…" has completeness 0.1 -> waits longer than 500 ms without committing
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'partial', text: 'my area is um' });
  h.session.onAudio(Buffer.alloc(500 * 16));
  await flushMicrotasks();
  assert.equal(h.llmCalls.length, 0, 'hesitation must wait and never finish their sentence');

  // They finish the sentence
  h.deps.fake.llm.replies.push(
    { language: 'en-IN', parts: [{ text: 'Got it, Ram Nagar.' }], fields: { ...emptyFields(), location: 'Ram Nagar' }, intent: 'answer', tool: null, outcome: null, end_call: false },
    { language: 'en-IN', parts: [{ text: 'Sorry, go on.' }], fields: emptyFields(), intent: 'answer', tool: null, outcome: null, end_call: false },
  );
  await h.emitStt({ type: 'final', text: 'my area is um Ram Nagar.', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1000 * 16));
  await flushMicrotasks();
  assert.equal(h.llmCalls.length, 1);
  await h.ackLast();

  // Row 4: Cut-off within <700 ms after commit triggers cutOff prompt note ("sorry, go on", no explanation)
  h.session.onAudio(Buffer.alloc(400 * 16)); // < 700 ms since commit
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'Wait I was still talking', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  const msg2 = String(h.llmCalls.at(-1)!.messages.at(-1)!.content);
  assert.match(msg2, /sorry, go on/i);
  await h.session.end('customer');
});

test('05 §2.7 rows 5 & 6: upset waits a turn with no ack/sales question; last 3 agent sentences in prompt & >80% repeat dropped', async () => {
  const h = makeSessionHarness();
  await flushMicrotasks();
  await h.ackLast();

  // Row 5: upset customer -> node waits one turn, prompt forbids sales question & cheerful ack
  h.deps.fake.llm.replies.push(
    { language: 'en-IN', parts: [{ text: 'I understand, I will not disturb you.' }], fields: emptyFields(), intent: 'not_interested', tool: null, outcome: null, end_call: false },
    { language: 'en-IN', parts: [{ text: 'We offer dance classes every evening.' }], fields: emptyFields(), intent: 'answer', tool: null, outcome: null, end_call: false },
    { language: 'en-IN', parts: [{ text: 'We offer dance classes every evening.' }, { text: 'Classes are held at our Ram Nagar studio.' }], fields: emptyFields(), intent: 'answer', tool: null, outcome: null, end_call: false },
  );

  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'I am really upset and not interested right now.', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await h.ackLast();

  // Next turn: prompt shows last agent sentence and no sales question on upset
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'Actually tell me what you offer.', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await h.ackLast();

  // Turn 3: LLM repeats 'We offer dance classes every evening.' (>80% same) -> engine drops duplicate and speaks only 'Classes are held at our Ram Nagar studio.'
  const ttsBefore = h.ttsBodies.length;
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'Tell me again.', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();

  const lastUserMsg = String(h.llmCalls.at(-1)!.messages.at(-1)!.content);
  assert.match(lastUserMsg, /We offer dance classes every evening/);
  const spokenNew = h.ttsBodies.slice(ttsBefore).map((b) => b.text).join(' ');
  assert.doesNotMatch(spokenNew, /We offer dance classes every evening/);
  assert.match(spokenNew, /Classes are held at our Ram Nagar studio/);
  await h.session.end('customer');

  // Also check prompt.ts directly for upset + last 3 sentences
  const p = turnMessage({
    known: {},
    node: null,
    unlocked: [],
    hits: [],
    whisper: null,
    interruptedAfter: null,
    said: 'Sorry I am stressed',
    upset: true,
    lastAgentSentences: ['One.', 'Two.', 'Three.', 'Four.'],
  });
  assert.match(p, /no cheerful acknowledgement and no sales question/i);
  assert.doesNotMatch(p, /"One\."/);
  assert.match(p, /"Four\."/);
});

test('05 §2.7 rows 7 & 8: verbalize speaks money/phones/times naturally; call ends with agreement summary & goodbye', async () => {
  const brain = makeBrainFixture();
  const spoken = verbalize('Fee is ₹3,500 at 5:30 PM, call 9876543210.', 'te-IN', brain.spec);
  assert.match(spoken, /3500 రూపాయలు/);
  assert.match(spoken, /సాయంత్రం 5:30 గంటలకు/);
  assert.match(spoken, /9 8 7 6 5 4 3 2 1 0/);

  // Row 8: closing turn ends cleanly
  const h = makeSessionHarness();
  await flushMicrotasks();
  await h.ackLast();
  h.deps.fake.llm.replies.push({
    language: 'en-IN',
    parts: [{ text: 'Your visit is confirmed for Saturday at 5 PM. Goodbye!' }],
    fields: { ...emptyFields(), visit_time: 'Saturday 5 PM' },
    intent: 'goodbye',
    tool: null,
    outcome: 'visit_booked',
    end_call: true,
  });
  await h.emitStt({ type: 'speech_start' });
  await h.emitStt({ type: 'final', text: 'Saturday 5 PM works, bye.', confidence: 0.95, language: 'en-IN' });
  h.session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await h.ackLast();
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0]!.outcome, 'visit_booked');
});
