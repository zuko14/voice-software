import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import sharp from 'sharp';
import { prepare } from '../../src/leads/image.ts';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/registers/${name}`, import.meta.url));

test('prepare produces 1 upright grayscale normalized JPEG tile for a normal 10-row register', async () => {
  const res = await prepare(fixture('register-normal.jpg'));
  assert.equal(res.tiles.length, 1);
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.tiles[0]!.box, { x: 0, y: 0, w: 1, h: 1 });
  const meta = await sharp(res.tiles[0]!.jpeg).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 900);
  assert.equal(meta.channels, 1); // grayscale
});

test('prepare rotates EXIF-rotated phone photos upright and caps longest side at 2200 px', async () => {
  const rotatedRes = await prepare(fixture('register-exif-rotated.jpg'));
  assert.equal(rotatedRes.tiles.length, 1);
  const meta = await sharp(rotatedRes.tiles[0]!.jpeg).metadata();
  assert.ok((meta.width ?? 0) > (meta.height ?? 0), `expected upright landscape width > height, got ${meta.width}x${meta.height}`);
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 800);

  // Oversized 3000x2000 image -> longest side <= 2200
  const huge = await sharp({
    create: { width: 3000, height: 2000, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .jpeg()
    .toBuffer();
  const hugeRes = await prepare(huge);
  const hugeMeta = await sharp(hugeRes.tiles[0]!.jpeg).metadata();
  assert.equal(hugeMeta.width, 2200);
  assert.ok((hugeMeta.height ?? 0) <= 2200);
});

test('prepare tiles tall >40-row registers vertically with 10% overlap', async () => {
  const res = await prepare(fixture('register-tall-50rows.png'));
  assert.ok(res.tiles.length >= 2, `expected >= 2 tiles for 50-row register, got ${res.tiles.length}`);

  for (let i = 1; i < res.tiles.length; i++) {
    const prev = res.tiles[i - 1]!;
    const curr = res.tiles[i]!;
    const prevBottom = prev.box.y + prev.box.h;
    const overlap = prevBottom - curr.box.y;
    assert.ok(overlap >= 0.08 && overlap <= 0.15, `expected ~10% overlap, got ${overlap.toFixed(3)}`);
  }
  assert.equal(res.tiles[0]!.box.y, 0);
  const last = res.tiles.at(-1)!;
  assert.ok(Math.abs(last.box.y + last.box.h - 1) < 0.01);
});

test('prepare flags blurry, dark, and small photos and gives a clear error for unreadable HEIC', async () => {
  const blurry = await prepare(fixture('register-blurry.jpg'));
  assert.ok(blurry.warnings.includes('blurry'), `expected blurry warning, got ${blurry.warnings}`);

  const dark = await prepare(fixture('register-dark.jpg'));
  assert.ok(dark.warnings.includes('dark'), `expected dark warning, got ${dark.warnings}`);

  const small = await prepare(fixture('register-small.jpg'));
  assert.ok(small.warnings.includes('small'), `expected small warning, got ${small.warnings}`);

  await assert.rejects(
    () => prepare(fixture('sample.heic')),
    (err: Error) => /heic/i.test(err.message) && /(jpg|png|convert)/i.test(err.message),
  );
});
