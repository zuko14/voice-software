import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSpec, SYSTEM_LINES } from '../../src/contracts/agent-spec.ts';
import { validateSpec } from '../../src/agents/validate.ts';

const LIMITS = { languages: ['en-IN', 'te-IN', 'hi-IN'] as const, max_call_seconds: 600 };
const TE = 'నమస్కారం';

function base() {
  const lines: Record<string, unknown> = {};
  for (const k of SYSTEM_LINES) lines[k] = { text: { 'en-IN': `English ${k.replace(/\d/g, 'x')}`, 'te-IN': `${TE} ${k.replace(/\d/g, 'x')}` }, who: k === 'opening' ? 'engine' : 'model' };
  lines.opening_in = { text: { 'en-IN': 'Hello, how can I help?', 'te-IN': TE }, who: 'engine' };
  lines.price_note = { text: { 'en-IN': 'Let me check that for you', 'te-IN': TE }, who: 'model' };
  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy', emergency_note: { 'en-IN': 'Call 108', 'te-IN': `${TE} 108` } },
    languages: ['en-IN', 'te-IN'],
    voices: {
      'en-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
      'te-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
    },
    fields: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'budget', label: 'Budget', type: 'number' }, { key: 'slot', label: 'Slot', type: 'datetime' }],
    missions: [
      { id: 'invite', label: 'Invite', direction: 'outbound', purpose: 'promotional', objective: 'Invite to a class', outcomes: ['booked', 'interested'],
        flow: [{ id: 'greet', goal: 'Say hello' }, { id: 'ask_name', goal: 'Ask the name', collects: ['name'] },
          { id: 'ask_slot', goal: 'Ask the time', collects: ['slot'], when: [{ op: 'known', field: 'name' }, { op: 'direction', value: 'outbound' }] }] },
      { id: 'answer', label: 'Answer', direction: 'both', purpose: 'service', objective: 'Answer questions', opening: 'opening_in', default_inbound: true, outcomes: ['booked'],
        flow: [{ id: 'help', goal: 'Help', collects: ['budget'], say: ['price_note'] }] },
    ],
    lines,
    objections: [{ id: 'too_dear', triggers: ['expensive'], guidance: 'Explain the value', line: 'price_note' }],
    outcomes: [{ key: 'booked', label: 'Booked', win: true, needs: ['slot'] }, { key: 'interested', label: 'Interested', win: false }],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
  });
}

type Spec = ReturnType<typeof base>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (change: (s: any) => void = () => {}, limits: Parameters<typeof validateSpec>[1] = { languages: [...LIMITS.languages], max_call_seconds: LIMITS.max_call_seconds }) => {
  const spec: Spec = structuredClone(base());
  change(spec);
  return validateSpec(spec, limits);
};
const only = (problems: ReturnType<typeof run>, path: string, message: RegExp) => {
  const found = problems.filter((p) => p.path === path);
  assert.ok(found.some((p) => message.test(p.message)), `${path} ${message}: ${JSON.stringify(problems)}`);
  assert.equal(problems.length, found.length, `no other problem expected: ${JSON.stringify(problems)}`);
};

test('a complete agent has no problems', () => {
  assert.deepEqual(run(), []);
});

test('every SYSTEM_LINES key must exist, in every enabled language', () => {
  only(run((s) => { delete s.lines.error; }), 'lines.error', /missing/);
  only(run((s) => { delete s.lines.ack.text['te-IN']; }), 'lines.ack.text.te-IN', /no Telugu text|te-IN/);
  assert.deepEqual(run((s) => { s.languages = ['en-IN']; delete s.voices['te-IN']; delete s.lines.ack.text['te-IN']; }), [], 'a language that is not enabled is not required');
});

test('mission ids and node ids are unique across the agent', () => {
  only(run((s) => { s.missions[1].id = 'invite'; }), 'missions[1].id', /unique|already/);
  only(run((s) => { s.missions[1].flow[0].id = 'greet'; }), 'missions[1].flow[0].id', /unique|already/);
});

test('a mission opening line must exist, in every language, and be played by the engine', () => {
  only(run((s) => { s.missions[0].opening = 'nothing_here'; }), 'missions[0].opening', /does not exist/);
  only(run((s) => { delete s.lines.opening_in.text['te-IN']; }), 'missions[1].opening', /Telugu|te-IN/);
  only(run((s) => { s.lines.opening_in.who = 'model'; }), 'missions[1].opening', /engine/);
});

test('exactly one default_inbound when any mission answers calls', () => {
  only(run((s) => { s.missions[1].default_inbound = false; }), 'missions', /default_inbound/);
  only(run((s) => { s.missions[0].direction = 'both'; s.missions[0].default_inbound = true; }), 'missions[1].default_inbound', /only one|exactly one/);
  assert.deepEqual(run((s) => { s.missions[1].direction = 'outbound'; s.missions[1].default_inbound = false; }), [], 'nothing answers calls, so none is needed');
});

test('the default_inbound mission cannot be outbound-only', () => {
  only(run((s) => { s.missions[0].default_inbound = true; s.missions[1].default_inbound = false; s.missions[1].direction = 'inbound'; s.missions[0].direction = 'outbound'; }),
    'missions[0].default_inbound', /outbound/);
});

test('fields, lines and outcomes used by a flow must exist; an objection line too', () => {
  only(run((s) => { s.missions[0].flow[1].collects = ['name', 'nickname']; }), 'missions[0].flow[1].collects[1]', /nickname/);
  only(run((s) => { s.missions[1].flow[0].say = ['nope']; }), 'missions[1].flow[0].say[0]', /nope/);
  only(run((s) => { s.missions[0].outcomes.push('ghost'); }), 'missions[0].outcomes[2]', /ghost/);
  only(run((s) => { s.objections[0].line = 'ghost_line'; }), 'objections[0].line', /ghost_line/);
  only(run((s) => { s.missions[0].flow[2].when[0].field = 'ghost'; }), 'missions[0].flow[2].when[0].field', /ghost/);
});

test('a when condition reads a field collected by an earlier node, or direction', () => {
  only(run((s) => { s.missions[0].flow[2].when = [{ op: 'known', field: 'budget' }]; }), 'missions[0].flow[2].when[0].field', /earlier/);
  only(run((s) => { s.missions[0].flow[1].when = [{ op: 'known', field: 'name' }]; }), 'missions[0].flow[1].when[0].field', /earlier/); // its own field
  only(run((s) => { s.missions[1].flow[0].when = [{ op: 'equals', field: 'name', value: 'x' }]; }), 'missions[1].flow[0].when[0].field', /earlier/); // another mission's node
  assert.deepEqual(run((s) => { s.missions[0].flow[0].when = [{ op: 'direction', value: 'inbound' }]; }), []);
});

test('no outcome reuses a SYSTEM_OUTCOMES key', () => {
  only(run((s) => { s.outcomes.push({ key: 'dnc', label: 'DNC', win: false }); }), 'outcomes[2].key', /dnc/);
});

test('every mission must be able to reach a win', () => {
  only(run((s) => { s.missions[0].outcomes = ['interested']; }), 'missions[0].outcomes', /win/);
});

test('find_slots and book_slot need a calendar; calendar keys are unique', () => {
  const cal = { key: 'main', label: 'Main hall', calendar_id: '11111111-1111-4111-8111-111111111111' };
  only(run((s) => { s.missions[0].flow[1].tools = ['find_slots']; }), 'missions[0].flow[1].tools[0]', /calendar/);
  only(run((s) => { s.missions[0].flow[1].tools = ['book_slot']; }), 'missions[0].flow[1].tools[0]', /calendar/);
  assert.deepEqual(run((s) => { s.missions[0].flow[1].tools = ['find_slots', 'book_slot']; s.calendars = [cal]; }), []);
  only(run((s) => { s.calendars = [cal, { ...cal, label: 'Other' }]; }), 'calendars[1].key', /unique|already/);
});

test('run_action needs an entry in actions', () => {
  only(run((s) => { s.missions[0].flow[1].tools = ['run_action']; }), 'missions[0].flow[1].tools[0]', /actions/);
  assert.deepEqual(run((s) => { s.missions[0].flow[1].tools = ['run_action']; s.actions = ['send_brochure']; }), []);
});

test('transfer enabled needs a number or a telecaller rule', () => {
  only(run((s) => { s.transfer = { enabled: true, to: null, when: [] }; }), 'transfer', /number|rule/);
  assert.deepEqual(run((s) => { s.transfer = { enabled: true, to: '+919876543210', when: [] }; }), []);
  assert.deepEqual(run((s) => { s.transfer = { enabled: true, to: null, when: ['customer asks for the owner'] }; }), []);
  assert.deepEqual(run((s) => { s.transfer = { enabled: false, to: null, when: [] }; }), []);
});

test('languages are within the allocation and each has a voice', () => {
  only(run((s) => { s.languages = ['en-IN', 'ta-IN']; s.voices['ta-IN'] = s.voices['en-IN']; delete s.voices['te-IN']; for (const l of Object.values(s.lines) as any[]) { l.text['ta-IN'] = 'வணக்கம்'; delete l.text['te-IN']; } delete s.business.emergency_note['te-IN']; }),
    'languages[1]', /allocation|plan/);
  only(run((s) => { delete s.voices['te-IN']; }), 'voices.te-IN', /voice/);
});

test('max_call_sec is within the allocation', () => {
  only(run((s) => { s.policies.max_call_sec = 700; }), 'policies.max_call_sec', /600/);
  assert.deepEqual(run((s) => { s.policies.max_call_sec = 600; }), []);
});

test('silence: min <= base <= max', () => {
  only(run((s) => { s.turn_taking.min_silence_ms = 500; }), 'turn_taking.min_silence_ms', /base/);
  only(run((s) => { s.turn_taking.base_silence_ms = 1500; }), 'turn_taking.base_silence_ms', /max/);
  assert.deepEqual(run((s) => { s.turn_taking.min_silence_ms = 450; s.turn_taking.max_silence_ms = 450; }), []);
});

test('a line has no digit unless it sits inside a field placeholder', () => {
  only(run((s) => { s.lines.ack.text['en-IN'] = 'The fee is 500 rupees'; }), 'lines.ack.text.en-IN', /digit/);
  only(run((s) => { s.lines.ack.text['te-IN'] = `${TE} ౫౦౦`; }), 'lines.ack.text.te-IN', /digit/);
  only(run((s) => { s.lines.ack.text['en-IN'] = 'Hello {name}, your {slot_2} is set for 5 pm'; }), 'lines.ack.text.en-IN', /digit/);
  assert.deepEqual(run((s) => { s.lines.ack.text['en-IN'] = 'Hello {name}, your {slot_2} is set'; }), []);
});

test('the business name may carry digits in a line, but no other digit may', () => {
  const named = (s: any, text: string) => { s.business.name = '7 Hills Clinic'; s.lines.ack.text['en-IN'] = text; };
  assert.deepEqual(run((s) => named(s, 'Welcome to 7 Hills Clinic')), []);
  only(run((s) => named(s, 'Welcome to 7 Hills Clinic, fee is 500')), 'lines.ack.text.en-IN', /digit/);
  only(run((s) => { s.business.name = ''; s.lines.ack.text['en-IN'] = 'Welcome to 7 Hills Clinic'; }), 'lines.ack.text.en-IN', /digit/);
});

test('Telugu text is written in Telugu script, wherever it appears', () => {
  only(run((s) => { s.lines.ack.text['te-IN'] = 'Sare sir'; }), 'lines.ack.text.te-IN', /Telugu script/);
  only(run((s) => { s.business.emergency_note['te-IN'] = 'Call ambulance'; }), 'business.emergency_note.te-IN', /Telugu script/);
  only(run((s) => { s.pronunciations = { Ira: { 'te-IN': 'ayra' } }; }), 'pronunciations.Ira.te-IN', /Telugu script/);
  assert.deepEqual(run((s) => { s.lines.ack.text['te-IN'] = `${TE} OK {name}`; }), [], 'English loanwords and placeholders may sit inside Telugu');
  assert.deepEqual(run((s) => { s.lines.ack.text['te-IN'] = '{name}'; }), [], 'no letters at all');
});

test('problems are listed together, with the exact path of each', () => {
  const problems = run((s) => { delete s.lines.error; s.policies.max_call_sec = 700; s.missions[0].flow[1].collects = ['name', 'ghost']; });
  assert.deepEqual(problems.map((p) => p.path).sort(), ['lines.error', 'missions[0].flow[1].collects[1]', 'policies.max_call_sec']);
});
