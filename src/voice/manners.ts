import { LANGS, type Lang } from '../contracts/common.ts';
import { en } from './lexicon/en.ts';
import { hasPhrase, lexicon, normalize } from './lexicon/index.ts';

const ACK_COOLDOWN_MS = 8000;
const SIMILARITY_THRESHOLD = 0.8;
const EXTRA_SLOWER = ['speak up', 'louder'];
const ALL_SLOWER = [...new Set([...LANGS.flatMap((l) => lexicon(l).slower), ...en.slower, ...EXTRA_SLOWER])];
const UPSET_INTENTS = new Set(['abusive', 'not_interested', 'upset']);
const ENDING_INTENTS = new Set(['goodbye', 'do_not_call', 'wrong_person']);

function wordDice(a: string, b: string): number {
  const wa = a.split(' ').filter(Boolean);
  const wb = b.split(' ').filter(Boolean);
  if (wa.length === 0 || wb.length === 0) return 0;
  if (a === b) return 1;
  const counts = new Map<string, number>();
  for (const w of wa) counts.set(w, (counts.get(w) ?? 0) + 1);
  let overlap = 0;
  for (const w of wb) {
    const c = counts.get(w) ?? 0;
    if (c > 0) {
      overlap++;
      counts.set(w, c - 1);
    }
  }
  return (2 * overlap) / (wa.length + wb.length);
}

/**
 * Tracks conversational manners per call (05 §2.7 & §2.3):
 * - slow mode (pace x 0.88, silence x 1.25) from slower requests, 2 repeats, or 2 cut-offs
 * - micro-acknowledgement selection with cooldown & upset/1-word suppression
 * - >80% sentence repetition guard and last-3 sentence history
 */
export class Manners {
  slow = false;

  #now: () => number;
  #repeats = 0;
  #cutoffs = 0;
  #lastAckAt = -Infinity;
  #lastAckKey: 'ack' | 'ack_2' | 'ack_question' | null = null;
  #sentences: string[] = [];
  #normalized: string[] = [];

  constructor(opts?: { now?: () => number }) {
    this.#now = opts?.now ?? (() => Date.now());
  }

  heard(o: { text: string; lang: Lang; cutOff: boolean; askedRepeat: boolean }): void {
    if (o.cutOff) this.#cutoffs++;
    if (o.askedRepeat) this.#repeats++;
    if (o.text.trim()) {
      const phrases = [...lexicon(o.lang).slower, ...ALL_SLOWER];
      if (hasPhrase(o.text, phrases)) this.slow = true;
    }
    if (this.#repeats >= 2 || this.#cutoffs >= 2) this.slow = true;
  }

  ack(o: { intent: string | null; words: number; lastIntent: string | null }): 'ack' | 'ack_2' | 'ack_question' | null {
    if (o.words <= 1) return null;
    if (o.intent && (UPSET_INTENTS.has(o.intent) || ENDING_INTENTS.has(o.intent))) return null;
    if (o.lastIntent && UPSET_INTENTS.has(o.lastIntent)) return null;

    const now = this.#now();
    if (now - this.#lastAckAt < ACK_COOLDOWN_MS) return null;

    let key: 'ack' | 'ack_2' | 'ack_question';
    if (o.intent === 'question') {
      if (this.#lastAckKey === 'ack_question') return null;
      key = 'ack_question';
    } else {
      key = this.#lastAckKey === 'ack' ? 'ack_2' : 'ack';
    }

    this.#lastAckAt = now;
    this.#lastAckKey = key;
    return key;
  }

  wouldBeTooSimilar(sentence: string): boolean {
    const norm = normalize(sentence);
    if (!norm) return false;
    const words = norm.split(' ').filter(Boolean);
    for (const prev of this.#normalized) {
      if (norm === prev) return true;
      if (words.length >= 3 && wordDice(norm, prev) > SIMILARITY_THRESHOLD) return true;
    }
    return false;
  }

  recordSentence(sentence: string): void {
    const trimmed = sentence.trim();
    const norm = normalize(trimmed);
    if (!trimmed || !norm) return;
    this.#sentences.push(trimmed);
    this.#normalized.push(norm);
  }

  tooSimilar(sentence: string): boolean {
    if (this.wouldBeTooSimilar(sentence)) return true;
    this.recordSentence(sentence);
    return false;
  }

  recentSentences(limit = 3): string[] {
    return this.#sentences.slice(-limit);
  }
}
