import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { GoldenSave } from '../../src/contracts/api.ts';
import { ProposalPatch, RegressionResult } from '../../src/contracts/improve.ts';
import { makeBrain, type Fact } from '../../src/knowledge/brain.ts';
import { needsAudioReplay, replayAudio } from '../../src/improve/replay-audio.ts';
import type { OpenStt, SttEvent } from '../../src/voice/stt/types.ts';
import type { Tts } from '../../src/voice/tts/types.ts';
import { fakeDeps } from '../helpers/fakes.ts';

type Golden = z.infer<typeof GoldenSave> & { id: string };

const edu = getTemplate('education')!;
const FEES_ID = '22222222-2222-4222-8222-222222222222';
const facts: Fact[] = [
  {
    id: FEES_ID,
    class: 'conditional',
    topic: 'fees',
    question: 'What are the fees?',
    content: 'Monthly fee for dance is 3500 rupees.',
    spoken: { 'en-IN': 'Our monthly fee for dance is 3500 rupees.' },
    triggers: ['fee', 'fees', 'cost'],
    variants: ['how much'],
    embedding: null,
  },
];

function makeTonePcm(ms: number, amplitude = 8000): Buffer {
  const samples = Math.floor((ms * 8000) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    // 440 Hz tone so EnergyVad detects speech cleanly
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 8000));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makePausedSpeechPcm(part1Ms: number, pauseMs: number, part2Ms: number): Buffer {
  return Buffer.concat([
    makeTonePcm(part1Ms, 9000),
    Buffer.alloc(Math.floor((pauseMs * 8000) / 1000) * 2),
    makeTonePcm(part2Ms, 9000),
  ]);
}

function makeGolden(over: Partial<Golden> = {}): Golden {
  return {
    id: randomUUID(),
    name: 'Audio replay golden',
    mode: 'scripted',
    language: 'en-IN',
    script: {
      lead: { child_name: 'Aarav' },
      mission: 'invite_visit',
      direction: 'outbound',
      now: '2026-12-14T11:00:00+05:30',
      utterances: ['Yes, tell me about fees'],
      max_turns: 4,
    },
    expectations: [{ type: 'outcome', one_of: ['visit_booked'] }],
    critical: false,
    enabled: true,
    ...over,
  };
}

function makeTurnReply(say: string, outcome: string | null = 'visit_booked') {
  return {
    language: 'en-IN',
    parts: [{ text: say }],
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
    intent: outcome ? 'answer' : 'question',
    tool: null,
    outcome,
    end_call: outcome !== null,
  };
}

test('needsAudioReplay is true only for endpointing_param, stt_keyterm, and pronunciation', () => {
  const cases: Array<[z.infer<typeof ProposalPatch>['kind'], boolean]> = [
    ['endpointing_param', true],
    ['stt_keyterm', true],
    ['pronunciation', true],
    ['ask_admin_fact', false],
    ['faq_variant', false],
    ['line_edit', false],
    ['objection_playbook', false],
    ['prompt_patch', false],
  ];
  for (const [kind, expected] of cases) {
    assert.equal(needsAudioReplay(kind), expected, `patch kind ${kind}`);
  }
});

test('replayAudio synthesises customer audio once and caches it in tts-cache across runs and noise modes', async () => {
  const deps = fakeDeps();
  const synthCalls: string[] = [];
  const customerTts: Tts = async function* (r) {
    synthCalls.push(r.text);
    yield makeTonePcm(240);
  };
  const agentTts: Tts = async function* () {
    yield makeTonePcm(160);
  };

  let sttChunkCalls = 0;
  const openStt: OpenStt = (o) => {
    let bytes = 0;
    let emitted = false;
    return {
      write(pcm) {
        bytes += pcm.length;
        sttChunkCalls++;
        // Emit partial + final once enough audio frames arrived
        if (!emitted && bytes >= 2560) {
          emitted = true;
          o.onEvent({ type: 'speech_start' });
          o.onEvent({ type: 'partial', text: 'Yes tell me about fees' });
          o.onEvent({ type: 'final', text: 'Yes, tell me about fees', confidence: 0.95, language: 'en-IN' });
        }
      },
      setLanguage() {},
      close() {
        o.onEvent({ type: 'closed', expected: true });
      },
      seconds() {
        return bytes / 16000;
      },
    };
  };

  const brain = makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: edu.spec,
      actions: [],
    },
    facts,
  );
  const g = makeGolden();

  deps.fake.llm.replies.push(makeTurnReply('Great, your visit is booked!'));
  const r1 = await replayAudio(deps, {
    brain,
    golden: g,
    noise: 'none',
    customerTts,
    agentTts,
    openStt,
  });

  assert.equal(RegressionResult.safeParse(r1).success, true);
  assert.equal(r1.passed, true, r1.error ?? r1.failed_expectations.join('; '));
  assert.equal(r1.status, 'ok');
  assert.equal(synthCalls.length, 1);
  assert.ok(sttChunkCalls > 0);
  assert.ok(deps.fake.costs.every((c) => c.purpose === 'replay' && c.tenant_id === null));

  // Second run with street noise must reuse the cached customer PCM (no extra TTS synthesis!)
  deps.fake.llm.replies.push(makeTurnReply('Great, your visit is booked!'));
  const r2 = await replayAudio(deps, {
    brain,
    golden: g,
    noise: 'street',
    customerTts,
    agentTts,
    openStt,
  });

  assert.equal(r2.passed, true);
  assert.equal(synthCalls.length, 1, 'customer audio must be synthesised once and cached');
});

test('replayAudio measures cut-offs from TurnDetector when silence window is too short and reduces them when tuned', async () => {
  const deps = fakeDeps();
  // Utterance has a 420 ms internal pause between two spoken phrases
  const customerTts: Tts = async function* () {
    yield makePausedSpeechPcm(200, 420, 220);
  };
  const agentTts: Tts = async function* () {
    yield makeTonePcm(120);
  };

  // Fake STT emits phrase 1 during first speech burst and phrase 2 after the 420 ms pause
  const openStt: OpenStt = (o) => {
    let bytes = 0;
    let part1Sent = false;
    let part2Sent = false;
    return {
      write(pcm) {
        bytes += pcm.length;
        if (!part1Sent && bytes >= 2560) {
          part1Sent = true;
          o.onEvent({ type: 'speech_start' });
          o.onEvent({ type: 'final', text: 'Yes I want', confidence: 0.9, language: 'en-IN' });
        }
        // After 200ms + 420ms = 620ms (~9920 bytes) second burst starts
        if (!part2Sent && bytes >= 10880) {
          part2Sent = true;
          o.onEvent({ type: 'speech_start' });
          o.onEvent({ type: 'final', text: 'to book a visit', confidence: 0.92, language: 'en-IN' });
        }
      },
      setLanguage() {},
      close() {
        o.onEvent({ type: 'closed', expected: true });
      },
      seconds() {
        return bytes / 16000;
      },
    };
  };

  const g = makeGolden();

  // Short endpointing config (base_silence_ms: 250, min_silence_ms: 200) cuts off during the 420 ms pause
  const shortSpec = structuredClone(edu.spec);
  shortSpec.turn_taking = {
    ...shortSpec.turn_taking,
    base_silence_ms: 250,
    min_silence_ms: 200,
    max_silence_ms: 800,
  };
  const shortBrain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec: shortSpec, actions: [] },
    facts,
  );

  deps.fake.llm.replies.push(makeTurnReply('Your visit is booked!'));
  const shortReport = await replayAudio(deps, {
    brain: shortBrain,
    golden: g,
    noise: 'none',
    customerTts,
    agentTts,
    openStt,
  });
  assert.ok(shortReport.cutoffs >= 1, `expected cutoffs >= 1 with 250ms silence, got ${shortReport.cutoffs}`);

  // Tuned endpointing config (min_silence_ms: 600, base_silence_ms: 800) waits through the 420 ms pause
  const tunedSpec = structuredClone(edu.spec);
  tunedSpec.turn_taking = {
    ...tunedSpec.turn_taking,
    base_silence_ms: 800,
    min_silence_ms: 600,
    max_silence_ms: 1400,
  };
  const tunedBrain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec: tunedSpec, actions: [] },
    facts,
  );

  deps.fake.llm.replies.push(makeTurnReply('Your visit is booked!'));
  const tunedReport = await replayAudio(deps, {
    brain: tunedBrain,
    golden: g,
    noise: 'none',
    customerTts,
    agentTts,
    openStt,
  });
  assert.equal(tunedReport.cutoffs, 0);
});

test('replayAudio tracks false interruptions in speakerphone mode and rejects echo when overlap >= 80%', async () => {
  const deps = fakeDeps();
  const customerTts: Tts = async function* () {
    yield makeTonePcm(200);
  };
  const agentTts: Tts = async function* () {
    yield makeTonePcm(200);
  };

  // During agent playback (before customer turn), simulate speakerphone STT emitting:
  // 1) pure echo of agent line (ignored by shouldInterrupt)
  // 2) a spurious non-echo background word when bargein_min_words=1 (triggers false interruption)
  const openStt: OpenStt = (o) => {
    let bytes = 0;
    let duringAgentSent = false;
    let customerSent = false;
    return {
      write(pcm) {
        bytes += pcm.length;
        // Detect non-zero audio
        let peak = 0;
        for (let i = 0; i < pcm.length; i += 2) {
          const v = Math.abs(pcm.readInt16LE(i));
          if (v > peak) peak = v;
        }
        if (!duringAgentSent && peak > 100) {
          duringAgentSent = true;
          o.onEvent({ type: 'partial', text: 'Pace Creators Dance Academy' }); // echo of opening (overlap 100%)
          o.onEvent({ type: 'partial', text: 'traffic noise' }); // non-echo noise during agent playback
        }
        if (!customerSent && bytes >= 6400) {
          customerSent = true;
          o.onEvent({ type: 'final', text: 'Yes book visit', confidence: 0.9, language: 'en-IN' });
        }
      },
      setLanguage() {},
      close() {
        o.onEvent({ type: 'closed', expected: true });
      },
      seconds() {
        return bytes / 16000;
      },
    };
  };

  const sensitiveSpec = structuredClone(edu.spec);
  sensitiveSpec.turn_taking = { ...sensitiveSpec.turn_taking, bargein_min_words: 1 };
  const sensitiveBrain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec: sensitiveSpec, actions: [] },
    facts,
  );

  deps.fake.llm.replies.push(makeTurnReply('Your visit is booked!'));
  const report = await replayAudio(deps, {
    brain: sensitiveBrain,
    golden: makeGolden(),
    noise: 'speakerphone',
    customerTts,
    agentTts,
    openStt,
  });

  assert.equal(report.false_interruptions, 1);

  // Increasing bargein_min_words to 3 suppresses the 2-word background noise false interruption
  const strictSpec = structuredClone(edu.spec);
  strictSpec.turn_taking = { ...strictSpec.turn_taking, bargein_min_words: 3 };
  const strictBrain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec: strictSpec, actions: [] },
    facts,
  );
  deps.fake.llm.replies.push(makeTurnReply('Your visit is booked!'));
  const strictReport = await replayAudio(deps, {
    brain: strictBrain,
    golden: makeGolden(),
    noise: 'speakerphone',
    customerTts,
    agentTts,
    openStt,
  });

  assert.equal(strictReport.false_interruptions, 0);
});

test('replayAudio stops immediately with error when run cost exceeds maxCostPaise', async () => {
  const deps = fakeDeps();
  const customerTts: Tts = async function* () {
    yield makeTonePcm(200);
  };
  const agentTts: Tts = async function* () {
    yield makeTonePcm(120);
  };
  const openStt: OpenStt = (o) => {
    let bytes = 0;
    let emitted = false;
    return {
      write(pcm) {
        bytes += pcm.length;
        if (!emitted && bytes >= 2560) {
          emitted = true;
          o.onEvent({ type: 'final', text: 'Yes', confidence: 0.9, language: 'en-IN' });
        }
      },
      setLanguage() {},
      close() {
        o.onEvent({ type: 'closed', expected: true });
      },
      seconds() {
        return bytes / 16000;
      },
    };
  };

  // Force an expensive LLM reply cost (~644 paise > 100 paise cap) on turn 1
  const baseJson = deps.llm.json.bind(deps.llm);
  deps.llm.json = async function (req) {
    const res = await baseJson(req);
    deps.costs.add({
      idempotency_key: `expensive:${Date.now()}:${Math.random()}`,
      tenant_id: req.cost.tenantId,
      call_id: req.cost.callId ?? null,
      campaign_id: null,
      agent_id: null,
      provider: 'openrouter',
      service: 'llm',
      purpose: req.cost.purpose,
      model: 'expensive-model',
      tokens_in: 1000,
      tokens_cached: 0,
      tokens_out: 100,
      cost_paise: null,
      usd_micros: 70_000,
      source: 'provider_reported',
      raw_amount: '0.07',
      occurred_at: deps.now().toISOString(),
    });
    return { ...res, usage: { ...res.usage, usd_micros: 70_000 } };
  };

  const brain = makeBrain(
    { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec: edu.spec, actions: [] },
    facts,
  );
  // Multi-turn golden; turn 1 blows the 100-paise cap so turn 2 must never run
  const g = makeGolden({
    script: {
      lead: { child_name: 'Aarav' },
      mission: 'invite_visit',
      direction: 'outbound',
      now: '2026-12-14T11:00:00+05:30',
      utterances: ['Tell me more', 'Okay book it'],
      max_turns: 4,
    },
  });

  deps.fake.llm.replies.push(
    makeTurnReply('Sure, what day works?', null),
    makeTurnReply('Booked!', 'visit_booked'),
  );

  const report = await replayAudio(deps, {
    brain,
    golden: g,
    noise: 'none',
    maxCostPaise: 100,
    customerTts,
    agentTts,
    openStt,
  });

  assert.equal(report.status, 'error');
  assert.equal(report.passed, false);
  assert.ok(report.error && /cost/i.test(report.error));
  assert.ok(report.cost_paise > 100);
  // Turn 2's LLM reply was never consumed because the run stopped after turn 1 exceeded the cap
  assert.equal(deps.fake.llm.replies.length, 1);
});
