import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { Lang } from '../../src/contracts/common.ts';
import { EnergyVad } from '../../src/voice/energy-vad.ts';
import { TurnDetector, completeness, joinDigits, silenceNeeded } from '../../src/voice/turn-detector.ts';

const CFG: AgentSpec['turn_taking'] = {
  base_silence_ms: 450,
  min_silence_ms: 250,
  max_silence_ms: 1400,
  bargein_min_words: 2,
  hello_wait_ms: 1200,
};

function toneFrame(ms: number, amp: number): Buffer {
  const samples = Math.floor((8000 * ms) / 1000);
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / 8000));
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}

const silenceFrame = (ms: number) => Buffer.alloc(Math.floor((8000 * ms) / 1000) * 2);

function pushVad(vad: EnergyVad, detector: TurnDetector, buf: Buffer): void {
  // Feed in 20 ms chunks just like Plivo
  for (let off = 0; off < buf.length; off += 320) {
    vad.push(buf.subarray(off, off + 320));
    detector.onAudio(vad);
  }
}

test('joinDigits converts mixed Telugu, Hindi, Tamil, English digit words and multipliers', () => {
  assert.equal(joinDigits('తొమ్మిది ఎనిమిది seven 6', 'te-IN'), '9876');
  assert.equal(joinDigits('double nine triple zero', 'en-IN'), '99000');
  assert.equal(joinDigits('my number is 98 double seven 6 5 triple zero', 'en-IN'), '987765000');
  assert.equal(joinDigits('नौ आठ seven ६', 'hi-IN'), '9876');
  assert.equal(joinDigits('ஒன்பது எட்டு seven 6', 'ta-IN'), '9876');
  assert.equal(joinDigits('I want dance classes', 'en-IN'), '');
});

test('completeness implements every row of 05 §4.2 in en, te, hi and ta', () => {
  // Row 1: answer_kind = phone and < 10 digits -> 0; >= 10 digits -> not 0
  for (const lang of ['en-IN', 'te-IN', 'hi-IN', 'ta-IN'] as const) {
    assert.equal(completeness('98765', lang, 'phone'), 0, `${lang} short phone`);
  }
  assert.equal(completeness('తొమ్మిది ఎనిమిది seven 6', 'te-IN', 'phone'), 0);
  assert.equal(completeness('double nine 876 54321', 'en-IN', 'phone'), 0.6);

  // Row 2: ends with conjunction or filler -> 0.1 (all 4 languages)
  const trailingCases: Array<[string, Lang]> = [
    ['I want dance and', 'en-IN'],
    ['I want dance and…', 'en-IN'],
    ['I want dance but', 'en-IN'],
    ['I want dance because', 'en-IN'],
    ['I want dance so', 'en-IN'],
    ['I want dance um', 'en-IN'],
    ['నాకు డ్యాన్స్ మరియు', 'te-IN'],
    ['కానీ', 'te-IN'],
    ['ఎందుకంటే', 'te-IN'],
    ['అంటే', 'te-IN'],
    ['मुझे डांस और', 'hi-IN'],
    ['लेकिन', 'hi-IN'],
    ['क्योंकि', 'hi-IN'],
    ['मतलब', 'hi-IN'],
    ['எனக்கு நடனம் மற்றும்', 'ta-IN'],
    ['ஆனால்', 'ta-IN'],
  ];
  for (const [text, lang] of trailingCases) {
    assert.equal(completeness(text, lang, 'free'), 0.1, `${lang}: ${text}`);
  }

  // Row 3: ends with a trailing number and answer_kind = number -> 0.4
  assert.equal(completeness('around 3', 'en-IN', 'number'), 0.4);
  assert.equal(completeness('ఐదు', 'te-IN', 'number'), 0.4);
  assert.equal(completeness('पांच', 'hi-IN', 'number'), 0.4);
  assert.equal(completeness('ஐந்து', 'ta-IN', 'number'), 0.4);

  // Row 4: exact yes/no word and answer_kind = yes_no -> 1.0
  assert.equal(completeness('yes', 'en-IN', 'yes_no'), 1.0);
  assert.equal(completeness('అవును', 'te-IN', 'yes_no'), 1.0);
  assert.equal(completeness('हाँ', 'hi-IN', 'yes_no'), 1.0);
  assert.equal(completeness('ஆமாம்', 'ta-IN', 'yes_no'), 1.0);
  assert.equal(completeness('నहीं', 'hi-IN', 'yes_no'), 0.6); // non-matching script isn't Hindi no
  assert.equal(completeness('नहीं', 'hi-IN', 'yes_no'), 1.0);

  // Row 5: ends with ? . । or finite verb ending from lexicon -> 0.9
  assert.equal(completeness('I want dance.', 'en-IN', 'free'), 0.9);
  assert.equal(completeness('What are the fees?', 'en-IN', 'free'), 0.9);
  assert.equal(completeness('फीस कितनी है।', 'hi-IN', 'free'), 0.9);
  assert.equal(completeness('నాకు డ్యాన్స్ కావాలి అండి', 'te-IN', 'free'), 0.9);
  assert.equal(completeness('मुझे जानकारी चाहिए है', 'hi-IN', 'free'), 0.9);
  assert.equal(completeness('எனக்கு தேவை இல்லை', 'ta-IN', 'free'), 0.9);

  // Row 6: otherwise -> 0.6
  assert.equal(completeness('I want dance', 'en-IN', 'free'), 0.6);
  assert.equal(completeness('రామ్ నగర్', 'te-IN', 'free'), 0.6);
  assert.equal(completeness('राम नगर', 'hi-IN', 'free'), 0.6);
  assert.equal(completeness('ராம் நகர்', 'ta-IN', 'free'), 0.6);
});

test('silenceNeeded applies A, C, H and clamps to [min, max]', () => {
  assert.equal(silenceNeeded({ completeness: 1.0, kind: 'yes_no', hesitation: 1.0, cfg: CFG }), 250);
  assert.equal(silenceNeeded({ completeness: 0.6, kind: 'choice', hesitation: 1.0, cfg: CFG }), 338);
  assert.equal(silenceNeeded({ completeness: 0.6, kind: 'free', hesitation: 1.0, cfg: CFG }), 423);
  assert.equal(silenceNeeded({ completeness: 0.6, kind: 'datetime', hesitation: 1.0, cfg: CFG }), 508);
  assert.equal(silenceNeeded({ completeness: 0.0, kind: 'phone', hesitation: 1.0, cfg: CFG }), 1152);
  assert.equal(silenceNeeded({ completeness: 0.0, kind: 'phone', hesitation: 1.6, cfg: CFG }), 1400);
  assert.ok(
    silenceNeeded({ completeness: completeness('I want dance and…', 'en-IN', 'free'), kind: 'free', hesitation: 1.0, cfg: CFG }) >
    silenceNeeded({ completeness: completeness('I want dance.', 'en-IN', 'free'), kind: 'free', hesitation: 1.0, cfg: CFG }),
  );
});

test('commits on partial + VAD silence even if STT final has not arrived yet', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'yes_no', emit: (e) => events.push(e) });
  const vad = new EnergyVad();
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'partial', text: 'yes' });
  pushVad(vad, d, silenceFrame(260));
  assert.deepEqual(events, [{ type: 'commit', text: 'yes' }]);
});

test('"I want dance and…" waits longer than "I want dance." in TurnDetector', () => {
  const events1: Array<{ type: string; text: string }> = [];
  const d1 = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events1.push(e) });
  const vad1 = new EnergyVad();
  pushVad(vad1, d1, toneFrame(160, 8000));
  d1.onStt({ type: 'final', text: 'I want dance.', confidence: 0.9, language: 'en-IN' });
  pushVad(vad1, d1, silenceFrame(300)); // > 274.5 ms
  assert.deepEqual(events1, [{ type: 'commit', text: 'I want dance.' }]);

  const events2: Array<{ type: string; text: string }> = [];
  const d2 = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events2.push(e) });
  const vad2 = new EnergyVad();
  pushVad(vad2, d2, toneFrame(160, 8000));
  d2.onStt({ type: 'final', text: 'I want dance and…', confidence: 0.9, language: 'en-IN' });
  pushVad(vad2, d2, silenceFrame(300)); // < 670.5 ms
  assert.deepEqual(events2, []);
  pushVad(vad2, d2, silenceFrame(400)); // 700 ms total > 670.5 ms
  assert.deepEqual(events2, [{ type: 'commit', text: 'I want dance and…' }]);
});

test('phone number in three pieces with 900 ms gaps gives ONE commit with ten digits; double nine & triple zero work', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'te-IN', kind: 'phone', emit: (e) => events.push(e) });
  const vad = new EnergyVad();

  // Piece 1: Telugu + English words (4 digits) + 900 ms gap (< 1152 ms)
  pushVad(vad, d, toneFrame(200, 8000));
  d.onStt({ type: 'final', text: 'తొమ్మిది ఎనిమిది seven 6', confidence: 0.9, language: 'te-IN' });
  d.onStt({ type: 'eager_end', text: 'తొమ్మిది ఎనిమిది seven 6' });
  pushVad(vad, d, silenceFrame(900));
  assert.equal(events.filter((e) => e.type === 'commit').length, 0);

  // Piece 2: "double five three" (3 digits -> total 7) + 900 ms gap (< 1152 ms)
  pushVad(vad, d, toneFrame(200, 8000));
  d.onStt({ type: 'final', text: 'double five three', confidence: 0.9, language: 'te-IN' });
  d.onStt({ type: 'eager_end', text: 'double five three' });
  pushVad(vad, d, silenceFrame(900));
  assert.equal(events.filter((e) => e.type === 'commit').length, 0);

  // Piece 3: "triple zero" (3 digits -> total 10) + silence -> ONE commit with 10 digits
  pushVad(vad, d, toneFrame(200, 8000));
  d.onStt({ type: 'final', text: 'triple zero', confidence: 0.9, language: 'te-IN' });
  d.onStt({ type: 'eager_end', text: 'triple zero' });
  pushVad(vad, d, silenceFrame(800));
  const commits = events.filter((e) => e.type === 'commit');
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.text, '9876553000');
});

test('Flux end_of_turn commits unless completeness is 0 (half-given phone number)', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'phone', emit: (e) => events.push(e) });
  d.onStt({ type: 'eager_end', text: '9876' });
  d.onStt({ type: 'end_of_turn', text: '9876' });
  assert.equal(events.length, 0, 'half-given phone does not commit');

  d.onStt({ type: 'end_of_turn', text: '543210' });
  assert.deepEqual(events, [{ type: 'commit', text: '9876543210' }]);
});

test('Flux eager_end and resumed emit eager and resumed before commit', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events.push(e) });
  d.onStt({ type: 'partial', text: 'I want' });
  d.onStt({ type: 'eager_end', text: 'I want dance' });
  d.onStt({ type: 'resumed' });
  d.onStt({ type: 'end_of_turn', text: 'I want dance classes' });
  assert.deepEqual(events, [
    { type: 'eager', text: 'I want dance' },
    { type: 'resumed', text: 'I want dance' },
    { type: 'commit', text: 'I want dance classes' },
  ]);
});

test('a cough (speech on VAD, no STT text) commits nothing', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events.push(e) });
  const vad = new EnergyVad();
  pushVad(vad, d, toneFrame(180, 8000));
  pushVad(vad, d, silenceFrame(1600));
  assert.deepEqual(events, []);
});

test('two cut-offs (< 700 ms after commit) raise the wait up to 1.6x for that call only', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events.push(e) });
  const vad = new EnergyVad();

  // Commit 1 at ~440 ms
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'final', text: 'I live in', confidence: 0.9, language: 'en-IN' });
  pushVad(vad, d, silenceFrame(440));
  assert.equal(events.length, 1);

  // Customer resumes 200 ms after commit (< 700 ms) -> H = 1.25 (needed = 423 * 1.25 = 529 ms)
  pushVad(vad, d, silenceFrame(200));
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'final', text: 'Ram Nagar', confidence: 0.9, language: 'en-IN' });
  pushVad(vad, d, silenceFrame(440));
  assert.equal(events.length, 1, '440 ms is no longer enough after 1st cut-off');
  pushVad(vad, d, silenceFrame(100)); // 540 ms >= 529 ms -> Commit 2
  assert.equal(events.length, 2);

  // Customer resumes 200 ms after commit 2 -> H = 1.25 * 1.25 = 1.5625 (needed = 423 * 1.5625 = 661 ms)
  pushVad(vad, d, silenceFrame(200));
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'final', text: 'second cross', confidence: 0.9, language: 'en-IN' });
  pushVad(vad, d, silenceFrame(560));
  assert.equal(events.length, 2, '560 ms is not enough after 2nd cut-off');
  pushVad(vad, d, silenceFrame(120)); // 680 ms >= 661 ms -> Commit 3
  assert.equal(events.length, 3);

  // A 3rd cut-off caps H at 1.6 (needed = 423 * 1.6 = 677 ms, NOT 1.95x)
  pushVad(vad, d, silenceFrame(200));
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'final', text: 'Visakhapatnam', confidence: 0.9, language: 'en-IN' });
  pushVad(vad, d, silenceFrame(700)); // >= 677 ms
  assert.equal(events.length, 4);

  // A fresh TurnDetector for the next call starts back at H = 1.0 (commits at 440 ms)
  const freshEvents: Array<{ type: string; text: string }> = [];
  const dFresh = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => freshEvents.push(e) });
  const vadFresh = new EnergyVad();
  pushVad(vadFresh, dFresh, toneFrame(160, 8000));
  dFresh.onStt({ type: 'final', text: 'I live in', confidence: 0.9, language: 'en-IN' });
  pushVad(vadFresh, dFresh, silenceFrame(440));
  assert.equal(freshEvents.length, 1);
});

test('setNode and setLang update active answer_kind and language', () => {
  const events: Array<{ type: string; text: string }> = [];
  const d = new TurnDetector({ cfg: CFG, lang: 'en-IN', kind: 'free', emit: (e) => events.push(e) });
  d.setLang('te-IN');
  d.setNode('yes_no');
  const vad = new EnergyVad();
  pushVad(vad, d, toneFrame(160, 8000));
  d.onStt({ type: 'final', text: 'అవును', confidence: 0.95, language: 'te-IN' });
  pushVad(vad, d, silenceFrame(260)); // >= min 250 ms (yes_no completeness 1.0)
  assert.deepEqual(events, [{ type: 'commit', text: 'అవును' }]);
});
