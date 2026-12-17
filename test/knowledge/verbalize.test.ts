import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import type { Lang } from '../../src/contracts/common.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';

const { spec } = fillTemplate(getTemplate('education')!, { name: 'Sunrise Dance Academy', languages: ['en-IN', 'te-IN', 'hi-IN'] });
const withPron = { ...spec, pronunciations: { Vizag: { 'te-IN': 'వైజాగ్', 'hi-IN': 'वाइज़ाग' }, 'Dr.': { 'en-IN': 'Doctor' } } };

test('money is written as digits and the currency word of the language', () => {
  assert.equal(verbalize('The fee is ₹3,500.', 'en-IN', spec), 'The fee is 3500 rupees.');
  assert.equal(verbalize('ఫీజు ₹3,500', 'te-IN', spec), 'ఫీజు 3500 రూపాయలు');
  assert.equal(verbalize('फीस ₹3,500 है', 'hi-IN', spec), 'फीस 3500 रुपये है');
  assert.equal(verbalize('It is Rs. 2,700 or Rs 1,00,000 or INR 900.', 'en-IN', spec), 'It is 2700 rupees or 100000 rupees or 900 rupees.');
  assert.equal(verbalize('Fee: 3,500 per month', 'en-IN', spec), 'Fee: 3500 per month', 'a bare number loses its commas');
  assert.equal(verbalize('₹ 99', 'kn-IN', spec), '99 ರೂಪಾಯಿ');
  assert.equal(verbalize('₹ 99', 'as-IN' as Lang, spec), '99 rupees', 'a language without its own word says rupees');
});

test('phone numbers are said digit by digit', () => {
  assert.equal(verbalize('Call 9876543210 today', 'en-IN', spec), 'Call 9 8 7 6 5 4 3 2 1 0 today');
  assert.equal(verbalize('Call +91 98765 43210', 'en-IN', spec), 'Call 9 1 9 8 7 6 5 4 3 2 1 0');
  assert.equal(verbalize('Call 98765-43210', 'en-IN', spec), 'Call 9 8 7 6 5 4 3 2 1 0');
  assert.equal(verbalize('Ages 3 to 15, 12 June 2026', 'en-IN', spec), 'Ages 3 to 15, 12 June 2026', 'other numbers are left alone');
});

test('a time gets the part of the day and the word for o\'clock of the language', () => {
  assert.equal(verbalize('at 5 PM', 'te-IN', spec), 'at సాయంత్రం 5 గంటలకు');
  assert.equal(verbalize('at 10:30 AM', 'te-IN', spec), 'at ఉదయం 10:30 గంటలకు');
  assert.equal(verbalize('at 9 pm', 'te-IN', spec), 'at రాత్రి 9 గంటలకు');
  assert.equal(verbalize('at 1 PM', 'te-IN', spec), 'at మధ్యాహ్నం 1 గంటలకు');
  assert.equal(verbalize('at 5 PM', 'hi-IN', spec), 'at शाम 5 बजे');
  assert.equal(verbalize('at 5 PM', 'ta-IN', spec), 'at மாலை 5 மணிக்கு');
  assert.equal(verbalize('at 5 PM', 'en-IN', spec), 'at 5 PM', 'English voices read it well');
});

test('pronunciations replace the written form in the language that has one', () => {
  assert.equal(verbalize('We are in Vizag.', 'te-IN', withPron), 'We are in వైజాగ్.');
  assert.equal(verbalize('We are in Vizag.', 'en-IN', withPron), 'We are in Vizag.');
  assert.equal(verbalize('Dr. Rao', 'en-IN', withPron), 'Doctor Rao');
});

test('verbalize never changes a number: 1,000 random amounts, times and phones keep the same digits in the same order', () => {
  let s = 20261214;
  const rnd = (n: number) => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
  const pick = <T>(a: readonly T[]): T => a[rnd(a.length)]!;
  const langs: Lang[] = ['en-IN', 'te-IN', 'hi-IN', 'ta-IN', 'kn-IN'];
  const group = (n: number) => { const x = String(n); return pick([true, false]) ? x : x.replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
  for (let i = 0; i < 1000; i++) {
    const amount = `${pick(['₹', 'Rs. ', 'Rs ', 'INR ', '₹ '])}${group(rnd(10_000_000))}`;
    const time = `${1 + rnd(12)}${pick(['', `:${String(rnd(60)).padStart(2, '0')}`])} ${pick(['AM', 'PM', 'am', 'pm'])}`;
    const phone = pick([`${6 + rnd(4)}${String(rnd(1e9)).padStart(9, '0')}`, `+91 ${6 + rnd(4)}${String(rnd(1e4)).padStart(4, '0')} ${String(rnd(1e5)).padStart(5, '0')}`, `${6 + rnd(4)}${String(rnd(1e4)).padStart(4, '0')}-${String(rnd(1e5)).padStart(5, '0')}`]);
    const input = `Pay ${amount} by ${time}, or call ${phone}. Age ${rnd(16)}.`;
    const out = verbalize(input, pick(langs), spec);
    assert.equal(out.replace(/\D/g, ''), input.replace(/\D/g, ''), `${input} → ${out}`);
  }
});
