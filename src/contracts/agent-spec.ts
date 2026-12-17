// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/agent-spec.ts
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
