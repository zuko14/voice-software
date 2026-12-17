import { LANGS_READY, type Lang } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { en } from './en.ts';
import { te } from './te.ts';
import { hi } from './hi.ts';
import { ta } from './ta.ts';
import { kn } from './kn.ts';
import { ml } from './ml.ts';
import { mr } from './mr.ts';
import { bn } from './bn.ts';
import { gu } from './gu.ts';
import { pa } from './pa.ts';

export type Lexicon = { backchannels: string[]; interrupters: string[]; trailing: string[]; finiteEndings: string[]; yes: string[]; no: string[]; hold: string[]; slower: string[]; digits: Record<string, string>;
  intents: Record<'do_not_call' | 'request_human' | 'ask_if_ai' | 'emergency' | 'wrong_person' | 'request_callback' | 'abusive', string[]> };
type Intent = keyof Lexicon['intents'];

// Safest to act on first: a person in danger, then the legal duty, then the rest.
const PRIORITY: Intent[] = ['emergency', 'do_not_call', 'wrong_person', 'request_human', 'ask_if_ai', 'request_callback', 'abusive'];

const KNOWN: Partial<Record<Lang, Lexicon>> = { 'en-IN': en, 'te-IN': te, 'hi-IN': hi, 'ta-IN': ta, 'kn-IN': kn, 'ml-IN': ml, 'mr-IN': mr, 'bn-IN': bn, 'gu-IN': gu, 'pa-IN': pa };
const latin = (w: string) => /^[\x00-\x7f]+$/.test(w);
const union = (a: string[], b: string[]) => [...new Set([...a, ...b.filter(latin)])];

// English plus the romanised words of every language we ship, so an unlisted language still hears "avunu" or "nahi".
const fallback: Lexicon = [te, hi, ta, kn, ml, mr, bn, gu, pa].reduce((acc, l) => ({
  backchannels: union(acc.backchannels, l.backchannels), interrupters: union(acc.interrupters, l.interrupters), trailing: union(acc.trailing, l.trailing),
  finiteEndings: union(acc.finiteEndings, l.finiteEndings), yes: union(acc.yes, l.yes), no: union(acc.no, l.no), hold: union(acc.hold, l.hold), slower: union(acc.slower, l.slower),
  digits: { ...acc.digits, ...Object.fromEntries(Object.entries(l.digits).filter(([w]) => latin(w))) },
  intents: Object.fromEntries(PRIORITY.map((k) => [k, union(acc.intents[k], l.intents[k])])) as Lexicon['intents'],
}), en);

const READY = new Set<string>(LANGS_READY);
export const MAX_BETA_CAMPAIGN_LEADS = 50;
export const isBetaLanguage = (lang: Lang): boolean => !READY.has(lang);

/** P1-14: a beta language (not in LANGS_READY) cannot be used in a campaign of more than 50 people until native speakers sign it off. */
export function assertBetaCampaignAllowed(languages: readonly Lang[], recipientCount: number): void {
  if (recipientCount <= MAX_BETA_CAMPAIGN_LEADS) return;
  const beta = languages.filter(isBetaLanguage);
  if (beta.length) throw new AppError('validation_failed', `Beta languages (${beta.join(', ')}) cannot be used on campaigns with more than ${MAX_BETA_CAMPAIGN_LEADS} people until signed off`);
}

export function lexicon(lang: Lang): Lexicon {
  return KNOWN[lang] ?? fallback;
}

// Lower case, no apostrophes, zero-width joiners removed, everything that is not a letter, mark or digit becomes one space.
export function normalize(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[​-‍⁠﻿'’‘`]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

// Whole words only. A trailing "$" in a phrase means "only at the end of what was said" ("stop calling$" is not "stop calling at night").
export function hasPhrase(text: string, phrases: string[]): boolean {
  const h = ` ${normalize(text)} `;
  return phrases.some((p) => {
    const anchored = p.endsWith('$');
    const q = ` ${normalize(anchored ? p.slice(0, -1) : p)} `;
    return anchored ? h.endsWith(q) : h.includes(q);
  });
}

// shortcut: "don't call me again at night" still counts as do_not_call; a time-of-day guard per language when it shows up in real calls.
export function detectIntent(text: string, lang: Lang): Intent | null {
  const lists = [lexicon(lang), en];
  return PRIORITY.find((k) => lists.some((l) => hasPhrase(text, l.intents[k]))) ?? null;
}
