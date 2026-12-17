import type { Brain, Fact } from './brain.ts';

/** Lower-case words of any script: marks that belong to a letter (Indian vowel signs) stay, joiners go, everything else separates words. */
export const words = (s: string): string[] => s.normalize('NFKC').toLowerCase().replace(/[‌‍]/g, '').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim().split(' ').filter(Boolean);

/** Character trigrams of a phrase, padded so the first and last letters count: how a speech engine's misspelling still shares most of them. */
export function grams(phrase: string): Set<string> {
  const p = `  ${phrase} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  return out;
}
export function dice(a: Set<string>, b: Set<string>): number {
  let common = 0;
  for (const g of a) if (b.has(g)) common++;
  return a.size + b.size === 0 ? 0 : (2 * common) / (a.size + b.size);
}

const SIMILAR = 0.6; // 05 §5.3
const MIN_FUZZY = 6; // a shorter phrase must match exactly: "fee" is not "feel"

// Latin words must match whole ("fee" is not in "coffee"); words of other scripts take endings, so "ఫీజు" is found in "ఫీజులు".
const sameWord = (said: string, phrase: string) => said === phrase || (!/^[a-z0-9]+$/.test(phrase) && said.startsWith(phrase));

type Phrase = { words: string[]; text: string; grams: Set<string> };
const prepared = new WeakMap<Fact, Phrase[]>();
function phrases(f: Fact): Phrase[] {
  let p = prepared.get(f);
  if (!p) {
    p = [...f.triggers, ...f.variants].map((t) => words(t)).filter((w) => w.length).map((w) => ({ words: w, text: w.join(' '), grams: grams(w.join(' ')) }));
    prepared.set(f, p);
  }
  return p;
}

function matches(p: Phrase, said: string[]): boolean {
  const n = Math.min(p.words.length, said.length);
  for (let i = 0; i + n <= said.length; i++) {
    const window = said.slice(i, i + n);
    if (n === p.words.length && window.every((w, k) => sameWord(w, p.words[k]!))) return true;
    if (p.text.length >= MIN_FUZZY && dice(grams(window.join(' ')), p.grams) >= SIMILAR) return true;
  }
  return false;
}

/** The locked (conditional) facts that the customer's words just asked about: a trigger or a caller-question variant is in what they said, or is spelled almost like it. `already` holds ids unlocked earlier in this call. */
export function unlock(brain: Brain, text: string, already: ReadonlySet<string>): Fact[] {
  const said = words(text);
  if (!said.length) return [];
  return brain.facts.filter((f) => f.class === 'conditional' && !already.has(f.id) && phrases(f).some((p) => matches(p, said)));
}
