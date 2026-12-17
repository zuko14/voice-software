// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/turn.ts
import { z } from 'zod';
import { Key, Lang } from './common.ts';
import { ToolName } from './agent-spec.ts';

// Property order matters: strict JSON output is generated in schema order. `language` comes first (it selects the voice),
// then `parts`, which can be spoken before `fields` exist (docs/05 §2.4).
// `fact` = "f12": say approved fact 12 in its approved spoken wording, already synthesised, so a common answer starts instantly.
export const TurnPart = z.union([z.object({ line: Key }), z.object({ fact: z.string().regex(/^f\d{1,4}$/) }), z.object({ text: z.string().min(1).max(400) })]);
export type TurnPart = z.infer<typeof TurnPart>;

export const TurnIntent = z.enum(['answer', 'question', 'objection', 'request_callback', 'request_human', 'not_interested',
  'do_not_call', 'wrong_person', 'ask_if_ai', 'emergency', 'abusive', 'off_topic', 'unclear', 'goodbye']);

export const ToolCall = z.object({ name: ToolName, args: z.record(z.string(), z.string()) });
export type ToolCall = z.infer<typeof ToolCall>;

// Everything is a string because the model writes it. src/voice/turn-schema.ts turns these into strict JSON Schema, with one
// variant per enabled custom action.
export const TOOL_ARGS = {
  find_slots: z.object({ calendar: Key, day: z.iso.date(), part: z.enum(['morning', 'afternoon', 'evening', 'any']), party: z.string().regex(/^\d{1,3}$/) }),
  book_slot: z.object({ calendar: Key, starts_at: z.string(), party: z.string().regex(/^\d{1,3}$/) }), // only a time find_slots returned in this call
  cancel_booking: z.object({ booking: z.string() }),
  send_message: z.object({ template: z.string() }),
  transfer_to_human: z.object({ reason: z.string().max(200) }),
  lookup_record: z.object({ about: z.enum(['profile', 'bookings']) }),
  create_ticket: z.object({ kind: z.enum(['question', 'complaint', 'ticket']), detail: z.string().max(500) }),
  run_action: z.object({ action: Key }).catchall(z.string().max(200)),
  switch_mission: z.object({ mission: Key }),
} satisfies Record<ToolName, z.ZodType>;

// Generic shape. src/voice/turn-schema.ts narrows it per spec: line keys, field keys, tools of the active node, outcomes.
export const Turn = z.object({
  language: Lang,
  parts: z.array(TurnPart).min(1).max(4),
  fields: z.record(Key, z.string().nullable()),
  intent: TurnIntent,
  tool: ToolCall.nullable(),
  outcome: Key.nullable(),
  end_call: z.boolean(),
});
export type Turn = z.infer<typeof Turn>;

export const GuardrailHit = z.enum(['forbidden_phrase', 'ungrounded_number', 'locked_fact', 'unknown_line', 'denied_being_ai',
  'asked_sensitive_data', 'duplicate_question', 'empty_reply', 'wrong_script']);

// Milliseconds from the moment the customer stopped speaking (t0). null = did not happen this turn.
export const TurnLatency = z.object({
  eager_at: z.number().nullable(), committed_at: z.number().nullable(), llm_first_token: z.number().nullable(), first_part: z.number().nullable(),
  tts_first_byte: z.number().nullable(), first_audio_sent: z.number().nullable(), // any audio, including the micro-acknowledgement
  first_content_sent: z.number().nullable(),                                      // the real answer
  speculative_hit: z.boolean(), retrieval_ms: z.number(), filler: z.boolean(), hedged: z.boolean(), // a second model was asked because the first was slow
});
export type TurnLatency = z.infer<typeof TurnLatency>;

// Internal: token and character counts let a client work out our costs, so API replies to clients use CallQuality (api.ts) instead.
export const CallMetrics = z.object({
  turns: z.number().int(), first_audio_p50: z.number().nullable(), first_audio_p95: z.number().nullable(),
  content_p50: z.number().nullable(), content_p95: z.number().nullable(), barge_ins: z.number().int(), false_barge_ins: z.number().int(),
  speculative_hit_rate: z.number(), hedges: z.number().int(), guardrail_hits: z.number().int(), stt_restarts: z.number().int(), provider_failovers: z.number().int(),
  agent_talk_ms: z.number(), customer_talk_ms: z.number(), tts_chars: z.number().int(), tts_cached_chars: z.number().int(),
  llm_in: z.number().int(), llm_cached_in: z.number().int(), llm_out: z.number().int(),
});
export type CallMetrics = z.infer<typeof CallMetrics>;
