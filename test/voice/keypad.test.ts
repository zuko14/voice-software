import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import { makeBrain, type Brain } from '../../src/knowledge/brain.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import { Keypad } from '../../src/voice/keypad.ts';
import { CallSession, type CallResult, type Clock } from '../../src/voice/session.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker } from '../../src/voice/tts/speaker.ts';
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

const phoneField: AgentSpec['fields'][number] = { key: 'phone', label: 'Phone number', type: 'phone', required: true, confirm: true };
const ageField: AgentSpec['fields'][number] = { key: 'age', label: 'Age', type: 'number', required: true, confirm: false };
const interestField: AgentSpec['fields'][number] = { key: 'interest', label: 'Interest', type: 'enum', options: ['dance', 'gymnastics', 'both'], required: true, confirm: false };

test('Keypad unit: phone 10 keys, * restarts, # ends, 5s timeout ends, enum 1..4, junk ignored', async () => {
  const clock = new FakeClock();

  // 1. Keys before begin never crash
  const idle = new Keypad({ clock });
  assert.doesNotThrow(() => {
    idle.digit('1');
    idle.digit('#');
    idle.digit('*');
    idle.digit('X');
  });
  assert.equal(idle.value(), null);

  // 2. Phone: * restarts, 10 keys finishes immediately with E.164
  const kPhone = new Keypad({ clock });
  kPhone.begin(phoneField);
  for (const d of '999') kPhone.digit(d);
  assert.equal(kPhone.value(), null); // not finished yet
  kPhone.digit('*'); // restart
  for (const d of '9876543210') kPhone.digit(d);
  assert.equal(kPhone.value(), '+919876543210');

  // 3. Number: # ends early
  const kNum = new Keypad({ clock });
  kNum.begin(ageField);
  kNum.digit('1');
  kNum.digit('2');
  assert.equal(kNum.value(), null);
  kNum.digit('#');
  assert.equal(kNum.value(), '12');

  // 4. Number: 5 s inactivity ends it
  const kNum5 = new Keypad({ clock });
  kNum5.begin(ageField);
  kNum5.digit('4');
  await clock.advance(4999);
  assert.equal(kNum5.value(), null);
  await clock.advance(1);
  assert.equal(kNum5.value(), '4');

  // 5. Enum: 1..4 selects option immediately, out of range ignored
  const kEnum = new Keypad({ clock });
  kEnum.begin(interestField);
  kEnum.digit('9');
  kEnum.digit('0');
  assert.equal(kEnum.value(), null);
  kEnum.digit('2');
  assert.equal(kEnum.value(), 'gymnastics');
});

function makeKeypadBrain(): Brain {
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
  spec.fields = [
    phoneField,
    { key: 'interest', label: 'Interest', type: 'enum', options: ['dance', 'gymnastics', 'both'], required: true, confirm: false },
    { key: 'location', label: 'Location', type: 'text', required: false, confirm: false },
  ];
  spec.lines.ask_phone = { text: { 'en-IN': 'May I know your phone number?' }, who: 'model' };
  spec.missions[0]!.flow = [
    { id: 'ask_phone', goal: 'Ask for phone number', collects: ['phone'], say: ['ask_phone'], when: [], tools: [], answer_kind: 'phone', max_asks: 2 },
    { id: 'ask_interest', goal: 'Ask interest', collects: ['interest'], say: ['ask_interest'], when: [], tools: [], answer_kind: 'choice', max_asks: 2 },
    { id: 'ask_location', goal: 'Ask location', collects: ['location'], say: ['ask_location'], when: [], tools: [], answer_kind: 'free', max_asks: 2 },
  ];
  return makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec, actions: [] },
    [],
  );
}

test('CallSession: phone misheard twice -> use_keypad, * + 10 keys saved as confirmed, speaking while typing understood, unasked keys ignored', async () => {
  const brain = makeKeypadBrain();
  const clock = new FakeClock();
  const deps = fakeDeps();
  const ttsBodies: string[] = [];
  const sent: PlivoOut[] = [];
  const results: CallResult[] = [];
  let sttCb: ((e: SttEvent) => void) | null = null;

  const speaker = new Speaker({
    env: deps.env,
    cache: new LineCache(deps.storage),
    breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 'sess-keypad',
    fetchFn: (async (_u, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      ttsBodies.push(b.text);
      return new Response(JSON.stringify({ audios: [Buffer.alloc(1600, 1).toString('base64')] }), { status: 200 });
    }) as typeof fetch,
  });

  const empty = { phone: null, interest: null, location: null };
  deps.fake.llm.replies.push(
    JSON.stringify({ language: 'en-IN', parts: [{ line: 'ask_phone' }], fields: empty, intent: 'unclear', tool: null, outcome: null, end_call: false }),
    JSON.stringify({ language: 'en-IN', parts: [{ text: 'Could you say the digits again?' }], fields: empty, intent: 'unclear', tool: null, outcome: null, end_call: false }),
    // Speaking while typing ("wait let me re-enter it"): still understood!
    JSON.stringify({ language: 'en-IN', parts: [{ text: 'Sure, take your time typing.' }], fields: empty, intent: 'answer', tool: null, outcome: null, end_call: false }),
    // After keypad finishes, confirms & moves to ask_interest
    JSON.stringify({ language: 'en-IN', parts: [{ line: 'ask_interest' }], fields: empty, intent: 'answer', tool: null, outcome: null, end_call: false }),
    // Location turn after unasked enum key was ignored
    JSON.stringify({ language: 'en-IN', parts: [{ line: 'ask_location' }], fields: { ...empty, interest: 'dance' }, intent: 'answer', tool: null, outcome: null, end_call: false }),
  );

  const session = new CallSession({
    brain,
    info: {
      callId: null,
      sessionId: 'sess-keypad',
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
  });

  const ackLast = async () => {
    const ck = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1);
    if (ck) session.onPlayed(ck.name);
    await flushMicrotasks();
  };

  await flushMicrotasks();
  await ackLast();

  // Try 1: phone misheard
  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'nine eight mumble', confidence: 0.5, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  // Try 2: phone misheard again -> triggers use_keypad!
  const ttsBefore2 = ttsBodies.length;
  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'nine seven mumble', confidence: 0.5, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  assert.ok(ttsBodies.slice(ttsBefore2).some((t) => /type it on your phone|press hash/i.test(t)), 'expected use_keypad after 2 failed tries');

  // Caller starts typing '987', then speaks while typing, then presses '*' and types '9876543210'
  session.onDtmf('9');
  session.onDtmf('8');
  session.onDtmf('7');

  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'wait let me re-enter it', confidence: 0.95, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  session.onDtmf('*');
  for (const d of '9876543210') session.onDtmf(d);
  await flushMicrotasks();
  await ackLast();

  // Now active node is ask_interest (enum), nobody asked for keypad yet -> pressing '1' or '9' must NOT choose an option or crash
  session.onDtmf('1');
  session.onDtmf('9');
  session.onDtmf('#');
  await flushMicrotasks();

  // Answer interest by voice ('dance')
  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'dance please', confidence: 0.95, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  await session.end('customer');
  assert.equal(results.length, 1);
  assert.equal(results[0]!.fields.phone, '+919876543210');
  assert.equal(results[0]!.fields.interest, 'dance');
});

test('CallSession: unprompted DTMF accepted on phone/number; enum misheard twice -> "1 for..., 2 for..." max 4 options', async () => {
  const brain = makeKeypadBrain();
  brain.spec.fields[1] = { key: 'interest', label: 'Interest', type: 'enum', options: ['dance', 'gymnastics', 'both', 'music', 'yoga'], required: true, confirm: false };
  const clock = new FakeClock();
  const deps = fakeDeps();
  const ttsBodies: string[] = [];
  const sent: PlivoOut[] = [];
  const results: CallResult[] = [];
  let sttCb: ((e: SttEvent) => void) | null = null;

  const speaker = new Speaker({
    env: deps.env,
    cache: new LineCache(deps.storage),
    breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 'sess-keypad-2',
    fetchFn: (async (_u, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      ttsBodies.push(b.text);
      return new Response(JSON.stringify({ audios: [Buffer.alloc(1600, 1).toString('base64')] }), { status: 200 });
    }) as typeof fetch,
  });

  const empty = { phone: null, interest: null, location: null };
  deps.fake.llm.replies.push(
    JSON.stringify({ language: 'en-IN', parts: [{ line: 'ask_interest' }], fields: empty, intent: 'answer', tool: null, outcome: null, end_call: false }),
    JSON.stringify({ language: 'en-IN', parts: [{ text: 'Sorry, which one?' }], fields: empty, intent: 'unclear', tool: null, outcome: null, end_call: false }),
    JSON.stringify({ language: 'en-IN', parts: [{ text: 'Please pick one.' }], fields: empty, intent: 'unclear', tool: null, outcome: null, end_call: false }),
    JSON.stringify({ language: 'en-IN', parts: [{ line: 'ask_location' }], fields: empty, intent: 'answer', tool: null, outcome: null, end_call: false }),
  );

  const session = new CallSession({
    brain,
    info: {
      callId: null,
      sessionId: 'sess-keypad-2',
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
  });

  const ackLast = async () => {
    const ck = sent.filter((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint').at(-1);
    if (ck) session.onPlayed(ck.name);
    await flushMicrotasks();
  };

  await flushMicrotasks();
  await ackLast();

  // Unprompted phone DTMF on ask_phone (before any failed voice tries)
  for (const d of '9876501234') session.onDtmf(d);
  await flushMicrotasks();
  await ackLast();

  // Enum misheard twice -> use_keypad + 4 options max (yoga excluded)
  const beforeEnum = ttsBodies.length;
  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'maybe something else', confidence: 0.5, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  sttCb!({ type: 'speech_start' });
  sttCb!({ type: 'final', text: 'still unclear', confidence: 0.5, language: 'en-IN' });
  session.onAudio(Buffer.alloc(1500 * 16));
  await flushMicrotasks();
  await ackLast();

  const enumSpoken = ttsBodies.slice(beforeEnum).join(' ');
  assert.match(enumSpoken, /1 for dance, 2 for gymnastics, 3 for both, 4 for music/);
  assert.doesNotMatch(enumSpoken, /yoga/);

  // Press '2' -> selects gymnastics
  session.onDtmf('2');
  await flushMicrotasks();
  await ackLast();

  await session.end('customer');
  assert.equal(results[0]!.fields.phone, '+919876501234');
  assert.equal(results[0]!.fields.interest, 'gymnastics');
});
