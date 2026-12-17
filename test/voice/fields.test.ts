import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { acceptFields } from '../../src/voice/fields.ts';

const def = (key: string, type: string, extra: Record<string, unknown> = {}) => ({ key, label: key, type, ...extra });

function specWith(languages: string[] = ['en-IN']) {
  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages,
    voices: {},
    fields: [
      def('style', 'enum', { options: ['Hip Hop', 'Classical'] }), def('kids', 'number'), def('mobile', 'phone', { confirm: true }),
      def('visit', 'datetime'), def('dob', 'date'), def('trial', 'boolean'), def('name', 'text'),
    ],
    missions: [{ id: 'm', label: 'M', direction: 'outbound', purpose: 'service', objective: 'o', flow: [{ id: 'n', goal: 'g' }], outcomes: ['callback'] }],
    lines: {},
    outcomes: [{ key: 'callback', label: 'Callback', win: false }],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
  });
}

const NOW = new Date('2026-12-13T10:00:00Z'); // 15:30 on 13 Dec in Kolkata
const TZ = 'Asia/Kolkata';
const accept = (proposed: Record<string, string | null>, said: string[], spec = specWith(), known: Record<string, string> = {}) =>
  acceptFields(spec, proposed, said, NOW, TZ, known);
const why = (r: ReturnType<typeof accept>, key: string) => r.rejected.find((x) => x.key === key)?.why;

test('an unknown key and a null value are not accepted; null is not an error', () => {
  const r = accept({ shoe_size: '9', name: null }, ['whatever']);
  assert.deepEqual(r.fields, {});
  assert.deepEqual(r.rejected, [{ key: 'shoe_size', why: 'unknown_field' }]);
});

test('enum: case-insensitive, stored as the listed option, others rejected', () => {
  assert.deepEqual(accept({ style: 'hip hop' }, ['hip hop please']).fields, { style: 'Hip Hop' });
  assert.equal(why(accept({ style: 'Salsa' }, ['salsa']), 'style'), 'not_an_option');
});

test('number: accepted when its digits were said, in the last two turns', () => {
  assert.deepEqual(accept({ kids: '2' }, ['I have 2 kids']).fields, { kids: '2' });
  assert.deepEqual(accept({ kids: '5000' }, ['around 5,000 rupees']).fields, { kids: '5000' });
  assert.deepEqual(accept({ kids: '12' }, ['my son is twelve', 'twelve is 12']).fields, { kids: '12' });
});

test('number: a number the customer did not say is rejected', () => {
  assert.equal(why(accept({ kids: '3' }, ['I have 2 kids']), 'kids'), 'not_said');
  assert.equal(why(accept({ kids: '2' }, ['I have 12 kids']), 'kids'), 'not_said', 'a digit inside another number');
  assert.equal(why(accept({ kids: 'many' }, ['many']), 'kids'), 'not_a_number');
});

test('number: a spoken digit word counts, also in Telugu, Hindi and Tamil', () => {
  assert.deepEqual(accept({ kids: '2' }, ['two kids']).fields, { kids: '2' });
  assert.deepEqual(accept({ kids: '3' }, ['మూడు'], specWith(['te-IN'])).fields, { kids: '3' });
  assert.deepEqual(accept({ kids: '7' }, ['saat bachche'], specWith(['hi-IN'])).fields, { kids: '7' });
  assert.deepEqual(accept({ kids: '5' }, ['ஐந்து'], specWith(['ta-IN'])).fields, { kids: '5' });
  assert.equal(why(accept({ kids: '3' }, ['మూడు']), 'kids'), 'not_said', 'Telugu is not an enabled language here');
});

test('number: native digits are read', () => {
  assert.deepEqual(accept({ kids: '3' }, ['నాకు ౩ పిల్లలు']).fields, { kids: '3' });
});

test('phone: any Indian format becomes E.164, and the digits must have been said', () => {
  assert.deepEqual(accept({ mobile: '98765 43210' }, ['9876543210']).fields, { mobile: '+919876543210' });
  assert.deepEqual(accept({ mobile: '+919876543210' }, ['it is 98765 43210']).fields, { mobile: '+919876543210' });
  assert.deepEqual(accept({ mobile: '9876543210' }, ['nine eight seven six five four three two one zero']).fields, { mobile: '+919876543210' });
  assert.equal(why(accept({ mobile: '9876543210' }, ['9876543219']), 'mobile'), 'not_said');
  assert.equal(why(accept({ mobile: '12345' }, ['12345']), 'mobile'), 'not_a_phone');
});

test('datetime: a future time in the tenant zone is stored as local YYYY-MM-DDTHH:MM', () => {
  assert.deepEqual(accept({ visit: '2026-12-13T16:00' }, ['4 pm']).fields, { visit: '2026-12-13T16:00' });
  assert.deepEqual(accept({ visit: '2026-12-14 09:30' }, ['x']).fields, { visit: '2026-12-14T09:30' });
  assert.deepEqual(accept({ visit: '2026-12-13T10:15:00Z' }, ['x']).fields, { visit: '2026-12-13T15:45' }, 'UTC instant shown in Kolkata');
  assert.deepEqual(accept({ visit: '2026-12-13T16:00:00+05:30' }, ['x']).fields, { visit: '2026-12-13T16:00' });
});

test('datetime: past, now, a date without an hour, and nonsense are rejected', () => {
  assert.equal(why(accept({ visit: '2026-12-13T15:00' }, ['x']), 'visit'), 'not_in_future');
  assert.equal(why(accept({ visit: '2026-12-13T15:30' }, ['x']), 'visit'), 'not_in_future');
  assert.equal(why(accept({ visit: '2026-12-13T10:00:00Z' }, ['x']), 'visit'), 'not_in_future', 'the same instant as now');
  assert.equal(why(accept({ visit: '2026-12-14' }, ['tomorrow evening']), 'visit'), 'needs_exact_hour');
  assert.equal(why(accept({ visit: 'tomorrow evening' }, ['tomorrow evening']), 'visit'), 'not_a_datetime');
  assert.equal(why(accept({ visit: '2026-02-31T10:00' }, ['x']), 'visit'), 'not_a_datetime');
  assert.equal(why(accept({ visit: '2026-12-14T25:00' }, ['x']), 'visit'), 'not_a_datetime');
});

test('date: a real calendar date', () => {
  assert.deepEqual(accept({ dob: '2015-03-09' }, ['x']).fields, { dob: '2015-03-09' });
  assert.equal(why(accept({ dob: '2015-02-30' }, ['x']), 'dob'), 'not_a_date');
  assert.equal(why(accept({ dob: '9 March' }, ['x']), 'dob'), 'not_a_date');
});

test('boolean: yes and no words of every enabled language, otherwise unknown', () => {
  assert.deepEqual(accept({ trial: 'true' }, ['yes sure']).fields, { trial: 'true' });
  assert.deepEqual(accept({ trial: 'false' }, ['No thanks']).fields, { trial: 'false' });
  const te = specWith(['en-IN', 'te-IN']);
  assert.deepEqual(accept({ trial: 'yes' }, ['avunu'], te).fields, { trial: 'true' }, 'romanised Telugu');
  assert.deepEqual(accept({ trial: 'true' }, ['అవును'], te).fields, { trial: 'true' });
  assert.deepEqual(accept({ trial: 'false' }, ['లేదు'], te).fields, { trial: 'false' });
  assert.equal(why(accept({ trial: 'true' }, ['అవును']), 'trial'), 'unclear', 'Telugu not enabled');
});

test('boolean: unclear, mixed, or opposite to what was said is rejected; "know" is not "no"', () => {
  assert.equal(why(accept({ trial: 'true' }, ['let me think']), 'trial'), 'unclear');
  assert.equal(why(accept({ trial: 'true' }, ['I know']), 'trial'), 'unclear');
  assert.equal(why(accept({ trial: 'true' }, ['yes no maybe']), 'trial'), 'unclear');
  assert.equal(why(accept({ trial: 'true' }, ['no']), 'trial'), 'contradicts_customer');
  assert.equal(why(accept({ trial: 'maybe' }, ['yes']), 'trial'), 'not_a_boolean');
});

test('text: trimmed, at most 200 characters, not empty', () => {
  assert.deepEqual(accept({ name: '  Ravi Kumar ' }, ['x']).fields, { name: 'Ravi Kumar' });
  assert.deepEqual(accept({ name: 'a'.repeat(200) }, ['x']).fields, { name: 'a'.repeat(200) });
  assert.equal(why(accept({ name: 'a'.repeat(201) }, ['x']), 'name'), 'too_long');
  assert.equal(why(accept({ name: '   ' }, ['x']), 'name'), 'empty');
});

test('a known field is never overwritten unless the customer corrects it in this turn', () => {
  const known = { name: 'Ravi', kids: '2', mobile: '+919876543210', trial: 'true' };
  assert.equal(why(accept({ name: 'Ramu' }, ['my name is Ravi'], specWith(), known), 'name'), 'already_confirmed');
  assert.deepEqual(accept({ name: 'Ramu' }, ['my name is Ravi', 'sorry, it is Ramu'], specWith(), known).fields, { name: 'Ramu' });
  assert.equal(why(accept({ name: 'Ramu' }, ['sorry, it is Ramu', 'yes'], specWith(), known), 'name'), 'already_confirmed', 'said in the earlier turn only');
  assert.equal(why(accept({ kids: '3' }, ['I have 3 kids', 'yes ok'], specWith(), known), 'kids'), 'already_confirmed');
  assert.deepEqual(accept({ kids: '3' }, ['2 kids', 'no, 3 kids'], specWith(), known).fields, { kids: '3' });
  assert.deepEqual(accept({ mobile: '9123456780' }, ['no it is 9123456780'], specWith(), known).fields, { mobile: '+919123456780' });
  assert.deepEqual(accept({ trial: 'false' }, ['yes', 'no'], specWith(), known).fields, { trial: 'false' });
  assert.equal(why(accept({ trial: 'false' }, ['no', 'yes'], specWith(), known), 'trial'), 'already_confirmed');
});

test('proposing the value that is already known changes nothing and is not rejected', () => {
  const r = accept({ name: 'Ravi' }, ['hmm'], specWith(), { name: 'Ravi' });
  assert.deepEqual(r, { fields: { name: 'Ravi' }, rejected: [] });
});

test('one bad field does not stop the good ones', () => {
  const r = accept({ kids: '9', name: 'Ravi', style: 'Salsa' }, ['I am Ravi, 2 kids']);
  assert.deepEqual(r.fields, { name: 'Ravi' });
  assert.deepEqual(r.rejected.map((x) => x.key).sort(), ['kids', 'style']);
});
