import type { AgentSpec } from '../contracts/agent-spec.ts';
import { normalizePhone } from '../lib/phone.ts';
import { localParts } from '../lib/time.ts';
import { hasPhrase, lexicon, normalize } from './lexicon/index.ts';

type FieldDef = AgentSpec['fields'][number];
type Parsed = { value: string } | { why: string };
const ok = (value: string): Parsed => ({ value });
const no = (why: string): Parsed => ({ why });

// Same digit sets as lib/phone.ts (not exported there).
const ZEROS = [0x660, 0x966, 0x9e6, 0xa66, 0xae6, 0xbe6, 0xc66, 0xce6, 0xd66, 0xff10];
const ascii = (s: string) => s.replace(/\p{Nd}/gu, (c) => {
  const cp = c.codePointAt(0)!;
  const z = ZEROS.find((x) => cp >= x && cp < x + 10);
  return z === undefined ? c : String(cp - z);
});

// Every run of digits the customer said, as digits or as digit words of an enabled language. Each run is also read with its spaces closed
// ("98765 43210", "nine eight seven"), and with them kept, so "12" is not found inside "12 15" or "2" inside "12".
function digitRuns(said: string[], spec: AgentSpec): Set<string> {
  const words = Object.assign({}, ...spec.languages.map((l) => lexicon(l).digits)) as Record<string, string>;
  const runs = new Set<string>();
  for (const turn of said) {
    const spoken = normalize(ascii(turn)).split(' ').map((t) => words[t] ?? t).join(' ');
    for (const text of [spoken, spoken.replace(/(?<=\d) (?=\d)/g, '')]) for (const m of text.matchAll(/\d+/g)) runs.add(m[0]);
  }
  return runs;
}

// The customer's yes or no in the latest turn that has one; null when there is none or the turn says both.
function polarity(said: string[], spec: AgentSpec): boolean | null {
  const lex = spec.languages.map(lexicon);
  for (const turn of [...said].reverse()) {
    const y = lex.some((l) => hasPhrase(turn, l.yes));
    const n = lex.some((l) => hasPhrase(turn, l.no));
    if (y || n) return y && n ? null : y;
  }
  return null;
}

// Wall-clock parts of "YYYY-MM-DD[ T]HH:MM[:SS][Z|+HH:MM]"; null when it is not a real date and time.
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
function parseWhen(raw: string, now: Date, tz: string, dateOnly: boolean): Parsed {
  const bad = no(dateOnly ? 'not_a_date' : 'not_a_datetime');
  const m = ISO.exec(raw);
  if (!m) return bad;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0'].map(Number) as [number, number, number, number, number];
  const wall = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (wall.getUTCFullYear() !== y || wall.getUTCMonth() !== mo - 1 || wall.getUTCDate() !== d || wall.getUTCHours() !== h || wall.getUTCMinutes() !== mi) return bad;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  if (dateOnly) return m[4] === undefined ? ok(day) : bad;
  if (m[4] === undefined) return no('needs_exact_hour'); // "tomorrow evening" is not a time we can book
  let local = `${day}T${m[4]}:${m[5]}`;
  if (m[6]) {
    const off = m[6] === 'Z' ? 0 : (m[6][0] === '-' ? -1 : 1) * (Number(m[6].slice(1, 3)) * 60 + Number(m[6].slice(-2)));
    const p = localParts(new Date(wall.getTime() - off * 60000), tz);
    local = `${p.date}T${p.time}`;
  }
  const n = localParts(now, tz); // compared by the minute, so "now" itself is not the future
  return local > `${n.date}T${n.time}` ? ok(local) : no('not_in_future');
}

// shortcut: numbers are whole numbers (no decimals, no "twelve" spelled out); add number words per language when a field needs them.
function parse(def: FieldDef, raw: string, said: string[], spec: AgentSpec, now: Date, tz: string, mustBeHeard: boolean): Parsed {
  const v = raw.trim();
  const heard = (text: string) => said.some((t) => hasPhrase(t, [text]));
  switch (def.type) {
    case 'enum': {
      const opt = def.options?.find((o) => o.toLowerCase() === v.toLowerCase());
      return !opt ? no('not_an_option') : mustBeHeard && !heard(opt) ? no('not_said') : ok(opt);
    }
    case 'number': {
      const n = ascii(v).replace(/,/g, '');
      if (!/^\d+$/.test(n)) return no('not_a_number');
      return digitRuns(said, spec).has(n) ? ok(n) : no('not_said');
    }
    case 'phone': {
      const e164 = normalizePhone(v);
      if (!e164) return no('not_a_phone');
      return [...digitRuns(said, spec)].some((r) => r.endsWith(e164.slice(3))) ? ok(e164) : no('not_said');
    }
    case 'datetime': return parseWhen(v, now, tz, false);
    case 'date': return parseWhen(v, now, tz, true);
    case 'boolean': {
      const want = /^(true|yes)$/i.test(v) ? true : /^(false|no)$/i.test(v) ? false : null;
      if (want === null) return no('not_a_boolean');
      const said_ = polarity(said, spec);
      return said_ === null ? no('unclear') : said_ === want ? ok(String(want)) : no('contradicts_customer');
    }
    case 'text':
      if (!v) return no('empty');
      if (v.length > 200) return no('too_long');
      return mustBeHeard && !heard(v) ? no('not_said') : ok(v);
  }
}

const HEARD = new Set(['not_said', 'unclear', 'contradicts_customer']);

// `said` is the customer's last two turns, oldest first. `known` holds what is already accepted: such a value is only replaced when the new one
// is heard in the LAST turn. shortcut: a changed date or time and a changed enum in another script cannot be matched against the words; the first
// is accepted if valid, the second is asked again. Fix both when a real call shows it.
export function acceptFields(spec: AgentSpec, proposed: Record<string, string | null>, said: string[], now: Date, tz: string, known: Record<string, string> = {}):
  { fields: Record<string, string>; rejected: Array<{ key: string; why: string }> } {
  const fields: Record<string, string> = {};
  const rejected: Array<{ key: string; why: string }> = [];
  const last = said.slice(-1);
  for (const [key, raw] of Object.entries(proposed)) {
    if (raw === null) continue;
    const def = spec.fields.find((f) => f.key === key);
    if (!def) { rejected.push({ key, why: 'unknown_field' }); continue; }
    if (known[key] === raw) { fields[key] = raw; continue; }
    const r = parse(def, raw, said, spec, now, tz, false);
    const protectedField = Object.hasOwn(known, key) && def.type !== 'datetime' && def.type !== 'date';
    if (!('why' in r) && r.value === known[key]) { fields[key] = r.value; continue; }
    if (!protectedField) { if ('why' in r) rejected.push({ key, why: r.why }); else fields[key] = r.value; continue; }
    const c = parse(def, raw, last, spec, now, tz, true); // a change must be heard in the last turn
    if ('why' in c) rejected.push({ key, why: HEARD.has(c.why) ? 'already_confirmed' : c.why });
    else fields[key] = c.value;
  }
  return { fields, rejected };
}
