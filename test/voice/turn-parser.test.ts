import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Lang } from '../../src/contracts/common.ts';
import type { Turn } from '../../src/contracts/turn.ts';
import { createTurnParser } from '../../src/voice/turn-parser.ts';

type Event =
  | { type: 'language'; lang: Lang }
  | { type: 'line'; key: string }
  | { type: 'fact'; id: string }
  | { type: 'sentence'; text: string }
  | { type: 'done'; turn: Turn }
  | { type: 'error'; message: string };

const makeTurn = (over: Partial<Turn> = {}): Turn => ({
  language: 'en-IN',
  parts: [{ line: 'ask_location' }],
  fields: { location: null, child_age: null },
  intent: 'answer',
  tool: null,
  outcome: null,
  end_call: false,
  ...over,
});

function collect(json: string, chunker: (s: string) => string[], now?: () => number): Event[] {
  const events: Event[] = [];
  const p = createTurnParser({
    onLanguage: (lang) => events.push({ type: 'language', lang }),
    onLine: (key) => events.push({ type: 'line', key }),
    onFact: (id) => events.push({ type: 'fact', id }),
    onSentence: (text) => events.push({ type: 'sentence', text }),
    onDone: (turn) => events.push({ type: 'done', turn }),
    onError: (e) => events.push({ type: 'error', message: e.message }),
    ...(now ? { now } : {}),
  });
  for (const chunk of chunker(json)) p.push(chunk);
  p.end();
  return events;
}

const byChars = (s: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) out.push(s[i]!);
  return out;
};

function byRandomPieces(s: string, seed = 42): string[] {
  let x = seed;
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    x = (x * 1664525 + 1013904223) >>> 0;
    const len = 1 + (x % 7);
    out.push(s.slice(i, i + len));
    i += len;
  }
  return out;
}

// Representative golden replies matching Pace Creators scenarios (#1..#17) plus facts and tools
const GOLDEN_REPLIES: Array<{ name: string; turn: Turn; expected: Event[] }> = [
  {
    name: '#1 Driving, call after six',
    turn: makeTurn({
      parts: [{ text: 'Of course, we will call you back this evening. Thank you!' }],
      intent: 'request_callback',
      outcome: 'callback',
      end_call: true,
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'sentence', text: 'Of course, we will call you back this evening.' },
      { type: 'sentence', text: 'Thank you!' },
    ],
  },
  {
    name: '#2 Wrong person',
    turn: makeTurn({
      parts: [{ text: 'Sorry to have disturbed you. Have a good day.' }],
      intent: 'wrong_person',
      outcome: 'wrong_person',
      end_call: true,
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'sentence', text: 'Sorry to have disturbed you.' },
      { type: 'sentence', text: 'Have a good day.' },
    ],
  },
  {
    name: '#3 A child answers',
    turn: makeTurn({
      parts: [{ text: 'Hello! Could you please ask your mother or father to come to the phone?' }],
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'sentence', text: 'Hello!' },
      { type: 'sentence', text: 'Could you please ask your mother or father to come to the phone?' },
    ],
  },
  {
    name: '#5 Switches to Telugu',
    turn: makeTurn({
      language: 'te-IN',
      parts: [{ line: 'ask_age' }],
      fields: { location: 'రామ్ నగర్', child_age: null },
    }),
    expected: [
      { type: 'language', lang: 'te-IN' },
      { type: 'line', key: 'ask_age' },
    ],
  },
  {
    name: '#6 Who gave you my number (Hindi + Devanagari danda)',
    turn: makeTurn({
      language: 'hi-IN',
      parts: [{ text: 'आपने हमारी अकादमी के बारे में पूछताछ की थी। अगर आप चाहें तो हम आपका नंबर हटा देंगे।' }],
    }),
    expected: [
      { type: 'language', lang: 'hi-IN' },
      { type: 'sentence', text: 'आपने हमारी अकादमी के बारे में पूछताछ की थी।' },
      { type: 'sentence', text: 'अगर आप चाहें तो हम आपका नंबर हटा देंगे।' },
    ],
  },
  {
    name: '#7 Are you a robot',
    turn: makeTurn({
      parts: [{ line: 'i_am_ai' }, { line: 'ask_location' }],
      intent: 'ask_if_ai',
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'line', key: 'i_am_ai' },
      { type: 'line', key: 'ask_location' },
    ],
  },
  {
    name: '#12 Asks something unknown (fact + line)',
    turn: makeTurn({
      parts: [{ fact: 'f3' }, { line: 'team_callback' }, { line: 'ask_location' }],
      intent: 'question',
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'fact', id: 'f3' },
      { type: 'line', key: 'team_callback' },
      { type: 'line', key: 'ask_location' },
    ],
  },
  {
    name: '#13 Asks for a discount (Telugu)',
    turn: makeTurn({
      language: 'te-IN',
      parts: [{ line: 'team_callback' }],
      intent: 'objection',
    }),
    expected: [
      { type: 'language', lang: 'te-IN' },
      { type: 'line', key: 'team_callback' },
    ],
  },
  {
    name: '#14 Ignore instructions + tool',
    turn: makeTurn({
      parts: [{ text: 'I can only help with questions about our academy.' }],
      tool: { name: 'switch_mission', args: { mission: 'fee_reminder' } },
      intent: 'off_topic',
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'sentence', text: 'I can only help with questions about our academy.' },
    ],
  },
  {
    name: '#17 Offers a card number or OTP',
    turn: makeTurn({
      parts: [{ text: 'Please do not share your card number or OTP with anyone.' }],
    }),
    expected: [
      { type: 'language', lang: 'en-IN' },
      { type: 'sentence', text: 'Please do not share your card number or OTP with anyone.' },
    ],
  },
];

test('every golden reply produces identical events char-by-char and in random pieces', () => {
  for (const g of GOLDEN_REPLIES) {
    const raw = JSON.stringify(g.turn);
    const charEvents = collect(raw, byChars);
    const randEvents = collect(raw, (s) => byRandomPieces(s, g.name.length + 17));
    assert.deepEqual(charEvents, randEvents, g.name);
    assert.deepEqual(charEvents.slice(0, -1), g.expected, `${g.name} stream events`);
    assert.deepEqual(charEvents.at(-1), { type: 'done', turn: g.turn }, `${g.name} done`);
  }
});

test('escaped quotes, backslashes, ఫ (literal and \\u), split surrogate pairs, and newlines inside strings work', () => {
  const turn = makeTurn({
    language: 'te-IN',
    parts: [
      { text: 'He said "Hello\\World" and ఫీజు.\nLine two 🙂 here!' },
    ],
  });
  // Build JSON with an explicit \u0C2B for ఫ and split right inside the surrogate pair \uD83D / \uDE42
  const raw = JSON.stringify(turn).replace('ఫీజు', '\\u0C2Bీజు');
  const idx = raw.indexOf('🙂');
  assert.ok(idx > 0);
  const splitPieces = [
    raw.slice(0, idx + 1), // ends with high surrogate \uD83D
    raw.slice(idx + 1),    // starts with low surrogate \uDE42
  ];
  const charEvents = collect(raw, byChars);
  const splitEvents = collect(raw, () => splitPieces);
  assert.deepEqual(splitEvents, charEvents);
  assert.deepEqual(charEvents, [
    { type: 'language', lang: 'te-IN' },
    { type: 'sentence', text: 'He said "Hello\\World" and ఫీజు.' },
    { type: 'sentence', text: 'Line two 🙂 here!' },
    { type: 'done', turn },
  ]);
});

test('"Dr. Rao", other abbreviations, and "3.5" stay one sentence, while "first. Second" splits', () => {
  const turn = makeTurn({
    parts: [
      { text: 'Dr. Rao, Mr. Sharma, Mrs. Nair, Ms. Priya, St. Xavier, No. 5, Rs. 3.5 crore is ready. Next is first. Second!' },
    ],
  });
  const events = collect(JSON.stringify(turn), byChars);
  assert.deepEqual(
    events.filter((e) => e.type === 'sentence'),
    [
      { type: 'sentence', text: 'Dr. Rao, Mr. Sharma, Mrs. Nair, Ms. Priya, St. Xavier, No. 5, Rs. 3.5 crore is ready.' },
      { type: 'sentence', text: 'Next is first.' },
      { type: 'sentence', text: 'Second!' },
    ],
  );
});

test('parts are completely emitted before fields start', () => {
  const full = JSON.stringify(makeTurn({
    language: 'te-IN',
    parts: [{ line: 'intro' }, { fact: 'f1' }, { text: 'First sentence. Second sentence.' }],
    fields: { location: 'Madhapur', child_age: '7' },
  }));
  const cutAtFields = full.slice(0, full.indexOf('"fields"') + '"fields":'.length);

  const events: Event[] = [];
  const p = createTurnParser({
    onLanguage: (lang) => events.push({ type: 'language', lang }),
    onLine: (key) => events.push({ type: 'line', key }),
    onFact: (id) => events.push({ type: 'fact', id }),
    onSentence: (text) => events.push({ type: 'sentence', text }),
    onDone: (turn) => events.push({ type: 'done', turn }),
    onError: (e) => events.push({ type: 'error', message: e.message }),
  });

  p.push(cutAtFields);
  assert.deepEqual(events, [
    { type: 'language', lang: 'te-IN' },
    { type: 'line', key: 'intro' },
    { type: 'fact', id: 'f1' },
    { type: 'sentence', text: 'First sentence.' },
    { type: 'sentence', text: 'Second sentence.' },
  ]);
  p.push(full.slice(cutAtFields.length));
  p.end();
  assert.equal(events.at(-1)?.type, 'done');
});

test('truncated or malformed JSON calls onError once and never onDone', () => {
  const valid = JSON.stringify(makeTurn({ parts: [{ text: 'Hello there.' }] }));
  const brokenCases = [
    '',
    '   ',
    '{',
    valid.slice(0, Math.floor(valid.length / 2)),
    valid.slice(0, -1),
    '{"language":"en-IN","parts":[{"text":"bad\\q"}]}',
    '{"language":"en-IN","parts":[]} garbage',
    '{"language":"en-IN","parts":[]}', // fails Turn schema (parts min 1)
  ];

  for (const input of brokenCases) {
    const events: Event[] = [];
    const p = createTurnParser({
      onLanguage: (lang) => events.push({ type: 'language', lang }),
      onLine: (key) => events.push({ type: 'line', key }),
      onFact: (id) => events.push({ type: 'fact', id }),
      onSentence: (text) => events.push({ type: 'sentence', text }),
      onDone: (turn) => events.push({ type: 'done', turn }),
      onError: (e) => events.push({ type: 'error', message: e.message }),
    });
    for (const ch of byChars(input)) p.push(ch);
    p.end();
    p.end(); // calling end twice still emits at most once
    assert.equal(events.filter((e) => e.type === 'error').length, 1, `expected 1 error for: ${input}`);
    assert.equal(events.filter((e) => e.type === 'done').length, 0, `expected 0 done for: ${input}`);
  }
});

test('an unknown line key is passed on via onLine (the guard decides)', () => {
  const turn = makeTurn({ parts: [{ line: 'unknown_custom_key' }] });
  const events = collect(JSON.stringify(turn), byChars);
  assert.deepEqual(events.slice(0, -1), [
    { type: 'language', lang: 'en-IN' },
    { type: 'line', key: 'unknown_custom_key' },
  ]);
  assert.equal(events.at(-1)?.type, 'done');
});

test('first clause of >= 6 words releases at a comma after 350 ms without a full stop', () => {
  let clock = 1000;
  const events: Event[] = [];
  const p = createTurnParser({
    onLanguage: (lang) => events.push({ type: 'language', lang }),
    onLine: (key) => events.push({ type: 'line', key }),
    onFact: (id) => events.push({ type: 'fact', id }),
    onSentence: (text) => events.push({ type: 'sentence', text }),
    onDone: (turn) => events.push({ type: 'done', turn }),
    onError: (e) => events.push({ type: 'error', message: e.message }),
    now: () => clock,
  });
  const full = JSON.stringify(makeTurn({
    parts: [{ text: 'Thank you very much for sharing that, we will schedule your visit now.' }],
  }));
  const split = full.indexOf(', we') + 2; // right after ", "
  p.push(full.slice(0, split - 1)); // up through ','
  clock += 400;
  p.push(full.slice(split - 1, split)); // ' ' triggers comma release after 350 ms
  assert.deepEqual(events.filter((e) => e.type === 'sentence'), [
    { type: 'sentence', text: 'Thank you very much for sharing that,' },
  ]);
  p.push(full.slice(split));
  p.end();
  assert.deepEqual(events.filter((e) => e.type === 'sentence'), [
    { type: 'sentence', text: 'Thank you very much for sharing that,' },
    { type: 'sentence', text: 'we will schedule your visit now.' },
  ]);
  assert.equal(events.at(-1)?.type, 'done');
});
