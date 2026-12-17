import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldInterrupt } from '../../src/voice/barge-in.ts';

test('backchannels in en, te, hi, ta do not interrupt ("hmm hmm" etc.)', () => {
  const speaking = 'Classes run daily from three to nine PM in Ram Nagar.';
  for (const [partial, lang] of [
    ['hmm hmm', 'en-IN'],
    ['okay', 'en-IN'],
    ['uh huh', 'en-IN'],
    ['i see', 'en-IN'],
    ['సరే', 'te-IN'],
    ['హ్మ్ ఆ', 'te-IN'],
    ['ठीक है', 'hi-IN'],
    ['हम्म अच्छा', 'hi-IN'],
    ['சரி', 'ta-IN'],
    ['அப்படியா', 'ta-IN'],
  ] as const) {
    assert.equal(shouldInterrupt({ partial, speaking, lang, minWords: 2 }), false, `${lang}: ${partial}`);
  }
});

test('interrupters in en, te, hi, ta interrupt even as a single word', () => {
  const speaking = 'Classes run daily from three to nine PM in Ram Nagar.';
  for (const [partial, lang] of [
    ['wait', 'en-IN'],
    ['stop', 'en-IN'],
    ['hold on', 'en-IN'],
    ['ఆగండి', 'te-IN'],
    ['ఒక్క నిమిషం', 'te-IN'],
    ['रुको', 'hi-IN'],
    ['रुकिए', 'hi-IN'],
    ['நிறுத்துங்கள்', 'ta-IN'],
    ['கொஞ்சம் இருங்கள்', 'ta-IN'],
  ] as const) {
    assert.equal(shouldInterrupt({ partial, speaking, lang, minWords: 2 }), true, `${lang}: ${partial}`);
  }
  // English interrupter while call is in Telugu
  assert.equal(shouldInterrupt({ partial: 'wait', speaking, lang: 'te-IN', minWords: 2 }), true);
});

test('our own sentence coming back as speakerphone echo (>= 0.8 similarity) does not interrupt', () => {
  const speaking = 'Classes run daily from three to nine PM in Ram Nagar.';
  assert.equal(
    shouldInterrupt({ partial: 'daily from three to nine PM in Ram Nagar', speaking, lang: 'en-IN', minWords: 2 }),
    false,
  );
  // 4 of 5 tokens match speaking = 0.8 -> ignored
  assert.equal(
    shouldInterrupt({ partial: 'classes run daily from now', speaking, lang: 'en-IN', minWords: 2 }),
    false,
  );
  // 3 of 5 tokens match = 0.6 < 0.8 and 5 non-backchannel words >= 2 -> interrupts
  assert.equal(
    shouldInterrupt({ partial: 'what about Sunday morning timings', speaking, lang: 'en-IN', minWords: 2 }),
    true,
  );
});

test('minWords threshold governs non-backchannel speech (minWords=1 for opening, minWords=2 otherwise)', () => {
  const speaking = 'Hello, I am calling from Pace Creators Dance Academy.';
  assert.equal(shouldInterrupt({ partial: 'hello', speaking: 'Welcome to Pace Creators.', lang: 'en-IN', minWords: 2 }), false);
  assert.equal(shouldInterrupt({ partial: 'hello', speaking: 'Welcome to Pace Creators.', lang: 'en-IN', minWords: 1 }), true);
  assert.equal(shouldInterrupt({ partial: 'okay tell me', speaking, lang: 'en-IN', minWords: 2 }), true); // "okay" stripped -> ["tell", "me"] = 2
  assert.equal(shouldInterrupt({ partial: 'okay what', speaking, lang: 'en-IN', minWords: 2 }), false); // "okay" stripped -> ["what"] = 1 < 2
});
