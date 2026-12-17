import type { LocalText } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';
import type { ToolCall, TurnPart } from '../contracts/turn.ts';
import type { Brain, Fact } from '../knowledge/brain.ts';
import { guardPart, redactCards } from '../knowledge/guard.ts';
import { unlock } from '../knowledge/unlock.ts';
import type { CostTag, Deps, Msg } from '../lib/deps.ts';
import { acceptFields } from './fields.ts';
import { missionOf, resolveNode } from './flow.ts';
import { callContext, systemPrompt, turnMessage } from './prompt.ts';
import { turnSchemaFor } from './turn-schema.ts';

// Everything that changes in a conversation lives here, so two conversations of one agent share only the read-only brain.
export type TextState = {
  brain: Brain;
  mission: string;
  fields: Record<string, string>;
  asks: Record<string, number>;
  visited: string[];
  unlocked: string[];
  history: Msg[];
  language: Lang;
  lead?: { name: string; attributes: Record<string, string> } | null;
  previous?: string | null;
  context?: string;
  tz?: string;
  direction?: 'inbound' | 'outbound';
  toolResults?: string[];
};

// shortcut: the tenant's own time zone is not stored yet; India until the studio (P1-11) or the call engine (P2-07) passes it.
const TZ = 'Asia/Kolkata';
const key = (p: TurnPart) => ('line' in p ? p.line : 'fact' in p ? p.fact : p.text);
const textOf = (m: Msg) => (typeof m.content === 'string' ? m.content : '');
const inLanguage = (t: LocalText, lang: Lang) => t[lang] ?? t['en-IN'] ?? Object.values(t)[0] ?? '';

/**
 * One customer turn as text: the same rules as a call (unlock before the model, guard before every sentence, fields checked against the words, one mission at a time)
 * without a phone. `state` is not changed; the next one is returned.
 * shortcut: the tool the model asks for is returned and not run, and at most two switches a call are not counted; the call engine (P2-07) does both.
 * A mission with direction "both" is treated as outbound, so it cannot switch to a promotional job; P2-07 knows the real direction.
 */
export async function textTurn(deps: Deps, s: TextState, utterance: string, cost: CostTag): Promise<{ state: TextState; say: string; node_id: string; outcome: string | null; end_call: boolean; tool: ToolCall | null; facts: Fact[]; hits: string[] }> {
  const { brain } = s;
  const mission = missionOf(brain.spec, s.mission);
  const direction = s.direction ?? (mission.direction === 'inbound' ? 'inbound' : 'outbound');
  const tz = s.tz ?? TZ;
  const heard = redactCards(utterance); // the provider never sees a card number, and the transcript never stores one
  const now = deps.now();

  const fresh = unlock(brain, heard, new Set(s.unlocked));
  const unlocked = [...s.unlocked, ...fresh.map((f) => f.id)];
  const node = resolveNode(mission, { fields: s.fields, asks: s.asks, visited: new Set(s.visited), direction });
  const hits = brain.tier === 'B' ? brain.search(heard).map((h) => h.fact) : [];

  const { value: turn } = await deps.llm.json({
    models: deps.env.LLM_TURN_MODELS, maxTokens: 1024, cost, schema: turnSchemaFor(brain, mission, node).zod,
    messages: [
      { role: 'system', content: systemPrompt(brain, mission), cache: true },
      { role: 'user', content: callContext({ lead: s.lead ?? null, brief: '', previous: s.previous ?? null, context: s.context, now, tz, direction }) },
      ...s.history,
      { role: 'user', content: turnMessage({ known: s.fields, node, unlocked: brain.facts.filter((f) => unlocked.includes(f.id)), hits, whisper: null, interruptedAfter: null, said: heard, brain }) },
    ],
  });

  const heardBefore = s.history.filter((m) => m.role === 'user').map(textOf);
  const accepted = acceptFields(brain.spec, turn.fields, [...heardBefore, heard].slice(-2), now, tz, s.fields).fields;
  const fields = { ...s.fields, ...accepted };

  const guardHits: string[] = [];
  let parts: TurnPart[] = [];
  const saidKeys: string[] = [];
  const usedFacts: Fact[] = [];
  for (const part of turn.parts) {
    const r = guardPart(part, { brain, unlocked: new Set(unlocked), fields, toolResults: s.toolResults ?? [], now, tz, saidThisTurn: saidKeys, lang: turn.language });
    guardHits.push(...r.hits);
    if (r.action === 'drop' || !r.part || saidKeys.includes(key(r.part))) continue;
    parts.push(r.part);
    saidKeys.push(key(part), key(r.part)); // the wording that was asked for and the wording that was said, so neither is said twice
    if ('fact' in part) usedFacts.push(brain.facts[Number(part.fact.slice(1)) - 1]!);
  }

  let tool: ToolCall | null = turn.tool;
  let mission2 = s.mission;
  if (tool?.name === 'switch_mission') {
    const to = brain.spec.missions.find((m) => m.id === tool!.args.mission);
    // 05 §3.1: the consent and the number series were checked for the first purpose, so a service call never becomes a sales call
    if (!to || (direction === 'outbound' && mission.purpose !== 'promotional' && to.purpose === 'promotional')) {
      guardHits.push('mission_switch_refused');
      tool = null;
      parts = [{ line: 'team_callback' }];
    } else mission2 = to.id;
  }
  if (!parts.length) parts = [{ line: 'ask_repeat' }];

  const spec = brain.spec;
  const said = parts.map((p) => {
    if ('text' in p) return p.text;
    if ('fact' in p) { const f = brain.facts[Number(p.fact.slice(1)) - 1]!; return f.spoken[turn.language] ?? f.content; }
    return inLanguage(spec.lines[p.line]?.text ?? {}, turn.language).replace(/\{(\w+)\}/g, (m, k: string) => fields[k] ?? m);
  }).join(' ');

  const asks = { ...s.asks };
  if (node) for (const f of node.collects) if (!Object.hasOwn(fields, f)) asks[f] = (asks[f] ?? 0) + 1;
  return {
    say: said, node_id: node?.id ?? 'done', outcome: turn.outcome, end_call: turn.end_call, tool, hits: guardHits,
    facts: [...new Set([...usedFacts, ...fresh])],
    state: {
      brain, mission: mission2, fields, asks, unlocked, language: turn.language,
      visited: node && !s.visited.includes(node.id) ? [...s.visited, node.id] : s.visited,
      history: [...s.history, { role: 'user', content: heard }, { role: 'assistant', content: said }],
      ...(s.lead !== undefined ? { lead: s.lead } : {}),
      ...(s.previous !== undefined ? { previous: s.previous } : {}),
      ...(s.context !== undefined ? { context: s.context } : {}),
      ...(s.tz !== undefined ? { tz: s.tz } : {}),
      ...(s.direction !== undefined ? { direction: s.direction } : {}),
      ...(s.toolResults !== undefined ? { toolResults: s.toolResults } : {}),
    },
  };
}
