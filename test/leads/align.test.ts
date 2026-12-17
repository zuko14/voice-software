import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alignRows, decide } from '../../src/leads/align.ts';
import type { ReadRow } from '../../src/leads/ocr.ts';

const row = (
  phone: string,
  name = 'Asha Devi',
  y = 0.2,
  x = 0.1,
  over: Partial<ReadRow> = {},
): ReadRow => ({
  raw_text: `${name} ${phone}`.trim(),
  phone_digits: phone,
  name,
  notes: '',
  bbox: { x, y, w: 0.7, h: 0.04 },
  ...over,
});

test('alignRows pairs by bbox centre (<= 2% height) and digit edit distance <= 3, leaving unmatched rows solo', () => {
  const r1 = [
    row('9876543210', 'Asha', 0.10),
    row('9123456789', 'Ravi', 0.20), // edit dist 1 from r2's 9123456788
    row('9988776655', 'Only One', 0.30),
  ];
  const r2 = [
    row('9876543210', 'Asha', 0.115), // 1.5% height away -> matches
    row('9123456788', 'Ravi', 0.205), // 0.5% height away, edit dist 1 -> matches
    row('9988776655', 'Far Away', 0.35), // 5% height away -> does NOT match
    row('9000011111', 'Only Two', 0.50),
  ];

  const pairs = alignRows(r1, r2);
  assert.equal(pairs.length, 5);
  assert.equal(pairs[0]![0]?.name, 'Asha');
  assert.equal(pairs[0]![1]?.name, 'Asha');
  assert.equal(pairs[1]![0]?.name, 'Ravi');
  assert.equal(pairs[1]![1]?.name, 'Ravi');
  assert.equal(pairs[2]![0]?.name, 'Only One');
  assert.equal(pairs[2]![1], null);
  assert.equal(pairs[3]![0], null);
  assert.equal(pairs[3]![1]?.name, 'Far Away');
  assert.equal(pairs[4]![0], null);
  assert.equal(pairs[4]![1]?.name, 'Only Two');

  // Side-by-side rows in two columns at the same y must not cross-align
  const left = row('9876543210', 'Left', 0.40, 0.05, { bbox: { x: 0.05, y: 0.40, w: 0.35, h: 0.04 } });
  const right = row('9876543211', 'Right', 0.40, 0.55, { bbox: { x: 0.55, y: 0.40, w: 0.35, h: 0.04 } });
  const sidePairs = alignRows([left], [right]);
  assert.equal(sidePairs.length, 2);
  assert.ok(sidePairs.some(([a, b]) => a?.name === 'Left' && b === null));
  assert.ok(sidePairs.some(([a, b]) => a === null && b?.name === 'Right'));
});

test('decide scores exact agreement, ? digits, missing name penalty (x 0.98), and single-reader rows per 05 §6.1', () => {
  const known = new Map<string, string>([['+919111111111', 'lead-existing-1']]);
  const pairs: Array<[ReadRow | null, ReadRow | null]> = [
    // 1. Exact agreement with name -> auto_accepted, 0.99
    [row('9876543211', 'Asha Devi', 0.10), row('9876543211', 'Asha Devi', 0.10)],
    // 2. Exact agreement without name -> auto_accepted, 0.99 * 0.98 = 0.9702
    [row('9876543212', '', 0.20), row('9876543212', '', 0.20)],
    // 3. One reader has '?' -> needs_review, 0.60 on that digit
    [row('98765?3213', 'Meera', 0.30), row('9876543213', 'Meera', 0.30)],
    // 4. One reader only -> never auto_accepted
    [row('9876543214', 'Solo', 0.40), null],
    [null, row('9876543215', 'Solo Two', 0.50)],
    // 5. Known in leads -> duplicate
    [row('9111111111', 'Old Lead', 0.60), row('9111111111', 'Old Lead', 0.60)],
  ];

  const scored = decide(pairs, known);
  assert.equal(scored.length, 6);

  assert.equal(scored[0]!.status, 'auto_accepted');
  assert.equal(scored[0]!.phone_candidate, '9876543211');
  assert.equal(scored[0]!.confidence, 0.99);
  assert.deepEqual(scored[0]!.digit_confidence, Array(10).fill(0.99));

  assert.equal(scored[1]!.status, 'auto_accepted');
  assert.equal(scored[1]!.confidence, 0.9702);

  assert.equal(scored[2]!.status, 'needs_review');
  assert.equal(scored[2]!.phone_candidate, '9876543213');
  assert.equal(scored[2]!.digit_confidence[5], 0.60);
  assert.equal(scored[2]!.confidence, 0.60);

  assert.equal(scored[3]!.status, 'needs_review');
  assert.equal(scored[4]!.status, 'needs_review');

  assert.equal(scored[5]!.status, 'duplicate');
  assert.equal(scored[5]!.duplicate_of, 'lead-existing-1');
});

test('decide sends common handwritten confusions (7/1, 4/9, 3/8, 0/6), patterns, and bad lengths/prefixes to review or invalid', () => {
  const confusions: Array<[string, string]> = [
    ['9876543217', '9876543211'], // 7 vs 1
    ['9876543214', '9876543219'], // 4 vs 9
    ['9876543213', '9876543218'], // 3 vs 8
    ['9876543210', '9876543216'], // 0 vs 6
  ];
  for (const [a, b] of confusions) {
    const [res] = decide([[row(a, 'Raju'), row(b, 'Raju')]], new Map());
    assert.equal(res!.status, 'needs_review', `${a} vs ${b} must go to review`);
    assert.equal(res!.digit_confidence[9], 0.35);
    assert.equal(res!.confidence, 0.35);
  }

  // Patterns are never auto-accepted
  for (const pat of ['9999999999', '9876543210', '8888888888']) {
    const [res] = decide([[row(pat, 'Test'), row(pat, 'Test')]], new Map());
    assert.equal(res!.status, 'needs_review', `pattern ${pat} must go to review`);
  }

  // Wrong prefix / length: >= 8 digits -> needs_review, < 8 digits -> invalid
  const [short8, badPrefix, tooShort] = decide(
    [
      [row('98765432', 'Eight'), row('98765432', 'Eight')],
      [row('5876543210', 'Five'), row('5876543210', 'Five')],
      [row('9876543', 'Seven'), row('9876543', 'Seven')],
    ],
    new Map(),
  );
  assert.equal(short8!.status, 'needs_review');
  assert.equal(badPrefix!.status, 'needs_review');
  assert.equal(tooShort!.status, 'invalid');
});

test('decide strips leading 0, 91, +91 before ten-digit check without corrupting 10-digit numbers starting with 91', () => {
  const scored = decide(
    [
      [row('09876543211', 'Kiran'), row('9876543211', 'Kiran')],
      [row('919876543212', 'Suresh'), row('+919876543212', 'Suresh')],
      [row('+919123456789', 'Ramesh'), row('9123456789', 'Ramesh')],
      [row('0987654321', 'Vijay'), row('0987654321', 'Vijay')],
    ],
    new Map(),
  );

  assert.equal(scored[0]!.phone_candidate, '9876543211');
  assert.equal(scored[0]!.status, 'auto_accepted');
  assert.equal(scored[1]!.phone_candidate, '9876543212');
  assert.equal(scored[1]!.status, 'auto_accepted');
  assert.equal(scored[2]!.phone_candidate, '9123456789');
  assert.equal(scored[2]!.status, 'auto_accepted');
  assert.equal(scored[3]!.phone_candidate, '987654321');
  assert.equal(scored[3]!.status, 'needs_review');
});

test('ditto marks and "same as above" copy the name, never the phone', () => {
  const scored = decide(
    [
      [row('9876543211', 'Lakshmi Narayana', 0.10), row('9876543211', 'Lakshmi Narayana', 0.10)],
      [row('9876543212', '"', 0.20), row('9876543212', '"', 0.20)],
      [row('9876543213', 'same as above', 0.30), row('9876543213', 'Same As Above', 0.30)],
      [row('', 'ditto', 0.40), row('', 'ditto', 0.40)],
    ],
    new Map(),
  );

  assert.equal(scored[1]!.name, 'Lakshmi Narayana');
  assert.equal(scored[1]!.phone_candidate, '9876543212');
  assert.equal(scored[2]!.name, 'Lakshmi Narayana');
  assert.equal(scored[2]!.phone_candidate, '9876543213');
  assert.equal(scored[3]!.name, 'Lakshmi Narayana');
  assert.equal(scored[3]!.phone_candidate, '');
  assert.equal(scored[3]!.status, 'invalid');
});

test('two rows one digit away with similar names (>= 0.6) both go to needs_review', () => {
  const scored = decide(
    [
      [row('9876543211', 'Lakshmi K', 0.10), row('9876543211', 'Lakshmi K', 0.10)],
      [row('9876543219', 'K. Laxmi', 0.20), row('9876543219', 'K. Laxmi', 0.20)],
      [row('9876543221', 'Totally Different', 0.30), row('9876543221', 'Totally Different', 0.30)],
    ],
    new Map(),
  );

  assert.equal(scored[0]!.status, 'needs_review');
  assert.equal(scored[1]!.status, 'needs_review');
  assert.equal(scored[2]!.status, 'auto_accepted');
});

test('property: any single digit disagreeing never produces auto_accepted', () => {
  const base = '9876543211'.split('');
  for (let pos = 0; pos < 10; pos++) {
    for (let d = 0; d <= 9; d++) {
      const ch = String(d);
      if (ch === base[pos]) continue;
      const alt = [...base];
      alt[pos] = ch;
      const [res] = decide(
        [[row(base.join(''), 'Sita'), row(alt.join(''), 'Sita')]],
        new Map(),
      );
      assert.notEqual(res!.status, 'auto_accepted', `pos=${pos} d=${ch} must never be auto_accepted`);
    }
  }
});
