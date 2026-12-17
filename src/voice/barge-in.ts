import type { Lang } from '../contracts/common.ts';
import { en } from './lexicon/en.ts';
import { hasPhrase, lexicon, normalize } from './lexicon/index.ts';

function stripBackchannels(tokens: string[], phrases: string[]): string[] {
  const multi = phrases
    .map((p) => normalize(p).split(' ').filter(Boolean))
    .filter((parts) => parts.length > 0)
    .sort((a, b) => b.length - a.length);

  const out: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const match = multi.find((m) => i + m.length <= tokens.length && m.every((w, j) => tokens[i + j] === w));
    if (match) {
      i += match.length;
    } else {
      out.push(tokens[i]!);
      i++;
    }
  }
  return out;
}

/**
 * Decides whether a partial STT transcript while the agent is speaking should interrupt playback (05 §4.3).
 * Ignores speakerphone echoes (>= 0.8 token overlap) and pure backchannels ("hmm hmm", "సరే", "ठीक है").
 */
export function shouldInterrupt(o: { partial: string; speaking: string; lang: Lang; minWords: number }): boolean {
  const partialTokens = normalize(o.partial).split(' ').filter(Boolean);
  if (partialTokens.length === 0) return false;

  const speakingSet = new Set(normalize(o.speaking).split(' ').filter(Boolean));
  if (speakingSet.size > 0) {
    const overlap = new Set(partialTokens.filter((t) => speakingSet.has(t))).size;
    if (overlap / partialTokens.length >= 0.8) return false;
  }

  const lex = lexicon(o.lang);
  const backchannels = [...lex.backchannels, ...en.backchannels];
  const words = stripBackchannels(partialTokens, backchannels);
  if (words.length === 0) return false;

  const interrupters = [...lex.interrupters, ...en.interrupters];
  return words.length >= o.minWords || hasPhrase(o.partial, interrupters);
}
