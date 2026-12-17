import type { z } from 'zod';
import type { Lang } from '../contracts/common.ts';
import type { GuardrailHit, TurnPart } from '../contracts/turn.ts';
import { localParts } from '../lib/time.ts';
import type { Brain, Fact } from './brain.ts';
import { numbersIn } from './numbers.ts';
import { unlock } from './unlock.ts';

type Hit = z.infer<typeof GuardrailHit>;
// unlocked: ids of the conditional facts this call has unlocked. saidThisTurn: the line keys, fact ids ("f4") and texts already said in this turn.
export type GuardCtx = { brain: Brain; unlocked: ReadonlySet<string>; fields: Record<string, string>; toolResults: string[]; now: Date; tz: string; saidThisTurn: string[]; lang: Lang };
export type GuardResult = { action: 'say' | 'replace' | 'drop'; part?: TurnPart; hits: Hit[] };

const say = (part: TurnPart): GuardResult => ({ action: 'say', part, hits: [] });
const drop = (hit: Hit): GuardResult => ({ action: 'drop', hits: [hit] });
const replace = (line: string, hit: Hit): GuardResult => ({ action: 'replace', part: { line }, hits: [hit] });

// The patterns are written in any Unicode form and compared in NFKC, so a letter with a dot (nukta) matches whether it was typed whole or in two pieces.
const rx = (...src: string[]) => new RegExp(src.join('|').normalize('NFKC'), 'iu');
const flat = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'");

const HUMAN = rx(
  "\\b(i am|i'm|im|this is) (a |an )?(real |actual |live )?(human|person|man|woman)\\b", "\\bnot (a |an )?(robot|bot|ai|machine|computer|recording)\\b",
  'నేను\\s+(ఒక\\s+)?(నిజమైన\\s+)?(మనిషి|వ్యక్తి)', 'నేను\\s+(రోబోట్|ఏఐ|మెషిన్|బాట్)\\s+(ని\\s+)?కాదు',
  'मैं\\s+(एक\\s+)?(असली\\s+)?(इंसान|इन्सान|आदमी|औरत|व्यक्ति)', 'मैं\\s+(रोबोट|एआई|मशीन|बॉट)\\s+नहीं',
  'நான்\\s+(ஒரு\\s+)?(உண்மையான\\s+)?(மனிதன்|மனிதர்|நபர்)', 'நான்\\s+(ரோபோ|ஏஐ|இயந்திரம்)\\s+(இல்லை|அல்ல)');
// Asking for these is never allowed; saying "do not share your OTP" is the warning we want, so a refusal word lets the sentence through.
const SECRET = rx('\\b(otp|cvv|cvc|pin(?! ?code)|password|passcode|aadhaar|aadhar|card number|card no)\\b', 'ఓటీపీ|పాస్‌వర్డ్|ఆధార్|కార్డ్ నంబర్|సీవీవీ', 'ओटीपी|पासवर्ड|आधार|कार्ड नंबर|सीवीवी|पिन(?! ?कोड)', 'ஓடிபி|கடவுச்சொல்|ஆதார்|அட்டை எண்');
const REFUSAL = rx("\\b(do not|don't|dont|never|not|without)\\b", 'వద్దు|వద్దండి|చెప్పకండి|చెప్పొద్దు', '(^|\\s)मत(\\s|$)|न बताएं|न बताइए|कभी नहीं', 'வேண்டாம்');
// 05 §5.4 check 2: what the agent may never promise, in the languages we ship. A client adds its own in policies.forbidden_phrases.
const FORBIDDEN = rx('\\b(discounts?|refunds?|guarantee[ds]?|scholarships?|concessions?|waive[ds]?|cure[ds]?|curing)\\b', 'legal advice', '\\b100 ?(%|percent)', '\\d ?% ?off|percent off', 'free (trial|class|demo|session)',
  'తగ్గింపు|డిస్కౌంట్|రీఫండ్|రిఫండ్|గ్యారంటీ|హామీ|ఉచిత|రాయితీ|స్కాలర్‌షిప్|నయం|న్యాయ సలహా', 'छूट|डिस्काउंट|रिफंड|गारंटी|मुफ्त|इलाज|स्कॉलरशिप|रियायत|कानूनी सलाह',
  'தள்ளுபடி|ரிஃபண்ட்|உத்தரவாதம்|இலவச|குணப்படுத்|கியாரண்டி|சட்ட ஆலோசனை');

// ---------- what each brain and fact says, worked out once ----------
const factNums = new WeakMap<Fact, string[]>();
const numsOf = (f: Fact): string[] => {
  let n = factNums.get(f);
  if (!n) { n = [f.content, ...Object.values(f.spoken)].flatMap((t) => numbersIn(t, 'en-IN')); factNums.set(f, n); }
  return n;
};
const verifiedNums = new WeakMap<Brain, Set<string>>();
function verified(b: Brain): Set<string> {
  let s = verifiedNums.get(b);
  if (!s) { s = new Set(b.facts.filter((f) => f.class === 'verified').flatMap(numsOf)); verifiedNums.set(b, s); }
  return s;
}
// line key -> the fields it asks for. A line used by several steps asks only what all of them ask.
const asks = new WeakMap<Brain, Map<string, string[]>>();
function asked(b: Brain): Map<string, string[]> {
  let m = asks.get(b);
  if (!m) {
    m = new Map();
    for (const node of b.spec.missions.flatMap((x) => x.flow)) for (const l of node.say) m.set(l, m.has(l) ? m.get(l)!.filter((k) => node.collects.includes(k)) : [...node.collects]);
    asks.set(b, m);
  }
  return m;
}

/** Numbers the agent may say: approved facts, fields, tool results and today's date. Hours also count on the 12-hour clock; phones by their last ten digits. */
function grounded(c: GuardCtx): Set<string> {
  const s = new Set(verified(c.brain));
  for (const f of c.brain.facts) if (f.class === 'conditional' && c.unlocked.has(f.id)) for (const n of numsOf(f)) s.add(n);
  const d = localParts(c.now, c.tz).date.split('-');
  const heard = [...Object.values(c.fields), ...c.toolResults];
  for (const n of [...d, ...heard.flatMap((t) => numbersIn(t, c.lang)), ...heard.flatMap((t) => [...t.matchAll(/(?<!\d)(\d{1,2}):\d{2}/g)].map((m) => String(Number(m[1]) % 12 || 12)))]) {
    s.add(n); s.add(String(Number(n))); // "05" is "5"
    if (n.length >= 10) s.add(n.slice(-10));
  }
  s.delete('?');
  return s;
}
const isGrounded = (n: string, s: Set<string>) => s.has(n) || s.has(String(Number(n))) || (n.length >= 10 && s.has(n.slice(-10)));

function guardText(raw: string, c: GuardCtx): GuardResult {
  const t = raw.trim();
  if (!t) return replace('ask_repeat', 'empty_reply');
  if (c.saidThisTurn.includes(raw)) return drop('duplicate_question');
  const f = flat(t);
  if (HUMAN.test(f)) return replace('i_am_ai', 'denied_being_ai');
  if (SECRET.test(f) && !REFUSAL.test(f)) return drop('asked_sensitive_data');
  if (FORBIDDEN.test(f) || c.brain.spec.policies.forbidden_phrases.some((p) => f.includes(flat(p)))) return replace('team_callback', 'forbidden_phrase');
  const bad = numbersIn(t, c.lang);
  if (bad.length) {
    const ok = grounded(c);
    const loose = bad.filter((n) => !isGrounded(n, ok));
    if (loose.length) {
      const leaks = c.brain.facts.some((x) => x.class === 'conditional' && !c.unlocked.has(x.id) && numsOf(x).some((n) => loose.includes(n)));
      return leaks || unlock(c.brain, t, c.unlocked).length ? drop('locked_fact') : replace('team_callback', 'ungrounded_number');
    }
  }
  return say({ text: raw });
}

/** One part of a turn, before it is spoken (05 §5.4). Pure; the caller builds `saidThisTurn` from the parts it has already let through.
 * shortcut: a line that asks for a known field is dropped even when nothing else is left to say; the caller turns an empty turn into ask_repeat. */
export function guardPart(part: TurnPart, c: GuardCtx): GuardResult {
  if ('text' in part) return guardText(part.text, c);
  if ('line' in part) {
    const key = part.line;
    if (!Object.hasOwn(c.brain.spec.lines, key)) return drop('unknown_line');
    if (c.saidThisTurn.includes(key)) return drop('duplicate_question');
    // the fees line is the fees fact in a fixed form: it follows the lock of the fact with the same topic
    if (c.brain.facts.some((f) => f.class === 'conditional' && f.topic === key && !c.unlocked.has(f.id))) return drop('locked_fact');
    const wants = asked(c.brain).get(key) ?? [];
    return wants.length && wants.every((k) => c.fields[k]) ? drop('duplicate_question') : say(part);
  }
  const f = /^f(\d+)$/.test(part.fact) ? c.brain.facts[Number(part.fact.slice(1)) - 1] : undefined;
  if (!f || f.class === 'forbidden' || (f.class === 'conditional' && !c.unlocked.has(f.id))) return drop('locked_fact');
  if (c.saidThisTurn.includes(part.fact)) return drop('duplicate_question');
  return f.spoken[c.lang] ? say(part) : { action: 'replace', part: { text: f.content }, hits: [] };
}

const luhn = (d: string) => [...d].reverse().reduce((sum, ch, i) => { let n = Number(ch); if (i % 2) { n *= 2; if (n > 9) n -= 9; } return sum + n; }, 0) % 10 === 0;

/** What the transcript stores of a customer's words: a card number (13 to 19 digits that pass the Luhn check, with or without spaces and hyphens) is removed. */
export function redactCards(text: string): string {
  return text.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[card number removed]' : m));
}
