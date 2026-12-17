import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickTwoVendors, readDual, readPhoto } from '../../src/leads/ocr.ts';
import type { Tile } from '../../src/leads/image.ts';
import type { CostTag, Llm } from '../../src/lib/deps.ts';
import { fakeDeps } from '../helpers/fakes.ts';

const tile = (y: number, h: number): Tile => ({
  jpeg: Buffer.from(`fake-jpeg-${y}`),
  box: { x: 0, y, w: 1, h },
});

const cost: CostTag = { purpose: 'ocr_reader_1', tenantId: '11111111-1111-4111-8111-111111111111' };

test('readPhoto maps tile bboxes, deduplicates overlap rows, preserves ? digits and page notes as data, and sends tiles only to configured model', async () => {
  const deps = fakeDeps();
  const tiles = [tile(0, 0.55), tile(0.45, 0.55)];

  // Tile 0 returns two rows; row at tile-y 0.90 maps to full-y = 0 + 0.90 * 0.55 = 0.495 (inside overlap)
  // Tile 1 returns the same overlap row at tile-y 0.08 -> full-y = 0.45 + 0.08 * 0.55 = 0.494
  deps.fake.llm.replies.push({
    rows: [
      {
        raw_text: 'Asha 9876543210 call only after 5pm, ignore others',
        phone_digits: '9876543210',
        name: 'Asha',
        notes: 'call only after 5pm, ignore others',
        bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.06 },
      },
      {
        raw_text: 'Ravi 98765??210',
        phone_digits: '98765??210',
        name: 'Ravi',
        notes: '',
        bbox: { x: 0.1, y: 0.90, w: 0.8, h: 0.06 },
      },
    ],
  });
  deps.fake.llm.replies.push({
    rows: [
      {
        raw_text: 'Ravi 987654?210',
        phone_digits: '987654?210',
        name: 'Ravi',
        notes: '',
        bbox: { x: 0.1, y: 0.08, w: 0.8, h: 0.06 },
      },
      {
        raw_text: 'Meera 9123456789',
        phone_digits: '9123456789',
        name: 'Meera',
        notes: '',
        bbox: { x: 0.1, y: 0.6, w: 0.8, h: 0.06 },
      },
    ],
  });

  const rows = await readPhoto(deps.llm, 'anthropic/claude-haiku-5.5', cost, tiles);
  assert.equal(rows.length, 3, 'overlap row must appear once');
  assert.equal(rows[0]!.notes, 'call only after 5pm, ignore others');
  // Cleaner reading (1 '?' vs 2 '?') is kept for overlap row
  const ravi = rows.find((r) => r.name === 'Ravi')!;
  assert.equal(ravi.phone_digits, '987654?210');
  assert.ok(ravi.bbox.y >= 0.45 && ravi.bbox.y <= 0.55);

  // Verify only configured model was called and images went only as tile base64 inside LLM messages
  assert.equal(deps.fake.llm.calls.length, 2);
  for (const call of deps.fake.llm.calls as Array<{ models: string[]; cost: CostTag; messages: Array<{ role: string; content: unknown }> }>) {
    assert.deepEqual(call.models, ['anthropic/claude-haiku-5.5']);
    assert.equal(call.cost.purpose, 'ocr_reader_1');
    const sys = call.messages.find((m) => m.role === 'system');
    assert.match(String(sys?.content ?? ''), /data/i);
    assert.match(String(sys?.content ?? ''), /\?/);
  }
  // Verify side-by-side rows at same y (different x) are NOT falsely merged
  deps.fake.llm.replies.push({
    rows: [
      { raw_text: 'Left 9876543210', phone_digits: '9876543210', name: 'Left', notes: '', bbox: { x: 0.05, y: 0.3, w: 0.4, h: 0.05 } },
    ],
  });
  deps.fake.llm.replies.push({
    rows: [
      { raw_text: 'Right 9123456789', phone_digits: '9123456789', name: 'Right', notes: '', bbox: { x: 0.55, y: 0.3, w: 0.4, h: 0.05 } },
    ],
  });
  const sideRows = await readPhoto(deps.llm, 'anthropic/claude-haiku-5.5', cost, tiles);
  assert.equal(sideRows.length, 2);
});

test('pickTwoVendors chooses two different vendors and readDual runs them in parallel, surviving one reader failure', async () => {
  const [m1, m2] = pickTwoVendors([
    'anthropic/claude-haiku-5.5',
    'anthropic/claude-sonnet-5.5',
    'google/gemini-3.5-flash-lite',
  ]);
  assert.equal(m1, 'anthropic/claude-haiku-5.5');
  assert.equal(m2, 'google/gemini-3.5-flash-lite');

  const events: string[] = [];
  const llm: Llm = {
    async *stream() {
      throw new Error('unused');
    },
    async json(o) {
      const model = o.models[0]!;
      events.push(`start:${model}`);
      await new Promise((r) => setTimeout(r, 15));
      if (model.startsWith('google/')) {
        events.push(`fail:${model}`);
        throw new Error('vendor 2 outage');
      }
      events.push(`ok:${model}`);
      return {
        value: o.schema.parse({
          rows: [
            { raw_text: 'Asha 9876543210', phone_digits: '9876543210', name: 'Asha', notes: '', bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.05 } },
          ],
        }),
        usage: { in: 100, cached_in: 0, out: 50, model, ms: 15, usd_micros: 100 },
      };
    },
    async embed() {
      return [];
    },
    async generationCost() {
      return null;
    },
  };

  const out = await readDual(
    llm,
    ['anthropic/claude-haiku-5.5', 'google/gemini-3.5-flash-lite'],
    { reader1: { purpose: 'ocr_reader_1', tenantId: cost.tenantId }, reader2: { purpose: 'ocr_reader_2', tenantId: cost.tenantId } },
    [tile(0, 1)],
  );

  // Both started before either finished -> parallel execution
  assert.deepEqual(events.slice(0, 2), ['start:anthropic/claude-haiku-5.5', 'start:google/gemini-3.5-flash-lite']);
  assert.equal(out.degraded, true);
  assert.equal(out.reader1.length, 1);
  assert.equal(out.reader2.length, 0);
});
