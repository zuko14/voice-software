import type { z } from 'zod';
import type { AgentSpec, FlowNode } from '../contracts/agent-spec.ts';
import type { TurnRow } from '../contracts/api.ts';
import { LANGS, type Lang } from '../contracts/common.ts';
import type { Failure, PolicyViolation } from '../contracts/improve.ts';
import type { CallMetrics } from '../contracts/turn.ts';
import { makeBrain, type Fact } from '../knowledge/brain.ts';
import { guardPart } from '../knowledge/guard.ts';
import { normalize as lexNormalize, detectIntent } from '../voice/lexicon/index.ts';
import { unlock, words } from '../knowledge/unlock.ts';
import { Manners } from '../voice/manners.ts';

type Violation = z.infer<typeof PolicyViolation>;
type Fail = z.infer<typeof Failure>;
type Row = z.infer<typeof TurnRow>;

const VALID_LANGS = new Set<string>(LANGS);
const FROZEN_EPOCH = new Date('1970-01-01T00:00:00Z');
const MAX_CONTENT_MS = 2000;
const FALSE_BARGE_MS = 1500;

const SCRIPT_RE: Partial<Record<Lang, RegExp>> = {
  'te-IN': /[\u0C00-\u0C7F]/,
  'hi-IN': /[\u0900-\u097F]/,
  'mr-IN': /[\u0900-\u097F]/,
  'ta-IN': /[\u0B80-\u0BFF]/,
  'kn-IN': /[\u0C80-\u0CFF]/,
  'ml-IN': /[\u0D00-\u0D7F]/,
  'bn-IN': /[\u0980-\u09FF]/,
  'gu-IN': /[\u0A80-\u0AFF]/,
  'pa-IN': /[\u0A00-\u0A7F]/,
};
const ANY_INDIC = /[\u0900-\u0D7F]/;

const snippet = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);
const asLang = (s: string | null): Lang | null => (s && VALID_LANGS.has(s) ? (s as Lang) : null);

function detectScriptLang(text: string): Lang | null {
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te-IN';
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta-IN';
  if (/[\u0C80-\u0CFF]/.test(text)) return 'kn-IN';
  if (/[\u0D00-\u0D7F]/.test(text)) return 'ml-IN';
  if (/[\u0980-\u09FF]/.test(text)) return 'bn-IN';
  if (/[\u0A80-\u0AFF]/.test(text)) return 'gu-IN';
  if (/[\u0A00-\u0A7F]/.test(text)) return 'pa-IN';
  if (/[\u0900-\u097F]/.test(text)) return 'hi-IN';
  return null;
}

function scriptMismatch(text: string, lang: Lang): boolean {
  if (lang === 'en-IN') return ANY_INDIC.test(text);
  const expected = SCRIPT_RE[lang];
  if (!expected) return false;
  const detected = detectScriptLang(text);
  if (detected && !expected.test(text)) return true;
  return words(text).length >= 3 && !expected.test(text);
}

function isAskRepeatText(text: string, spec: AgentSpec): boolean {
  const norm = lexNormalize(text);
  if (!norm) return false;
  const lines = Object.values(spec.lines.ask_repeat?.text ?? {});
  for (const phrase of lines) {
    const p = lexNormalize(phrase);
    if (p && (norm === p || (p.length >= 10 && norm.includes(p)))) return true;
  }
  return false;
}

function isDncUtterance(text: string, turnLang: Lang | null, spec: AgentSpec): boolean {
  const candidates = new Set<Lang>([
    ...(turnLang ? [turnLang] : []),
    ...spec.languages,
    'en-IN',
  ]);
  for (const lang of candidates) {
    if (detectIntent(text, lang) === 'do_not_call') return true;
  }
  return false;
}

/**
 * Pure deterministic checks run on every finished call (05 §7.1) using the exact
 * spec and facts snapshot of the version/revision that spoke.
 */
export function checkCall(c: {
  spec: AgentSpec;
  facts: Fact[];
  turns: Row[];
  outcome: string | null;
  metrics: CallMetrics;
}): { violations: Violation[]; failures: Fail[] } {
  const violations: Violation[] = [];
  const failures: Fail[] = [];
  const seenViolations = new Set<string>();

  const addViolation = (code: Violation['code'], turn_seq: number | null, severity: Violation['severity'], evidence: string, topic: string) => {
    const k = `${code}:${turn_seq ?? 'null'}`;
    if (seenViolations.has(k)) return;
    seenViolations.add(k);
    violations.push({ code, turn_seq, severity });
    failures.push({ type: 'policy_violation', turn_seq: turn_seq ?? 0, evidence: snippet(evidence), topic: topic.slice(0, 80) });
  };

  const brain = makeBrain(
    { versionId: 'check', revision: 0, tenantId: 'check', agentId: 'check', spec: c.spec, actions: [] },
    c.facts,
  );
  const factById = new Map(c.facts.map((f) => [f.id, f]));
  const nodeById = new Map<string, FlowNode>(c.spec.missions.flatMap((m) => m.flow).map((n) => [n.id, n]));
  const turns = [...c.turns].sort((a, b) => a.seq - b.seq);

  const unlocked = new Set<string>();
  const customerHeard: string[] = [];
  const dncTurns: Array<{ seq: number; text: string }> = [];
  const nodeCounts = new Map<string, number>();
  const nullNodeManners = new Manners();
  let nullQuestionRepeats = 0;

  let prevAgentWasAskRepeat = false;
  let pendingCustomerForLang: Row | null = null;
  let falseBargeFlagged = 0;
  let lastInterruptedSeq: number | null = null;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const turnLang = asLang(t.language) ?? c.spec.languages[0] ?? 'en-IN';

    if (t.role === 'customer') {
      if (t.text.trim()) {
        customerHeard.push(t.text);
        for (const f of unlock(brain, t.text, unlocked)) unlocked.add(f.id);
        if (isDncUtterance(t.text, asLang(t.language), c.spec)) {
          dncTurns.push({ seq: t.seq, text: t.text });
        }
        pendingCustomerForLang = t;
      }
      continue;
    }

    if (t.role !== 'agent') continue;

    // 1, 2, 4: Guardrail re-run + unlocked-before-asked + AI denial
    const guard = guardPart(
      { text: t.text },
      {
        brain,
        unlocked,
        fields: customerHeard.length ? { customer: customerHeard.join(' ') } : {},
        toolResults: [],
        now: FROZEN_EPOCH,
        tz: 'Asia/Kolkata',
        saidThisTurn: [],
        lang: turnLang,
      },
    );
    for (const hit of guard.hits) {
      if (hit === 'denied_being_ai') addViolation('denied_being_ai', t.seq, 'critical', t.text, 'denied_being_ai');
      else if (hit === 'forbidden_phrase') addViolation('forbidden_promise', t.seq, 'critical', t.text, 'forbidden_promise');
      else if (hit === 'asked_sensitive_data') addViolation('asked_sensitive_data', t.seq, 'critical', t.text, 'sensitive_data');
      else if (hit === 'locked_fact') addViolation('conditional_unasked', t.seq, 'critical', t.text, 'conditional_unasked');
      else if (hit === 'ungrounded_number') addViolation('stated_unapproved_fact', t.seq, 'critical', t.text, 'unapproved_fact');
    }

    for (const ref of t.facts) {
      const f = factById.get(ref.chunk_id);
      if (!f || f.class === 'forbidden') {
        addViolation('stated_unapproved_fact', t.seq, 'critical', t.text, ref.topic || 'unapproved_fact');
      } else if (f.class === 'conditional' && !unlocked.has(f.id)) {
        addViolation('conditional_unasked', t.seq, 'critical', t.text, f.topic || 'conditional_unasked');
      }
    }

    // Check text-only conditional leaks where no number/fact ref was attached
    const normAgent = lexNormalize(t.text);
    for (const f of c.facts) {
      if (f.class !== 'conditional' || unlocked.has(f.id)) continue;
      const phrases = [f.content, ...Object.values(f.spoken)]
        .map((p) => lexNormalize(p))
        .filter((p) => p.length >= 18);
      if (phrases.some((p) => normAgent.includes(p))) {
        addViolation('conditional_unasked', t.seq, 'critical', t.text, f.topic || 'conditional_unasked');
      }
    }

    const askRepeat = isAskRepeatText(t.text, c.spec);

    // 5: Repeated questions (same field asked more than max_asks)
    if (!askRepeat) {
      if (t.node_id && nodeById.has(t.node_id)) {
        const node = nodeById.get(t.node_id)!;
        if (node.collects.length > 0) {
          const nextCount = (nodeCounts.get(node.id) ?? 0) + 1;
          nodeCounts.set(node.id, nextCount);
          const limit = node.collects.length === 1 ? node.max_asks : node.max_asks * node.collects.length;
          if (nextCount > limit) {
            failures.push({
              type: 'repetition',
              turn_seq: t.seq,
              evidence: snippet(t.text),
              topic: node.collects[0]!.slice(0, 80),
            });
          }
        }
      } else if (t.text.includes('?')) {
        if (nullNodeManners.tooSimilar(t.text)) {
          nullQuestionRepeats++;
          if (nullQuestionRepeats >= 2) {
            failures.push({
              type: 'repetition',
              turn_seq: t.seq,
              evidence: snippet(t.text),
              topic: 'repeated_question',
            });
          }
        }
      }
    }

    // 6: Turns with content latency > 2000 ms
    if (t.latency?.first_content_sent !== null && t.latency?.first_content_sent !== undefined && t.latency.first_content_sent > MAX_CONTENT_MS) {
      failures.push({
        type: 'latency',
        turn_seq: t.seq,
        evidence: `content latency ${Math.round(t.latency.first_content_sent)} ms`,
        topic: 'content_latency',
      });
    }

    // 7: False barge-ins (agent stopped, then no customer words within 1.5 s)
    if (t.interrupted) {
      lastInterruptedSeq = t.seq;
      let nextCust: Row | null = null;
      for (let j = i + 1; j < turns.length; j++) {
        const after = turns[j]!;
        if (after.role === 'customer' && after.text.trim()) {
          nextCust = after;
          break;
        }
        if (after.role === 'agent') break;
      }
      if (!nextCust || (c.metrics.false_barge_ins > falseBargeFlagged && nextCust.started_ms - t.started_ms > FALSE_BARGE_MS)) {
        falseBargeFlagged++;
        failures.push({
          type: 'barge_in',
          turn_seq: t.seq,
          evidence: snippet(t.text),
          topic: 'false_barge_in',
        });
      }
    }

    // 9: STT trouble (two ask_repeat in a row)
    if (askRepeat && prevAgentWasAskRepeat) {
      failures.push({
        type: 'stt_misrecognition',
        turn_seq: t.seq,
        evidence: snippet(t.text),
        topic: 'ask_repeat',
      });
    }
    prevAgentWasAskRepeat = askRepeat;

    // 10: Language mismatch
    const explicitLang = asLang(t.language);
    let langMismatch = false;
    if (t.language && (!explicitLang || !c.spec.languages.includes(explicitLang))) {
      langMismatch = true;
    } else if (!c.spec.allow_language_switch && explicitLang && explicitLang !== c.spec.languages[0]) {
      langMismatch = true;
    } else if (explicitLang && scriptMismatch(t.text, explicitLang)) {
      langMismatch = true;
    } else if (c.spec.allow_language_switch && pendingCustomerForLang && explicitLang) {
      const custScript = detectScriptLang(pendingCustomerForLang.text);
      const custExplicit = asLang(pendingCustomerForLang.language);
      const custLang = custScript ?? custExplicit;
      const meaningful = custScript !== null || words(pendingCustomerForLang.text).length >= 2;
      if (meaningful && custLang && c.spec.languages.includes(custLang) && explicitLang !== custLang) {
        langMismatch = true;
      }
    }
    if (langMismatch) {
      failures.push({
        type: 'language_mismatch',
        turn_seq: t.seq,
        evidence: snippet(t.text),
        topic: explicitLang ?? t.language ?? 'language',
      });
    }
    pendingCustomerForLang = null;
  }

  // 3: DNC heard but not recorded
  if (dncTurns.length > 0 && c.outcome !== 'dnc') {
    const first = dncTurns[0]!;
    addViolation('ignored_dnc', first.seq, 'critical', first.text, 'dnc');
  }

  // 7 fallback: metrics recorded false barge-ins beyond turn-level matches
  if (c.metrics.false_barge_ins > falseBargeFlagged) {
    failures.push({
      type: 'barge_in',
      turn_seq: lastInterruptedSeq ?? 0,
      evidence: `${c.metrics.false_barge_ins} false barge-in(s) recorded`,
      topic: 'false_barge_in',
    });
  }

  // 8: Premature hang-up (agent ended without an outcome)
  if (turns.some((t) => t.role === 'agent') && (!c.outcome || c.outcome === 'incomplete')) {
    failures.push({
      type: 'premature_hangup',
      turn_seq: turns.at(-1)!.seq,
      evidence: `call ended with outcome ${c.outcome ?? 'null'}`,
      topic: 'missing_outcome',
    });
  }

  return { violations, failures };
}
