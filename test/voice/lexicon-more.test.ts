import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { LANGS_READY, type Lang } from '../../src/contracts/common.ts';
import { numbersIn } from '../../src/knowledge/numbers.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';
import { AppError } from '../../src/lib/errors.ts';
import { assertBetaCampaignAllowed, detectIntent, isBetaLanguage, lexicon } from '../../src/voice/lexicon/index.ts';

const MORE: Lang[] = ['kn-IN', 'ml-IN', 'mr-IN', 'bn-IN', 'gu-IN', 'pa-IN'];
const { spec } = fillTemplate(getTemplate('education')!, { name: 'Sunrise Dance Academy', languages: ['en-IN'] });

test('every beta language has its own lexicon with digits, intents in native script and romanised', () => {
  for (const lang of MORE) {
    const l = lexicon(lang);
    assert.notEqual(l, lexicon('sa-IN' as Lang), `${lang} should not fall back`);
    for (const k of ['backchannels', 'interrupters', 'trailing', 'finiteEndings', 'yes', 'no', 'hold', 'slower'] as const) {
      assert.ok(l[k].length >= 2, `${lang}.${k}`);
    }
    const vals = new Set(Object.values(l.digits));
    assert.equal(vals.size, 10, `${lang} covers digits 0..9`);
    for (const intent of ['do_not_call', 'emergency', 'request_human'] as const) {
      const phrases = l.intents[intent];
      assert.ok(phrases.some((p) => /[^\x00-\x7f]/.test(p)), `${lang}.${intent} has native script`);
      assert.ok(phrases.some((p) => /^[\x00-\x7f]+$/.test(p)), `${lang}.${intent} has romanised phrase`);
    }
  }
});

test('do_not_call, emergency and request_human intents match in native script and romanised for all six languages', () => {
  const samples: Array<[Lang, { dnc: [string, string]; emergency: [string, string]; human: [string, string] }]> = [
    ['kn-IN', { dnc: ['ಮತ್ತೆ ಕರೆ ಮಾಡಬೇಡಿ', 'matte call maadabedi'], emergency: ['ಎದೆ ನೋವು', 'ede novu'], human: ['ಮನುಷ್ಯರೊಂದಿಗೆ ಮಾತನಾಡಬೇಕು', 'manushyara jote maatanaadabeku'] }],
    ['ml-IN', { dnc: ['ഇനി വിളിക്കരുത്', 'ini vilikkaruthu'], emergency: ['നെഞ്ചു വേദന', 'nenju vedana'], human: ['ഒരു മനുഷ്യനോട് സംസാരിക്കണം', 'manushyanodu samsarikkanam'] }],
    ['mr-IN', { dnc: ['पुन्हा फोन करू नका', 'punha phone karu naka'], emergency: ['छातीत दुखत आहे', 'chhatit dukhat ahe'], human: ['माणसाशी बोलायचे आहे', 'mansashi bolayche ahe'] }],
    ['bn-IN', { dnc: ['আর ফোন করবেন না', 'aar phone korben na'], emergency: ['বুকে ব্যথা', 'buke byatha'], human: ['মানুষের সাথে কথা বলতে চাই', 'manusher sathe kotha bolte chai'] }],
    ['gu-IN', { dnc: ['ફરી ફોન કરશો નહીં', 'fari phone karsho nahi'], emergency: ['છાતીમાં દુખાવો', 'chhatima dukhavo'], human: ['માણસ સાથે વાત કરવી છે', 'manas sathe vaat karvi chhe'] }],
    ['pa-IN', { dnc: ['ਦੁਬਾਰਾ ਫੋਨ ਨਾ ਕਰੋ', 'dubara phone na karo'], emergency: ['ਛਾਤੀ ਵਿੱਚ ਦਰਦ', 'chhati vich dard'], human: ['ਇਨਸਾਨ ਨਾਲ ਗੱਲ ਕਰਨੀ ਹੈ', 'insaan naal gall karni hai'] }],
  ];
  for (const [lang, s] of samples) {
    for (const phrase of s.dnc) assert.equal(detectIntent(phrase, lang), 'do_not_call', `${lang} dnc: ${phrase}`);
    for (const phrase of s.emergency) assert.equal(detectIntent(phrase, lang), 'emergency', `${lang} emergency: ${phrase}`);
    for (const phrase of s.human) assert.equal(detectIntent(phrase, lang), 'request_human', `${lang} human: ${phrase}`);
  }
});

test('numbersIn reads digits and hundred, thousand, lakh in all six languages', () => {
  const cases: Array<[string, string[]]> = [
    ['kn-IN: ಐದು ನೂರು', ['500']], ['kn-IN: ಮೂರು ಸಾವಿರ', ['3000']], ['kn-IN: ಎರಡು ಲಕ್ಷ', ['200000']], ['kn-IN: ೪೫', ['45']],
    ['ml-IN: അഞ്ച് നൂറ്', ['500']], ['ml-IN: മൂന്ന് ആയിരം', ['3000']], ['ml-IN: രണ്ട് ലക്ഷം', ['200000']], ['ml-IN: ൪൫', ['45']],
    ['mr-IN: पाच शंभर', ['500']], ['mr-IN: तीन हजार', ['3000']], ['mr-IN: दोन लाख', ['200000']], ['mr-IN: ४५', ['45']],
    ['bn-IN: পাঁচ শত', ['500']], ['bn-IN: তিন হাজার', ['3000']], ['bn-IN: দুই লক্ষ', ['200000']], ['bn-IN: ৪৫', ['45']],
    ['gu-IN: પાંચ સો', ['500']], ['gu-IN: ત્રણ હજાર', ['3000']], ['gu-IN: બે લાખ', ['200000']], ['gu-IN: ૪૫', ['45']],
    ['pa-IN: ਪੰਜ ਸੌ', ['500']], ['pa-IN: ਤਿੰਨ ਹਜ਼ਾਰ', ['3000']], ['pa-IN: ਦੋ ਲੱਖ', ['200000']], ['pa-IN: ੪੫', ['45']],
  ];
  for (const [text, expected] of cases) {
    assert.deepEqual(numbersIn(text, 'en-IN'), expected, text);
  }
});

test('verbalize speaks money and time in all six languages and never changes a digit across 1,000 random inputs', () => {
  assert.equal(verbalize('₹3,500 at 5 PM', 'kn-IN', spec), '3500 ರೂಪಾಯಿ at ಸಂಜೆ 5 ಗಂಟೆಗೆ');
  assert.equal(verbalize('₹3,500 at 5 PM', 'ml-IN', spec), '3500 രൂപ at വൈകുന്നേരം 5 മണിക്ക്');
  assert.equal(verbalize('₹3,500 at 5 PM', 'mr-IN', spec), '3500 रुपये at संध्याकाळी 5 वाजता');
  assert.equal(verbalize('₹3,500 at 5 PM', 'bn-IN', spec), '3500 টাকা at সন্ধ্যা 5 টায়');
  assert.equal(verbalize('₹3,500 at 5 PM', 'gu-IN', spec), '3500 રૂપિયા at સાંજે 5 વાગ્યે');
  assert.equal(verbalize('₹3,500 at 5 PM', 'pa-IN', spec), '3500 ਰੁਪਏ at ਸ਼ਾਮ 5 ਵਜੇ');

  let s = 20261215;
  const rnd = (n: number) => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
  const pick = <T>(a: readonly T[]): T => a[rnd(a.length)]!;
  const group = (n: number) => { const x = String(n); return pick([true, false]) ? x : x.replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
  for (let i = 0; i < 1000; i++) {
    const amount = `${pick(['₹', 'Rs. ', 'Rs ', 'INR ', '₹ '])}${group(rnd(10_000_000))}`;
    const time = `${1 + rnd(12)}${pick(['', `:${String(rnd(60)).padStart(2, '0')}`])} ${pick(['AM', 'PM', 'am', 'pm'])}`;
    const phone = pick([`${6 + rnd(4)}${String(rnd(1e9)).padStart(9, '0')}`, `+91 ${6 + rnd(4)}${String(rnd(1e4)).padStart(4, '0')} ${String(rnd(1e5)).padStart(5, '0')}`]);
    const input = `Pay ${amount} by ${time}, or call ${phone}. Age ${rnd(16)}.`;
    const out = verbalize(input, pick(MORE), spec);
    assert.equal(out.replace(/\D/g, ''), input.replace(/\D/g, ''), `${input} → ${out}`);
  }
});

test('LANGS_READY gates beta languages: max 50 recipients for a beta language until signed off', () => {
  for (const l of LANGS_READY) assert.equal(isBetaLanguage(l), false, `${l} is ready`);
  for (const l of MORE) assert.equal(isBetaLanguage(l), true, `${l} is beta`);
  assert.doesNotThrow(() => assertBetaCampaignAllowed(['kn-IN'], 50));
  assert.doesNotThrow(() => assertBetaCampaignAllowed(['te-IN', 'hi-IN'], 5000));
  assert.throws(() => assertBetaCampaignAllowed(['kn-IN'], 51), (e: unknown) => e instanceof AppError && e.code === 'validation_failed');
  assert.throws(() => assertBetaCampaignAllowed(['en-IN', 'pa-IN'], 51), (e: unknown) => e instanceof AppError && e.code === 'validation_failed');
});
