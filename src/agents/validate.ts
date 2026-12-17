import { SYSTEM_LINES, SYSTEM_OUTCOMES, type AgentSpec, type SpecProblem } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';

// A field placeholder in a line is `{field_key}`; it is replaced by the value at call time, so its digits are not wording.
export const PLACEHOLDER =/\{[a-z][a-z0-9_]*\}/g;

// Cross-field rules of docs/06 §1.2. Empty array = publishable. `path` names the exact spot, e.g. missions[1].flow[2].when[0].field.
// shortcut: "can reach a win" means a win outcome is listed on the mission; it does not trace whether its `needs` are collected. Add that when it bites.
export function validateSpec(spec: AgentSpec, limits: { languages: Lang[]; max_call_seconds: number }): SpecProblem[] {
  const out: SpecProblem[] = [];
  const bad = (path: string, message: string) => void out.push({ path, message });
  const fields = new Set(spec.fields.map((f) => f.key));
  const outcomes = new Map(spec.outcomes.map((o) => [o.key, o]));
  const lacking = (key: string) => spec.languages.filter((l) => !spec.lines[key]?.text[l]);

  for (const key of SYSTEM_LINES) {
    if (!spec.lines[key]) bad(`lines.${key}`, 'system line is missing');
    else for (const l of lacking(key)) bad(`lines.${key}.text.${l}`, `no text for ${l}`);
  }

  const missionIds = new Set<string>();
  const nodeIds = new Set<string>();
  spec.missions.forEach((m, i) => {
    const at = `missions[${i}]`;
    if (missionIds.has(m.id)) bad(`${at}.id`, `mission id "${m.id}" is already used`);
    missionIds.add(m.id);

    const line = spec.lines[m.opening];
    if (!line) bad(`${at}.opening`, `opening line "${m.opening}" does not exist`);
    else {
      for (const l of lacking(m.opening)) bad(`${at}.opening`, `opening line "${m.opening}" has no text for ${l}`);
      if (line.who !== 'engine') bad(`${at}.opening`, `opening line "${m.opening}" must be played by the engine (who: "engine")`);
    }

    m.outcomes.forEach((k, j) => { if (!outcomes.has(k)) bad(`${at}.outcomes[${j}]`, `outcome "${k}" does not exist`); });
    if (!m.outcomes.some((k) => outcomes.get(k)?.win)) bad(`${at}.outcomes`, 'no outcome of this mission is a win');

    const earlier = new Set<string>();
    m.flow.forEach((n, j) => {
      const nat = `${at}.flow[${j}]`;
      if (nodeIds.has(n.id)) bad(`${nat}.id`, `node id "${n.id}" is already used`);
      nodeIds.add(n.id);
      n.collects.forEach((k, x) => { if (!fields.has(k)) bad(`${nat}.collects[${x}]`, `field "${k}" does not exist`); });
      n.say.forEach((k, x) => { if (!spec.lines[k]) bad(`${nat}.say[${x}]`, `line "${k}" does not exist`); });
      n.when.forEach((c, x) => {
        if (c.op === 'direction') return;
        if (!fields.has(c.field)) bad(`${nat}.when[${x}].field`, `field "${c.field}" does not exist`);
        else if (!earlier.has(c.field)) bad(`${nat}.when[${x}].field`, `field "${c.field}" is not collected by an earlier node of this mission`);
      });
      n.tools.forEach((t, x) => {
        if ((t === 'find_slots' || t === 'book_slot') && spec.calendars.length === 0) bad(`${nat}.tools[${x}]`, `${t} needs at least one calendar`);
        if (t === 'run_action' && spec.actions.length === 0) bad(`${nat}.tools[${x}]`, 'run_action needs an entry in actions');
      });
      n.collects.forEach((k) => earlier.add(k)); // after the checks: a node cannot depend on its own answer
    });
  });

  const defaults = spec.missions.flatMap((m, i) => (m.default_inbound ? [i] : []));
  if (defaults.length === 0 && spec.missions.some((m) => m.direction !== 'outbound')) bad('missions', 'the agent answers calls, so exactly one mission must be default_inbound');
  for (const i of defaults.slice(1)) bad(`missions[${i}].default_inbound`, 'only one mission can be default_inbound');
  for (const i of defaults) if (spec.missions[i]!.direction === 'outbound') bad(`missions[${i}].default_inbound`, 'default_inbound cannot be an outbound-only mission');

  spec.outcomes.forEach((o, i) => { if ((SYSTEM_OUTCOMES as readonly string[]).includes(o.key)) bad(`outcomes[${i}].key`, `"${o.key}" is a system outcome`); });
  spec.objections.forEach((o, i) => { if (o.line && !spec.lines[o.line]) bad(`objections[${i}].line`, `line "${o.line}" does not exist`); });

  const calendarKeys = new Set<string>();
  spec.calendars.forEach((c, i) => {
    if (calendarKeys.has(c.key)) bad(`calendars[${i}].key`, `calendar key "${c.key}" is already used`);
    calendarKeys.add(c.key);
  });

  if (spec.transfer.enabled && !spec.transfer.to && spec.transfer.when.length === 0) bad('transfer', 'transfer is enabled but has neither a number nor a rule for when to hand over');

  spec.languages.forEach((l, i) => {
    if (!limits.languages.includes(l)) bad(`languages[${i}]`, `${l} is not in the languages this plan allows`);
    if (!spec.voices[l]) bad(`voices.${l}`, `no voice for ${l}`);
  });
  if (spec.policies.max_call_sec > limits.max_call_seconds) bad('policies.max_call_sec', `more than the ${limits.max_call_seconds} seconds this plan allows`);

  const t = spec.turn_taking;
  if (t.min_silence_ms > t.base_silence_ms) bad('turn_taking.min_silence_ms', 'min_silence_ms must not be above base_silence_ms');
  if (t.base_silence_ms > t.max_silence_ms) bad('turn_taking.base_silence_ms', 'base_silence_ms must not be above max_silence_ms');

  // Prices and numbers belong in knowledge, where they are approved and versioned; a line may only carry them through a placeholder.
  // The business name is the owner's own wording ("7 Hills Clinic"), so it is not scanned either.
  const name = spec.business.name;
  const unscanned = (text: string) => (name ? text.replaceAll(name, '') : text).replace(PLACEHOLDER, '');
  for (const [key, line] of Object.entries(spec.lines))
    for (const [l, text] of Object.entries(line.text)) if (/\p{Nd}/u.test(unscanned(text))) bad(`lines.${key}.text.${l}`, 'contains a digit outside a {field} placeholder; prices belong in knowledge');

  // The voice reads Telugu script; Latin letters alone would be spoken with the wrong sounds. English loanwords inside Telugu text are fine.
  const telugu = (path: string, text: string | undefined) => {
    const t = (text ?? '').replace(PLACEHOLDER, '');
    if (/\p{L}/u.test(t) && !/\p{Script=Telugu}/u.test(t)) bad(path, 'Telugu text must be written in Telugu script');
  };
  for (const [key, line] of Object.entries(spec.lines)) telugu(`lines.${key}.text.te-IN`, line.text['te-IN']);
  telugu('business.emergency_note.te-IN', spec.business.emergency_note?.['te-IN']);
  for (const [word, text] of Object.entries(spec.pronunciations)) telugu(`pronunciations.${word}.te-IN`, text['te-IN']);

  return out;
}
