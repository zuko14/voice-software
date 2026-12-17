import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANGS_READY, type Lang } from '../../src/contracts/common.ts';
import { detectIntent, lexicon } from '../../src/voice/lexicon/index.ts';

const LISTS = ['backchannels', 'interrupters', 'trailing', 'finiteEndings', 'yes', 'no', 'hold', 'slower'] as const;
const INTENTS = ['do_not_call', 'request_human', 'ask_if_ai', 'emergency', 'wrong_person', 'request_callback', 'abusive'] as const;

test('every ready language has every list, every digit and every intent filled', () => {
  for (const lang of LANGS_READY) {
    const lex = lexicon(lang);
    for (const k of LISTS) assert.ok(lex[k].length > 0, `${lang} ${k}`);
    for (const k of INTENTS) assert.ok(lex.intents[k].length > 0, `${lang} ${k}`);
    assert.deepEqual([...new Set(Object.values(lex.digits))].sort(), ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'], `${lang} digits`);
  }
});

test('Telugu, Hindi and Tamil lists hold native script and romanised words', () => {
  for (const lang of ['te-IN', 'hi-IN', 'ta-IN'] as const) {
    const all = lexicon(lang).yes;
    assert.ok(all.some((w) => /^[a-z ]+$/.test(w)), `${lang} romanised yes`);
    assert.ok(all.some((w) => /\P{ASCII}/u.test(w)), `${lang} native yes`);
  }
});

test('an unknown language gets English plus the romanised words, and no native script', () => {
  const unknown = 'as-IN' as Lang;
  const lex = lexicon(unknown);
  for (const w of lexicon('en-IN').yes) assert.ok(lex.yes.includes(w), w);
  assert.ok(lex.yes.includes('avunu'), 'romanised Telugu yes');
  for (const list of [...LISTS.map((k) => lex[k]), ...Object.values(lex.intents)]) for (const w of list) assert.match(w, /^[\x00-\x7f]+$/, w);
  assert.equal(detectIntent('malli call cheyakandi', unknown), 'do_not_call');
});

test('do_not_call matches English, Telugu, Hindi, Tamil, native script and romanised', () => {
  for (const [text, lang] of [
    ["Please don't call me again", 'en-IN'], ['Don’t call me again!', 'en-IN'], ['DO NOT CALL ME AGAIN', 'en-IN'],
    ['మళ్ళీ కాల్ చేయకండి', 'te-IN'], ['malli call cheyakandi', 'te-IN'],
    ['दोबारा फोन मत करना', 'hi-IN'], ['dobara phone mat karna', 'hi-IN'],
    ['இனி கூப்பிடாதீங்க', 'ta-IN'],
  ] as const) assert.equal(detectIntent(text, lang), 'do_not_call', text);
});

test('English intents work even when the call language is another one', () => {
  assert.equal(detectIntent("don't call me again", 'te-IN'), 'do_not_call');
  assert.equal(detectIntent('are you a robot', 'hi-IN'), 'ask_if_ai');
});

test('"I can\'t talk now" is request_callback, not do_not_call', () => {
  for (const [text, lang] of [
    ["I can't talk now", 'en-IN'], ['call me later', 'en-IN'], ['I am busy right now', 'en-IN'],
    ['బిజీగా ఉన్నాను', 'te-IN'], ['ippudu matladalenu', 'te-IN'],
    ['अभी बात नहीं कर सकता', 'hi-IN'], ['இப்போது பேச முடியாது', 'ta-IN'],
  ] as const) assert.equal(detectIntent(text, lang), 'request_callback', text);
});

test('"Stop calling at night" is not do_not_call by itself: null, the model asks', () => {
  assert.equal(detectIntent('Stop calling at night', 'en-IN'), null);
  assert.equal(detectIntent("don't call me in the morning", 'en-IN'), null);
});

test('the other intents match in more than one language', () => {
  for (const [text, lang, want] of [
    ['I want to talk to a person', 'en-IN', 'request_human'], ['మనిషితో మాట్లాడాలి', 'te-IN', 'request_human'], ['kisi insaan se baat karni hai', 'hi-IN', 'request_human'],
    ['are you a robot?', 'en-IN', 'ask_if_ai'], ['మీరు రోబోనా', 'te-IN', 'ask_if_ai'], ['क्या आप रोबोट हैं', 'hi-IN', 'ask_if_ai'],
    ['my father has chest pain', 'en-IN', 'emergency'], ['ఛాతీ నొప్పి వస్తోంది', 'te-IN', 'emergency'], ['there was an accident', 'en-IN', 'emergency'],
    ['sorry, wrong number', 'en-IN', 'wrong_person'], ['galat number hai', 'hi-IN', 'wrong_person'], ['தவறான எண்', 'ta-IN', 'wrong_person'],
    ['shut up you idiot', 'en-IN', 'abusive'],
  ] as const) assert.equal(detectIntent(text, lang), want, text);
});

test('detectIntent matches whole words only and stays quiet on ordinary talk', () => {
  for (const text of ['yes please', 'I know a fireman', 'my account is fine', 'tell me the fees', 'what time does the class start', '']) assert.equal(detectIntent(text, 'en-IN'), null, text);
});

test('when two intents match, the one that is safer to act on wins', () => {
  assert.equal(detectIntent("don't call me again, I am busy", 'en-IN'), 'do_not_call');
  assert.equal(detectIntent('wrong number, call me later', 'en-IN'), 'wrong_person');
  assert.equal(detectIntent('chest pain, are you a robot', 'en-IN'), 'emergency');
});
