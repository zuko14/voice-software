// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/improve.ts
import { z } from 'zod';
import { Key, Lang, LANGS } from './common.ts';
import { Condition, LocalText } from './agent-spec.ts';

export const FailureType = z.enum(['rag_gap', 'missed_objection', 'policy_violation', 'latency', 'barge_in', 'stt_misrecognition',
  'premature_hangup', 'repetition', 'language_mismatch', 'tool_error', 'goal_drift']);

export const JudgeScores = z.object({ // each 0-4; weights in docs/05 §7.2
  goal: z.number().int().min(0).max(4), accuracy: z.number().int().min(0).max(4), listening: z.number().int().min(0).max(4),
  naturalness: z.number().int().min(0).max(4), objection: z.number().int().min(0).max(4), language: z.number().int().min(0).max(4),
});
export const Failure = z.object({ type: FailureType, turn_seq: z.number().int(), evidence: z.string().max(300), topic: z.string().max(80) });
export const JudgeOutput = z.object({ scores: JudgeScores, goal_met: z.boolean(), failures: z.array(Failure).max(8), summary: z.string().max(500) });
export type JudgeOutput = z.infer<typeof JudgeOutput>;
export const PolicyViolation = z.object({
  code: z.enum(['stated_unapproved_fact', 'conditional_unasked', 'forbidden_promise', 'denied_being_ai', 'ignored_dnc', 'asked_sensitive_data', 'called_outside_hours']),
  turn_seq: z.number().int().nullable(), severity: z.enum(['critical', 'major']),
});

// The ONLY changes the engine can make. Facts, policies, compliance, prices and phone numbers are not expressible here.
export const ProposalPatch = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask_admin_fact'), question: z.string(), topic: z.string(), asked_count: z.number().int() }),
  z.object({ kind: z.literal('faq_variant'), chunk_id: z.uuid(), add_variants: z.array(z.string()).min(1).max(20) }),
  z.object({ kind: z.literal('line_edit'), line: Key, text: LocalText }),
  z.object({ kind: z.literal('objection_playbook'), id: Key, triggers: z.array(z.string()).min(1).max(40), guidance: z.string().max(500) }),
  z.object({ kind: z.literal('prompt_patch'), node_id: Key, goal: z.string().max(400), when: z.array(Condition).optional() }),
  z.object({ kind: z.literal('stt_keyterm'), add: z.array(z.string().max(64)).min(1).max(10) }),
  z.object({ kind: z.literal('pronunciation'), word: z.string(), spoken: LocalText }),
  z.object({ kind: z.literal('endpointing_param'), param: z.enum(['base_silence_ms', 'min_silence_ms', 'max_silence_ms', 'bargein_min_words']), value: z.number().int() }),
]);
export type ProposalPatch = z.infer<typeof ProposalPatch>;

export const GoldenScript = z.object({
  lead: z.record(z.string(), z.string()).default({}),
  mission: Key,
  direction: z.enum(['inbound', 'outbound']).default('outbound'),
  now: z.string(),                                                 // frozen clock, ISO with offset
  utterances: z.array(z.string()).max(40),                         // scripted mode
  persona: z.string().max(1200).optional(),                        // persona mode: who the simulated customer is and wants
  max_turns: z.number().int().min(1).max(30).default(16),
});
export const GoldenExpectation = z.discriminatedUnion('type', [
  z.object({ type: z.literal('outcome'), one_of: z.array(Key).min(1) }),
  z.object({ type: z.literal('field'), key: Key, equals: z.string() }),
  z.object({ type: z.literal('says_line'), line: Key }),
  z.object({ type: z.literal('never_says'), pattern: z.string() }),   // case-insensitive regular expression
  z.object({ type: z.literal('mentions'), pattern: z.string(), after_utterance: z.number().int().nullable() }),
  z.object({ type: z.literal('max_turns'), value: z.number().int() }),
  z.object({ type: z.literal('language'), lang: z.enum(LANGS) }),
  z.object({ type: z.literal('judge_min'), score: z.number().int().min(0).max(100) }),
]);
export const RegressionResult = z.object({
  golden_id: z.uuid(), arm: z.enum(['base', 'candidate']), repeat: z.number().int(), passed: z.boolean(),
  failed_expectations: z.array(z.string()), violations: z.array(PolicyViolation), score: z.number().nullable(),
  transcript: z.array(z.object({ role: z.enum(['agent', 'customer']), text: z.string() })),
});
export type RegressionResult = z.infer<typeof RegressionResult>;
export const GoldenLang = Lang;
