import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Recomputes the contrast table of doc 08 section 2 from the real tokens, so a token change that breaks it fails the build.
const WEB = new URL('../../web/src/', import.meta.url).pathname;
const css = readFileSync(`${WEB}styles/tokens.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

type Rgba = [number, number, number, number];
function color(v: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(v.trim());
  if (hex) { const n = parseInt(hex[1]!, 16); return [n >> 16, (n >> 8) & 255, n & 255, 1]; }
  const f = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(v.trim());
  if (f) return [+f[1]!, +f[2]!, +f[3]!, f[4] === undefined ? 1 : +f[4]];
  throw new Error(`cannot read colour ${v}`);
}
const over = (top: Rgba, below: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + below[i]! * (1 - top[3])).concat(1) as Rgba;
const lum = ([r, g, b]: Rgba) => [r, g, b].map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i]!, 0);
const ratio = (a: Rgba, b: Rgba) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

function theme(selector: RegExp): Record<string, Rgba> {
  const block = new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
  assert.ok(block, `no block for ${selector}`);
  const out: Record<string, Rgba> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) { try { out[m[1]!] = color(m[2]!); } catch { /* not a colour */ } }
  return out;
}
const THEMES: Record<string, Record<string, Rgba>> = { light: theme(/:root(?!\[)/), dark: theme(/:root\[data-theme='dark'\]/) };
const TEXT = ['--text', '--quiet', '--accent', '--lamp', '--reef', '--ember-text', '--alarm'];
const MAX_EMBER = 0.35; // doc 08 section 2: the third sky field is at most 35% opaque at its centre

for (const [name, t] of Object.entries(THEMES)) {
  const need = (k: string) => t[k] ?? assert.fail(`${name}: ${k} is missing`);
  const worstSky = over([...need('--ember').slice(0, 3), MAX_EMBER] as Rgba, need('--tide'));
  const onPane = over(need('--pane'), worstSky);

  test(`${name}: every text colour reaches 4.5:1 on a pane over the worst sky pixel`, () => {
    for (const k of TEXT) assert.ok(ratio(need(k), onPane) >= 4.5, `${name} ${k} is ${ratio(need(k), onPane).toFixed(2)}:1`);
  });
  test(`${name}: text on the primary button reaches 4.5:1`, () => {
    assert.ok(ratio(need('--lamp-ink'), need('--lamp')) >= 4.5, `${name} lamp-ink on lamp is ${ratio(need('--lamp-ink'), need('--lamp')).toFixed(2)}:1`);
  });
  test(`${name}: text on the action button reaches 4.5:1 at both ends of its gradient`, () => {
    for (const k of ['--action', '--action-hi']) assert.ok(ratio(need('--action-ink'), need(k)) >= 4.5, `${name} action-ink on ${k} is ${ratio(need('--action-ink'), need(k)).toFixed(2)}:1`);
  });
  test(`${name}: --text, --quiet and links reach 4.5:1 on the bare sky`, () => {
    for (const k of ['--text', '--quiet', '--accent']) assert.ok(ratio(need(k), worstSky) >= 4.5, `${name} ${k} on bare sky is ${ratio(need(k), worstSky).toFixed(2)}:1`);
  });
  test(`${name}: --deep, --tide and --ember are defined`, () => { for (const k of ['--deep', '--tide', '--ember', '--pane']) need(k); });
}

test('the sky never lets ember above 35% opacity', () => {
  const uses = [...css.matchAll(/var\(--ember\)\s+(\d+)%/g)].map((m) => +m[1]!);
  assert.ok(uses.length > 0, 'the sky must use --ember');
  assert.ok(uses.every((p) => p <= MAX_EMBER * 100), `ember at ${uses.join(', ')}%`);
});

test('components never use raw colours: only tokens.css has hex or rgb values', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const bad = walk(WEB).filter((f) => /\.(tsx?|css)$/.test(f) && !f.endsWith('styles/tokens.css')).filter((f) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(bad, []);
});
