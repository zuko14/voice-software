# 06: API and event contracts

> Read with [04-DATABASE-SCHEMA-AND-RLS.md](04-DATABASE-SCHEMA-AND-RLS.md). Every `// file:` block is extracted verbatim into `src/contracts/`
> by `node docs/tools/docs.mjs extract`. **Never hand-edit `src/contracts/`**: change it here, then extract.
> All other code imports types from these files. Nobody redeclares a shape.

## 1. Contract files

### 1.1 Common

```ts
// file: src/contracts/common.ts
import { z } from 'zod';

export const LANGS = ['en-IN', 'te-IN', 'hi-IN', 'ta-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'bn-IN', 'gu-IN', 'pa-IN'] as const;
export const Lang = z.enum(LANGS);
export type Lang = z.infer<typeof Lang>;
// "beta" until a native speaker has signed the language off (P1-14, P7-08). The screens show the word.
export const LANGS_READY = ['en-IN', 'te-IN', 'hi-IN', 'ta-IN'] as const satisfies readonly Lang[];

export const Id = z.uuid();
export const Phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
export const Key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const IsoTime = z.iso.datetime({ offset: true });
export const HourMin = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const TenantRole = z.enum(['admin', 'supervisor', 'telecaller', 'viewer']);
export type TenantRole = z.infer<typeof TenantRole>;

export const ErrorCode = z.enum([
  'unauthorized', 'forbidden', 'not_found', 'validation_failed', 'conflict', 'rate_limited', 'limit_reached',
  'call_blocked', 'no_capacity', 'no_credits', 'tenant_suspended', 'payload_too_large', 'unsupported_file',
  'provider_error', 'signature_invalid', 'internal_error',
]);
export const HTTP_STATUS: Record<z.infer<typeof ErrorCode>, number> = {
  unauthorized: 401, forbidden: 403, not_found: 404, validation_failed: 422, conflict: 409, rate_limited: 429, limit_reached: 409,
  call_blocked: 409, no_capacity: 503, no_credits: 402, tenant_suspended: 403, payload_too_large: 413, unsupported_file: 415,
  provider_error: 502, signature_invalid: 401, internal_error: 500,
};
export const ApiError = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), details: z.unknown().optional(), request_id: z.string() }),
});

// Exactly the values app.dial_block_reason can return (docs/04 §3.9).
export const BLOCK_REASONS = [
  'tenant_inactive', 'kyc_pending', 'no_credits', 'lead_invalid', 'dnc', 'purpose_unknown', 'number_unavailable',
  'number_series_not_allowed', 'a2p_not_declared', 'outside_legal_hours', 'dnd_registered', 'inquiry_expired', 'dnd_unchecked',
  'no_service_relationship', 'daily_attempt_cap',
] as const;
export const BlockReason = z.enum(BLOCK_REASONS);

// Keyset pagination: cursor = base64url(JSON [created_at, id]). limit defaults to 50.
export const PageQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
export const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });
export const Ok = z.object({ ok: z.literal(true) });
export const Created = z.object({ id: Id });
```

### 1.2 AgentSpec: everything that makes one agent different from another

An agent is **data**. A restaurant and a loan collector run the same engine with a different `AgentSpec`.

**One agent, many jobs.** An agent has 1 to 8 **missions** ("invite to visit", "remind about fees", "answer the phone"). A campaign or an inbound call runs exactly one mission. Persona, voices, fields, knowledge and policies are shared, so the business teaches its agent once. Every call is its own `CallSession`, so the same agent can remind one person about a fee and invite another to a class in the same second.

```ts
// file: src/contracts/agent-spec.ts
import { z } from 'zod';
import { Key, Lang, Phone } from './common.ts';

export const LocalText = z.partialRecord(Lang, z.string().min(1).max(600));
export type LocalText = z.infer<typeof LocalText>;

export const FieldDef = z.object({
  key: Key,
  label: z.string().max(80),
  type: z.enum(['text', 'number', 'enum', 'boolean', 'date', 'datetime', 'phone']),
  options: z.array(z.string()).max(30).optional(),   // enum only
  required: z.boolean().default(false),
  confirm: z.boolean().default(false),               // read back before it counts (phones, dates, amounts)
});

// All conditions in an array must hold (AND). There is no expression language and no eval.
export const Condition = z.discriminatedUnion('op', [
  z.object({ op: z.literal('known'), field: Key }),
  z.object({ op: z.literal('unknown'), field: Key }),
  z.object({ op: z.literal('equals'), field: Key, value: z.string() }),
  z.object({ op: z.literal('not_equals'), field: Key, value: z.string() }),
  z.object({ op: z.literal('direction'), value: z.enum(['inbound', 'outbound']) }),
]);

export const ToolName = z.enum(['find_slots', 'book_slot', 'cancel_booking', 'send_message', 'transfer_to_human', 'lookup_record', 'create_ticket',
  'run_action', 'switch_mission']);
export type ToolName = z.infer<typeof ToolName>;

// Ordered list with guards. The active node is the FIRST one whose `when` holds and which is not complete (docs/05 §3).
export const FlowNode = z.object({
  id: Key,
  goal: z.string().max(400),                         // one sentence, given to the model
  when: z.array(Condition).max(6).default([]),
  collects: z.array(Key).max(4).default([]),
  say: z.array(Key).max(3).default([]),              // preferred fixed lines
  tools: z.array(ToolName).default([]),
  answer_kind: z.enum(['free', 'yes_no', 'number', 'phone', 'datetime', 'choice']).default('free'), // tunes endpointing
  max_asks: z.number().int().min(1).max(4).default(2), // then skip the field and move on
});
export type FlowNode = z.infer<typeof FlowNode>;

// One job the agent can do. `purpose` decides the law that applies (hours, number series, consent), so it is fixed here and
// copied to the campaign: nobody can run an advertising script as a "service" call by picking from a list.
export const Mission = z.object({
  id: Key,
  label: z.string().min(1).max(60),                  // "Invite to a trial class"
  direction: z.enum(['inbound', 'outbound', 'both']),
  purpose: z.enum(['promotional', 'service', 'transactional', 'collections']),
  objective: z.string().min(1).max(600),
  opening: Key.default('opening'),                   // key in `lines`; lets each job start with its own sentence
  flow: z.array(FlowNode).min(1).max(30),            // node ids are unique across the whole agent
  outcomes: z.array(Key).min(1).max(12),             // which of the agent's outcomes can happen here; system outcomes always can
  default_inbound: z.boolean().default(false),       // exactly one when the agent answers calls
});
export type Mission = z.infer<typeof Mission>;

export const LineDef = z.object({ text: LocalText, who: z.enum(['model', 'engine']).default('model') });

// The engine plays these without the model. Publishing fails if one is missing in an enabled language.
// lines_busy is what a caller hears when nobody can take the call (no free line, no credits, account paused): "All our lines are busy. We will call you back."
export const SYSTEM_LINES = ['opening', 'still_there', 'silence_end', 'error', 'ack', 'ack_2', 'ack_question', 'one_moment', 'ask_repeat', 'use_keypad',
  'team_callback', 'lines_busy', 'dnc', 'transfer', 'i_am_ai', 'time_limit', 'reconnect_opening', 'machine_message'] as const;
export const SYSTEM_OUTCOMES = ['dnc', 'callback', 'not_interested', 'wrong_person', 'transferred', 'no_response', 'incomplete',
  'machine', 'error_callback'] as const;

export const OutcomeDef = z.object({ key: Key, label: z.string().max(60), win: z.boolean(), needs: z.array(Key).default([]) });

export const VoiceRoute = z.object({
  stt: z.object({ provider: z.enum(['sarvam', 'deepgram']), model: z.string() }),
  tts: z.object({ provider: z.enum(['sarvam', 'deepgram']), model: z.string(), voice: z.string(), pace: z.number().min(0.7).max(1.3).default(1) }),
});

export const AgentSpec = z.object({
  spec_version: z.literal(1),
  persona: z.object({
    name: z.string().min(1).max(40),
    role: z.string().max(200),                       // "AI assistant at Pace Creators Dance Academy"
    style: z.string().max(400),                      // "warm, unhurried, respectful; uses 'andi' in Telugu"
  }),
  business: z.object({ name: z.string().max(120), summary: z.string().max(1000), emergency_note: LocalText.optional() }),
  languages: z.array(Lang).min(1).max(6),            // first = opening language unless the lead has one
  allow_language_switch: z.boolean().default(true),
  voices: z.partialRecord(Lang, VoiceRoute),
  fields: z.array(FieldDef).max(25),
  missions: z.array(Mission).min(1).max(8),
  lines: z.record(Key, LineDef),
  objections: z.array(z.object({ id: Key, triggers: z.array(z.string()).min(1).max(40), guidance: z.string().max(500), line: Key.optional() })).max(30).default([]),
  outcomes: z.array(OutcomeDef).min(1).max(12),
  policies: z.object({
    disclose_ai_in_opening: z.boolean().default(true),
    record_calls: z.boolean().default(true),
    forbidden_phrases: z.array(z.string().min(2)).max(100).default([]), // on top of `forbidden` knowledge
    max_call_sec: z.number().int().min(60).max(900).default(300),
    silence_ms: z.number().int().min(4000).max(20000).default(8000),
    leave_machine_message: z.boolean().default(false),
  }),
  transfer: z.object({ enabled: z.boolean(), to: Phone.nullable(), when: z.array(z.string()).max(10) }),
  turn_taking: z.object({
    base_silence_ms: z.number().int().min(200).max(1200).default(450),
    min_silence_ms: z.number().int().min(150).max(600).default(250),
    max_silence_ms: z.number().int().min(600).max(2500).default(1400),
    bargein_min_words: z.number().int().min(1).max(4).default(2),
    hello_wait_ms: z.number().int().min(0).max(3000).default(1200), // outbound: let them say "hello" first (docs/05 §2.7)
  }).prefault({}),
  keyterms: z.array(z.string().max(64)).max(50).default([]),          // Sarvam accepts at most 50 x 64 chars
  pronunciations: z.record(z.string(), LocalText).default({}),        // written form -> spoken form per language
  calendars: z.array(z.object({ key: Key, label: z.string().min(1).max(80), calendar_id: z.uuid() })).max(20).default([]), // one per doctor, branch or room
  actions: z.array(Key).max(10).default([]),                          // custom_actions this agent may use (docs/05 §2.6)
});
export type AgentSpec = z.infer<typeof AgentSpec>;

// Cross-field rules. Empty array = publishable. Implemented in src/agents/validate.ts (P1-02).
export type SpecProblem = { path: string; message: string };
```

### 1.3 One conversation turn

```ts
// file: src/contracts/turn.ts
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
```

### 1.4 Plivo

Taken from Plivo's documentation on 12 Dec 2026. Where two Plivo pages disagree, the schema accepts both and the point is marked **V-nn** in [DECISIONS.md](DECISIONS.md). Parse leniently; log the raw payload (phones masked) the first time an account sends each event.

```ts
// file: src/contracts/plivo.ts
import { z } from 'zod';

const num = z.union([z.string(), z.number()]).transform(Number); // Plivo documents several numbers as strings
const str = z.union([z.string(), z.number()]).transform(String);

// ---------- audio stream (WebSocket), JSON text frames ----------
// Plivo -> us. An event that is not in this list is counted and ignored, never an error.
export const PlivoIn = z.discriminatedUnion('event', [
  z.object({ event: z.literal('start'), sequenceNumber: num.optional(), extra_headers: z.unknown().optional(),
    start: z.object({ callId: z.string(), streamId: z.string(), accountId: str.optional(), tracks: z.array(z.string()).optional(),
      mediaFormat: z.object({ encoding: z.string(), sampleRate: num }).partial().optional() }) }),
  z.object({ event: z.literal('media'), sequenceNumber: num.optional(), streamId: z.string().optional(),
    media: z.object({ payload: z.string(), track: z.string().optional(), chunk: num.optional(), timestamp: num.optional() }) }),
  z.object({ event: z.literal('dtmf'), streamId: z.string().optional(), dtmf: z.object({ digit: str }) }),
  z.object({ event: z.literal('playedStream'), streamId: z.string().optional(), name: z.string() }),   // the audio before this checkpoint has been heard
  z.object({ event: z.literal('clearedAudio'), streamId: z.string().optional() }),
  z.object({ event: z.literal('stop'), streamId: z.string().optional() }),                              // shape not documented (V-23); the socket close counts too
]);
export type PlivoIn = z.infer<typeof PlivoIn>;

// us -> Plivo. Audio: s16le, mono, 8000 Hz, base64.
export type PlivoOut =
  | { event: 'playAudio'; media: { contentType: 'audio/x-l16'; sampleRate: 8000; payload: string } }
  | { event: 'checkpoint'; streamId: string; name: string }
  | { event: 'clearAudio'; streamId: string };

// ---------- HTTP callbacks (form POST, signed) ----------
export const PlivoCallback = z.object({
  CallUUID: z.string(), RequestUUID: z.string().optional(), From: str.default(''), To: str.default(''),
  Direction: z.string().optional(), CallStatus: z.string().optional(), Event: z.string().optional(), // Direction: "inbound" | "outbound"
}).loose();
export type PlivoCallback = z.infer<typeof PlivoCallback>;
// Plivo's pages name these fields differently, so all are optional. The call record below is the truth for length and price.
export const PlivoHangup = PlivoCallback.extend({
  HangupCause: z.string().optional(), HangupCauseName: z.string().optional(), HangupCauseCode: num.optional(), HangupSource: z.string().optional(),
  StartTime: z.string().optional(), AnswerTime: z.string().optional(), EndTime: z.string().optional(),
  Duration: num.optional(), BillDuration: num.optional(), TotalCost: str.optional(), BillRate: str.optional(),
});
export const PlivoAmd = PlivoCallback.extend({ Machine: z.string().transform((s) => s.toLowerCase() === 'true') });
export const PlivoDialDone = PlivoCallback.extend({ // after <Dial>: the transfer ended
  DialStatus: z.enum(['completed', 'busy', 'failed', 'cancel', 'timeout', 'no-answer']).or(z.string()), DialBLegUUID: z.string().optional(), DialHangupCause: z.string().optional(),
});

// ---------- REST ----------
export const PlivoCallCreated = z.object({ request_uuid: z.union([z.string(), z.array(z.string())]).transform((v) => [v].flat()[0] ?? ''), message: z.string().optional() }).loose();
export const PlivoCallRecord = z.object({ // GET /Call/{uuid}/ after the call has ended
  call_uuid: z.string(), call_direction: z.string().optional(), from_number: str.optional(), to_number: str.optional(),
  initiation_time: z.string().nullish(), answer_time: z.string().nullish(), end_time: z.string().nullish(),
  call_duration: num.optional(), bill_duration: num, billed_duration: num.optional(),
  hangup_cause_code: num.nullish(), hangup_cause_name: z.string().nullish(), hangup_source: z.string().nullish(),
  total_amount: str, total_rate: str.optional(), // the currency is not documented (V-25)
}).loose();
export type PlivoCallRecord = z.infer<typeof PlivoCallRecord>;

// What each hang-up code means for us. `then`: what the dialer does besides the normal retry plan (docs/05 §6.3).
export const PLIVO_HANGUP: Record<number, { status: 'completed' | 'no_answer' | 'busy' | 'failed' | 'canceled'; then?: 'invalid_number' | 'pause_account' | 'pause_number' }> = {
  1000: { status: 'canceled' }, 4000: { status: 'completed' }, 4010: { status: 'completed' }, 6000: { status: 'completed' }, 9100: { status: 'completed' },
  3000: { status: 'no_answer' }, 6010: { status: 'no_answer' }, 3010: { status: 'busy' }, 3020: { status: 'busy' }, 3110: { status: 'busy' },
  2000: { status: 'failed', then: 'invalid_number' }, 3050: { status: 'failed', then: 'invalid_number' }, 3120: { status: 'failed', then: 'invalid_number' },
  1010: { status: 'failed', then: 'pause_account' },                                                    // our Plivo account has no money
  2070: { status: 'failed', then: 'pause_account' }, 4590: { status: 'failed', then: 'pause_account' }, // audio left India: see V-21
  5030: { status: 'failed', then: 'pause_account' },                                                    // more lines than Plivo allows
  3030: { status: 'failed', then: 'pause_number' }, 3040: { status: 'failed', then: 'pause_number' }, 3130: { status: 'failed', then: 'pause_number' }, // caller ID refused or marked as spam
}; // every other code: 'failed', or 'completed' when the call was answered
```

### 1.5 Jobs

```ts
// file: src/contracts/jobs.ts
import { z } from 'zod';
import { Id } from './common.ts';

export const JobKind = z.enum([
  'knowledge.ingest', 'knowledge.enrich', 'agent.prewarm',
  'leads.ocr', 'leads.import',
  'calls.reap', 'calls.reconcile', 'calls.finalize', 'calls.bill',
  'message.send', 'webhook.deliver', 'chat.reply', 'automations.tick', 'numbers.health',
  'improve.evaluate', 'improve.cluster', 'improve.propose', 'improve.regress', 'improve.experiment_tick',
  'lead.erase', 'retention.sweep',
  'credits.cycle', 'credits.alert', 'costs.reconcile', 'costs.monthly', 'money.audit',
]);
export type JobKind = z.infer<typeof JobKind>;

export const JobPayload = {
  'knowledge.ingest': z.object({ document_id: Id }),
  'knowledge.enrich': z.object({ chunk_ids: z.array(Id).min(1).max(50) }), // embeddings, spoken wording, variants
  'agent.prewarm': z.object({ agent_version_id: Id }),                      // synthesise and cache every fixed line
  'leads.ocr': z.object({ batch_id: Id, image_path: z.string() }),
  'leads.import': z.object({ batch_id: Id }),
  'calls.reap': z.object({}),                                               // every minute
  'calls.reconcile': z.object({ call_id: Id }),                             // ask Plivo for the true status and duration
  'calls.finalize': z.object({ call_id: Id }),                              // summary, next step, follow-ups
  'calls.bill': z.object({ call_id: Id }),                                  // credits and the real Plivo cost, from Plivo's own record. Queued by the database
  'message.send': z.object({ message_id: Id }),
  'webhook.deliver': z.object({ delivery_id: Id }),
  'chat.reply': z.object({ chat_id: Id }),                                   // one WhatsApp answer for everything unread
  'automations.tick': z.object({}),                                         // every minute
  'numbers.health': z.object({}),                                           // nightly, per caller ID
  'improve.evaluate': z.object({ call_id: Id }),
  'improve.cluster': z.object({ agent_id: Id }),
  'improve.propose': z.object({ cluster_id: Id }),
  'improve.regress': z.object({ proposal_id: Id }),
  'improve.experiment_tick': z.object({ experiment_id: Id }),
  'lead.erase': z.object({ tenant_id: Id, lead_id: Id }),
  'retention.sweep': z.object({}),                                          // nightly
  'credits.cycle': z.object({}),                                            // hourly: renew months (app.roll_cycles)
  'credits.alert': z.object({ level: z.enum(['low', 'zero']) }),            // tell the client's admins and the owner once. Queued by the database
  'costs.reconcile': z.object({}),                                          // hourly: replace estimates by real figures, compare bills
  'costs.monthly': z.object({ month: z.iso.date() }),                       // number rent for that month, once per number
  'money.audit': z.object({}),                                              // nightly: balances = ledgers, holds = live calls, nothing unbilled
} satisfies Record<JobKind, z.ZodType>;
export type PayloadOf<K extends JobKind> = z.infer<(typeof JobPayload)[K]>;
```

### 1.6 Self-improvement

```ts
// file: src/contracts/improve.ts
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
```

### 1.7 HTTP bodies

```ts
// file: src/contracts/api.ts
import { z } from 'zod';
import { BlockReason, HourMin, Id, IsoTime, Key, Lang, PageQuery, Phone, TenantRole, page } from './common.ts';
import { AgentSpec, FieldDef, LocalText, Mission } from './agent-spec.ts';
import { GoldenExpectation, GoldenScript, ProposalPatch } from './improve.ts';
import { CallMetrics, TurnLatency } from './turn.ts';
import { CreditAlert, Feature, LimitsPatch, PlanOverrides, SubscriptionRow } from './billing.ts';

// ---------- session ----------
export const Me = z.object({
  user_id: Id, email: z.string(), full_name: z.string(), must_change_password: z.boolean(), platform_role: z.enum(['owner', 'support']).nullable(),
  memberships: z.array(z.object({ tenant_id: Id, tenant_name: z.string(), role: TenantRole, status: z.string(), features: z.array(z.string()) })),
});
export const PasswordSet = z.object({ new_password: z.string().min(12).max(128) }); // clears must_change_password
export const PublicConfig = z.object({ supabase_url: z.string(), supabase_anon_key: z.string(), version: z.string() });

// ---------- owner panel ----------
export const Industry = z.enum(['education', 'healthcare', 'restaurant', 'real_estate', 'd2c', 'automotive', 'home_services', 'collections', 'b2b_saas', 'travel', 'other']);
export const TenantCreate = z.object({
  name: z.string().min(2).max(120), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/), industry: Industry, timezone: z.string().default('Asia/Kolkata'),
  default_language: Lang, admin: z.object({ email: z.email(), full_name: z.string().min(1), phone_e164: Phone.optional() }),
  plan_id: Id.nullable(), plan_overrides: PlanOverrides.default({}), template_key: z.string().nullable().default(null),
});
// plan_id null = "start the plan later": numbers and papers can take two weeks, and the client should not pay for them. Everything can be set up; calls need a plan.
export const TenantCreated = z.object({ tenant_id: Id, admin_user_id: Id, invite_sent: z.boolean() });
export const TenantPatch = z.object({ name: z.string().min(2), status: z.enum(['onboarding', 'active', 'suspended', 'closed']), industry: Industry,
  dlt_entity_id: z.string().nullable(), kyc_status: z.enum(['pending', 'verified', 'rejected']), reason: z.string().min(5) }).partial({
  name: true, status: true, industry: true, dlt_entity_id: true, kyc_status: true });
export const TenantRow = z.object({ id: Id, name: z.string(), slug: z.string(), industry: Industry, status: z.string(), kyc_status: z.string(), plan_name: z.string().nullable(),
  credits_left: z.number().int(), credit_alert: CreditAlert, open_request: z.boolean(), active_calls: z.number().int(), minutes_30d: z.number(), created_at: IsoTime,
  money_30d: z.object({ revenue_paise: z.number(), cost_paise: z.number(), margin_pct: z.number().nullable() }).nullable() }); // null for the `support` role
export const TenantPage = page(TenantRow);
export const TenantDetail = z.object({ tenant: TenantRow, limits: LimitsPatch.required(), subscription: SubscriptionRow.nullable(), numbers: z.array(z.lazy(() => NumberRow)), users: z.array(z.lazy(() => MemberRow)),
  go_live: z.array(z.object({ key: z.enum(['kyc', 'dlt_entity', 'number', 'a2p_declared', 'credits', 'live_agent', 'test_call']), done: z.boolean(), hint: z.string() })) });
export const TelephonyAccountCreate = z.object({ tenant_id: Id.nullable(), label: z.string().min(1), auth_id: z.string().regex(/^[A-Z0-9]{10,40}$/), auth_token: z.string().min(20),
  max_concurrent_calls: z.number().int().min(1).max(5000), calls_per_second: z.number().min(0.1).max(50),          // what Plivo confirmed for this account
  series_max: z.partialRecord(z.enum(['140', '1600', '1601']), z.number().int().min(0)) });
export const TelephonyAccountRow = TelephonyAccountCreate.omit({ auth_token: true }).extend({ id: Id, key_hint: z.string(), active_calls: z.number(), paused_until: IsoTime.nullable(),
  amount_currency: z.enum(['INR', 'USD']).nullable(), application_urls: z.object({ answer_url: z.string(), hangup_url: z.string() }) }); // pasted once into the Plivo console, for incoming calls
export const TelephonyAccountPatch = z.object({ label: z.string().min(1), auth_token: z.string().min(20), max_concurrent_calls: z.number().int().min(0).max(5000), calls_per_second: z.number().min(0.1).max(50),
  series_max: TelephonyAccountCreate.shape.series_max, amount_currency: z.enum(['INR', 'USD']) }).partial(); // a new token replaces the old secret
export const NumberCreate = z.object({ telephony_account_id: Id, tenant_id: Id.nullable(), e164: z.string().regex(/^\+[1-9]\d{3,14}$/),
  series: z.enum(['140', '1600', '1601', 'landline', 'mobile', 'tollfree']), purpose: z.enum(['promotional', 'service', 'transactional', 'inbound']),
  a2p_declared_at: z.iso.date().nullable(), carrier_dnd_scrub: z.boolean().default(false) });
// A patch schema must not inherit a .default(): Zod would fill it in and quietly overwrite the stored value.
export const NumberPatch = NumberCreate.omit({ e164: true, telephony_account_id: true }).extend({ carrier_dnd_scrub: z.boolean(), status: z.enum(['active', 'paused', 'released']) }).partial();
export const NumberRow = NumberCreate.extend({ id: Id, status: z.string(), inbound_agent_id: Id.nullable(), transfer_to_e164: Phone.nullable() });
export const NumberRouting = z.object({ inbound_agent_id: Id.nullable(), transfer_to_e164: Phone.nullable() }); // what a client admin may change
export const NumberHealth = z.object({ items: z.array(z.object({ number_id: Id, e164: z.string(), dials_7d: z.number(), answer_rate_7d: z.number().nullable(), answer_rate_prev_7d: z.number().nullable(),
  dnc_rate_7d: z.number().nullable(), short_call_rate_7d: z.number().nullable(), state: z.enum(['good', 'watch', 'tired', 'too_few_calls']), advice: z.string() })) });
export const SupportSessionCreate = z.object({ tenant_id: Id, reason: z.string().min(5) });
export const SupportSession = z.object({ id: Id, tenant_id: Id, expires_at: IsoTime });
export const PlatformOverview = z.object({ active_calls: z.number(), capacity: z.number(), calls_today: z.number(), minutes_30d: z.number(), tenants_active: z.number(),
  open_requests: z.number().int(), low_credits: z.array(z.object({ tenant_id: Id, name: z.string(), credits_left: z.number().int(), alert: CreditAlert })),
  money_month: z.object({ revenue_paise: z.number(), cost_paise: z.number(), profit_paise: z.number(), margin_pct: z.number().nullable() }).nullable(), // null for the `support` role
  providers: z.array(z.object({ name: z.string(), state: z.enum(['ok', 'degraded', 'down']), p95_ms: z.number().nullable(), error_rate: z.number() })),
  workers: z.array(z.object({ worker_id: z.string(), service: z.string(), active_calls: z.number(), capacity: z.number(), draining: z.boolean(), seen_at: IsoTime })),
  alerts: z.array(z.object({ key: z.string(), severity: z.enum(['warn', 'page']), text: z.string(), started_at: IsoTime })).default([]) });
export const ComplianceRulePatch = z.object({ earliest: HourMin, latest: HourMin, allowed_series: z.array(z.string()).min(1), requires_a2p_declaration: z.boolean(),
  inquiry_valid_days: z.number().int().min(0), dnd_valid_days: z.number().int().min(1), max_attempts_per_day: z.number().int().min(1), source_note: z.string().min(10) });
export const AuditPage = page(z.object({ id: z.number(), tenant_id: Id.nullable(), actor_user_id: Id.nullable(), actor_kind: z.string(), action: z.string(), target: z.string().nullable(), detail: z.unknown(), created_at: IsoTime }));

// ---------- team ----------
export const MemberInvite = z.object({ email: z.email(), full_name: z.string().min(1), phone_e164: Phone.optional(), role: TenantRole });
export const MemberPatch = z.object({ role: TenantRole, disabled: z.boolean(), available_for_transfer: z.boolean() }).partial();
export const MemberRow = z.object({ user_id: Id, email: z.string(), full_name: z.string(), phone_e164: Phone.nullable(), role: TenantRole, disabled: z.boolean(), available_for_transfer: z.boolean() });
export const MemberList = z.object({ items: z.array(MemberRow) });

// ---------- working hours ----------
export const Business = z.object({ name: z.string(), timezone: z.string(), work_start: HourMin, work_end: HourMin, work_days: z.array(z.number().int().min(1).max(7)).min(1), closed_dates: z.array(z.iso.date()) });
export const BusinessPatch = Business.pick({ work_start: true, work_end: true, work_days: true, closed_dates: true }).partial();

// ---------- agents ----------
export const AgentCreate = z.object({ name: z.string().min(1).max(60), direction: z.enum(['outbound', 'inbound', 'both']), template_key: z.string().nullable().default(null),
  prompt: z.string().max(20_000).nullable().default(null) }); // a natural-language brief or a pasted script such as intent.md
export const AgentRow = z.object({ id: Id, name: z.string(), direction: z.string(), status: z.string(), live_version: z.number().int().nullable(), languages: z.array(Lang),
  missions: z.array(Mission.pick({ id: true, label: true, direction: true, purpose: true })),
  calls_7d: z.number(), win_rate_7d: z.number().nullable(), quality_7d: z.number().nullable(), updated_at: IsoTime });
export const AgentList = z.object({ items: z.array(AgentRow) });
export const AgentDetail = z.object({ agent: AgentRow, draft: z.object({ version_id: Id, spec: AgentSpec, spec_hash: z.string() }).nullable(), live: z.object({ version_id: Id, version: z.number().int(), spec: AgentSpec, spec_hash: z.string() }).nullable(),
  problems: z.array(z.object({ path: z.string(), message: z.string() })) });
export const DraftSave = z.object({ spec: AgentSpec, base_hash: z.string() }); // base_hash = the `spec_hash` the editor started from; 409 conflict when the draft changed underneath
export const PublishResult = z.object({ version_id: Id, version: z.number().int(), prewarm_lines: z.number().int() });
// History for the Versions tab, newest first. `reason`: why this version was made live again (the text given to a rollback), null otherwise. `published_by_name`: a person, null for a draft or a removed user.
export const VersionRow = z.object({ id: Id, version: z.number().int(), status: z.string(), source: z.string(), spec: AgentSpec, published_at: IsoTime.nullable(), published_by_name: z.string().nullable(), reason: z.string().nullable() });
export const VersionList = z.object({ items: z.array(VersionRow) });
export const RollbackBody = z.object({ version_id: Id, reason: z.string().min(5) });
export const AgentPatch = z.object({ name: z.string().min(1).max(60), archived: z.boolean() }).partial(); // archiving is refused while a campaign or number uses it
// "Add a job" and "draft the translation" in the studio. Nothing is saved: the screen puts the answer into the draft, where a person checks it.
export const DraftHelp = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('job'), text: z.string().min(5).max(2000) }),                                                    // "remind parents three days before the fee is due"
  z.object({ kind: z.literal('translate'), from: Lang, to: Lang, texts: z.record(z.string(), z.string().max(600)).refine((m) => Object.keys(m).length <= 60) })]);
export const DraftHelpReply = z.object({ mission: Mission.nullable(), new_fields: z.array(FieldDef), texts: z.record(z.string(), z.string()), questions: z.array(z.string()) }); // texts: for `job`, new lines keyed `lines.<key>.text.<lang>`; for `translate`, the keys that were sent (a key that cannot be translated safely is left out and a question names it)
export const PreviewTurn = z.object({ version_id: Id, mission: Key, history: z.array(z.object({ role: z.enum(['agent', 'customer']), text: z.string() })).max(60), utterance: z.string().max(500), language: Lang, fields: z.record(z.string(), z.string()) });
export const PreviewTurnReply = z.object({ say: z.string(), node_id: z.string(), fields: z.record(z.string(), z.string()), outcome: z.string().nullable(), end_call: z.boolean(),
  facts: z.array(z.object({ chunk_id: Id, topic: z.string(), class: z.string() })), guardrail_hits: z.array(z.string()) });
export const WebCallCreate = z.object({ version_id: Id, mission: Key, language: Lang });   // talk to the agent from the browser, no phone number needed
export const WebCallTicket = z.object({ url: z.string().startsWith('wss://'), expires_at: IsoTime });
export const VoicePreview = z.object({ language: Lang, provider: z.enum(['sarvam', 'deepgram']), model: z.string(), voice: z.string(), pace: z.number(), text: z.string().max(300) });
export const TemplateList = z.object({ items: z.array(z.object({ key: z.string(), industry: Industry, name: z.string(), description: z.string(), direction: z.string() })) });

// ---------- knowledge ----------
export const DocumentCreate = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), title: z.string(), url: z.url({ protocol: /^https?$/ }), max_pages: z.number().int().min(1).max(30).default(10) }),
  z.object({ kind: z.literal('text'), title: z.string(), text: z.string().min(1).max(100_000) }),
  z.object({ kind: z.literal('faq'), title: z.string(), items: z.array(z.object({ question: z.string(), answer: z.string() })).min(1).max(500) }),
  z.object({ kind: z.literal('pdf'), title: z.string(), storage_path: z.string() }),
]);
export const DocumentList = z.object({ items: z.array(z.object({ id: Id, kind: z.string(), title: z.string(), status: z.string(), error: z.string().nullable(), chunks: z.number(), pending_review: z.number(), created_at: IsoTime })) });
export const ChunkSave = z.object({ class: z.enum(['verified', 'conditional', 'forbidden']), topic: Key, question: z.string().default(''), content: z.string().min(1).max(1200),
  spoken: LocalText.default({}), triggers: z.array(z.string()).default([]), approve: z.boolean() });
export const ChunkRow = ChunkSave.omit({ approve: true }).extend({ id: Id, document_id: Id.nullable(), source_quote: z.string(), approved_at: IsoTime.nullable(), variants: z.array(z.string()) });
export const ChunkPage = page(ChunkRow);
export const KnowledgeSearch = z.object({ q: z.string().min(1).max(300), language: Lang });
export const KnowledgeHits = z.object({ items: z.array(z.object({ chunk: ChunkRow, score: z.number(), locked: z.boolean() })), took_ms: z.number() });

// ---------- leads ----------
export const UploadRequest = z.object({ purpose: z.enum(['knowledge', 'lead-uploads']), files: z.array(z.object({ name: z.string(), size: z.number().int().max(25_000_000), mime: z.string() })).min(1).max(20) });
export const UploadTicket = z.object({ uploads: z.array(z.object({ path: z.string(), signed_url: z.string(), expires_at: IsoTime })) });
export const BatchCreate = z.object({ source: z.enum(['photo', 'csv', 'xlsx', 'manual']), label: z.string().default(''), storage_paths: z.array(z.string()).max(20).default([]),
  rows: z.array(z.object({ phone: z.string(), name: z.string().default(''), attributes: z.record(z.string(), z.string()).default({}) })).max(500).optional(),
  column_map: z.record(z.string(), z.string()).optional(), consent_basis: z.enum(['none', 'digital_inquiry', 'explicit', 'existing_customer']), consent_note: z.string().max(500) });
export const BatchRow = z.object({ id: Id, source: z.string(), label: z.string(), status: z.string(), counts: z.record(z.string(), z.number()), error: z.string().nullable(), created_at: IsoTime });
export const BatchPage = page(BatchRow);
export const CsvPreview = z.object({ columns: z.array(z.string()), sample: z.array(z.array(z.string())).max(10), guess: z.record(z.string(), z.string()) });
export const OcrRow = z.object({ id: Id, image_url: z.string(), bbox: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable(), raw_text: z.string(), phone_candidate: z.string().nullable(),
  phone_e164: Phone.nullable(), name: z.string(), attributes: z.record(z.string(), z.string()), digit_confidence: z.array(z.number()), confidence: z.number(), status: z.string() });
export const OcrRowPage = page(OcrRow);
export const OcrDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept'), phone: z.string(), name: z.string().default('') }), z.object({ action: z.literal('reject') })]);
export const LeadQuery = PageQuery.extend({ stage: z.string().optional(), batch_id: Id.optional(), q: z.string().max(80).optional() });
export const LeadRow = z.object({ id: Id, phone_e164: z.string(), name: z.string(), language: Lang.nullable(), attributes: z.record(z.string(), z.unknown()), stage: z.string(), consent_basis: z.string(), dnd_status: z.string(),
  last_call: z.object({ id: Id, outcome: z.string().nullable(), at: IsoTime }).nullable(), created_at: IsoTime });
export const LeadPage = page(LeadRow);
export const TimelineItem = z.object({ kind: z.enum(['created', 'call', 'message', 'booking', 'task', 'chat', 'do_not_call']), at: IsoTime, title: z.string(), detail: z.string(), ref_id: z.string().nullable() });
export const LeadDetail = z.object({ lead: LeadRow.extend({ assigned_to: Id.nullable(), consent_proof: z.string(), do_not_call: z.boolean(), in_campaigns: z.array(z.object({ id: Id, name: z.string(), state: z.string(), next_attempt_at: IsoTime.nullable() })) }),
  timeline: z.array(TimelineItem).max(200) });
export const LeadPatch = z.object({ name: z.string(), language: Lang.nullable(), stage: z.enum(['new', 'contacted', 'interested', 'booked', 'converted', 'lost', 'invalid']), attributes: z.record(z.string(), z.string()), assigned_to: Id.nullable() }).partial();
export const DncAdd = z.object({ phones: z.array(z.string()).min(1).max(5000), reason: z.enum(['caller_request', 'complaint', 'admin', 'import']) });
export const DncPage = page(z.object({ phone_e164: z.string(), reason: z.string(), created_at: IsoTime }));
export const DndImport = z.object({ rows: z.array(z.object({ phone: z.string(), blocked: z.boolean() })).min(1).max(50_000), checked_at: IsoTime });
export const DndImportResult = z.object({ ok: z.literal(true), updated: z.number().int(), ignored: z.number().int() });
export const LeadSourceCreate = z.object({ kind: z.enum(['generic', 'meta_lead_ads', 'google_ads', 'website_form']), label: z.string(), campaign_id: Id.nullable(), field_map: z.record(z.string(), z.string()), app_secret: z.string().optional(),
  page_access_token: z.string().optional() }); // meta_lead_ads needs both: its webhook carries only a leadgen_id, the answers are fetched
export const LeadSourceCreated = z.object({ id: Id, ingest_url: z.string() }); // the token is shown once
export const LeadSourcePatch = z.object({ label: z.string(), campaign_id: Id.nullable(), field_map: z.record(z.string(), z.string()), enabled: z.boolean(), new_token: z.literal(true) }).partial(); // new_token: the old address stops working
export const GenericLead = z.object({ external_id: z.string().max(200).optional(), phone: z.string(), name: z.string().default(''), language: Lang.optional(), submitted_at: IsoTime.optional(), attributes: z.record(z.string(), z.string()).default({}) });

// ---------- campaigns ----------
export const CampaignSave = z.object({
  name: z.string().min(1).max(120), kind: z.enum(['bulk', 'instant', 'automation']).default('bulk'), mission: Key, // the server copies `purpose` from the mission
  brief: z.string().max(4000).default(''),
  agent_id: Id, phone_number_id: Id, priority: z.number().int().min(1).max(9).default(5), max_concurrent: z.number().int().min(1), timezone: z.string().default('Asia/Kolkata'),
  window_start: HourMin, window_end: HourMin, days_of_week: z.array(z.number().int().min(1).max(7)).min(1), blackout_dates: z.array(z.iso.date()).default([]),
  retry_policy: z.object({ max_attempts: z.number().int().min(1).max(8), no_answer_min: z.array(z.number().int().min(5)), busy_min: z.array(z.number().int().min(5)), failed_min: z.array(z.number().int().min(5)) }),
  starts_at: IsoTime.nullable(), ends_at: IsoTime.nullable(),
  pilot_size: z.number().int().min(1).max(500).nullable().default(20),      // "Try with 20 people first": pauses until someone presses Continue
  max_new_per_day: z.number().int().min(1).nullable().default(null),        // no more new people a day than the team can follow up
  missed_call_template_id: Id.nullable().default(null),
  // Lists are called in the order given: the first list is batch 1 (campaign_leads.wave = 1), the second is batch 2, and so on.
  audience: z.object({ batch_ids: z.array(Id).max(50), stages: z.array(z.string()), lead_ids: z.array(Id).max(5000) }).partial(),
});
export const CampaignWindow = z.object({ start: HourMin, end: HourMin, clamped: z.boolean() });
export const CampaignCreated = z.object({ id: Id, window: CampaignWindow });
export const CampaignUpdated = z.object({ ok: z.literal(true), window: CampaignWindow });
export const CampaignPreview = z.object({ total: z.number(), callable_now: z.number(), blocked: z.array(z.object({ reason: BlockReason, count: z.number() })),
  window: CampaignWindow,
  eta: z.object({ throughput_per_min: z.number(), first_pass_minutes: z.number(), finishes_at: IsoTime.nullable(), limited_by: z.enum(['concurrency', 'rate', 'window', 'credits']) }),
  credits: z.object({ low: z.number().int(), high: z.number().int(), available: z.number().int(), enough: z.boolean() }) }); // enough = available >= high
export const CampaignRow = z.object({ id: Id, name: z.string(), kind: z.string(), mission: Key, purpose: z.string(), status: z.string(), pause_reason: z.string().nullable(), agent_id: Id, total: z.number(), pending: z.number(), active: z.number(), done: z.number(), blocked: z.number(), wins: z.number(), connect_rate: z.number().nullable(), eta_at: IsoTime.nullable(), created_at: IsoTime });
export const CampaignPage = page(CampaignRow);
export const CampaignDetail = z.object({ campaign: CampaignRow, settings: CampaignSave, outcomes: z.array(z.object({ key: z.string(), label: z.string(), count: z.number() })),
  credits_used: z.number().int(),
  waiting: z.array(z.object({ reason: z.enum(['first_call', 'no_answer', 'busy', 'failed', 'callback', 'line_dropped']), count: z.number(), next_at: IsoTime.nullable() })), // the retry breakdown
  batches: z.array(z.object({ wave: z.number().int(), label: z.string(), total: z.number(), done: z.number() })), blocked: z.array(z.object({ reason: z.string(), count: z.number() })),
  pilot: z.object({ size: z.number().int(), called: z.number().int(), answered: z.number().int(), wins: z.number().int(), to_listen: z.array(Id).max(5) }).nullable() });
export const CampaignAction = z.object({ action: z.enum(['launch', 'pause', 'resume', 'cancel']) });

// ---------- calls ----------
export const CallNow = z.object({ agent_id: Id, mission: Key, phone_number_id: Id, phone: z.string(), name: z.string().default(''), consent_basis: z.enum(['digital_inquiry', 'explicit', 'existing_customer']), consent_note: z.string().min(3) });
export const CallQuery = PageQuery.extend({ lead_id: Id.optional(), campaign_id: Id.optional(), agent_id: Id.optional(), outcome: z.string().optional(), status: z.string().optional(), from: IsoTime.optional(), to: IsoTime.optional(), q: z.string().optional() });
export const CallRow = z.object({ id: Id, direction: z.string(), customer_phone: z.string(), lead_name: z.string().nullable(), status: z.string(), outcome: z.string().nullable(), language: Lang.nullable(), intent: z.string().nullable(),
  interest_score: z.number().nullable(), summary: z.string().nullable(), duration_sec: z.number().nullable(), quality: z.number().nullable(), agent_name: z.string(), mission: z.string(), campaign_name: z.string().nullable(), created_at: IsoTime });
export const CallPage = page(CallRow);
export const TurnRow = z.object({ seq: z.number(), role: z.string(), text: z.string(), language: z.string().nullable(), node_id: z.string().nullable(), interrupted: z.boolean(), guardrail_hits: z.array(z.string()),
  facts: z.array(z.object({ chunk_id: Id, topic: z.string() })), latency: TurnLatency.nullable(), started_ms: z.number() });
// How well the call went. Token counts, provider names and prices stay inside.
export const CallQuality = CallMetrics.pick({ turns: true, first_audio_p50: true, first_audio_p95: true, content_p50: true, content_p95: true, barge_ins: true, false_barge_ins: true,
  guardrail_hits: true, agent_talk_ms: true, customer_talk_ms: true });
export const CallDetail = z.object({ call: CallRow, fields: z.record(z.string(), z.unknown()), unsure_fields: z.array(z.string()), turns: z.array(TurnRow), recording_url: z.string().nullable(), quality: CallQuality.nullable(), peaks: z.unknown().nullable(), credits_used: z.number().int().nullable(), evaluation: z.unknown().nullable(), error: z.string().nullable() }); // error: plain words for a person, never a provider's text
export const CallFieldsFix = z.object({ fields: z.record(Key, z.string()) }); // a person corrects what was noted; clears those keys from unsure_fields
export const CallCommand = z.discriminatedUnion('command', [
  z.object({ command: z.literal('hangup') }), z.object({ command: z.literal('transfer'), to: Phone.optional() }), z.object({ command: z.literal('whisper'), text: z.string().min(1).max(300) }),
  z.object({ command: z.literal('say_line'), line: Key }), z.object({ command: z.literal('monitor_start') }), z.object({ command: z.literal('monitor_stop') })]);
export const CallCommandRow = z.object({ id: z.string(), command: z.string(), args: z.record(z.string(), z.unknown()), handled_at: IsoTime.nullable(), result: z.string().nullable(), created_at: IsoTime });
export const CallCommandReply = z.object({ ok: z.literal(true), id: z.string(), handled_at: IsoTime.nullable(), result: z.string().nullable() });
export const CallCommandList = z.object({ items: z.array(CallCommandRow) });
// last_text is null for telecallers and viewers: words of a live call are for admins and supervisors (ADR-028).
export const LiveCalls = z.object({ items: z.array(CallRow.extend({ answered_at: IsoTime.nullable(), node_id: z.string().nullable(), last_text: z.string().nullable(),
  agent_id: Id.optional(), transfer_user_id: Id.nullable().optional(), transfer_reason: z.string().nullable().optional(), last_turn_at: IsoTime.nullable().optional(), needs_person: z.string().nullable().optional() })), capacity: z.number(), active: z.number() });

// ---------- calendar, messages, webhooks ----------
export const CalendarSave = z.object({ name: z.string(), timezone: z.string(), slot_minutes: z.number().int().min(5).max(480), capacity: z.number().int().min(1), weekly_hours: z.record(z.string().regex(/^[1-7]$/), z.array(z.tuple([HourMin, HourMin]))), closed_dates: z.array(z.iso.date()) });
export const SlotQuery = z.object({ from: IsoTime, to: IsoTime });
export const SlotList = z.object({ items: z.array(z.object({ starts_at: IsoTime, free: z.number().int() })) });
export const AppointmentPage = page(z.object({ id: Id, starts_at: IsoTime, status: z.string(), lead_name: z.string().nullable(), phone: z.string().nullable(), call_id: Id.nullable(), party_size: z.number(), details: z.unknown() }));
export const AppointmentSave = z.object({ calendar_id: Id, starts_at: IsoTime, party_size: z.number().int().min(1).max(500).default(1), phone: z.string(), name: z.string().default(''), note: z.string().max(500).default('') });
export const AppointmentPatch = z.object({ status: z.enum(['confirmed', 'canceled', 'no_show', 'completed']), starts_at: IsoTime }).partial(); // a move checks for room like a new booking
export const MessageTemplateSave = z.object({ channel: z.enum(['whatsapp', 'sms']), name: z.string(), language: z.string(), body: z.string().max(1024), variables: z.array(Key), dlt_template_id: z.string().nullable() });
export const WebhookSave = z.object({ url: z.url({ protocol: /^https$/ }), events: z.array(z.enum(['call.completed', 'booking.created', 'lead.updated', 'campaign.completed', 'call.transferred', 'task.created'])).min(1), enabled: z.boolean() });
export const WebhookCreated = z.object({ id: Id, signing_secret: z.string() });
export const DeliveryPage = page(z.object({ id: Id, event: z.string(), status: z.string(), attempts: z.number(), response_status: z.number().nullable(), response_body: z.string().nullable(), created_at: IsoTime }));
export const IntegrationList = z.object({ items: z.array(z.object({ kind: z.string(), hint: z.string(), connected_at: IsoTime })) }); // never the secret itself
export const IntegrationSave = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('whatsapp_cloud'), phone_number_id: z.string(), access_token: z.string(), app_secret: z.string() }),
  z.object({ kind: z.literal('sms_plivo'), sender_id: z.string(), dlt_entity_id: z.string() })]);
export const ItemList = z.object({ items: z.array(z.unknown()) });

// ---------- follow-up list ----------
export const TaskKind = z.enum(['hot_lead', 'callback', 'question', 'complaint', 'ticket', 'check_result']);
export const TaskQuery = PageQuery.extend({ status: z.enum(['open', 'done', 'dismissed']).default('open'), mine: z.stringbool().default(false), kind: TaskKind.optional() });
export const TaskRow = z.object({ id: Id, kind: TaskKind, title: z.string(), detail: z.string(), urgent: z.boolean(), status: z.string(), lead: z.object({ id: Id, name: z.string(), phone_e164: z.string() }).nullable(),
  call_id: Id.nullable(), assigned_to: Id.nullable(), due_at: IsoTime, created_at: IsoTime });
export const TaskPage = page(TaskRow);
export const TaskPatch = z.object({ status: z.enum(['open', 'done', 'dismissed']), assigned_to: Id.nullable(), due_at: IsoTime }).partial();

// ---------- custom actions: the client's own system, during a call ----------
export const ActionParam = z.object({ key: Key, label: z.string().min(1).max(120), from: z.enum(['customer', 'caller_phone', 'field']), field: Key.nullable().default(null), required: z.boolean().default(true) });
export const CustomActionSave = z.object({
  key: Key, description: z.string().min(5).max(300), method: z.enum(['GET', 'POST']), url: z.url({ protocol: /^https$/ }), // {param} placeholders are URL-encoded
  auth: z.object({ header: z.string().regex(/^[A-Za-z0-9-]{1,60}$/), value: z.string().min(1) }).nullable(),               // stored encrypted, never returned
  params: z.array(ActionParam).max(6), reply_map: z.record(Key, z.string().regex(/^[A-Za-z0-9_.[\]]{1,120}$/)).refine((m) => Object.keys(m).length >= 1 && Object.keys(m).length <= 8),
  changes_data: z.boolean(), enabled: z.boolean(),
});
export const CustomActionList = z.object({ items: z.array(CustomActionSave.omit({ auth: true }).extend({ id: Id, has_auth: z.boolean(), last_error: z.string().nullable() })) });
export const ActionTest = z.object({ values: z.record(Key, z.string()) });
export const ActionTestResult = z.object({ ok: z.boolean(), took_ms: z.number(), http_status: z.number().nullable(), seen_by_agent: z.record(z.string(), z.string()), error: z.string().nullable() });

// ---------- automations: "when this happens, call them" ----------
const Minutes = z.number().int().min(5).max(60 * 24 * 60);
export const AutomationConfig = z.discriminatedUnion('trigger', [
  z.object({ trigger: z.literal('before_booking'), minutes: Minutes, calendar_ids: z.array(Id).default([]) }),             // empty = every calendar
  z.object({ trigger: z.literal('after_booking'), minutes: Minutes, calendar_ids: z.array(Id).default([]) }),              // feedback call
  z.object({ trigger: z.literal('booking_no_show'), minutes: Minutes }),
  z.object({ trigger: z.literal('date_field'), field: Key, days: z.number().int().min(-60).max(60), at: HourMin }),        // fee due, renewal, service due. Negative = after the date
  z.object({ trigger: z.literal('stage_reached'), stage: z.enum(['contacted', 'interested', 'booked', 'converted', 'lost']), minutes: Minutes }),
]);
export const AutomationSave = z.object({ name: z.string().min(1).max(120), config: AutomationConfig, campaign_id: Id, enabled: z.boolean() });
export const AutomationList = z.object({ items: z.array(AutomationSave.extend({ id: Id, added_7d: z.number(), last_run_at: IsoTime.nullable() })) });
export const AutomationPreview = z.object({ next_7_days: z.number(), sample: z.array(z.object({ name: z.string(), at: IsoTime, because: z.string() })).max(5) });

// ---------- WhatsApp conversations ----------
export const ChatRow = z.object({ id: Id, lead: z.object({ id: Id, name: z.string(), phone_e164: z.string() }), status: z.enum(['agent', 'human', 'closed']), last_text: z.string(), last_at: IsoTime, can_reply_until: IsoTime });
export const ChatPage = page(ChatRow);
export const ChatDetail = z.object({ chat: ChatRow, messages: z.array(z.object({ id: z.number(), role: z.enum(['agent', 'customer', 'person']), text: z.string(), at: IsoTime })) });
export const ChatPatch = z.object({ status: z.enum(['agent', 'human', 'closed']) }); // "I'll take over" / "Give back to the agent"
export const ChatSend = z.object({ text: z.string().min(1).max(1000) });             // only within 24 hours of the customer's last message

// ---------- analytics and improvement ----------
export const AnalyticsQuery = z.object({ from: z.iso.date(), to: z.iso.date(), agent_id: Id.optional(), campaign_id: Id.optional() });
export const Analytics = z.object({
  totals: z.object({ dials: z.number(), connected: z.number(), conversations: z.number(), wins: z.number(), minutes: z.number(), credits: z.number().int(), credits_per_win: z.number().nullable() }),
  funnel: z.array(z.object({ step: z.string(), count: z.number() })), by_day: z.array(z.object({ day: z.string(), dials: z.number(), connected: z.number(), wins: z.number() })),
  by_hour: z.array(z.object({ hour: z.number(), dials: z.number(), connect_rate: z.number() })), outcomes: z.array(z.object({ key: z.string(), count: z.number() })),
  by_mission: z.array(z.object({ agent_id: Id, mission: z.string(), label: z.string(), conversations: z.number(), wins: z.number(), credits_per_win: z.number().nullable() })),
  intents: z.array(z.object({ key: z.string(), count: z.number() })), objections: z.array(z.object({ id: z.string(), count: z.number(), won_after: z.number() })), top_questions: z.array(z.object({ topic: z.string(), count: z.number(), answered: z.boolean() })),
  latency: z.object({ first_audio_p50: z.number().nullable(), first_audio_p95: z.number().nullable(), content_p50: z.number().nullable(), content_p95: z.number().nullable() }), quality_avg: z.number().nullable(),
});
export const ProposalRow = z.object({ id: Id, agent_id: Id, kind: z.string(), title: z.string(), rationale: z.string(), patch: ProposalPatch, status: z.string(), needs_fact: z.boolean(),
  evidence: z.array(z.object({ call_id: Id, turn_seq: z.number(), text: z.string() })), regression: z.unknown().nullable(), experiment: z.unknown().nullable(), created_at: IsoTime });
export const ProposalPage = page(ProposalRow);
export const ProposalDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('answer_fact'), answer: z.string().min(1).max(1200), class: z.enum(['verified', 'conditional', 'forbidden']), triggers: z.array(z.string()).default([]) }),
  z.object({ action: z.literal('approve'), rollout: z.enum(['canary', 'full']) }), z.object({ action: z.literal('reject'), reason: z.string().min(3) }), z.object({ action: z.literal('rollback'), reason: z.string().min(3) })]);
export const EvaluationVerdict = z.object({ verdict: z.enum(['agree', 'disagree']), note: z.string().max(1000).default('') });
export const GoldenSave = z.object({ name: z.string().min(1), mode: z.enum(['scripted', 'persona']), language: Lang, script: GoldenScript, expectations: z.array(GoldenExpectation).min(1), critical: z.boolean(), enabled: z.boolean() });
export const GoldenFromCall = z.object({ call_id: Id, name: z.string().min(1) }); // fills a scripted test from a real call, with names and numbers replaced
```

### 1.8 Events we send

```ts
// file: src/contracts/events.ts
import { z } from 'zod';
import { Id, IsoTime, Lang } from './common.ts';

// Supabase Realtime broadcast, private channel `tenant:<tenant_id>:live`: every member may join, so it never carries what a customer said.
export const LiveEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('call.state'), call_id: Id, status: z.string(), outcome: z.string().nullable(), at: IsoTime }),
  z.object({ type: z.literal('task.created'), task_id: Id, kind: z.string(), urgent: z.boolean(), assigned_to: Id.nullable() }),
  z.object({ type: z.literal('chat.updated'), chat_id: Id }),
  z.object({ type: z.literal('campaign.progress'), campaign_id: Id, pending: z.number(), active: z.number(), done: z.number(), wins: z.number() }),
  z.object({ type: z.literal('credits.updated'), alert: z.enum(['none', 'low', 'zero']) }),           // the page then reloads GET /api/v1/credits
  z.object({ type: z.literal('batch.progress'), batch_id: Id, status: z.string(), counts: z.record(z.string(), z.number()) }),
  z.object({ type: z.literal('document.updated'), agent_id: Id, document_id: Id, status: z.string() }),         // a document of the Business Brain changed state; the page then reloads GET /api/v1/agents/:id/documents (P1-12)
]);
export type LiveEvent = z.infer<typeof LiveEvent>;
// Private channel `tenant:<tenant_id>:monitor`: admins and supervisors only.
export const MonitorEvent = z.object({ type: z.literal('call.turn'), call_id: Id, seq: z.number(), role: z.string(), text: z.string(), node_id: z.string().nullable(), at: IsoTime });
export type MonitorEvent = z.infer<typeof MonitorEvent>;
// Private channel `platform:live`: the platform owner only.
export const OwnerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('credit.request'), request_id: Id, tenant_id: Id, tenant_name: z.string(), credits: z.number().int().nullable() }),
  z.object({ type: z.literal('credit.alert'), tenant_id: Id, tenant_name: z.string(), level: z.enum(['low', 'zero']) }),
  z.object({ type: z.literal('alert'), key: z.string(), severity: z.enum(['info', 'warn', 'page']), text: z.string() }),
]);
export type OwnerEvent = z.infer<typeof OwnerEvent>;
// Private channel `call:<tenant_id>:<call_id>:audio`, only while a supervisor listens: one 200 ms mixed-down frame per message.
export const AudioEvent = z.object({ seq: z.number().int(), pcm8k_b64: z.string() });

// Outbound webhook body. Header: X-Signature: t=<unix seconds>,v1=<hex hmac_sha256(secret, `${t}.${rawBody}`)>
export const WebhookEnvelope = z.object({ id: Id, type: z.string(), created_at: IsoTime, tenant_id: Id, data: z.record(z.string(), z.unknown()) });
export const CallCompletedData = z.object({
  call_id: Id, direction: z.string(), phone: z.string(), lead: z.object({ id: Id.nullable(), name: z.string().nullable() }), campaign_id: Id.nullable(), agent_id: Id, mission: z.string(),
  status: z.string(), outcome: z.string().nullable(), intent: z.string().nullable(), interest_score: z.number().nullable(), summary: z.string().nullable(), next_action: z.string().nullable(),
  language: Lang.nullable(), fields: z.record(z.string(), z.unknown()), duration_sec: z.number().nullable(), started_at: IsoTime.nullable(),
});
```

### 1.9 Plans, credits, real cost

Two audiences, never mixed in one schema. **Client schemas hold credits. Owner schemas hold rupees we pay and earn.** The only prices a client sees are its own plan price and the credit packs.

```ts
// file: src/contracts/billing.ts
import { z } from 'zod';
import { Id, IsoTime, Lang, Ok, Phone, page } from './common.ts';

const Count = z.number().int().min(0);
const Paise = z.number().int().min(0);
const Day = z.iso.date();

// ---------- what a client may do: copied into tenant_limits ----------
export const Feature = z.enum(['campaigns', 'inbound', 'ocr', 'whatsapp', 'sms', 'webhooks', 'self_improvement', 'api_ingest', 'automations', 'custom_actions', 'whatsapp_chat']);
export const LimitsPatch = z.object({
  max_concurrent_calls: z.number().int().min(0).max(1000), inbound_reserved_lines: Count, max_daily_calls: Count, max_agents: Count, max_users: z.number().int().min(1), max_leads: Count,
  max_call_seconds: z.number().int().min(60).max(900), languages: z.array(Lang).min(1), features: z.array(Feature), recording_retention_days: z.number().int().min(1).max(730),
}).partial();

// ---------- plans (owner) ----------
export const PlanTerms = z.object({
  monthly_price_paise: Paise, monthly_credits: Count, rollover_credits_cap: Count,
  pulse_seconds: z.union([z.literal(15), z.literal(30), z.literal(60)]), credits_per_pulse: z.number().int().min(1).max(100),
  credits_per_ocr_page: Count, credits_per_whatsapp: Count, credits_per_sms: Count, credits_per_chat_reply: Count,
});
export const PlanSave = PlanTerms.extend({ key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), name: z.string().min(2).max(60), limits: LimitsPatch,
  target_margin_pct: z.number().int().min(0).max(100), internal_note: z.string().max(1000), active: z.boolean() }); // always the whole plan, so nothing is filled in by accident
export const PlanRow = PlanSave.extend({ id: Id, clients: Count, updated_at: IsoTime, cost_per_minute_paise: z.number().nullable() }); // our measured cost of a connected minute for the clients on it, last 30 days; null before any minute
export const PlanList = z.object({ items: z.array(PlanRow) });
export const PlanOverrides = PlanTerms.partial().extend({ limits: LimitsPatch.optional() }).strict(); // "Growth, but 12 lines and 5,000 credits"
export const PlanAssign = z.object({ plan_id: Id, overrides: PlanOverrides.default({}), when: z.enum(['now', 'next_cycle']) });
export const PlanAssigned = z.object({ result: z.enum(['started', 'scheduled', 'unchanged']) });
export const SubscriptionPatch = z.object({ auto_renew: z.boolean(), inbound_zero_mode: z.enum(['grace', 'message']), inbound_grace_credits: z.number().int().min(0).max(1000), resume_after_credits: z.boolean() }).partial();
export const SubscriptionRow = PlanTerms.extend({ plan_id: Id, plan_name: z.string(), status: z.enum(['active', 'past_due', 'ended']), overrides: PlanOverrides,
  cycle_start: Day, cycle_end: Day, next_plan_id: Id.nullable(), monthly_left: Count, extra_left: z.number().int(), reserved: Count }).extend(SubscriptionPatch.required().shape);

// ---------- credits (client) ----------
export const CreditAlert = z.enum(['none', 'low', 'zero']);
export const CreditKind = z.enum(['monthly_grant', 'monthly_expire', 'topup', 'adjustment', 'refund', 'call', 'ocr', 'whatsapp', 'sms', 'chat']);
export const RequestRow = z.object({ id: Id, credits: Count.nullable(), note: z.string(), resume_campaigns: z.boolean(), status: z.enum(['open', 'approved', 'declined', 'canceled']),
  granted_credits: Count.nullable(), reply: z.string(), requested_by_name: z.string(), created_at: IsoTime, decided_at: IsoTime.nullable() });
export const CreditsSummary = z.object({ // everything the credits bar, Home and the credits page need, in one small reply
  plan_name: z.string().nullable(), status: z.enum(['active', 'past_due', 'ended', 'not_started']), monthly_price_paise: Paise.nullable(),
  monthly_credits: Count, monthly_left: Count, extra_left: z.number().int(), in_use: Count, available: z.number().int(), used_this_month: Count, // available = monthly + extra - in use
  renews_on: Day.nullable(), next_plan_name: z.string().nullable(), alert: CreditAlert,
  est_calls_left: Count.nullable(), est_minutes_left: Count, days_left: Count.nullable(),  // calls: from this client's own average; null until 20 calls are settled
  terms: PlanTerms.omit({ monthly_price_paise: true, monthly_credits: true }).nullable(), limits: LimitsPatch.required(), active_calls: Count, calls_today: Count,
  contact: z.object({ whatsapp: Phone.nullable(), phone: Phone.nullable(), email: z.string().nullable(), payment_note: z.string() }),
  packs: z.array(z.object({ credits: z.number().int().min(1), price_paise: Paise })), open_request: RequestRow.nullable(),
});
export const CreditUsageQuery = z.object({ from: Day, to: Day, by: z.enum(['agent', 'campaign', 'mission', 'channel', 'day']) });
export const CreditUsage = z.object({ total: Count, items: z.array(z.object({ key: z.string(), label: z.string(), credits: Count, calls: Count, minutes: z.number() })) }); // items add up to total, always
export const CreditHistoryQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), kind: CreditKind.optional(), from: Day.optional(), to: Day.optional() });
export const CreditHistory = page(z.object({ id: z.number(), at: IsoTime, kind: CreditKind, bucket: z.enum(['monthly', 'extra']), credits: z.number().int(), note: z.string(),
  call_id: Id.nullable(), what: z.string() })); // what = "Call with Ravi, 2 min 10 s", "Photo register.jpg", "Extra credits"
export const CreditAsk = z.object({ credits: z.number().int().min(1).max(10_000_000).nullable(), note: z.string().max(500).default(''), resume_campaigns: z.boolean().default(true) }); // null = "please contact me"

// ---------- credits (owner) ----------
export const OwnerRequestRow = RequestRow.extend({ tenant_id: Id, tenant_name: z.string(), plan_name: z.string(), credits_left: z.number().int(), used_30d: Count, suggested_price_paise: Paise.nullable(),
  contact_phone: Phone.nullable(), paused_campaigns: Count });
export const OwnerRequestPage = page(OwnerRequestRow);
const Payment = { amount_paise: Paise, gst_paise: Paise.default(0), invoice_no: z.string().max(60).nullable().default(null), payment_ref: z.string().max(80).nullable().default(null), paid: z.boolean() };
export const RequestDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), credits: z.number().int().min(1), ...Payment, reply: z.string().max(300).default('') }),
  z.object({ action: z.literal('decline'), reply: z.string().min(3).max(300) })]);
export const CreditGrant = z.object({ kind: z.enum(['topup', 'adjustment', 'refund']), credits: z.number().int(), ...Payment, amount_paise: z.number().int(), ref: z.string().min(3).max(80), note: z.string().max(300).default('') })
  .refine((g) => g.credits !== 0 || g.amount_paise !== 0, 'nothing to add');
export const GrantResult = z.object({ added: z.boolean(), credits_left: z.number().int(), resumed_campaigns: Count }); // added false = this reference was used before
export const RevenueRow = z.object({ id: z.number(), tenant_id: Id, tenant_name: z.string(), kind: z.enum(['subscription', 'topup', 'adjustment', 'refund']), amount_paise: z.number().int(), gst_paise: z.number().int(), on_date: Day,
  invoice_no: z.string().nullable(), payment_ref: z.string().nullable(), paid_at: IsoTime.nullable(), canceled_at: IsoTime.nullable(), note: z.string() });
export const RevenueQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), tenant_id: Id.optional(), unpaid: z.stringbool().default(false) });
export const RevenuePage = page(RevenueRow);
export const RevenuePatch = z.object({ invoice_no: z.string().max(60), payment_ref: z.string().max(80), paid: z.literal(true), canceled: z.literal(true), note: z.string().max(300) }).partial(); // paid and canceled only go one way
export const RevenuePatched = Ok.extend({ note: z.string() }); // cancelling an invoice never takes credits back; the note says so, and is empty for other changes
export const PlatformSettings = z.object({ contact_whatsapp: Phone.nullable(), contact_phone: Phone.nullable(), contact_email: z.email().nullable(), payment_note: z.string().max(500),
  low_credit_pct: z.number().int().min(1).max(90), credit_packs: z.array(z.object({ credits: z.number().int().min(1), price_paise: Paise })).max(6) });

// ---------- real cost (owner only) ----------
export const CostPurpose = z.enum([
  'call', 'transfer_leg', 'number_rental',                                                     // Plivo
  'stt_live', 'tts_live', 'tts_prewarm', 'voice_preview',                                      // Sarvam, Deepgram
  'voice_turn', 'voice_hedge', 'voice_speculative_wasted', 'voice_warm',                       // LLM during a call
  'call_finalize', 'llm_judge', 'cluster_embed', 'improve_propose', 'replay',                  // LLM after it
  'ocr_reader_1', 'ocr_reader_2', 'ocr_arbiter',
  'knowledge_builder', 'knowledge_enrich', 'query_embed', 'agent_draft', 'preview_chat', 'whatsapp_reply',
  'message',                                                                                   // one WhatsApp or SMS template
]);
export type CostPurpose = z.infer<typeof CostPurpose>;
export const CostEvent = z.object({
  idempotency_key: z.string().min(5).max(200),                                                 // table in docs/05 §8.3
  tenant_id: Id.nullable(), call_id: Id.nullable().default(null), campaign_id: Id.nullable().default(null), agent_id: Id.nullable().default(null),
  provider: z.enum(['plivo', 'sarvam', 'deepgram', 'openrouter', 'meta']), service: z.enum(['telephony', 'number', 'stt', 'tts', 'llm', 'embedding', 'message']),
  purpose: CostPurpose, model: z.string().default(''), quantity: z.number().min(0).default(0), tokens_in: Count.default(0), tokens_cached: Count.default(0), tokens_out: Count.default(0),
  cost_paise: z.number().min(0).nullable().default(null), usd_micros: Count.nullable().default(null), source: z.enum(['provider_reported', 'computed', 'estimated']),
  raw_amount: z.string().nullable().default(null), occurred_at: IsoTime,
}).refine((e) => (e.cost_paise === null) !== (e.usd_micros === null), 'exactly one of cost_paise and usd_micros');
export type CostEvent = z.infer<typeof CostEvent>;
export type CostEventIn = z.input<typeof CostEvent>;

export const CostQuery = z.object({ from: Day, to: Day, tenant_id: Id.optional() });            // both days included, days in India
export const Pnl = z.object({
  revenue: z.object({ subscriptions_paise: z.number(), topups_paise: z.number(), unpaid_paise: z.number(), total_paise: z.number() }),
  cost: z.object({ providers_paise: z.number(), hosting_paise: z.number(), estimated_paise: z.number(), total_paise: z.number() }),
  profit_paise: z.number(), margin_pct: z.number().nullable(), minutes: z.number(), cost_per_minute_paise: z.number().nullable(),
  providers: z.array(z.object({ provider: z.string(), service: z.string(), item: z.string(), quantity: z.number(), unit: z.string(), tokens_in: z.number(), tokens_cached: z.number(), tokens_out: z.number(),
    cost_paise: z.number(), usd_micros: z.number().nullable(), estimated_pct: z.number() })),
  purposes: z.array(z.object({ purpose: CostPurpose, cost_paise: z.number(), events: z.number() })),
  clients: z.array(z.object({ tenant_id: Id.nullable(), name: z.string(), revenue_paise: z.number(), cost_paise: z.number(), hosting_paise: z.number(), profit_paise: z.number(), margin_pct: z.number().nullable(),
    target_margin_pct: z.number().nullable(), minutes: z.number() })), // tenant_id null = "Our own tests"
  by_day: z.array(z.object({ day: Day, revenue_paise: z.number(), cost_paise: z.number() })),
});
export const CallCost = z.object({ call_id: Id, credits_used: Count.nullable(), revenue_share_paise: z.number().nullable(), total_paise: z.number(), complete: z.boolean(), // complete = no estimate left
  items: z.array(z.object({ purpose: CostPurpose, provider: z.string(), model: z.string(), events: z.number(), quantity: z.number(), unit: z.string(), tokens_in: z.number(), tokens_cached: z.number(), tokens_out: z.number(),
    cost_paise: z.number(), usd_micros: z.number().nullable(), usd_inr_rate: z.number().nullable(), source: z.string() })) });
export const RateSave = z.object({ provider: z.string(), service: CostEvent.shape.service, item: z.string().min(1), unit: z.enum(['minute', 'second', '1k_chars', 'month', 'message', '1m_tokens_in', '1m_tokens_cached', '1m_tokens_out']),
  price_paise: z.number().min(0).nullable(), price_usd_micros: Count.nullable(), effective_from: Day, source_note: z.string().min(5) }).refine((r) => (r.price_paise === null) !== (r.price_usd_micros === null), 'one price');
export const RateList = z.object({ items: z.array(z.object({ id: Id, ...RateSave.shape })), fx: z.array(z.object({ day: Day, usd_inr: z.number(), source: z.string() })) });
export const FxSave = z.object({ day: Day, usd_inr: z.number().min(40).max(400), source: z.string().min(3) });
export const InfraSave = z.object({ month: z.string().regex(/^\d{4}-\d{2}-01$/), vendor: z.string().min(2), label: z.string().default(''), amount_paise: Paise, invoice_ref: z.string().default('') });
export const InfraList = z.object({ items: z.array(InfraSave.extend({ id: Id })) });
export const BillSave = z.object({ provider: CostEvent.shape.provider, period_start: Day, period_end: Day, invoice_no: z.string().min(1), amount_paise: Paise, gst_paise: Paise.default(0), note: z.string().max(500).default('') });
export const BillRow = BillSave.extend({ id: Id, our_paise: z.number().nullable(), difference_paise: z.number().nullable(), status: z.enum(['open', 'matched', 'mismatch']) });
export const BillList = z.object({ items: z.array(BillRow) });
export const Leak = z.object({ key: z.enum(['speculation_wasted', 'silent_calls', 'long_calls', 'ocr_failures', 'negative_margin', 'below_target_margin', 'estimates_old', 'cost_without_client', 'provider_jump']),
  severity: z.enum(['watch', 'act']), tenant_id: Id.nullable(), text: z.string(), lost_paise: z.number().nullable(), calls: z.array(Id).max(20) });
export const LeakList = z.object({ items: z.array(Leak) });
```

## 2. Authentication and RBAC

| Surface | Auth | Notes |
|---|---|---|
| `/api/v1/*` | `Authorization: Bearer <Supabase access token>` verified against the project JWKS; `X-Tenant-Id: <uuid>` on tenant routes | Membership is checked by the API **and** by RLS |
| `/api/v1/owner/*` | same token, and the user is in `platform_admins` | `support` may read and open support sessions; only `owner` sees prices, costs and margins, and writes money, limits and compliance rules |
| `/hooks/leads/:token` | 32-byte random token, stored as SHA-256; plus provider signature where one exists | |
| `/plivo/:account/*` | `X-Plivo-Signature-V3` + `X-Plivo-Signature-V3-Nonce`, checked with that account's auth token (§5.1). Wrong or missing: 403, nothing read | An unknown account id gets the same 403 |
| WebSocket `/media/:token` | token = `<call_id>.<exp>.<hmac>` (phone) or `w.<version_id>.<mission>.<exp>.<hmac>` (browser test call), valid 120 s, compared in constant time. The handshake signature is checked as well (§5.1). Single use is enforced by the database (§5), because the ticket and the socket can land on different instances | The token is in the path: Plivo does not document query strings on stream URLs |
| `/healthz`, `/readyz`, `/config.json` | none | no secrets in the response |

Role matrix (`O` = platform owner inside a support session, always audit-logged):

| Capability | admin | supervisor | telecaller | viewer | O |
|---|---|---|---|---|---|
| Read dashboards, calls, leads | ✔ | ✔ | own assigned leads | ✔ phone numbers masked | ✔ |
| Listen to recordings, live monitor | ✔ | ✔ | ✖ | ✖ | ✔ |
| Edit agents, knowledge, integrations, team | ✔ | ✖ | ✖ | ✖ | ✖ |
| Upload leads, review OCR, run campaigns, DNC add | ✔ | ✔ | ✖ | ✖ | ✖ |
| See and finish follow-ups | ✔ | ✔ | own assigned | ✖ | ✔ |
| Answer WhatsApp chats as a person | ✔ | ✔ | own assigned leads | ✖ | ✖ |
| Whisper, transfer, hang up | ✔ | ✔ | ✖ | ✖ | ✖ |
| Receive transferred calls | ✔ | ✔ | ✔ | ✖ | ✖ |
| See the credits bar (what is left) | ✔ | ✔ | ✔ | ✔ | ✔ |
| See credit usage and history | ✔ | ✔ | ✖ | ✖ | ✔ |
| Ask for extra credits | ✔ | ✔ | ✖ | ✖ | ✖ |
| See our costs, margins, provider prices | ✖ | ✖ | ✖ | ✖ | ✖ (only in the owner panel, only role `owner`) |
| Approve improvements | ✔ | ✖ | ✖ | ✖ | ✖ |

**What the plan includes** (`tenant_limits.features`) is enforced by the server, not only hidden on screen. `route()` takes the feature name; without it the answer is `forbidden` with "Your plan does not include this". Reading what is already stored always works.

| Feature | Needed to write through | Also checked by |
|---|---|---|
| `campaigns` | `/campaigns` | `claim_dials` sees only running campaigns, and launching needs the feature |
| `inbound` | `PATCH /numbers/:id/routing` | `resolveInbound`: without it the caller hears `lines_busy` and the team gets a follow-up |
| `ocr` | `POST /lead-batches` with `source: photo` | |
| `whatsapp`, `sms` | `/integrations` and `/message-templates` of that channel | job `message.send` |
| `webhooks` | `/webhooks` | job `webhook.deliver` |
| `api_ingest` | `/lead-sources` | `/hooks/leads/:token` stores the lead, but calls nobody |
| `automations` | `/automations` | job `automations.tick` |
| `custom_actions` | `/actions` | `loadBrain` leaves the actions out |
| `whatsapp_chat` | `/chats` | job `chat.reply` |
| `self_improvement` | `/proposals`, `/golden` | jobs `improve.*`: without it only the free checks of 05 §7.1 run, because judging costs us money |

## 3. HTTP conventions

- JSON in and out; unknown keys are stripped. Errors always match `ApiError`.
- `Idempotency-Key` header is honoured on `POST` routes marked ⓘ: same key + same body within 24 h returns the first response; same key + different body returns `conflict`; a first request still running also returns `conflict` (stored in `idempotency_keys`).
- A route that waits for a model or a provider (`slow: true` in `route()`) holds **no** database transaction while it waits: an open one would block a pooled connection for up to a minute.
- Rate limits per user: 300 requests/min; `/hooks/leads`: 600/min per token; auth routes rely on Supabase limits. Reply `rate_limited` with `Retry-After`.
- Every mutation writes one `audit_log` row in the same transaction, through `app.audit` when it runs as the user (04 §1).
- Every response carries `X-Request-Id`, also present in logs.

## 4. Routes

Served by the **web** service unless marked `voice`. "Min role" is the lowest tenant role allowed.

### 4.1 Session and owner panel

| Route | Min role | Request | Response | Task |
|---|---|---|---|---|
| `GET /config.json` | public | none | `PublicConfig` | P0-06 |
| `GET /api/v1/me` | any user | none | `Me` | P0-07 |
| `POST /api/v1/me/password` | any user | `PasswordSet` | `Ok` | P0-07 |
| `GET /api/v1/credits` | viewer | none | `CreditsSummary` | P0-16 |
| `GET /api/v1/credits/usage` | supervisor | `CreditUsageQuery` | `CreditUsage` | P0-16 |
| `GET /api/v1/credits/history` | supervisor | `CreditHistoryQuery` | `CreditHistory` | P0-16 |
| `GET /api/v1/credits/history.csv` | supervisor | `CreditHistoryQuery` | text/csv | P0-16 |
| `POST /api/v1/credits/requests` | supervisor | `CreditAsk` | `RequestRow` | P0-16 |
| `DELETE /api/v1/credits/requests/:id` | supervisor | none | `Ok` | P0-16 |
| `GET /api/v1/numbers` | viewer | none | `NumberRow[]` | P0-11 |
| `GET /api/v1/numbers/health` | supervisor | none | `NumberHealth` | P5-09 |
| `GET /api/v1/audit` | admin | `PageQuery` | `AuditPage` | P0-11 |
| `GET /api/v1/owner/overview` | platform | none | `PlatformOverview` | P0-11 |
| `GET /api/v1/owner/tenants` | platform | `PageQuery` | `TenantPage` | P0-10 |
| `POST /api/v1/owner/tenants` | owner ⓘ | `TenantCreate` | `TenantCreated` | P0-10 |
| `GET /api/v1/owner/tenants/:id` | platform | none | `TenantDetail` | P0-10 |
| `PATCH /api/v1/owner/tenants/:id` | owner | `TenantPatch` | `Ok` | P0-10 |
| `PATCH /api/v1/owner/tenants/:id/limits` | owner | `LimitsPatch` | `Ok` | P0-10 |
| `POST /api/v1/owner/tenants/:id/admins` | owner | `MemberInvite` | `Created` | P0-10 |
| `PATCH /api/v1/owner/tenants/:id/members/:user_id` | owner | `MemberPatch` | `Ok` | P0-10 |
| `POST /api/v1/owner/tenants/:id/plan` | owner ⓘ | `PlanAssign` | `PlanAssigned` | P0-15 |
| `PATCH /api/v1/owner/tenants/:id/subscription` | owner | `SubscriptionPatch` | `Ok` | P0-15 |
| `GET /api/v1/owner/plans` | owner | none | `PlanList` | P0-15 |
| `POST /api/v1/owner/plans` | owner ⓘ | `PlanSave` | `Created` | P0-15 |
| `PATCH /api/v1/owner/plans/:id` | owner | `PlanSave` | `Ok` | P0-15 |
| `GET /api/v1/owner/settings` | owner | none | `PlatformSettings` | P0-15 |
| `PATCH /api/v1/owner/settings` | owner | `PlatformSettings` | `Ok` | P0-15 |
| `POST /api/v1/owner/tenants/:id/credits` | owner ⓘ | `CreditGrant` | `GrantResult` | P0-16 |
| `GET /api/v1/owner/tenants/:id/credits` | platform | `CreditHistoryQuery` | `CreditHistory` | P0-16 |
| `GET /api/v1/owner/credit-requests` | owner | `PageQuery` | `OwnerRequestPage` | P0-16 |
| `POST /api/v1/owner/credit-requests/:id/decision` | owner ⓘ | `RequestDecision` | `GrantResult` | P0-16 |
| `GET /api/v1/owner/revenue` | owner | `RevenueQuery` | `RevenuePage` | P0-16 |
| `PATCH /api/v1/owner/revenue/:id` | owner | `RevenuePatch` | `RevenuePatched` | P0-16 |
| `GET /api/v1/owner/costs` | owner | `CostQuery` | `Pnl` | P5-10 |
| `GET /api/v1/owner/costs.csv` | owner | `CostQuery` | text/csv | P5-10 |
| `GET /api/v1/owner/costs/leaks` | owner | `CostQuery` | `LeakList` | P5-10 |
| `GET /api/v1/owner/calls/:id/cost` | owner | none | `CallCost` | P5-10 |
| `GET /api/v1/owner/rates` | owner | none | `RateList` | P5-10 |
| `POST /api/v1/owner/rates` | owner | `RateSave` | `Created` | P5-10 |
| `POST /api/v1/owner/fx` | owner | `FxSave` | `Ok` | P5-10 |
| `GET /api/v1/owner/infra` | owner | none | `InfraList` | P5-10 |
| `POST /api/v1/owner/infra` | owner | `InfraSave` | `Ok` | P5-10 |
| `GET /api/v1/owner/bills` | owner | none | `BillList` | P5-10 |
| `POST /api/v1/owner/bills` | owner | `BillSave` | `BillRow` | P5-10 |
| `GET /api/v1/owner/telephony-accounts` | platform | none | `TelephonyAccountRow[]` | P0-11 |
| `POST /api/v1/owner/telephony-accounts` | owner | `TelephonyAccountCreate` | `TelephonyAccountRow` | P0-11 |
| `PATCH /api/v1/owner/telephony-accounts/:id` | owner | `TelephonyAccountPatch` | `Ok` | P0-11 |
| `GET /api/v1/owner/numbers` | platform | none | `NumberRow[]` | P0-11 |
| `POST /api/v1/owner/numbers` | owner | `NumberCreate` | `Created` | P0-11 |
| `PATCH /api/v1/owner/numbers/:id` | owner | `NumberPatch` | `Ok` | P0-11 |
| `POST /api/v1/owner/support-sessions` | platform | `SupportSessionCreate` | `SupportSession` | P0-11 |
| `DELETE /api/v1/owner/support-sessions/:id` | platform (own) | none | `Ok` | P0-11 |
| `GET /api/v1/owner/compliance-rules` | platform | none | `ItemList` | P0-11 |
| `PATCH /api/v1/owner/compliance-rules/:purpose` | owner | `ComplianceRulePatch` | `Ok` | P0-11 |
| `GET /api/v1/owner/audit` | platform | `PageQuery` | `AuditPage` | P0-11 |

`PATCH /api/v1/owner/compliance-rules/:purpose` answers `Ok` plus `affected_campaigns` (how many running campaigns of that purpose the new rule applies to).

### 4.2 Team, agents, knowledge

| Route | Min role | Request | Response | Task |
|---|---|---|---|---|
| `GET /api/v1/business` | viewer | none | `Business` | P4-13 |
| `PATCH /api/v1/business` | admin | `BusinessPatch` | `Ok` | P4-13 |
| `GET /api/v1/members` | viewer | none | `MemberList` | P0-07 |
| `POST /api/v1/members` | admin | `MemberInvite` | `Created` | P0-07 |
| `PATCH /api/v1/members/:user_id` | admin, or self for availability | `MemberPatch` | `Ok` | P0-07 |
| `GET /api/v1/templates` | viewer | none | `TemplateList` | P1-03 |
| `GET /api/v1/agents` | viewer | none | `AgentList` | P1-04 |
| `POST /api/v1/agents` | admin | `AgentCreate` | `Created` | P1-04 |
| `GET /api/v1/agents/:id` | viewer | none | `AgentDetail` | P1-04 |
| `GET /api/v1/agents/:id/versions` | viewer | none | `VersionList` | P1-11 |
| `PATCH /api/v1/agents/:id` | admin | `AgentPatch` | `Ok` | P1-04 |
| `PATCH /api/v1/agents/:id/draft` | admin | `DraftSave` | `AgentDetail` | P1-04 |
| `POST /api/v1/agents/:id/draft-help` | admin | `DraftHelp` | `DraftHelpReply` | P1-05 |
| `POST /api/v1/agents/:id/publish` | admin | none | `PublishResult` | P1-04 |
| `POST /api/v1/agents/:id/rollback` | admin | `RollbackBody` | `PublishResult` | P1-04 |
| `POST /api/v1/agents/:id/preview-turn` | admin | `PreviewTurn` | `PreviewTurnReply` | P1-10 |
| `POST /api/v1/agents/:id/web-call` | admin | `WebCallCreate` | `WebCallTicket` | P2-09 |
| `PATCH /api/v1/numbers/:id/routing` | admin | `NumberRouting` | `Ok` | P2-09 |
| `POST /api/v1/voices/preview` | admin | `VoicePreview` | audio/wav | P2-04 |
| `GET /api/v1/agents/:id/documents` | viewer | none | `DocumentList` | P1-06 |
| `POST /api/v1/agents/:id/documents` | admin | `DocumentCreate` | `Created` | P1-06 |
| `DELETE /api/v1/documents/:id` | admin | none | `Ok` | P1-06 |
| `GET /api/v1/agents/:id/chunks` | viewer | `PageQuery` | `ChunkPage` | P1-07 |
| `POST /api/v1/agents/:id/chunks` | admin | `ChunkSave` | `Created` | P1-07 |
| `PATCH /api/v1/chunks/:id` | admin | `ChunkSave` | `Ok` | P1-07 |
| `DELETE /api/v1/chunks/:id` | admin | none | `Ok` | P1-07 |
| `POST /api/v1/agents/:id/search` | viewer | `KnowledgeSearch` | `KnowledgeHits` | P1-08 |

### 4.3 Leads

| Route | Min role | Request | Response | Task |
|---|---|---|---|---|
| `POST /api/v1/uploads` | supervisor (`knowledge`: admin) | `UploadRequest` | `UploadTicket` | P1-06 |
| `POST /api/v1/lead-batches` | supervisor ⓘ | `BatchCreate` | `BatchRow` | P3-02 |
| `GET /api/v1/lead-batches` | viewer | `PageQuery` | `BatchPage` | P3-02 |
| `POST /api/v1/lead-batches/preview` | supervisor | storage path | `CsvPreview` | P3-02 |
| `GET /api/v1/lead-batches/:id/rows` | supervisor | `PageQuery` | `OcrRowPage` | P3-06 |
| `GET /api/v1/lead-batches/:id/rejected` | supervisor | none | text/csv | P3-02 |
| `POST /api/v1/ocr-rows/:id/decision` | supervisor | `OcrDecision` | `Ok` | P3-06 |
| `GET /api/v1/leads` | viewer | `LeadQuery` | `LeadPage` | P3-02 |
| `GET /api/v1/leads/:id` | viewer (telecaller: own) | none | `LeadDetail` | P3-02 |
| `PATCH /api/v1/leads/:id` | telecaller (own) | `LeadPatch` | `Ok` | P3-02 |
| `DELETE /api/v1/leads/:id` | admin | none | `Ok` | P7-04 |
| `POST /api/v1/dnc` | supervisor | `DncAdd` | `Ok` | P3-01 |
| `GET /api/v1/dnc` | supervisor | `PageQuery` | `DncPage` | P3-01 |
| `POST /api/v1/dnd-import` | supervisor | `DndImport` | `DndImportResult` | P3-01 |
| `POST /api/v1/lead-sources` | admin | `LeadSourceCreate` | `LeadSourceCreated` | P3-07 |
| `GET /api/v1/lead-sources` | admin | none | `ItemList` | P3-07 |
| `PATCH /api/v1/lead-sources/:id` | admin | `LeadSourcePatch` | `LeadSourceCreated` | P3-07 |
| `GET /hooks/leads/:token` | token | Meta verification challenge | text | P3-07 |
| `POST /hooks/leads/:token` | token | `GenericLead` or provider body | `Ok` | P3-07 |

### 4.4 Campaigns, calls, follow-up

| Route | Min role | Request | Response | Task |
|---|---|---|---|---|
| `GET /api/v1/campaigns` | viewer | `PageQuery` | `CampaignPage` | P4-03 |
| `POST /api/v1/campaigns` | supervisor ⓘ | `CampaignSave` | `CampaignCreated` | P4-03 |
| `PATCH /api/v1/campaigns/:id` | supervisor | `CampaignSave` | `CampaignUpdated` | P4-03 |
| `GET /api/v1/campaigns/:id` | viewer | none | `CampaignDetail` | P4-03 |
| `POST /api/v1/campaigns/preview` | supervisor | `CampaignSave` | `CampaignPreview` | P4-03 |
| `POST /api/v1/campaigns/:id/action` | supervisor | `CampaignAction` | `CampaignRow` | P4-03 |
| `POST /api/v1/calls` | supervisor ⓘ | `CallNow` | `Created` | P4-02 |
| `GET /api/v1/calls` | viewer | `CallQuery` | `CallPage` | P5-01 |
| `GET /api/v1/calls/export` | supervisor | `CallQuery` | text/csv | P5-01 |
| `GET /api/v1/calls/:id` | viewer | none | `CallDetail` | P5-01 |
| `PATCH /api/v1/calls/:id/fields` | supervisor | `CallFieldsFix` | `Ok` | P5-01 |
| `GET /api/v1/live` | viewer | none | `LiveCalls` | P5-02 |
| `GET /api/v1/calls/:id/commands` | supervisor | none | `CallCommandList` | P5-06 |
| `POST /api/v1/calls/:id/commands` | supervisor | `CallCommand` | `CallCommandReply` | P5-03 |
| `GET /api/v1/calendars` | viewer | none | `ItemList` | P4-07 |
| `POST /api/v1/calendars` | admin | `CalendarSave` | `Created` | P4-07 |
| `PATCH /api/v1/calendars/:id` | admin | `CalendarSave` | `Ok` | P4-07 |
| `GET /api/v1/calendars/:id/slots` | viewer | `SlotQuery` | `SlotList` | P4-07 |
| `GET /api/v1/appointments` | viewer | `PageQuery` | `AppointmentPage` | P4-07 |
| `POST /api/v1/appointments` | supervisor ⓘ | `AppointmentSave` | `Created` | P4-07 |
| `PATCH /api/v1/appointments/:id` | supervisor | `AppointmentPatch` | `Ok` | P4-07 |
| `GET /api/v1/message-templates` | viewer | none | `ItemList` | P4-08 |
| `POST /api/v1/message-templates` | admin | `MessageTemplateSave` | `Created` | P4-08 |
| `PATCH /api/v1/message-templates/:id` | admin | `MessageTemplateSave` | `Ok` | P4-08 |
| `DELETE /api/v1/message-templates/:id` | admin | none | `Ok` | P4-08 |
| `GET /api/v1/integrations` | admin | none | `IntegrationList` | P4-08 |
| `POST /api/v1/integrations` | admin | `IntegrationSave` | `Created` | P4-08 |
| `GET /hooks/whatsapp` | verify token | Meta challenge | text | P4-08 |
| `POST /hooks/whatsapp` | `X-Hub-Signature-256` | status updates, and customer messages (P4-16) | `Ok` | P4-08 |
| `GET /api/v1/webhooks` | admin | none | `ItemList` | P4-09 |
| `POST /api/v1/webhooks` | admin | `WebhookSave` | `WebhookCreated` | P4-09 |
| `PATCH /api/v1/webhooks/:id` | admin | `WebhookSave` | `Ok` | P4-09 |
| `GET /api/v1/webhooks/:id/deliveries` | admin | `PageQuery` | `DeliveryPage` | P4-09 |
| `POST /api/v1/webhooks/:id/test` | admin | none | `ActionTestResult` | P4-09 |
| `POST /api/v1/webhook-deliveries/:id/resend` | admin | none | `Ok` | P4-09 |
| `GET /api/v1/tasks` | telecaller (own) | `TaskQuery` | `TaskPage` | P4-13 |
| `PATCH /api/v1/tasks/:id` | telecaller (own) | `TaskPatch` | `Ok` | P4-13 |
| `GET /api/v1/automations` | supervisor | none | `AutomationList` | P4-14 |
| `POST /api/v1/automations` | admin | `AutomationSave` | `Created` | P4-14 |
| `PATCH /api/v1/automations/:id` | admin | `AutomationSave` | `Ok` | P4-14 |
| `DELETE /api/v1/automations/:id` | admin | none | `Ok` | P4-14 |
| `POST /api/v1/automations/preview` | admin | `AutomationSave` | `AutomationPreview` | P4-14 |
| `GET /api/v1/actions` | admin | none | `CustomActionList` | P4-15 |
| `POST /api/v1/actions` | admin | `CustomActionSave` | `Created` | P4-15 |
| `PATCH /api/v1/actions/:id` | admin | `CustomActionSave` | `Ok` | P4-15 |
| `DELETE /api/v1/actions/:id` | admin | none | `Ok` | P4-15 |
| `POST /api/v1/actions/:id/test` | admin | `ActionTest` | `ActionTestResult` | P4-15 |
| `GET /api/v1/chats` | telecaller (own) | `PageQuery` | `ChatPage` | P4-16 |
| `GET /api/v1/chats/:id` | telecaller (own) | none | `ChatDetail` | P4-16 |
| `PATCH /api/v1/chats/:id` | telecaller (own) | `ChatPatch` | `Ok` | P4-16 |
| `POST /api/v1/chats/:id/messages` | telecaller (own) ⓘ | `ChatSend` | `Ok` | P4-16 |

### 4.5 Analytics and improvement

| Route | Min role | Request | Response | Task |
|---|---|---|---|---|
| `GET /api/v1/analytics` | viewer | `AnalyticsQuery` | `Analytics` | P5-05 |
| `POST /api/v1/calls/:id/verdict` | supervisor | `EvaluationVerdict` | `Ok` | P6-02 |
| `GET /api/v1/proposals` | admin | `PageQuery` | `ProposalPage` | P6-08 |
| `POST /api/v1/proposals/:id/decision` | admin | `ProposalDecision` | `Ok` | P6-08 |
| `GET /api/v1/agents/:id/golden` | admin | none | `ItemList` | P6-04 |
| `POST /api/v1/agents/:id/golden` | admin | `GoldenSave` | `Created` | P6-04 |
| `PATCH /api/v1/golden/:id` | admin | `GoldenSave` | `Ok` | P6-04 |
| `DELETE /api/v1/golden/:id` | admin | none | `Ok` | P6-04 |
| `POST /api/v1/agents/:id/golden/from-call` | admin | `GoldenFromCall` | `Created` | P6-04 |

### 4.6 Telephony (voice service)

| Route | Auth | Request | Response | Task |
|---|---|---|---|---|
| `POST /plivo/:account/answer` | signature | `PlivoCallback`, query `c` = our call id (outbound only) | XML §5.2 | P2-08 |
| `POST /plivo/:account/ring` | signature | `PlivoCallback` | `Ok` | P2-08 |
| `POST /plivo/:account/hangup` | signature | `PlivoHangup` | `Ok` | P2-08 |
| `POST /plivo/:account/stream-status` | signature | `PlivoCallback` | `Ok` | P2-08 |
| `WS /media/:token` | token and signature | `PlivoIn` | `PlivoOut` | P2-08 |
| `POST /plivo/:account/amd` | signature | `PlivoAmd` | `Ok` | P4-05 |
| `POST /plivo/:account/transfer` | signature | `PlivoCallback`, query `c` | XML §5.2 | P5-04 |
| `POST /plivo/:account/dial-done` | signature | `PlivoDialDone`, query `c` | XML §5.2 | P5-04 |
| `GET /healthz` | public | none | liveness JSON | P0-06 |
| `GET /readyz` | public | none | 503 while draining or full | P2-08 |

## 5. Plivo rules

Sources, read on 12 Dec 2026: [calls API](https://www.plivo.com/docs/voice/api/calls), [audio streaming](https://docs.plivo.com/docs/voice-agents/audio-streaming/concepts/audio-streaming-reference), [signature validation](https://www.plivo.com/docs/voice/concepts/signature-validation) and the [signature code in Plivo's own Node SDK](https://github.com/plivo/plivo-node/blob/master/lib/utils/v3Security.js).

### 5.1 Checking the signature

```ts
// src/telephony/plivo-signature.ts (P0-11)
export function plivoSignature(o: { token: string; method: 'GET' | 'POST'; url: string; params?: Record<string, string | string[]>; nonce: string }): string {
  const u = new URL(o.url);
  const sorted = (pairs: Iterable<[string, string]>, join: string, between: string) =>
    [...pairs].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => k + join + v).join(between);
  const base = u.origin + u.pathname, query = sorted(u.searchParams, '=', '&');
  const form = o.method === 'POST' ? sorted(Object.entries(o.params ?? {}).flatMap(([k, v]) => [v].flat().map((x): [string, string] => [k, x])), '', '') : '';
  const text = form ? `${base}?${query}${query ? '.' : ''}${form}` : query ? `${base}?${query}` : base; // yes: "?" stays when there is a form but no query
  return createHmac('sha256', o.token).update(`${text}.${o.nonce}`).digest('base64');
}
```

- `url` = `PUBLIC_VOICE_URL` + the path and query exactly as received. **Never the `Host` header.**
- The header can hold several signatures separated by commas (a token being rotated). One match is enough. Compare with `safeEqual`.
- Verify **before** parsing with Zod and before any database write. The body is the decoded form, all values as strings.
- Test vector, checked against Plivo's SDK: token `test_token`, nonce `12345`, `POST https://voice.example.com/plivo/0b6f/answer` with `CallUUID=u-1`, `From=919876543210`, `CallStatus=in-progress` → `166ONHPGx8FaFTkiVC+vgLCucc1B77756Pdtxk4A1e8=`. The same address with `?b=2&a=1`, `GET`, no form → `Eug1e/hoA/o0+Rpu6oUAJ9Ph+eRPVeCxzjtyEfQSQy8=`.
- **WebSocket handshake:** Plivo signs it too, but its page shows a different string (no dot before the nonce) and does not say whether the address starts with `wss` or `https` (V-22). Until a real handshake has been recorded, compute all four combinations, log which one matches, and **let the stream token decide**. After that, keep the one that matches and refuse the rest.

### 5.2 The XML we answer with

| When | Reply |
|---|---|
| Conversation | `<Response><Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=8000" statusCallbackUrl="…/stream-status?c=…">wss://…/media/&lt;token&gt;</Stream><Hangup/></Response>` |
| Hand over to a person (after our REST transfer, P5-04) | `<Response><Dial callerId="…" timeout="25" timeLimit="…" action="…/dial-done?c=…" method="POST"><Number>…</Number></Dial></Response>` |
| The person did not answer | `<Speak>` is never used: the voice would change. Reply with the conversation XML again and the mission's `team_callback` line as opening |
| Call unknown, or already ended | `<Response><Hangup/></Response>` |

XML is built by one function that escapes `& < > "`. Always send `Content-Type: application/xml`.

### 5.3 Audio stream

| Rule | Value | Source |
|---|---|---|
| Format, both directions | `audio/x-l16;rate=8000`: s16le, mono, 8000 Hz, base64 in JSON text frames (ADR-030). Always send `contentType`: the documented default differs between pages | Plivo docs |
| Byte order | little-endian is assumed; the first test call checks it (V-24). Wrong order sounds like loud noise, so the spike listens to a recording before anything else | not documented |
| Inbound cadence | one frame about every 20 ms; **accept any size** | Plivo docs |
| Outbound chunk | first chunk 1,600 bytes (100 ms), then 3,200 (200 ms). Multiples of 320; never above 12,000 bytes (16 KB of base64) | Plivo docs: ≤ 16 KB recommended, 64 KB at most |
| Ahead of playback | at most 2 s queued at Plivo (their buffer holds about 60 s). `clearAudio` must have little to drop, and the recording stays honest | our rule |
| `checkpoint` | after each spoken part; `playedStream` comes back when the customer has heard it | Plivo docs |
| `clearAudio` | drops audio not yet played; `clearedAudio` confirms | Plivo docs |
| End of call | we close the socket; Plivo goes on to `<Hangup/>`. If it has not hung up 3 s later, `DELETE /Call/{uuid}/` | Plivo docs + our safety |
| Call limit | our session ends the call at `max_seconds`. Behind it: Plivo's `time_limit` = `max_seconds` + 30, or + 1,830 when the agent may hand over to a person, because the limit covers that time too. And `calls.reap` closes any call 2 minutes over the client's longest allowed call, and asks Plivo to hang up, so a broken server of ours cannot leave a paid call open | Plivo docs + our safety |
| Streams per call | one | Plivo docs |

**No race between dialling and answering.** Plivo returns only a `request_uuid` when we place a call, and the answer can arrive before we have stored it. So the answer address itself carries our call id (`?c=`, protected by the signature). Incoming calls have no `c`; the dialled number finds the agent and the call row is created there. `CallUUID` is stored by whichever callback comes first.

**Callbacks repeat and arrive in any order.** Plivo retries until it gets a 200. A finished call never moves backwards; the same `CallUUID` + event twice changes nothing.

**Two instances, one call.** Render has no sticky sessions, so the `answer` request and the WebSocket can reach different voice instances. The instance that gets the socket claims the call with `update calls set stream_id = $1, worker_id = $2 where id = $3 and stream_id is null returning id`; no row back means a second socket, which is closed. If it does not hold the brain yet, it loads it while the cached opening line plays. The handover back after a failed transfer sets `stream_id = null` first.

### 5.4 REST

Base `https://api.plivo.com/v1/Account/{auth_id}/Call/`, HTTP Basic `auth_id:auth_token`, JSON, 5 s timeout.

| Need | Request |
|---|---|
| Place a call | `POST` with `from`, `to` (E.164), `answer_url`, `ring_url`, `hangup_url`, all `…_method: "POST"`, `ring_timeout: 30`, `time_limit`, and for campaigns `machine_detection: "true"`, `machine_detection_url`, `machine_detection_time: 5000` |
| Hang up | `DELETE {call_uuid}/` → 204; 404 = already over, which is success |
| Move to a person | `POST {call_uuid}/` with `legs: "aleg"`, `aleg_url: …/transfer?c=…`, `aleg_method: "POST"` |
| Length and price | `GET {call_uuid}/` → `PlivoCallRecord`. Not there yet = try again later |

| Reply | Meaning | We do |
|---|---|---|
| 2xx | accepted, still may ring nowhere | wait for the callbacks |
| 403 with "Concurrency" | more lines than Plivo allows | `ProviderBusy`: pause the account 60 s, do not count the attempt |
| 429, 5xx, timeout | Plivo is busy (300 API requests in 5 s is their limit) | `ProviderBusy`. After a **timeout** the call may still happen: the row stays `dialing` and is repaired by `calls.reap`, never dialled twice |
| 401 | wrong auth token | pause the account, alert the owner |
| other 4xx | our mistake or a bad number | call `failed`, reason stored |

## 6. Webhooks we send

Delivery: `POST`, 10 s timeout, success = any 2xx. Retries at 10 s, 20 s, 40 s, … through `webhook.deliver` (max 8). After 50 consecutive failures the endpoint is disabled and admins are notified. Redirects are not followed. Before each delivery the host is resolved and private, loopback, link-local and metadata addresses are refused (SSRF).

Receivers must verify the signature, reject timestamps older than 5 minutes, and de-duplicate on `id`.

## 7. Error codes the UI must explain in plain words

| Code | Screen text |
|---|---|
| `call_blocked` + `dnc` | This person asked not to be called. We can't dial them. |
| `call_blocked` + `outside_legal_hours` | Calls to this person are allowed only between the legal hours. We'll try in the next window. |
| `call_blocked` + `number_series_not_allowed` | This caller ID isn't approved for this type of call. Ask your account manager for a 140-series number. |
| `call_blocked` + `a2p_not_declared` | This number hasn't been declared for automated calling yet. Your account manager is handling it. |
| `call_blocked` + `inquiry_expired` | This enquiry is more than 7 days old. Get fresh consent before calling. |
| `no_credits` | Your credits are used up. Calling is paused and nothing is lost. Ask for more credits and your campaigns go on. |
| `signature_invalid`, `provider_error` | Something went wrong on the phone network. We are trying again. |
| `no_capacity` | All your lines are busy. This call is queued and starts as soon as one is free. |
