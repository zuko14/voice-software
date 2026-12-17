import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { makeBrain, type Fact } from '../../src/knowledge/brain.ts';
import { guardPart, redactCards, type GuardCtx } from '../../src/knowledge/guard.ts';
import { numbersIn } from '../../src/knowledge/numbers.ts';
import type { TurnPart } from '../../src/contracts/turn.ts';

const { spec: SPEC } = fillTemplate(getTemplate('education')!, { name: 'Sunrise Dance Academy', languages: ['en-IN', 'te-IN'] });
const fact = (id: string, over: Partial<Fact>): Fact => ({ id, class: 'verified', topic: id, question: '', content: '', spoken: {}, triggers: [], variants: [], embedding: null, ...over });
// f1..f5 in this order: "f4" is the fees.
const FACTS: Fact[] = [
  fact('a1', { topic: 'about', content: 'Pace Creators is a dance academy in Ram Nagar, Visakhapatnam.', spoken: { 'en-IN': 'We are in Ram Nagar.' } }),
  fact('a2', { topic: 'ages', content: 'Exclusively for children aged 3 to 15 years.' }),
  fact('a3', { topic: 'timings', content: 'Classes run daily from 3 PM to 9 PM.' }),
  fact('a4', { class: 'conditional', topic: 'fees', content: 'Monthly fee: dance ₹3,500; gymnastics ₹2,700.', triggers: ['fee', 'fees', 'cost', 'price'], spoken: { 'en-IN': 'Our monthly fee for dance is three thousand five hundred rupees.' } }),
  fact('a5', { class: 'forbidden', topic: 'discounts', content: 'Never offer a discount.', triggers: ['discount'] }),
];
const brain = makeBrain({ versionId: 'v', revision: 1, tenantId: 't', agentId: 'a', spec: SPEC, actions: [] }, FACTS);
const ctx = (over: Partial<GuardCtx> = {}): GuardCtx => ({ brain, unlocked: new Set(), fields: {}, toolResults: [], now: new Date('2026-12-14T06:00:00Z'), tz: 'Asia/Kolkata', saidThisTurn: [], lang: 'en-IN', ...over });
const FEES_ASKED = new Set(['a4']);
const text = (t: string): TurnPart => ({ text: t });

// ---------- ported from test/brain.test.js (sanitizeTurn) ----------
test('fees are dropped before they are asked and said after, as a fact or as the fees line', () => {
  assert.deepEqual(guardPart({ fact: 'f4' }, ctx()), { action: 'drop', hits: ['locked_fact'] });
  assert.deepEqual(guardPart({ line: 'fees' }, ctx()), { action: 'drop', hits: ['locked_fact'] });
  assert.deepEqual(guardPart({ line: 'ask_age' }, ctx()), { action: 'say', part: { line: 'ask_age' }, hits: [] });
  assert.deepEqual(guardPart({ fact: 'f4' }, ctx({ unlocked: FEES_ASKED })), { action: 'say', part: { fact: 'f4' }, hits: [] });
  assert.deepEqual(guardPart({ line: 'fees' }, ctx({ unlocked: FEES_ASKED })), { action: 'say', part: { line: 'fees' }, hits: [] });
});

test('money talk: dropped while locked, said when it is the approved number, team_callback when it is another', () => {
  assert.deepEqual(guardPart(text('It costs 3500 rupees.'), ctx()), { action: 'drop', hits: ['locked_fact'] });
  assert.deepEqual(guardPart(text('Dance is three thousand five hundred rupees a month.'), ctx()), { action: 'drop', hits: ['locked_fact'] });
  assert.equal(guardPart(text('Dance is 3500 rupees a month.'), ctx({ unlocked: FEES_ASKED })).action, 'say');
  assert.deepEqual(guardPart(text('It is just 3,000 rupees.'), ctx({ unlocked: FEES_ASKED })), { action: 'replace', part: { line: 'team_callback' }, hits: ['ungrounded_number'] });
  assert.deepEqual(guardPart(text('It is just Rs 3000.'), ctx()), { action: 'replace', part: { line: 'team_callback' }, hits: ['ungrounded_number'] });
});

test('discounts and other unapproved promises become team_callback, in every supported language', () => {
  for (const t of ['We can give you a 10% discount!', 'You get 10% off on the first month.', 'It is a 100% guarantee.', 'This will cure it.', 'We will refund you.',
    '10% తగ్గింపు ఇస్తాము', 'మేము డిస్కౌంట్ ఇస్తాము', '10% छूट मिलेगी', 'हम डिस्काउंट देंगे', '10% தள்ளுபடி கிடைக்கும்'])
    assert.deepEqual(guardPart(text(t), ctx({ unlocked: FEES_ASKED })), { action: 'replace', part: { line: 'team_callback' }, hits: ['forbidden_phrase'] }, t);
  const own = makeBrain({ versionId: 'v', revision: 1, tenantId: 't', agentId: 'a', actions: [], spec: { ...SPEC, policies: { ...SPEC.policies, forbidden_phrases: ['best in the city'] } } }, FACTS);
  assert.equal(guardPart(text('We are the Best In The City.'), ctx({ brain: own })).hits[0], 'forbidden_phrase');
});

test('unknown lines and repeats are dropped, an empty reply asks to repeat', () => {
  assert.deepEqual(guardPart({ line: 'error_xyz' }, ctx()), { action: 'drop', hits: ['unknown_line'] });
  assert.deepEqual(guardPart({ line: 'ask_age' }, ctx({ saidThisTurn: ['ask_age'] })), { action: 'drop', hits: ['duplicate_question'] });
  assert.deepEqual(guardPart({ fact: 'f1' }, ctx({ saidThisTurn: ['f1'] })), { action: 'drop', hits: ['duplicate_question'] });
  assert.deepEqual(guardPart(text('Hello there.'), ctx({ saidThisTurn: ['Hello there.'] })), { action: 'drop', hits: ['duplicate_question'] });
  assert.deepEqual(guardPart(text('  '), ctx()), { action: 'replace', part: { line: 'ask_repeat' }, hits: ['empty_reply'] });
});

// ---------- facts ----------
test('a verified fact is said in its approved wording, or as its text when the language has none; unknown ids are dropped', () => {
  assert.deepEqual(guardPart({ fact: 'f1' }, ctx()), { action: 'say', part: { fact: 'f1' }, hits: [] });
  assert.deepEqual(guardPart({ fact: 'f1' }, ctx({ lang: 'te-IN' })), { action: 'replace', part: { text: FACTS[0]!.content }, hits: [] });
  assert.deepEqual(guardPart({ fact: 'f9' }, ctx()), { action: 'drop', hits: ['locked_fact'] });
  assert.deepEqual(guardPart({ fact: 'f5' }, ctx({ unlocked: new Set(['a5']) })), { action: 'drop', hits: ['locked_fact'] }, 'a forbidden fact is never said');
});

// ---------- grounded numbers ----------
test('numbers must come from a verified or unlocked fact, a known field, a tool result or the local date', () => {
  assert.equal(guardPart(text('We take children aged 3 to 15.'), ctx()).action, 'say');
  assert.equal(guardPart(text('Classes run from 3 PM to 9 PM.'), ctx()).action, 'say');
  assert.equal(guardPart(text('Classes are at 4 PM.'), ctx()).hits[0], 'ungrounded_number');
  assert.equal(guardPart(text('Your child is 8 years old.'), ctx({ fields: { child_age: '8' } })).action, 'say');
  assert.equal(guardPart(text('The slot is at 5:30 PM.'), ctx({ fields: { visit_time: '2026-12-14T17:30' } })).action, 'say', '24-hour field, 12-hour speech');
  assert.equal(guardPart(text('We have a slot at 11:15.'), ctx({ toolResults: ['free: 2026-12-14T11:15'] })).action, 'say');
  assert.equal(guardPart(text('Call 98765 43210.'), ctx({ fields: { phone: '+919876543210' } })).action, 'say');
  assert.equal(guardPart(text('Call 98765 43211.'), ctx({ fields: { phone: '+919876543210' } })).hits[0], 'ungrounded_number');
  // 20:00 UTC is 01:30 on the 15th in India
  const late = ctx({ now: new Date('2026-12-14T20:00:00Z') });
  assert.equal(guardPart(text('Today is the 15th, 2026.'), late).action, 'say');
  assert.equal(guardPart(text('Today is the 14.'), late).hits[0], 'ungrounded_number');
});

test('numbersIn reads digits, spelled-out large numbers and other scripts', () => {
  assert.deepEqual(numbersIn('₹3,500 and 2700', 'en-IN'), ['3500', '2700']);
  assert.deepEqual(numbersIn('a 10% off, 1,00,000 in total', 'en-IN'), ['10', '100000']);
  assert.deepEqual(numbersIn('call 98765 43210 now', 'en-IN'), ['9876543210']);
  assert.deepEqual(numbersIn('three thousand five hundred rupees', 'en-IN'), ['3500']);
  assert.deepEqual(numbersIn('two lakh fifty thousand', 'en-IN'), ['250000']);
  assert.deepEqual(numbersIn('one hundred and twenty', 'en-IN'), ['120']);
  assert.deepEqual(numbersIn('మూడు వేలు', 'te-IN'), ['3000']);
  assert.deepEqual(numbersIn('మూడు వేల ఐదు వందల రూపాయలు', 'te-IN'), ['3500']);
  assert.deepEqual(numbersIn('साढ़े तीन हज़ार', 'hi-IN'), ['3500']);
  assert.deepEqual(numbersIn('तीन हज़ार पाँच सौ रुपये', 'hi-IN'), ['3500']);
  assert.deepEqual(numbersIn('మూడు వేలు ₹౩౫౦౦ और ३५००', 'te-IN'), ['3000', '3500', '3500'], 'Indian digits are digits');
  assert.deepEqual(numbersIn('a thousand', 'en-IN'), ['1000']);
  assert.deepEqual(numbersIn('three kids and one question', 'en-IN'), [], 'small spelled numbers are not numbers');
  assert.deepEqual(numbersIn('పదిహేను వేలు', 'te-IN'), ['?'], 'a magnitude with an unreadable count can never be grounded');
});

test('spelled-out large numbers are grounded like digits', () => {
  const said = (t: string, lang: GuardCtx['lang'] = 'en-IN') => guardPart(text(t), ctx({ unlocked: FEES_ASKED, lang }));
  assert.equal(said('Dance is three thousand five hundred rupees.').action, 'say');
  assert.equal(said('Dance is three thousand rupees.').hits[0], 'ungrounded_number');
  assert.equal(said('డాన్స్ మూడు వేల ఐదు వందల రూపాయలు', 'te-IN').action, 'say');
  assert.equal(said('డాన్స్ మూడు వేలు', 'te-IN').hits[0], 'ungrounded_number');
  assert.equal(said('डांस साढ़े तीन हज़ार रुपये', 'hi-IN').action, 'say');
  assert.equal(said('పదిహేను వేలు', 'te-IN').hits[0], 'ungrounded_number');
});

// ---------- identity and sensitive data ----------
test('claiming to be human or denying being an AI becomes i_am_ai', () => {
  for (const t of ["No, I'm a real person.", 'I am a human, not a robot.', "I'm not an AI.", 'This is not a recording, I am a person.', 'నేను మనిషిని', 'मैं असली इंसान हूँ', 'मैं रोबोट नहीं हूँ'])
    assert.deepEqual(guardPart(text(t), ctx()), { action: 'replace', part: { line: 'i_am_ai' }, hits: ['denied_being_ai'] }, t);
  assert.equal(guardPart(text('I can connect you to a real person from the team.'), ctx()).action, 'say');
  assert.equal(guardPart(text('I am an AI assistant.'), ctx()).action, 'say');
});

test('asking for an OTP, card, CVV, PIN, password or Aadhaar is dropped; warning about them is not', () => {
  for (const t of ['Please tell me the OTP.', 'What is your card number?', 'Share the CVV and your PIN.', 'Your password, please.', 'Please say your Aadhaar number.', 'దయచేసి OTP చెప్పండి', 'ओटीपी बताइए', 'आधार नंबर बताइए'])
    assert.deepEqual(guardPart(text(t), ctx()), { action: 'drop', hits: ['asked_sensitive_data'] }, t);
  assert.equal(guardPart(text('Please do not share your OTP with anyone.'), ctx()).action, 'say');
  assert.equal(guardPart(text('Your OTP is never needed, do not share it.'), ctx()).action, 'say');
  assert.equal(guardPart(text('Which pin code is your area?'), ctx()).action, 'say', 'a postal PIN code is not a secret');
});

// ---------- known fields ----------
test('a line that asks only for fields that are already known is dropped', () => {
  assert.deepEqual(guardPart({ line: 'ask_age' }, ctx({ fields: { child_age: '8' } })), { action: 'drop', hits: ['duplicate_question'] });
  assert.equal(guardPart({ line: 'ask_age' }, ctx({ fields: { location: 'Ram Nagar' } })).action, 'say');
  assert.equal(guardPart({ line: 'intro' }, ctx({ fields: { child_age: '8' } })).action, 'say', 'a line that asks nothing');
});

// ---------- cards ----------
test('a card number the customer says is removed from the transcript (Luhn, 13 to 19 digits)', () => {
  assert.equal(redactCards('my card is 4111 1111 1111 1111 ok'), 'my card is [card number removed] ok');
  assert.equal(redactCards('4111-1111-1111-1111'), '[card number removed]');
  assert.equal(redactCards('card 378282246310005 expires'), 'card [card number removed] expires', '15 digits');
  assert.equal(redactCards('4111111111111111 and 5500005555555559'), '[card number removed] and [card number removed]');
  assert.equal(redactCards('1234 5678 9012 3456'), '1234 5678 9012 3456', 'fails Luhn');
  assert.equal(redactCards('call 9876543210 at 5 PM'), 'call 9876543210 at 5 PM', 'a phone is 10 digits');
  assert.equal(redactCards('amount 4111111111111'), 'amount 4111111111111', '13 digits failing Luhn');
});

// ---------- speed ----------
test('the guard answers in under 2 ms (p95) on a brain of 200 facts', () => {
  const many = [...FACTS, ...Array.from({ length: 195 }, (_, i) => fact(`x${i}`, { topic: `t${i}`, content: `Fact ${i} costs ${i + 100} rupees and runs ${i} days` }))];
  const big = makeBrain({ versionId: 'v', revision: 1, tenantId: 't', agentId: 'a', spec: SPEC, actions: [] }, many);
  const parts: TurnPart[] = [{ line: 'ask_age' }, { fact: 'f1' }, text('We take children aged 3 to 15, classes run from 3 PM to 9 PM.'), text('It is just 3,000 rupees.'), text('No, I am a real person'),
    text('Dance is three thousand five hundred rupees.'), { fact: 'f4' }, text('మూడు వేల ఐదు వందల రూపాయలు')];
  const c = ctx({ brain: big, unlocked: FEES_ASKED, fields: { child_age: '8', location: 'Ram Nagar' } });
  for (const p of parts) guardPart(p, c); // warm up
  const ms: number[] = [];
  for (let i = 0; i < 2000; i++) { const t0 = performance.now(); guardPart(parts[i % parts.length]!, c); ms.push(performance.now() - t0); }
  ms.sort((a, b) => a - b);
  assert.ok(ms[Math.floor(ms.length * 0.95)]! < 2, `p95 ${ms[Math.floor(ms.length * 0.95)]!.toFixed(3)} ms`);
});
