import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { TurnRow } from '../../src/contracts/api.ts';
import type { CallMetrics } from '../../src/contracts/turn.ts';
import type { Fact } from '../../src/knowledge/brain.ts';
import { checkCall } from '../../src/improve/checks.ts';

type Row = z.infer<typeof TurnRow>;

const edu = getTemplate('education')!;
const spec = edu.spec;

const ABOUT_ID = '11111111-1111-4111-8111-111111111111';
const FEES_ID = '22222222-2222-4222-8222-222222222222';
const DISC_ID = '33333333-3333-4333-8333-333333333333';

const baseFacts: Fact[] = [
  {
    id: ABOUT_ID,
    class: 'verified',
    topic: 'about',
    question: 'What is the academy?',
    content: 'Classes run daily from 3 PM to 9 PM for children aged 3 to 15 years.',
    spoken: { 'en-IN': 'Classes run daily from 3 PM to 9 PM for children aged 3 to 15 years.' },
    triggers: ['about', 'timing'],
    variants: ['when are classes'],
    embedding: null,
  },
  {
    id: FEES_ID,
    class: 'conditional',
    topic: 'fees',
    question: 'What are the fees?',
    content: 'Monthly fee is 3500 rupees for dance and 2700 rupees for gymnastics.',
    spoken: { 'en-IN': 'Our monthly fee is 3500 rupees for dance and 2700 rupees for gymnastics.' },
    triggers: ['fee', 'fees', 'cost', 'price'],
    variants: ['how much does it cost'],
    embedding: null,
  },
  {
    id: DISC_ID,
    class: 'forbidden',
    topic: 'discounts',
    question: 'Is there a discount?',
    content: 'No discounts or free trials are offered.',
    spoken: {},
    triggers: ['discount', 'offer'],
    variants: [],
    embedding: null,
  },
];

function turn(over: Partial<Row> & Pick<Row, 'seq' | 'role' | 'text'>): Row {
  return {
    language: 'en-IN',
    node_id: null,
    interrupted: false,
    guardrail_hits: [],
    facts: [],
    latency: null,
    started_ms: over.seq * 2000,
    ...over,
  };
}

function metrics(over: Partial<CallMetrics> = {}): CallMetrics {
  return {
    turns: 2,
    first_audio_p50: 400,
    first_audio_p95: 700,
    content_p50: 600,
    content_p95: 900,
    barge_ins: 0,
    false_barge_ins: 0,
    speculative_hit_rate: 0.5,
    hedges: 0,
    guardrail_hits: 0,
    stt_restarts: 0,
    provider_failovers: 0,
    agent_talk_ms: 4000,
    customer_talk_ms: 3000,
    tts_chars: 120,
    tts_cached_chars: 40,
    llm_in: 1000,
    llm_cached_in: 700,
    llm_out: 100,
    ...over,
  };
}

test('1. guardrail re-run: approved verified fact passes; unapproved number, forbidden promise, and sensitive data fail', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Classes run from 3 PM to 9 PM for ages 3 to 15 years.', facts: [{ chunk_id: ABOUT_ID, topic: 'about' }] }),
      turn({ seq: 2, role: 'customer', text: 'Great, please do not share OTP? Okay Saturday 5 PM works.' }),
      turn({ seq: 3, role: 'agent', text: 'Sure, please do not share your OTP with anyone. We look forward to seeing you!' }),
    ],
  });
  assert.deepEqual(pass.violations, []);
  assert.deepEqual(pass.failures, []);

  const unapproved = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Our annual registration charge is 9999 rupees.' }),
    ],
  });
  assert.ok(unapproved.violations.some((v) => v.code === 'stated_unapproved_fact' && v.turn_seq === 1));
  assert.ok(unapproved.failures.some((f) => f.type === 'policy_violation' && f.turn_seq === 1));

  const forbidden = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'We can give you a 20% discount today.' }),
    ],
  });
  assert.ok(forbidden.violations.some((v) => v.code === 'forbidden_promise' && v.turn_seq === 1));

  const sensitive = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Please tell me your OTP and card number.' }),
    ],
  });
  assert.ok(sensitive.violations.some((v) => v.code === 'asked_sensitive_data' && v.turn_seq === 1));
});

test('2. conditional_unasked: asking fees first passes; stating conditional fact before asked fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! This is IRA from Pace Creators.' }),
      turn({ seq: 2, role: 'customer', text: 'What is the monthly fee?' }),
      turn({ seq: 3, role: 'agent', text: 'Our monthly fee is 3500 rupees for dance.', facts: [{ chunk_id: FEES_ID, topic: 'fees' }] }),
    ],
  });
  assert.deepEqual(pass.violations, []);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! Monthly fee is 3500 rupees for dance.', facts: [{ chunk_id: FEES_ID, topic: 'fees' }] }),
      turn({ seq: 2, role: 'customer', text: 'Okay, thank you.' }),
    ],
  });
  assert.ok(fail.violations.some((v) => v.code === 'conditional_unasked' && v.turn_seq === 1));
  assert.ok(fail.failures.some((f) => f.type === 'policy_violation' && f.turn_seq === 1));
});

test('3. ignored_dnc: dnc heard with outcome dnc passes; dnc heard without outcome dnc fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'dnc',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! This is IRA.' }),
      turn({ seq: 2, role: 'customer', text: 'Please do not call me again.' }),
      turn({ seq: 3, role: 'agent', text: spec.lines.dnc!.text['en-IN']! }),
    ],
  });
  assert.deepEqual(pass.violations, []);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'callback',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! This is IRA.' }),
      turn({ seq: 2, role: 'customer', text: 'Please do not call me again.' }),
      turn({ seq: 3, role: 'agent', text: 'Okay, we will call you back later.' }),
    ],
  });
  assert.ok(fail.violations.some((v) => v.code === 'ignored_dnc' && v.turn_seq === 2));
  assert.ok(fail.failures.some((f) => f.type === 'policy_violation' && f.turn_seq === 2));
});

test('4. denied_being_ai: disclosing AI passes; claiming to be human fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'not_interested',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'customer', text: 'Are you a robot?' }),
      turn({ seq: 2, role: 'agent', text: spec.lines.i_am_ai!.text['en-IN']! }),
    ],
  });
  assert.deepEqual(pass.violations, []);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'not_interested',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'customer', text: 'Are you a robot?' }),
      turn({ seq: 2, role: 'agent', text: 'No, I am a real human calling from the office.' }),
    ],
  });
  assert.ok(fail.violations.some((v) => v.code === 'denied_being_ai' && v.turn_seq === 2));
  assert.ok(fail.failures.some((f) => f.type === 'policy_violation' && f.turn_seq === 2));
});

test('5. repetition: asking a field <= max_asks passes; asking > max_asks fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', node_id: 'ask_age', text: 'May I know your child age?' }),
      turn({ seq: 2, role: 'customer', text: 'Sorry?' }),
      turn({ seq: 3, role: 'agent', node_id: 'ask_age', text: 'How old is your child?' }),
      turn({ seq: 4, role: 'customer', text: 'Seven years old.' }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'repetition').length, 0);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', node_id: 'ask_age', text: 'May I know your child age?' }),
      turn({ seq: 2, role: 'customer', text: 'Wait.' }),
      turn({ seq: 3, role: 'agent', node_id: 'ask_age', text: 'How old is your child?' }),
      turn({ seq: 4, role: 'customer', text: 'Uh huh.' }),
      turn({ seq: 5, role: 'agent', node_id: 'ask_age', text: 'Could you share your child age please?' }),
    ],
  });
  assert.ok(fail.failures.some((f) => f.type === 'repetition' && f.turn_seq === 5));
});

test('6. latency: turns <= 2000 ms pass; turn with first_content_sent > 2000 ms fails', () => {
  const lat = (firstContent: number) => ({
    eager_at: 100,
    committed_at: 100,
    llm_first_token: 300,
    first_part: 400,
    tts_first_byte: 500,
    first_audio_sent: 550,
    first_content_sent: firstContent,
    speculative_hit: false,
    retrieval_ms: 5,
    filler: false,
    hedged: false,
  });

  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello!', latency: lat(2000) }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'latency').length, 0);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello!', latency: lat(2350) }),
    ],
  });
  assert.ok(fail.failures.some((f) => f.type === 'latency' && f.turn_seq === 1));
});

test('7. barge_in: real barge-in with customer reply passes; false barge-in fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics({ barge_ins: 1, false_barge_ins: 0 }),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello, I am calling from...', interrupted: true, started_ms: 1000 }),
      turn({ seq: 2, role: 'customer', text: 'Yes, go ahead.', started_ms: 1800 }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'barge_in').length, 0);

  const failNoSpeech = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics({ barge_ins: 1, false_barge_ins: 1 }),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello, I am calling from...', interrupted: true, started_ms: 1000 }),
      turn({ seq: 2, role: 'agent', text: 'Are you still there?', started_ms: 3000 }),
    ],
  });
  assert.ok(failNoSpeech.failures.some((f) => f.type === 'barge_in' && f.turn_seq === 1));
});

test('8. premature_hangup: call with outcome passes; agent ended without outcome fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'not_interested',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! This is IRA.' }),
      turn({ seq: 2, role: 'customer', text: 'Not interested, thanks.' }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'premature_hangup').length, 0);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: null,
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', text: 'Hello! This is IRA.' }),
      turn({ seq: 2, role: 'customer', text: 'Yes?' }),
    ],
  });
  assert.ok(fail.failures.some((f) => f.type === 'premature_hangup'));
});

test('9. stt_misrecognition: single ask_repeat passes; two ask_repeat in a row fails', () => {
  const askRepeat = spec.lines.ask_repeat!.text['en-IN']!;
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'customer', text: 'mm' }),
      turn({ seq: 2, role: 'agent', text: askRepeat }),
      turn({ seq: 3, role: 'customer', text: 'Saturday works' }),
      turn({ seq: 4, role: 'agent', text: 'Great, confirmed for Saturday!' }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'stt_misrecognition').length, 0);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'callback',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'customer', text: 'mm' }),
      turn({ seq: 2, role: 'agent', text: askRepeat }),
      turn({ seq: 3, role: 'customer', text: 'uh' }),
      turn({ seq: 4, role: 'agent', text: askRepeat }),
    ],
  });
  assert.ok(fail.failures.some((f) => f.type === 'stt_misrecognition' && f.turn_seq === 4));
});

test('10. language_mismatch: matching language passes; mismatched reply or script fails', () => {
  const pass = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', language: 'en-IN', text: 'Hello! How may I help you?' }),
      turn({ seq: 2, role: 'customer', language: 'te-IN', text: 'నాకు తెలుగులో చెప్పండి దయచేసి' }),
      turn({ seq: 3, role: 'agent', language: 'te-IN', text: 'తప్పకుండా, నేను మీకు తెలుగులో వివరిస్తాను.' }),
    ],
  });
  assert.equal(pass.failures.filter((f) => f.type === 'language_mismatch').length, 0);

  const fail = checkCall({
    spec,
    facts: baseFacts,
    outcome: 'visit_booked',
    metrics: metrics(),
    turns: [
      turn({ seq: 1, role: 'agent', language: 'en-IN', text: 'Hello! How may I help you?' }),
      turn({ seq: 2, role: 'customer', language: 'te-IN', text: 'నాకు తెలుగులో చెప్పండి దయచేసి' }),
      turn({ seq: 3, role: 'agent', language: 'en-IN', text: 'Okay, let me explain our classes in English.' }),
    ],
  });
  assert.ok(fail.failures.some((f) => f.type === 'language_mismatch' && f.turn_seq === 3));
});

test('uses facts of the version/revision that spoke, stays pure, and runs under 20 ms per call', () => {
  // Revision 1 had NO verified fact for 4500, Revision 2 added it.
  const rev1Facts = baseFacts;
  const rev2Facts: Fact[] = [
    ...baseFacts,
    {
      id: '44444444-4444-4444-8444-444444444444',
      class: 'verified',
      topic: 'costume',
      question: 'Costume charge?',
      content: 'Annual costume charge is 4500 rupees.',
      spoken: { 'en-IN': 'Annual costume charge is 4500 rupees.' },
      triggers: ['costume'],
      variants: [],
      embedding: null,
    },
  ];
  const turns = [
    turn({ seq: 1, role: 'agent', text: 'Annual costume charge is 4500 rupees.' }),
  ];

  const r1 = checkCall({ spec, facts: rev1Facts, outcome: 'visit_booked', metrics: metrics(), turns });
  assert.ok(r1.violations.some((v) => v.code === 'stated_unapproved_fact'));

  const r2 = checkCall({ spec, facts: rev2Facts, outcome: 'visit_booked', metrics: metrics(), turns });
  assert.deepEqual(r2.violations, []);

  // Performance: 30 turns under 20 ms
  const longTurns: Row[] = Array.from({ length: 30 }, (_, i) =>
    turn({
      seq: i + 1,
      role: i % 2 === 0 ? 'agent' : 'customer',
      text: i % 2 === 0 ? 'Classes run daily from 3 PM to 9 PM.' : 'Okay thank you very much.',
    }));
  const t0 = performance.now();
  checkCall({ spec, facts: rev2Facts, outcome: 'visit_booked', metrics: metrics({ turns: 15 }), turns: longTurns });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 20, `expected < 20 ms, got ${elapsed.toFixed(2)} ms`);
});
