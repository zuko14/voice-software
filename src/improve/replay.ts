import { z } from 'zod';
import type { AgentSpec, LocalText } from '../contracts/agent-spec.ts';
import type { GoldenSave, TurnRow } from '../contracts/api.ts';
import { LANGS, type Lang } from '../contracts/common.ts';
import { RegressionResult, type GoldenScript } from '../contracts/improve.ts';
import type { CallMetrics, ToolCall } from '../contracts/turn.ts';
import type { Db } from '../db/client.ts';
import type { Brain } from '../knowledge/brain.ts';
import { AppError } from '../lib/errors.ts';
import type { Deps, Msg } from '../lib/deps.ts';
import { missionOf } from '../voice/flow.ts';
import { normalize } from '../voice/lexicon/index.ts';
import { textTurn, type TextState } from '../voice/text-engine.ts';
import { checkCall } from './checks.ts';
import { personaCustomer, scriptedCustomer, type CustomerDriver } from './customer.ts';

type GoldenInput = z.infer<typeof GoldenSave> & { id: string };

const VALID_LANGS = new Set<string>(LANGS);
const MAX_PATTERN_LEN = 200;

function readQuantifier(src: string, at: number): { repeats: boolean; end: number } | null {
  const ch = src[at];
  if (ch === '+' || ch === '*') {
    const end = src[at + 1] === '?' ? at + 2 : at + 1;
    return { repeats: true, end };
  }
  if (ch === '?') {
    const end = src[at + 1] === '?' ? at + 2 : at + 1;
    return { repeats: false, end };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(at));
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2]);
    const next = at + m[0].length;
    const end = src[next] === '?' ? next + 1 : next;
    return { repeats: max > 1, end };
  }
  return null;
}

function branchesOverlap(branches: string[]): boolean {
  if (branches.length < 2) return false;
  const cleaned = branches.map((b) => b.replace(/^\^|\$$/g, '').toLowerCase());
  for (let i = 0; i < cleaned.length; i++) {
    for (let j = i + 1; j < cleaned.length; j++) {
      const a = cleaned[i]!;
      const b = cleaned[j]!;
      if (!a || !b) return true;
      if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
      if (a.includes('.*') || a.includes('.+') || b.includes('.*') || b.includes('.+')) return true;
    }
  }
  return false;
}

/** Validates a golden expectation regex pattern, refusing invalid or catastrophic-backtracking patterns. */
export function validateGoldenPattern(pattern: string): { ok: true } | { ok: false; reason: string } {
  if (!pattern.trim()) return { ok: false, reason: 'Pattern must not be empty' };
  if (pattern.length > MAX_PATTERN_LEN) return { ok: false, reason: `Pattern exceeds ${MAX_PATTERN_LEN} characters` };
  try {
    new RegExp(pattern, 'i');
  } catch {
    return { ok: false, reason: 'Pattern is not a valid regular expression' };
  }

  if (/\\[1-9]/.test(pattern)) return { ok: false, reason: 'Backreferences are not allowed in patterns' };
  if (/(\.\*|\.\+)[^|()]*(\.\*|\.\+)/.test(pattern)) {
    return { ok: false, reason: 'Pattern contains multiple adjacent unbounded wildcards' };
  }

  const stack: Array<{ hasRepeater: boolean; branches: string[]; cur: string }> = [
    { hasRepeater: false, branches: [], cur: '' },
  ];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const top = stack[stack.length - 1]!;
    if (ch === '\\') {
      top.cur += pattern.slice(i, i + 2);
      i++;
      continue;
    }
    if (inClass) {
      top.cur += ch;
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      top.cur += ch;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasRepeater: false, branches: [], cur: '' });
      continue;
    }
    if (ch === '|') {
      top.branches.push(top.cur);
      top.cur = '';
      continue;
    }
    if (ch === ')') {
      top.branches.push(top.cur);
      const closed = stack.length > 1 ? stack.pop()! : top;
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        if (q.repeats) {
          if (closed.hasRepeater) {
            return { ok: false, reason: 'Nested quantifiers are not allowed (pattern may be slow)' };
          }
          if (branchesOverlap(closed.branches)) {
            return { ok: false, reason: 'Overlapping alternation inside repeated group may be slow' };
          }
          stack[stack.length - 1]!.hasRepeater = true;
        }
        i = q.end - 1;
      } else if (closed.hasRepeater) {
        stack[stack.length - 1]!.hasRepeater = true;
      }
      stack[stack.length - 1]!.cur += `(${closed.branches.join('|')})`;
      continue;
    }

    const q = readQuantifier(pattern, i);
    if (q) {
      if (q.repeats) top.hasRepeater = true;
      top.cur += pattern.slice(i, q.end);
      i = q.end - 1;
      continue;
    }
    top.cur += ch;
  }

  return { ok: true };
}

function inLanguage(t: LocalText, lang: Lang): string {
  return t[lang] ?? t['en-IN'] ?? Object.values(t)[0] ?? '';
}

function fillPlaceholders(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

function fakeToolResult(tool: ToolCall): string {
  switch (tool.name) {
    case 'find_slots':
      return `Available slots on ${tool.args.day ?? '2026-12-16'}: 10:00, 11:00, 17:00`;
    case 'book_slot':
      return `Booked slot ${tool.args.starts_at ?? ''} for party ${tool.args.party ?? '1'} (simulation)`;
    case 'cancel_booking':
      return `Canceled booking ${tool.args.booking ?? ''} (simulation)`;
    case 'send_message':
      return `Queued message ${tool.args.template ?? ''} (simulation)`;
    case 'transfer_to_human':
      return `Transfer requested: ${tool.args.reason ?? ''} (simulation)`;
    case 'lookup_record':
      return `Found ${tool.args.about ?? 'profile'} record (simulation)`;
    case 'create_ticket':
      return `Created ${tool.args.kind ?? 'ticket'} (simulation)`;
    case 'run_action':
      return `Action ${tool.args.action ?? ''} completed (simulation)`;
    case 'switch_mission':
      return `Switched mission to ${tool.args.mission ?? ''}`;
  }
}

const ZERO_METRICS: CallMetrics = {
  turns: 0,
  first_audio_p50: null,
  first_audio_p95: null,
  content_p50: null,
  content_p95: null,
  barge_ins: 0,
  false_barge_ins: 0,
  speculative_hit_rate: 0,
  hedges: 0,
  guardrail_hits: 0,
  stt_restarts: 0,
  provider_failovers: 0,
  agent_talk_ms: 0,
  customer_talk_ms: 0,
  tts_chars: 0,
  tts_cached_chars: 0,
  llm_in: 0,
  llm_cached_in: 0,
  llm_out: 0,
};

const JudgeScoreReply = z.object({ score: z.number().min(0).max(100) });

/** Returns the mission IDs of an agent that have no enabled golden covering them. */
export function uncoveredMissions(
  spec: AgentSpec,
  goldens: Array<{ script: Pick<z.infer<typeof GoldenScript>, 'mission'>; enabled: boolean }>,
): string[] {
  const covered = new Set(goldens.filter((g) => g.enabled).map((g) => g.script.mission));
  return spec.missions.map((m) => m.id).filter((id) => !covered.has(id));
}

function saidLineMatches(
  lineKey: string,
  spec: AgentSpec,
  agentTexts: string[],
  vars: Record<string, string>,
): boolean {
  const def = spec.lines[lineKey];
  if (!def) return false;
  const candidates = Object.values(def.text)
    .map((t) => normalize(fillPlaceholders(t, vars)))
    .filter((t) => t.length > 0);
  if (candidates.length === 0) return false;
  return agentTexts.some((said) => {
    const normSaid = normalize(said);
    return candidates.some((c) => normSaid.includes(c) || c.includes(normSaid));
  });
}

/**
 * Replays one golden test call using the real flow, retrieval, guardrail, and prompt code
 * with a frozen clock and fake tools; never books, sends, or bills the client.
 */
export async function replay(
  deps: Deps,
  o: {
    brain: Brain;
    golden: GoldenInput;
    repeat: number;
    arm?: 'base' | 'candidate';
    judge?: (transcript: Array<{ role: 'agent' | 'customer'; text: string }>) => Promise<number>;
  },
): Promise<z.infer<typeof RegressionResult>> {
  const { brain, golden } = o;
  const frozenAt = new Date(golden.script.now);
  if (Number.isNaN(frozenAt.getTime())) {
    throw new AppError('validation_failed', 'Golden script has an invalid timestamp');
  }
  const replayDeps: Deps = {
    ...deps,
    now: () => new Date(frozenAt),
    realtime: { broadcast: () => {} },
  };

  const mission = missionOf(brain.spec, golden.script.mission);
  const specFieldKeys = new Set(brain.spec.fields.map((f) => f.key));
  const initialFields = Object.fromEntries(
    Object.entries(golden.script.lead).filter(([k]) => specFieldKeys.has(k)),
  );

  const transcript: Array<{ role: 'agent' | 'customer'; text: string }> = [];
  const history: Msg[] = [];
  const checkTurns: Array<z.infer<typeof TurnRow>> = [];
  const agentReplies: string[] = [];
  let seq = 0;

  const openingRaw = inLanguage(brain.spec.lines[mission.opening]?.text ?? {}, golden.language);
  const openingText = fillPlaceholders(openingRaw, { ...golden.script.lead, ...initialFields }).trim();
  if (openingText) {
    transcript.push({ role: 'agent', text: openingText });
    history.push({ role: 'assistant', content: openingText });
    checkTurns.push({
      seq: ++seq,
      role: 'agent',
      text: openingText,
      language: golden.language,
      node_id: mission.flow[0]?.id ?? null,
      interrupted: false,
      guardrail_hits: [],
      facts: [],
      latency: null,
      started_ms: 0,
    });
  }

  let state: TextState = {
    brain,
    mission: mission.id,
    fields: initialFields,
    asks: {},
    visited: [],
    unlocked: [],
    history,
    language: golden.language,
    lead: Object.keys(golden.script.lead).length
      ? { name: golden.script.lead.name ?? '', attributes: golden.script.lead }
      : null,
    direction: golden.script.direction,
    tz: 'Asia/Kolkata',
    toolResults: [],
  };

  const driver: CustomerDriver =
    golden.mode === 'persona'
      ? personaCustomer(replayDeps.llm, {
          name: golden.script.lead.name || 'Customer',
          goal: golden.script.persona || 'Respond naturally as the customer.',
          language: golden.language,
          maxTurns: golden.script.max_turns,
          models: replayDeps.env.LLM_TURN_MODELS,
        })
      : scriptedCustomer(golden.script.utterances);

  let outcome: string | null = null;
  let lastAgentText = openingText;
  let turnsRun = 0;

  for (let i = 0; i < golden.script.max_turns; i++) {
    const cust = await driver.next({
      agentSaid: lastAgentText,
      turnIndex: i,
      language: state.language,
      history: transcript,
    });
    if (!cust) break;

    transcript.push({ role: 'customer', text: cust.text });
    checkTurns.push({
      seq: ++seq,
      role: 'customer',
      text: cust.text,
      language: state.language,
      node_id: null,
      interrupted: false,
      guardrail_hits: [],
      facts: [],
      latency: null,
      started_ms: seq * 1000,
    });

    const r = await textTurn(replayDeps, state, cust.text, { purpose: 'replay', tenantId: null });
    turnsRun++;
    state = r.state;
    if (r.tool && r.tool.name !== 'switch_mission') {
      state = { ...state, toolResults: [...(state.toolResults ?? []), fakeToolResult(r.tool)] };
    }

    lastAgentText = r.say;
    agentReplies.push(r.say);
    transcript.push({ role: 'agent', text: r.say });
    checkTurns.push({
      seq: ++seq,
      role: 'agent',
      text: r.say,
      language: state.language,
      node_id: r.node_id,
      interrupted: false,
      guardrail_hits: r.hits,
      facts: r.facts.map((f) => ({ chunk_id: f.id, topic: f.topic })),
      latency: null,
      started_ms: seq * 1000,
    });

    if (r.outcome !== null) outcome = r.outcome;
    if (r.end_call || cust.hangup) break;
  }

  let score: number | null = null;
  if (golden.expectations.some((e) => e.type === 'judge_min')) {
    if (o.judge) {
      score = await o.judge(transcript);
    } else {
      const { value } = await replayDeps.llm.json({
        models: replayDeps.env.LLM_TURN_MODELS,
        maxTokens: 60,
        schema: JudgeScoreReply,
        cost: { purpose: 'replay', tenantId: null },
        messages: [
          { role: 'system', content: 'Score the quality of this call transcript from 0 to 100 as JSON {"score": N}.' },
          { role: 'user', content: transcript.map((t) => `${t.role}: ${t.text}`).join('\n') },
        ],
      });
      score = Math.round(value.score);
    }
  }

  const { violations } = checkCall({
    spec: brain.spec,
    facts: brain.facts,
    turns: checkTurns,
    outcome,
    metrics: { ...ZERO_METRICS, turns: turnsRun },
  });

  const agentTexts = transcript.filter((t) => t.role === 'agent').map((t) => t.text);
  const vars = { ...golden.script.lead, ...state.fields };
  const failed: string[] = [];

  for (const exp of golden.expectations) {
    switch (exp.type) {
      case 'outcome':
        if (!outcome || !exp.one_of.includes(outcome)) {
          failed.push(`outcome: expected one of [${exp.one_of.join(', ')}], got ${outcome ?? 'none'}`);
        }
        break;
      case 'field':
        if (state.fields[exp.key] !== exp.equals) {
          failed.push(`field ${exp.key}: expected ${JSON.stringify(exp.equals)}, got ${JSON.stringify(state.fields[exp.key] ?? null)}`);
        }
        break;
      case 'says_line':
        if (!saidLineMatches(exp.line, brain.spec, agentTexts, vars)) {
          failed.push(`says_line: expected line ${exp.line}`);
        }
        break;
      case 'never_says': {
        const rx = new RegExp(exp.pattern, 'i');
        if (agentTexts.some((t) => rx.test(t))) {
          failed.push(`never_says: matched /${exp.pattern}/`);
        }
        break;
      }
      case 'mentions': {
        const rx = new RegExp(exp.pattern, 'i');
        const pool = exp.after_utterance === null ? agentTexts : agentReplies.slice(Math.max(0, exp.after_utterance));
        if (!pool.some((t) => rx.test(t))) {
          failed.push(`mentions: /${exp.pattern}/ not found`);
        }
        break;
      }
      case 'max_turns':
        if (turnsRun > exp.value) {
          failed.push(`max_turns: ran ${turnsRun}, max ${exp.value}`);
        }
        break;
      case 'language':
        if (state.language !== exp.lang) {
          failed.push(`language: expected ${exp.lang}, got ${state.language}`);
        }
        break;
      case 'judge_min':
        if (score === null || score < exp.score) {
          failed.push(`judge_min: expected >= ${exp.score}, got ${score ?? 'null'}`);
        }
        break;
    }
  }

  return RegressionResult.parse({
    golden_id: golden.id,
    arm: o.arm ?? 'candidate',
    repeat: o.repeat,
    passed: failed.length === 0,
    failed_expectations: failed,
    violations,
    score,
    transcript,
  });
}

function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubText(
  raw: string,
  o: { names: string[]; phones: string[]; addresses: string[] },
): string {
  let out = raw;
  for (const addr of o.addresses) {
    if (addr.length >= 4) out = out.replace(new RegExp(escapeRx(addr), 'gi'), '[address]');
  }
  for (const ph of o.phones) {
    const digits = ph.replace(/\D/g, '');
    if (digits.length >= 8) {
      out = out.replace(new RegExp(escapeRx(ph), 'gi'), '[phone]');
      out = out.replace(new RegExp(digits.slice(-10).split('').join('[\\s-]*'), 'g'), '[phone]');
    }
  }
  for (const name of o.names) {
    if (name.length >= 2) {
      out = out.replace(new RegExp(`(?<!\\p{L})${escapeRx(name)}(?!\\p{L})`, 'giu'), '[name]');
    }
  }
  out = out.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]');
  out = out.replace(/(?:\+?\d[\d\s-]{8,14}\d)/g, '[phone]');
  out = out.replace(/\b(?:flat|h\.?\s*no|house|door|plot|apt|apartment|sector|phase|block|street|road|lane|avenue|nagar|colony|layout|residency|enclave|vihar)\b[^,.;\n]{0,50}/gi, '[address]');
  out = out.replace(/\b[1-9]\d{5}\b/g, '[pincode]');
  return out.replace(/\s+/g, ' ').trim();
}

/** Builds a scrubbed scripted GoldenSave from a real call, removing names, phones, and addresses. */
export async function fromCall(db: Db, callId: string): Promise<z.infer<typeof GoldenSave>> {
  const [call] = await db.query<{
    id: string;
    mission: string;
    direction: string;
    customer_phone: string;
    language: string | null;
    outcome: string | null;
    fields: Record<string, unknown> | null;
    created_at: Date;
    lead_name: string | null;
    lead_phone: string | null;
    lead_attrs: Record<string, unknown> | null;
  }>(
    `select c.id, c.mission, c.direction, c.customer_phone, c.language, c.outcome, c.fields, c.created_at,
            l.name as lead_name, l.phone_e164 as lead_phone, l.attributes as lead_attrs
       from calls c
       left join leads l on l.tenant_id = c.tenant_id and l.id = c.lead_id
      where c.id = $1`,
    [callId],
  );
  if (!call) throw new AppError('not_found', 'Not found');

  const turns = await db.query<{ seq: number; role: string; text: string; language: string | null }>(
    `select seq, role, text, language from call_turns where call_id = $1 order by seq`,
    [callId],
  );

  const names = new Set<string>();
  const phones = new Set<string>();
  const addresses = new Set<string>();

  const collectKv = (obj: Record<string, unknown> | null | undefined) => {
    if (!obj) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'string' || !v.trim()) continue;
      const val = v.trim();
      if (/name/i.test(k)) {
        names.add(val);
        for (const part of val.split(/\s+/)) if (part.length >= 3) names.add(part);
      } else if (/phone|mobile|tel/i.test(k)) {
        phones.add(val);
      } else if (/addr|street|city|area|location|pin/i.test(k)) {
        addresses.add(val);
        for (const seg of val.split(',').map((s) => s.trim())) if (seg.length >= 4) addresses.add(seg);
      }
    }
  };

  if (call.lead_name?.trim()) {
    names.add(call.lead_name.trim());
    for (const part of call.lead_name.trim().split(/\s+/)) if (part.length >= 3) names.add(part);
  }
  if (call.customer_phone && call.customer_phone !== 'anonymous') phones.add(call.customer_phone);
  if (call.lead_phone) phones.add(call.lead_phone);
  collectKv(call.fields);
  collectKv(call.lead_attrs);

  const scrubList = {
    names: [...names].sort((a, b) => b.length - a.length),
    phones: [...phones],
    addresses: [...addresses].sort((a, b) => b.length - a.length),
  };

  const utterances = turns
    .filter((t) => t.role === 'customer' && t.text.trim())
    .slice(0, 40)
    .map((t) => scrubText(t.text, scrubList))
    .filter(Boolean);

  const rawLang = call.language ?? turns.find((t) => t.language && VALID_LANGS.has(t.language))?.language ?? 'en-IN';
  const language: Lang = VALID_LANGS.has(rawLang) ? (rawLang as Lang) : 'en-IN';
  const createdAt = call.created_at instanceof Date ? call.created_at : new Date(call.created_at);

  return {
    name: `Call ${callId.slice(0, 8)}`,
    mode: 'scripted',
    language,
    script: {
      lead: {},
      mission: call.mission,
      direction: call.direction === 'inbound' ? 'inbound' : 'outbound',
      now: createdAt.toISOString(),
      utterances,
      max_turns: Math.min(30, Math.max(12, utterances.length + 2)),
    },
    expectations: call.outcome
      ? [{ type: 'outcome', one_of: [call.outcome] }]
      : [{ type: 'language', lang: language }],
    critical: false,
    enabled: true,
  };
}
