import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeTurn, partsToText } from '../src/brain.js';
import { LINES, greetingKey, SYSTEM_PROMPT } from '../src/script.js';

const t = (parts, extra = {}) => ({ parts, fields: {}, outcome: null, end_call: false, ...extra });

test('fees line is dropped unless the parent asked about fees', () => {
  assert.deepEqual(sanitizeTurn(t([{ line: 'fees' }, { line: 'ask_age' }]), 'my area is MVP colony').parts, [{ line: 'ask_age' }]);
  assert.deepEqual(sanitizeTurn(t([{ line: 'fees' }]), 'how much is the fee?').parts, [{ line: 'fees' }]);
});

test('model-written money talk becomes the approved fees line, or is dropped', () => {
  assert.deepEqual(sanitizeTurn(t([{ text: 'It costs 3500 rupees.' }]), 'what is the price').parts, [{ line: 'fees' }]);
  assert.deepEqual(sanitizeTurn(t([{ text: 'It is just Rs 3000.' }, { line: 'ask_slot' }]), 'ok').parts, [{ line: 'ask_slot' }]);
});

test('unapproved promises are replaced with the team callback line', () => {
  assert.deepEqual(sanitizeTurn(t([{ text: 'We can give you a 10% discount!' }]), 'any discount?').parts, [{ line: 'team_callback' }]);
});

test('unknown lines removed, duplicates removed, empty reply gets a repeat request', () => {
  assert.deepEqual(sanitizeTurn(t([{ line: 'ask_age' }, { line: 'ask_age' }, { line: 'error' }]), 'x').parts, [{ line: 'ask_age' }]);
  assert.deepEqual(sanitizeTurn(t([{ text: '  ' }]), 'x').parts, [{ text: 'Sorry, could you please say that again?' }]);
});

test('partsToText and greeting by IST hour', () => {
  assert.equal(partsToText([{ text: 'Great.' }, { line: 'ask_age' }], LINES), "Great. May I know your child's age?");
  assert.equal(greetingKey(new Date('2026-11-26T03:00:00Z')), 'opening_morning'); // 08:30 IST
  assert.equal(greetingKey(new Date('2026-11-26T08:00:00Z')), 'opening_afternoon'); // 13:30 IST
  assert.equal(greetingKey(new Date('2026-11-26T13:00:00Z')), 'opening_evening'); // 18:30 IST
  assert.match(SYSTEM_PROMPT, /ask_location: May I know which area/);
});

import { buildRequest, parseTurn } from '../src/brain.js';

test('OpenRouter request: fallback models, strict schema, no reasoning, cached system prompt', () => {
  const b = buildRequest([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(b.models, ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna']);
  assert.equal(b.response_format.json_schema.strict, true);
  assert.equal(b.response_format.json_schema.schema.additionalProperties, false);
  assert.equal(b.response_format.json_schema.schema.$schema, undefined);
  assert.deepEqual(b.reasoning, { effort: 'none' });
  assert.deepEqual(b.provider, { sort: 'latency', require_parameters: true });
  assert.deepEqual(b.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(b.messages.at(-1).content, 'hi');
});

test('parseTurn validates model JSON', () => {
  const fields = { location: null, child_age: null, interest: null, preferred_slot: null, visit_time: null, callback_time: null, team_question: null };
  const ok = { parts: [{ line: 'ask_age' }], fields, outcome: null, end_call: false };
  assert.deepEqual(parseTurn({ choices: [{ message: { content: JSON.stringify(ok) } }] }), ok);
  assert.throws(() => parseTurn({ choices: [{ message: { content: 'Sure! Here you go' }, finish_reason: 'stop' }] }), /non-JSON/);
  assert.throws(() => parseTurn({ choices: [{ message: { content: JSON.stringify({ ...ok, parts: [{ line: 'error' }] }) } }] }), /schema/);
});
