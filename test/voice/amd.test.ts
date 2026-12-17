import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import type { z } from 'zod';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { TurnRow } from '../../src/contracts/api.ts';
import type { Db } from '../../src/db/client.ts';
import { makeBrain } from '../../src/knowledge/brain.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { createLog } from '../../src/lib/log.ts';
import { AmdJudge } from '../../src/voice/amd.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { CallSession, type CallInfo, type CallResult, type CallSink, type Clock } from '../../src/voice/session.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker } from '../../src/voice/tts/speaker.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

function testSpec(leaveMachineMessage = false): AgentSpec {
  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'Admissions counsellor', style: 'Warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages: ['en-IN'],
    voices: { 'en-IN': { stt: { provider: 'sarvam', model: 'saaras:v4' }, tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 } } },
    fields: [],
    missions: [{
      id: 'invite',
      label: 'Trial class invitation',
      direction: 'both',
      purpose: 'promotional',
      objective: 'Invite to trial class',
      flow: [{ id: 'ask', goal: 'Ask interest' }],
      outcomes: ['visit_booked', 'callback'],
      default_inbound: true,
    }],
    lines: {
      opening: { text: { 'en-IN': 'Hello from Pace Creators!' }, who: 'engine' },
      still_there: { text: { 'en-IN': 'Are you still there?' }, who: 'engine' },
      silence_end: { text: { 'en-IN': 'Thank you, goodbye.' }, who: 'engine' },
      error: { text: { 'en-IN': 'Sorry, technical issue.' }, who: 'engine' },
      ack: { text: { 'en-IN': 'Okay' }, who: 'engine' },
      ack_2: { text: { 'en-IN': 'Got it' }, who: 'engine' },
      ack_question: { text: { 'en-IN': 'Sure' }, who: 'engine' },
      one_moment: { text: { 'en-IN': 'One moment please.' }, who: 'engine' },
      ask_repeat: { text: { 'en-IN': 'Could you repeat that?' }, who: 'engine' },
      use_keypad: { text: { 'en-IN': 'Please enter on keypad.' }, who: 'engine' },
      team_callback: { text: { 'en-IN': 'Our team will call you back.' }, who: 'engine' },
      lines_busy: { text: { 'en-IN': 'Lines are busy.' }, who: 'engine' },
      dnc: { text: { 'en-IN': 'We will not call again.' }, who: 'engine' },
      transfer: { text: { 'en-IN': 'Connecting you now.' }, who: 'engine' },
      i_am_ai: { text: { 'en-IN': 'I am an AI assistant.' }, who: 'engine' },
      time_limit: { text: { 'en-IN': 'We will continue later.' }, who: 'engine' },
      reconnect_opening: { text: { 'en-IN': 'Sorry, our call dropped.' }, who: 'engine' },
      machine_message: { text: { 'en-IN': 'Hello, this is Pace Creators. Please call us back.' }, who: 'engine' },
    },
    outcomes: [{ key: 'visit_booked', label: 'Booked', win: true }],
    policies: { leave_machine_message: leaveMachineMessage, silence_ms: 4000 },
    transfer: { enabled: false, to: null, when: [] },
    turn_taking: { hello_wait_ms: 0 },
  });
}

class FakeClock implements Clock {
  #now = 1_700_000_000_000;
  #nextId = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now() { return this.#now; }
  setTimeout(fn: () => void, ms: number) {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(h: unknown) {
    if (typeof h === 'number') this.#timers.delete(h);
  }
  async advance(ms: number) {
    const target = this.#now + ms;
    while (true) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, item] of this.#timers) {
        if (item.at <= target && (!next || item.at < next.at)) next = { id, ...item };
      }
      if (!next) break;
      this.#timers.delete(next.id);
      this.#now = next.at;
      next.fn();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    this.#now = target;
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
}

function makeSessionHarness(opts: { direction?: 'outbound' | 'inbound'; leaveMachineMessage?: boolean } = {}) {
  const clock = new FakeClock();
  const deps = fakeDeps();
  const spec = testSpec(opts.leaveMachineMessage ?? false);
  const brain = makeBrain({ versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec, actions: [] }, []);
  const pcm = Buffer.alloc(640, 1);
  const ttsTexts: string[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    if (init?.body) {
      const parsed = JSON.parse(String(init.body)) as { text?: string; inputs?: string[] };
      ttsTexts.push(parsed.text ?? parsed.inputs?.[0] ?? '');
    }
    return new Response(JSON.stringify({ audios: [pcm.toString('base64')] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const speaker = new Speaker({
    env: deps.env,
    cache: new LineCache(deps.storage),
    breakers: {},
    costs: deps.costs,
    cost: { purpose: 'tts_live', tenantId: brain.tenantId },
    sessionId: 'sess-amd',
    fetchFn,
  });

  let onSttEvent: ((e: SttEvent) => void) | null = null;
  const stt: SttStream = {
    write: () => {},
    setLanguage: () => {},
    close: () => {},
    seconds: () => 0,
  };

  const results: CallResult[] = [];
  const turns: Array<z.infer<typeof TurnRow>> = [];
  let hungUp = 0;

  const info: CallInfo = {
    callId: randomUUID(),
    sessionId: 'sess-amd',
    maxSeconds: 300,
    tenantId: brain.tenantId,
    direction: opts.direction ?? 'outbound',
    lead: { id: randomUUID(), name: 'Asha', attributes: {} },
    mission: 'invite',
    brief: '',
    context: {},
    previous: null,
    openingLine: 'opening',
    tz: 'Asia/Kolkata',
  };

  const sink: CallSink = {
    turn: (t) => turns.push(t),
    state: () => {},
    finish: async (r) => { results.push(r); },
  };

  const session = new CallSession({
    brain,
    info,
    deps,
    speaker,
    openStt: (o) => { onSttEvent = o.onEvent; return stt; },
    send: (m) => {
      if (m.event === 'checkpoint') {
        queueMicrotask(() => session.onPlayed(m.name));
      }
    },
    hangUp: () => { hungUp++; },
    tools: async () => ({ ok: false, text: 'unused' }),
    sink,
    clock,
    waitForHello: false,
  });

  return {
    session,
    clock,
    results,
    turns,
    ttsTexts,
    hungUp: () => hungUp,
    emitStt: (e: SttEvent) => onSttEvent?.(e),
  };
}

test('AmdJudge covers every row of 05 §4.5 with en, te, hi, ta carrier announcements, V-05 false, and human speech', () => {
  // 1. Plivo false or no signal changes nothing (never machine)
  const jFalse = new AmdJudge();
  assert.equal(jFalse.verdict(), 'unknown');
  jFalse.provider(false);
  assert.equal(jFalse.verdict(), 'unknown');
  jFalse.heard('Hello? Hello?', 900);
  assert.equal(jFalse.verdict(), 'human');
  jFalse.provider(false);
  assert.equal(jFalse.verdict(), 'human');

  // 2. Plivo true -> machine
  const jTrue = new AmdJudge();
  jTrue.provider(true);
  assert.equal(jTrue.verdict(), 'machine');

  // 3. Real carrier announcements in en, te, hi, ta -> machine
  for (const sample of [
    'The number you are calling is switched off. Please try again later.',
    'The subscriber you are trying to reach is currently not reachable.',
    'మీరు డయల్ చేసిన నంబర్ ప్రస్తుతం అందుబాటులో లేదు',
    'మీరు కాల్ చేసిన వ్యక్తి ప్రస్తుతం స్విచ్ ఆఫ్ లో ఉన్నారు',
    'जिस व्यक्ति को आपने कॉल किया है वह अभी उपलब्ध नहीं है',
    'आपके द्वारा डायल किया गया नंबर अभी स्विच ऑफ है',
    'நீங்கள் அழைக்கும் எண் தற்போது தொடர்பு எல்லைக்கு வெளியே உள்ளது',
    'நீங்கள் டயல் செய்த எண் சுவிட்ச் ஆஃப் செய்யப்பட்டுள்ளது',
  ]) {
    const j = new AmdJudge();
    j.heard(sample, 3000);
    assert.equal(j.verdict(), 'machine', sample);
  }

  // 4. IVR ("press 1 for") -> ivr
  for (const sample of [
    'Welcome to Apex. Press 1 for sales, press 2 for support.',
    'తెలుగు కోసం 1 నొక్కండి',
    'हिंदी के लिए 1 दबाएं',
    'தமிழுக்கு 1 அழுத்தவும்',
  ]) {
    const j = new AmdJudge();
    j.heard(sample, 2500);
    assert.equal(j.verdict(), 'ivr', sample);
  }

  // 5. Call screening -> screening
  for (const sample of [
    'Hi, who is calling and why?',
    'Please say your name after the tone.',
    'మీ పేరు మరియు కారణం చెప్పండి',
    'कृपया अपना नाम बताएं, कौन बोल रहा है?',
    'யார் பேசுகிறீர்கள், உங்கள் பெயரைச் சொல்லுங்கள்',
  ]) {
    const j = new AmdJudge();
    j.heard(sample, 2000);
    assert.equal(j.verdict(), 'screening', sample);
  }

  // 6. Unbroken speech > 6 s alone is NOT machine; needs one more agreeing signal
  const jLongOnly = new AmdJudge();
  jLongOnly.heard('Hi yes I wanted to check about the evening batch timings for my daughter next week', 6500);
  assert.notEqual(jLongOnly.verdict(), 'machine');

  const jLongAgree = new AmdJudge();
  jLongAgree.heard('Hello, I am not available to take your call right now, please try again later', 6500);
  assert.equal(jLongAgree.verdict(), 'machine');

  // 7. A person saying "Hello? Hello?" is never a machine
  const jHuman = new AmdJudge();
  jHuman.heard('Hello? Hello?', 1100);
  assert.equal(jHuman.verdict(), 'human');
});

test('CallSession handles machine_message / immediate stop, screening 20 s wait, and inbound skips AMD', async () => {
  // 1. Outbound machine without leave_machine_message: stops immediately with outcome machine
  const h1 = makeSessionHarness({ direction: 'outbound', leaveMachineMessage: false });
  await h1.clock.advance(50);
  h1.session.onAmd(true);
  await h1.clock.advance(50);
  assert.equal(h1.results.length, 1);
  assert.equal(h1.results[0]!.outcome, 'machine');
  assert.equal(h1.results[0]!.answered_by, 'machine');
  assert.equal(h1.ttsTexts.some((t) => t.includes('Please call us back')), false);

  // 2. Outbound machine with leave_machine_message: plays machine_message then ends as machine
  const h2 = makeSessionHarness({ direction: 'outbound', leaveMachineMessage: true });
  await h2.clock.advance(50);
  h2.emitStt({ type: 'final', text: 'The number you are calling is switched off', language: 'en-IN', confidence: 0.9 });
  await h2.clock.advance(200);
  assert.equal(h2.results.length, 1);
  assert.equal(h2.results[0]!.outcome, 'machine');
  assert.equal(h2.results[0]!.answered_by, 'machine');
  assert.equal(h2.ttsTexts.some((t) => t.includes('Please call us back')), true);

  // 3. Outbound screening: says one sentence (name, business, reason) and waits 20 s
  const h3 = makeSessionHarness({ direction: 'outbound' });
  await h3.clock.advance(50);
  h3.emitStt({ type: 'final', text: 'Who is calling and why?', language: 'en-IN', confidence: 0.95 });
  await h3.clock.advance(100);
  assert.equal(h3.ttsTexts.some((t) => t.includes('Ira') && t.includes('Pace Creators') && t.includes('Trial class invitation')), true);
  // At 10 s (< 20 s), call is still waiting (not timed out by normal 4 s silence_ms!)
  await h3.clock.advance(10_000);
  assert.equal(h3.results.length, 0);
  // After remaining 10+ s (total > 20 s), still_there fires
  await h3.clock.advance(10_500);
  assert.equal(h3.ttsTexts.some((t) => t.includes('Are you still there?')), true);
  await h3.session.end('customer');

  // 4. Inbound call skips AMD completely
  const h4 = makeSessionHarness({ direction: 'inbound' });
  await h4.clock.advance(50);
  h4.session.onAmd(true);
  h4.emitStt({ type: 'final', text: 'The number you are calling is switched off', language: 'en-IN', confidence: 0.9 });
  await h4.clock.advance(100);
  assert.equal(h4.results.length, 0);
  await h4.session.end('customer');
  assert.equal(h4.results[0]!.answered_by, 'human');
});

let db: Db;
let plivo: FakePlivo;

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_AMD_TEST', authToken: 'plivo-amd-secret-12345' });
  await plivo.start();
});

after(async () => {
  await plivo.stop();
});

beforeEach(async () => {
  plivo.requests = [];
});

test('POST /plivo/:account/amd handles Machine=false (no-op), late callback (only answered_by), unknown call (200 logged), and inbound (skipped)', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, s.accountId]);

  const logLines: string[] = [];
  const capLog = createLog(new Writable({ write(c, _e, cb) { logLines.push(c.toString()); cb(); } }));
  const deps = fakeDeps({ db });
  const srv = buildVoiceServer(deps, { logger: capLog });
  const addr = await srv.listen();

  try {
    // 1. Unknown call -> 200 and logged
    const unk = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/amd`,
      publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
      params: { CallUUID: 'unknown-amd-uuid', Machine: 'true' },
    });
    assert.equal(unk.status, 200);
    assert.ok(logLines.some((l) => l.includes('plivo_amd_unknown_call')));

    // 2. Ended outbound call: Machine=false changes nothing; Machine=true changes ONLY answered_by
    const endedId = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, outcome, ended_by, answered_by)
       values ($1, $2, 'outbound', $3, $4, $5, $6, 'invite', '+919833333331', 'cu-ended', 'completed', 'visit_booked', 'agent', 'human')`,
      [endedId, s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
    );
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/amd`,
      publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
      params: { CallUUID: 'cu-ended', Machine: 'false' },
    });
    const [afterFalse] = await db.query<{ answered_by: string }>(`select answered_by from calls where id = $1`, [endedId]);
    assert.equal(afterFalse!.answered_by, 'human');

    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/amd`,
      publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
      params: { CallUUID: 'cu-ended', Machine: 'true' },
    });
    const [afterTrue] = await db.query<{ status: string; outcome: string; answered_by: string }>(
      `select status, outcome, answered_by from calls where id = $1`,
      [endedId],
    );
    assert.equal(afterTrue!.answered_by, 'machine');
    assert.equal(afterTrue!.status, 'completed');
    assert.equal(afterTrue!.outcome, 'visit_booked');

    // 3. Inbound call -> skipped completely even when Machine=true
    const inId = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, provider_call_uuid, status, answered_by)
       values ($1, $2, 'inbound', $3, $4, $5, $6, 'invite', '+919833333332', 'cu-inbound', 'in_progress', 'human')`,
      [inId, s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId],
    );
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${s.accountId}/amd`,
      publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
      params: { CallUUID: 'cu-inbound', Machine: 'true' },
    });
    const [inRow] = await db.query<{ answered_by: string; status: string }>(`select answered_by, status from calls where id = $1`, [inId]);
    assert.equal(inRow!.answered_by, 'human');
    assert.equal(inRow!.status, 'in_progress');
  } finally {
    await srv.close();
  }
});
