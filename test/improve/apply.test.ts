import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateSpec } from '../../src/agents/validate.ts';
import { AgentSpec, SYSTEM_LINES } from '../../src/contracts/agent-spec.ts';
import { ProposalPatch } from '../../src/contracts/improve.ts';
import { applyPatch } from '../../src/improve/apply.ts';

const TE = 'నమస్కారం';

function makeSpec(): AgentSpec {
  const lines: Record<string, unknown> = {};
  for (const k of SYSTEM_LINES) {
    lines[k] = {
      text: { 'en-IN': `English ${k.replace(/\d/g, 'x')}`, 'te-IN': `${TE} ${k.replace(/\d/g, 'x')}` },
      who: k === 'opening' ? 'engine' : 'model',
    };
  }
  lines.opening_in = { text: { 'en-IN': 'Hello, how can I help?', 'te-IN': TE }, who: 'engine' };
  lines.fee_note = { text: { 'en-IN': 'Let me check that for you', 'te-IN': TE }, who: 'model' };

  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages: ['en-IN', 'te-IN'],
    voices: {
      'en-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
      'te-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
    },
    fields: [
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'slot', label: 'Slot', type: 'datetime' },
    ],
    missions: [
      {
        id: 'invite',
        label: 'Invite',
        direction: 'outbound',
        purpose: 'promotional',
        objective: 'Invite to a trial class',
        outcomes: ['booked', 'interested'],
        flow: [
          { id: 'greet', goal: 'Say hello warmly' },
          { id: 'ask_name', goal: 'Ask the caller name', collects: ['name'] },
          {
            id: 'ask_slot',
            goal: 'Ask for preferred slot',
            collects: ['slot'],
            when: [{ op: 'known', field: 'name' }],
          },
        ],
      },
      {
        id: 'answer',
        label: 'Answer',
        direction: 'both',
        purpose: 'service',
        objective: 'Answer inbound questions',
        opening: 'opening_in',
        default_inbound: true,
        outcomes: ['booked'],
        flow: [{ id: 'help', goal: 'Help caller', say: ['fee_note'] }],
      },
    ],
    lines,
    objections: [{ id: 'too_dear', triggers: ['expensive'], guidance: 'Explain the value', line: 'fee_note' }],
    outcomes: [
      { key: 'booked', label: 'Booked', win: true, needs: ['slot'] },
      { key: 'interested', label: 'Interested', win: false },
    ],
    policies: {
      disclose_ai_in_opening: true,
      record_calls: true,
      forbidden_phrases: ['guaranteed job'],
      max_call_sec: 300,
      silence_ms: 8000,
      leave_machine_message: false,
    },
    transfer: { enabled: true, to: '+919876543210', when: ['asked_for_human'] },
    turn_taking: {
      base_silence_ms: 450,
      min_silence_ms: 250,
      max_silence_ms: 1400,
      bargein_min_words: 2,
      hello_wait_ms: 1200,
    },
    keyterms: ['Kuchipudi'],
    pronunciations: { Ira: { 'en-IN': 'Ee-ra', 'te-IN': 'ఈరా' } },
    calendars: [{ key: 'main', label: 'Main Branch', calendar_id: '11111111-1111-4111-8111-111111111111' }],
    actions: ['check_status'],
  });
}

function assertImmutablePartsUnchanged(before: AgentSpec, after: AgentSpec) {
  assert.deepEqual(after.policies, before.policies);
  assert.deepEqual(after.transfer, before.transfer);
  assert.deepEqual(after.outcomes, before.outcomes);
  assert.deepEqual(after.voices, before.voices);
  assert.deepEqual(after.actions, before.actions);
  assert.deepEqual(after.calendars, before.calendars);
  assert.deepEqual(after.languages, before.languages);
  assert.deepEqual(after.fields, before.fields);
  assert.deepEqual(after.business, before.business);
  assert.equal(after.missions.length, before.missions.length);
  for (let i = 0; i < before.missions.length; i++) {
    assert.equal(after.missions[i]!.id, before.missions[i]!.id);
    assert.equal(after.missions[i]!.purpose, before.missions[i]!.purpose);
    assert.equal(after.missions[i]!.direction, before.missions[i]!.direction);
    assert.equal(after.missions[i]!.opening, before.missions[i]!.opening);
    assert.deepEqual(after.missions[i]!.outcomes, before.missions[i]!.outcomes);
    assert.equal(after.missions[i]!.default_inbound, before.missions[i]!.default_inbound);
  }
}

test('applyPatch handles ask_admin_fact and faq_variant without mutating spec', () => {
  const spec = makeSpec();
  const snap = structuredClone(spec);

  const r1 = applyPatch(spec, {
    kind: 'ask_admin_fact',
    question: '14 callers asked about parking. What should Ira say?',
    topic: 'parking',
    asked_count: 14,
  });
  assert.deepEqual(r1, { needs: 'fact' });
  assert.deepEqual(spec, snap);

  const chunkId = '22222222-2222-4222-8222-222222222222';
  const r2 = applyPatch(spec, {
    kind: 'faq_variant',
    chunk_id: chunkId,
    add_variants: ['parking undha', 'Is there parking?'],
  });
  assert.deepEqual(r2, { chunk: { id: chunkId, add_variants: ['parking undha', 'Is there parking?'] } });
  assert.deepEqual(spec, snap);
});

test('applyPatch applies line_edit, objection_playbook, prompt_patch, stt_keyterm, and pronunciation purely and passes validateSpec', () => {
  const spec = makeSpec();
  const snap = structuredClone(spec);

  const patches: ProposalPatch[] = [
    {
      kind: 'line_edit',
      line: 'opening',
      text: { 'en-IN': 'Hello from Pace Creators! I am Ira, an AI assistant.' },
    },
    {
      kind: 'objection_playbook',
      id: 'too_dear',
      triggers: ['very costly', 'charges high'],
      guidance: 'Highlight flexible weekend timings from approved facts.',
    },
    {
      kind: 'objection_playbook',
      id: 'timing_issue',
      triggers: ['no time on weekdays'],
      guidance: 'Offer Saturday and Sunday batches.',
    },
    {
      kind: 'prompt_patch',
      node_id: 'ask_slot',
      goal: 'Confirm the preferred weekend slot before ending the call.',
      when: [{ op: 'known', field: 'name' }],
    },
    {
      kind: 'stt_keyterm',
      add: ['Bharatanatyam', 'Kuchipudi', 'Madhapur'],
    },
    {
      kind: 'pronunciation',
      word: 'Madhapur',
      spoken: { 'en-IN': 'Maa-dha-poor', 'te-IN': 'మాధాపూర్' },
    },
  ];

  for (const patch of patches) {
    const res = applyPatch(spec, patch);
    assert.ok('spec' in res, `expected spec result for ${patch.kind}`);
    assert.deepEqual(spec, snap, `input spec mutated on ${patch.kind}`);
    assertImmutablePartsUnchanged(snap, res.spec);
    const problems = validateSpec(res.spec, {
      languages: res.spec.languages,
      max_call_seconds: res.spec.policies.max_call_sec,
    });
    assert.deepEqual(problems, [], `validateSpec failed for ${patch.kind}: ${JSON.stringify(problems)}`);
  }

  // Verify line_edit kept who: 'engine' and untouched te-IN text on opening
  const lineRes = applyPatch(spec, patches[0]!);
  assert.ok('spec' in lineRes);
  assert.equal(lineRes.spec.lines.opening!.who, 'engine');
  assert.equal(lineRes.spec.lines.opening!.text['te-IN'], snap.lines.opening!.text['te-IN']);

  // Verify stt_keyterm deduplicated Kuchipudi
  const keyRes = applyPatch(spec, patches[4]!);
  assert.ok('spec' in keyRes);
  assert.deepEqual(keyRes.spec.keyterms, ['Kuchipudi', 'Bharatanatyam', 'Madhapur']);
});

test('applyPatch moves endpointing_param by one step (±20%) inside schema limits and preserves min <= base <= max', () => {
  const spec = makeSpec();

  // +20% step from 450 -> 540
  const up = applyPatch(spec, { kind: 'endpointing_param', param: 'base_silence_ms', value: 540 });
  assert.ok('spec' in up);
  assert.equal(up.spec.turn_taking.base_silence_ms, 540);

  // Oversized jump 450 -> 1200 is clamped to one +20% step (540)
  const clampedUp = applyPatch(spec, { kind: 'endpointing_param', param: 'base_silence_ms', value: 1200 });
  assert.ok('spec' in clampedUp);
  assert.equal(clampedUp.spec.turn_taking.base_silence_ms, 540);

  // Oversized drop 450 -> 200 is clamped to one -20% step (360)
  const clampedDown = applyPatch(spec, { kind: 'endpointing_param', param: 'base_silence_ms', value: 200 });
  assert.ok('spec' in clampedDown);
  assert.equal(clampedDown.spec.turn_taking.base_silence_ms, 360);

  // Schema limit ceiling on max_silence_ms (2300 -> +20% would be 2760, clamped to 2500)
  const atCeiling = makeSpec();
  atCeiling.turn_taking.max_silence_ms = 2300;
  const maxRes = applyPatch(atCeiling, { kind: 'endpointing_param', param: 'max_silence_ms', value: 2800 });
  assert.ok('spec' in maxRes);
  assert.equal(maxRes.spec.turn_taking.max_silence_ms, 2500);

  // min_silence_ms cannot exceed base_silence_ms
  const tightMin = makeSpec();
  tightMin.turn_taking.min_silence_ms = 400;
  tightMin.turn_taking.base_silence_ms = 450;
  const minRes = applyPatch(tightMin, { kind: 'endpointing_param', param: 'min_silence_ms', value: 480 });
  assert.ok('spec' in minRes);
  assert.equal(minRes.spec.turn_taking.min_silence_ms, 450);

  // bargein_min_words moves one step inside [1, 4]
  const bargeUp = applyPatch(spec, { kind: 'endpointing_param', param: 'bargein_min_words', value: 4 });
  assert.ok('spec' in bargeUp);
  assert.equal(bargeUp.spec.turn_taking.bargein_min_words, 3);
});

test('applyPatch rejects invalid validateSpec changes and cannot mutate policies, transfer, outcomes, voices, actions, calendars, facts, prices, or compliance', () => {
  const spec = makeSpec();

  // Digits outside placeholder fail validateSpec
  assert.throws(() =>
    applyPatch(spec, {
      kind: 'line_edit',
      line: 'fee_note',
      text: { 'en-IN': 'Monthly fee is 3500 rupees' },
    }),
  );

  // Non-Telugu script in te-IN fails validateSpec
  assert.throws(() =>
    applyPatch(spec, {
      kind: 'pronunciation',
      word: 'Dance',
      spoken: { 'te-IN': 'daans' },
    }),
  );

  // Condition referencing field not collected earlier in mission fails validateSpec
  assert.throws(() =>
    applyPatch(spec, {
      kind: 'prompt_patch',
      node_id: 'greet',
      goal: 'Greet only if slot is known',
      when: [{ op: 'known', field: 'slot' }],
    }),
  );

  // Unknown node_id fails
  assert.throws(() =>
    applyPatch(spec, {
      kind: 'prompt_patch',
      node_id: 'nonexistent_node',
      goal: 'Do something',
    }),
  );

  // Contract rejects patches attempting to alter forbidden areas
  for (const kind of ['policies', 'transfer', 'outcomes', 'voices', 'actions', 'calendars', 'mission_purpose', 'price_edit', 'compliance']) {
    const parsed = ProposalPatch.safeParse({ kind, data: {} });
    assert.equal(parsed.success, false, `ProposalPatch should reject ${kind}`);
  }
});
