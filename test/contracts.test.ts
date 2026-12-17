import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ErrorCode, HTTP_STATUS, Phone } from '../src/contracts/common.ts';
import { AgentSpec } from '../src/contracts/agent-spec.ts';
import { Turn } from '../src/contracts/turn.ts';
import { JobKind, JobPayload } from '../src/contracts/jobs.ts';
import { ProposalPatch } from '../src/contracts/improve.ts';

const turn = { language: 'te-IN', parts: [{ line: 'opening' }], fields: {}, intent: 'answer', tool: null, outcome: null, end_call: false };

test('a valid Turn parses and empty parts fail', () => {
  assert.equal(Turn.safeParse(turn).success, true);
  assert.equal(Turn.safeParse({ ...turn, parts: [] }).success, false);
});

test('Phone is E.164: a national number with a leading zero is rejected', () => {
  assert.equal(Phone.safeParse('+919876543210').success, true);
  assert.equal(Phone.safeParse('09876543210').success, false);
});

test('HTTP_STATUS has a status for every ErrorCode', () => {
  for (const code of ErrorCode.options) assert.equal(typeof HTTP_STATUS[code], 'number', code);
});

test('JobPayload has a schema for every JobKind', () => {
  for (const kind of JobKind.options) assert.ok(JobPayload[kind] instanceof z.ZodType, kind);
});

test('AgentSpec fills the turn_taking defaults', () => {
  const spec = AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages: ['en-IN'],
    voices: {},
    fields: [],
    missions: [{
      id: 'invite', label: 'Invite', direction: 'outbound', purpose: 'promotional', objective: 'Invite to a class',
      flow: [{ id: 'greet', goal: 'Say hello' }], outcomes: ['callback'],
    }],
    lines: {},
    outcomes: [{ key: 'callback', label: 'Callback', win: false }],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
  });
  assert.deepEqual(spec.turn_taking, { base_silence_ms: 450, min_silence_ms: 250, max_silence_ms: 1400, bargein_min_words: 2, hello_wait_ms: 1200 });
});

test('ProposalPatch cannot express a price edit', () => {
  assert.equal(ProposalPatch.safeParse({ kind: 'price_edit' }).success, false);
});

test('Turn JSON Schema lists language before parts (strict output follows schema order)', () => {
  const keys = Object.keys(z.toJSONSchema(Turn).properties ?? {});
  assert.ok(keys.indexOf('language') >= 0 && keys.indexOf('language') < keys.indexOf('parts'), keys.join(','));
});
