import type { AgentSpec, FlowNode } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';
import { EnergyVad } from './energy-vad.ts';
import { hasPhrase, lexicon, normalize } from './lexicon/index.ts';
import { en } from './lexicon/en.ts';
import type { SttEvent } from './stt/types.ts';

const ZEROS = [0x660, 0x966, 0x9e6, 0xa66, 0xae6, 0xbe6, 0xc66, 0xce6, 0xd66, 0xff10];
const toAsciiDigits = (s: string) =>
  s.replace(/\p{Nd}/gu, (c) => {
    const cp = c.codePointAt(0)!;
    const z = ZEROS.find((x) => cp >= x && cp < x + 10);
    return z === undefined ? c : String(cp - z);
  });

const DOUBLE_WORDS = new Set(['double', 'డబుల్', 'डबल', 'டபுள்']);
const TRIPLE_WORDS = new Set(['triple', 'ట్రిపుల్', 'ट्रिपल', 'ட்ரிபிள்']);
// Fillers listed in 05 §4.2 table that are not yet in te/hi trailing lexicon lists.
const EXTRA_TRAILING = ['అంటే', 'ante', 'मतलब', 'matlab'];

const KIND_WEIGHT: Record<FlowNode['answer_kind'], number> = {
  yes_no: 0.7,
  choice: 0.8,
  free: 1.0,
  number: 1.1,
  datetime: 1.2,
  phone: 1.6,
};

function digitMapFor(lang: Lang): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(en.digits)) map[normalize(k)] = v;
  for (const [k, v] of Object.entries(lexicon(lang).digits)) map[normalize(k)] = v;
  return map;
}

/** Converts mixed spoken digit words, multipliers ("double nine", "triple zero"), and digits into one digit string. */
export function joinDigits(text: string, lang: Lang): string {
  const map = digitMapFor(lang);
  const tokens = normalize(toAsciiDigits(text)).split(' ').filter(Boolean);
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const mult = DOUBLE_WORDS.has(tok) ? 2 : TRIPLE_WORDS.has(tok) ? 3 : 0;
    if (mult > 0 && i + 1 < tokens.length) {
      const next = tokens[i + 1]!;
      const mapped = map[next] ?? (/^\d+$/.test(next) ? next : null);
      if (mapped) {
        out += mapped[0]!.repeat(mult) + mapped.slice(1);
        i++;
        continue;
      }
    }
    if (map[tok] !== undefined) out += map[tok];
    else if (/^\d+$/.test(tok)) out += tok;
  }
  return out;
}

function formatPhoneCommit(text: string, lang: Lang): string {
  const digits = joinDigits(text, lang);
  if (digits.length < 10) return text;
  const map = digitMapFor(lang);
  const tokens = normalize(toAsciiDigits(text)).split(' ').filter(Boolean);
  const isDigitTok = (t: string) => map[t] !== undefined || /^\d+$/.test(t) || DOUBLE_WORDS.has(t) || TRIPLE_WORDS.has(t);
  const first = tokens.findIndex(isDigitTok);
  let last = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (isDigitTok(tokens[i]!)) {
      last = i;
      break;
    }
  }
  if (first === -1) return text;
  const prefix = tokens.slice(0, first);
  const suffix = tokens.slice(last + 1);
  return [...prefix, digits, ...suffix].join(' ');
}

/** Rule-based utterance completeness score (0..1) from 05 §4.2. */
export function completeness(text: string, lang: Lang, kind: FlowNode['answer_kind']): number {
  const trimmed = text.trim();
  if (kind === 'phone' && joinDigits(trimmed, lang).length < 10) return 0;

  // Strip trailing ellipsis/commas so "I want dance and…" matches trailing conjunction "and".
  const withoutEllipsis = trimmed.replace(/(?:\.{2,}|[…,\s])+$/u, '').trim();
  const trailingWords = [...lexicon(lang).trailing, ...en.trailing, ...EXTRA_TRAILING].map((w) => `${w}$`);
  if (withoutEllipsis && hasPhrase(withoutEllipsis, trailingWords)) return 0.1;

  const hasEndPunct = /(?:\?|!|।)$/.test(trimmed) || (trimmed.endsWith('.') && !trimmed.endsWith('..'));
  if (kind === 'number' && !hasEndPunct) {
    const tokens = normalize(toAsciiDigits(trimmed)).split(' ').filter(Boolean);
    const last = tokens.at(-1);
    if (last && (/^\d+$/.test(last) || digitMapFor(lang)[last] !== undefined)) return 0.4;
  }

  if (kind === 'yes_no') {
    const cleanYesNo = normalize(trimmed.replace(/[.?!।…]+$/u, ''));
    const lex = lexicon(lang);
    const yn = [...lex.yes, ...lex.no, ...en.yes, ...en.no].map(normalize);
    if (cleanYesNo && yn.includes(cleanYesNo)) return 1.0;
  }

  if (hasEndPunct || hasPhrase(trimmed, lexicon(lang).finiteEndings.map((e) => `${e}$`))) return 0.9;
  return 0.6;
}

/** Silence threshold in ms from completeness, answer_kind, per-call hesitation factor, and agent turn_taking config. */
export function silenceNeeded(o: {
  completeness: number;
  kind: FlowNode['answer_kind'];
  hesitation: number;
  cfg: AgentSpec['turn_taking'];
}): number {
  const c = 1.6 - 1.1 * Math.max(0, Math.min(1, o.completeness));
  const a = KIND_WEIGHT[o.kind];
  const h = Math.min(1.6, Math.max(1.0, o.hesitation));
  const raw = o.cfg.base_silence_ms * a * c * h;
  return Math.round(Math.min(o.cfg.max_silence_ms, Math.max(o.cfg.min_silence_ms, raw)));
}

export class TurnDetector {
  #cfg: AgentSpec['turn_taking'];
  #lang: Lang;
  #kind: FlowNode['answer_kind'];
  #emit: (e: { type: 'eager' | 'resumed' | 'commit'; text: string }) => void;

  #finals: string[] = [];
  #partial = '';
  #eagerEmitted = false;
  #hesitation = 1.0;

  #lastSpeaking = false;
  #lastSilenceMs = 0;
  #waitingCutoff = false;
  #sinceCommitMs = 0;
  #resumedSoon = false;
  #cutoffCounted = false;
  #slowApplied = false;
  #onCutoff?: () => void;

  constructor(o: {
    cfg: AgentSpec['turn_taking'];
    lang: Lang;
    kind: FlowNode['answer_kind'];
    emit(e: { type: 'eager' | 'resumed' | 'commit'; text: string }): void;
    onCutoff?: () => void;
  }) {
    this.#cfg = o.cfg;
    this.#lang = o.lang;
    this.#kind = o.kind;
    this.#emit = o.emit;
    this.#onCutoff = o.onCutoff;
  }

  setSlow(slow: boolean): void {
    if (slow && !this.#slowApplied) {
      this.#slowApplied = true;
      this.#hesitation = Math.min(1.6, this.#hesitation * 1.25);
    }
  }

  setNode(kind: FlowNode['answer_kind']): void {
    this.#kind = kind;
  }

  setLang(l: Lang): void {
    this.#lang = l;
  }

  onStt(e: SttEvent): void {
    if (e.type === 'speech_start') {
      this.#handleResumeSignal(false);
      return;
    }
    if (e.type === 'partial') {
      this.#partial = e.text;
      if (e.text.trim()) this.#handleResumeSignal(true);
      return;
    }
    if (e.type === 'final') {
      const t = e.text.trim();
      if (t) {
        this.#finals.push(t);
        this.#handleResumeSignal(true);
      }
      this.#partial = '';
      return;
    }
    if (e.type === 'eager_end') {
      const t = e.text.trim();
      if (t && this.#finals.at(-1) !== t) this.#partial = t;
      const full = this.#currentText();
      if (!full) return;
      if (this.#kind === 'phone' && completeness(full, this.#lang, this.#kind) === 0) return;
      if (!this.#eagerEmitted) {
        this.#eagerEmitted = true;
        this.#emit({ type: 'eager', text: this.#formatOut(full) });
      }
      return;
    }
    if (e.type === 'resumed') {
      this.#handleResumeSignal(true);
      return;
    }
    if (e.type === 'end_of_turn') {
      const t = e.text.trim();
      if (t) {
        const prev = this.#finals.join(' ');
        if (prev && t.startsWith(prev)) {
          this.#finals = [t];
          this.#partial = '';
        } else if (this.#finals.at(-1) !== t) {
          this.#partial = t;
        }
      }
      const full = this.#currentText();
      if (!full) return;
      if (completeness(full, this.#lang, this.#kind) === 0) {
        // Half-given phone number on Flux: retain segment and wait for the remaining digits.
        if (this.#partial) {
          this.#finals.push(this.#partial);
          this.#partial = '';
        }
        return;
      }
      this.#commit(full);
    }
  }

  onAudio(vad: EnergyVad): void {
    if (vad.speaking) {
      if (!this.#lastSpeaking) {
        this.#handleResumeSignal(false);
      }
      this.#lastSpeaking = true;
      this.#lastSilenceMs = 0;
      return;
    }

    const dt = vad.silenceMs >= this.#lastSilenceMs ? vad.silenceMs - this.#lastSilenceMs : vad.silenceMs;
    this.#lastSpeaking = false;
    this.#lastSilenceMs = vad.silenceMs;

    if (this.#waitingCutoff) {
      this.#sinceCommitMs += dt;
      if (this.#sinceCommitMs >= 700 && !this.#resumedSoon) {
        this.#waitingCutoff = false;
      }
    }

    const full = this.#currentText();
    if (!full) return;

    const comp = completeness(full, this.#lang, this.#kind);
    const needed = silenceNeeded({ completeness: comp, kind: this.#kind, hesitation: this.#hesitation, cfg: this.#cfg });
    if (vad.silenceMs >= needed) {
      this.#commit(full);
    }
  }

  #currentText(): string {
    return [...this.#finals, this.#partial].map((s) => s.trim()).filter(Boolean).join(' ');
  }

  #formatOut(text: string): string {
    return this.#kind === 'phone' ? formatPhoneCommit(text, this.#lang) : text;
  }

  #handleResumeSignal(hasSpeechText: boolean): void {
    if (this.#eagerEmitted) {
      const full = this.#currentText();
      this.#eagerEmitted = false;
      if (full) this.#emit({ type: 'resumed', text: this.#formatOut(full) });
    }
    if (!this.#waitingCutoff) return;
    if (this.#sinceCommitMs < 700) this.#resumedSoon = true;
    if (hasSpeechText && this.#resumedSoon && !this.#cutoffCounted) {
      this.#hesitation = Math.min(1.6, this.#hesitation * 1.25);
      this.#cutoffCounted = true;
      this.#waitingCutoff = false;
      this.#onCutoff?.();
    }
  }

  #commit(full: string): void {
    const out = this.#formatOut(full);
    this.#finals = [];
    this.#partial = '';
    this.#eagerEmitted = false;
    this.#waitingCutoff = true;
    this.#sinceCommitMs = 0;
    this.#resumedSoon = false;
    this.#cutoffCounted = false;
    this.#emit({ type: 'commit', text: out });
  }
}
