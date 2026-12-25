import type { z } from 'zod';
import type { AgentSpec, FlowNode } from '../contracts/agent-spec.ts';
import type { CallCommand, TurnRow } from '../contracts/api.ts';
import type { CostEventIn } from '../contracts/billing.ts';
import { Lang } from '../contracts/common.ts';
import type { PlivoOut } from '../contracts/plivo.ts';
import { TOOL_ARGS, type CallMetrics, type ToolCall, type Turn, type TurnLatency, type TurnPart } from '../contracts/turn.ts';
import { parseCallbackFields } from '../dialer/callbacks.ts';
import type { Brain, Fact } from '../knowledge/brain.ts';
import { guardPart, redactCards } from '../knowledge/guard.ts';
import { unlock } from '../knowledge/unlock.ts';
import { verbalize } from '../knowledge/verbalize.ts';
import type { Deps, Msg } from '../lib/deps.ts';
import { log, maskPhone } from '../lib/log.ts';
import { normalizePhone } from '../lib/phone.ts';
import { createChunker, pcmMs } from './audio.ts';
import { shouldInterrupt } from './barge-in.ts';
import { AmdJudge } from './amd.ts';
import { EnergyVad } from './energy-vad.ts';
import { acceptFields } from './fields.ts';
import { missionOf, resolveNode } from './flow.ts';
import { Keypad } from './keypad.ts';
import { en } from './lexicon/en.ts';
import { detectIntent, hasPhrase, lexicon, normalize } from './lexicon/index.ts';
import { Manners } from './manners.ts';
import { HedgeTracker, hedgeTracker as defaultHedgeTracker, hedged } from '../llm/hedge.ts';
import { releaseCallHolds } from '../omni/calendar.ts';
import { CallMetricsTracker } from './metrics.ts';
import { clearToolState, createToolState, type ToolCallState } from './tools/index.ts';
import { checkMissionSwitch } from './tools/switch-mission.ts';
import { buildTransferSummary, chooseTarget } from './tools/transfer.ts';
import { callContext, factNo, systemPrompt, turnMessage } from './prompt.ts';
import { recentStats } from './recent.ts';
import type { Monitor } from './monitor.ts';
import type { Recorder } from './recorder.ts';
import type { openRoutedStt } from './stt/router.ts';
import type { SttEvent, SttStream } from './stt/types.ts';
import type { Speaker } from './tts/speaker.ts';
import { TurnDetector } from './turn-detector.ts';
import { createTurnParser } from './turn-parser.ts';
import { turnSchemaFor } from './turn-schema.ts';
import { SPEED, type SpeedFlags } from './warm.ts';

export type CallInfo = {
  callId: string | null;
  sessionId: string;
  maxSeconds: number;
  tenantId: string;
  phoneNumberId?: string;
  direction: 'inbound' | 'outbound';
  lead: { id: string; name: string; attributes: Record<string, string> } | null;
  mission: string;
  brief: string;
  context: Record<string, string>;
  previous: string | null;
  openingLine: string;
  tz: string;
  initialFields?: Record<string, string>;
  initialLanguage?: Lang;
  initialSeq?: number;
  initialOutcome?: string | null;
  initialHistory?: Msg[];
  initialCustomerTurns?: number;
  skipAmd?: boolean;
};

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export type CallResult = {
  status: 'completed' | 'failed';
  outcome: string;
  ended_by: 'agent' | 'customer' | 'supervisor' | 'system' | 'provider';
  answered_by: 'human' | 'machine' | 'ivr' | 'screening' | 'unknown';
  language: Lang;
  fields: Record<string, string>;
  callback_at: Date | null;
  customer_turns?: number;
  said_goodbye?: boolean;
  transfer: { to: string; reason: string } | null;
  transfer_ready?: boolean;
  metrics: CallMetrics;
  error: string | null;
};

export interface CallSink {
  turn(t: z.infer<typeof TurnRow>): void;
  state(status: string, node: string | null): void;
  fields?(f: Record<string, string>): void; // what is known so far, each time something new is
  finish(r: CallResult): Promise<void>;
}

export type ToolContext = {
  tenantId: string;
  callId: string | null;
  leadId: string | null;
  phoneNumberId?: string;
  committed: true;
  deps?: Deps;
  spec?: AgentSpec;
  phone?: string | null;
  direction?: 'inbound' | 'outbound';
  tz?: string;
  mission?: string;
  missionSwitches?: number;
  fields?: Record<string, string>;
  customerTurns?: string[];
  state?: ToolCallState;
};

export type ToolRunner = (
  call: ToolCall,
  c: ToolContext,
) => Promise<{ ok: boolean; text: string }>;

const DEFAULT_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const MAX_PLIVO_QUEUED_MS = 2000;
const PACING_CHECKPOINT_MS = 1600;
const MARK_GRACE_MS = 1500;
const HOLD_SILENCE_MS = 45_000;
const ACK_COOLDOWN_MS = 8000;
const MICRO_ACK_WAIT_MS = 250;
const TOOL_TIMEOUT_MS = 2500;
const LLM_STALL_MS = 4000; // no word from the model for this long: give it up and ask the next one
const DNC_WRITE_MS = 1500; // the goodbye waits this long for the do-not-call row; the end of the call writes it again
const RECENT_SOUND_MS = 1500;
const ONE_MOMENT_DELAY_MS = 400;
const FALSE_BARGE_IN_MS = 1500;
const START_MS = 200; // audio in hand before a part starts to play, so that a small hiccup of the voice provider is not heard
const MS_PER_CHAR = 65; // about how long speech takes, until the real length is known
const MAX_TOOL_ROUNDS = 2;
const MAX_MISSION_SWITCHES = 2;
const HELLO_GAP_MS = 200;
const REPEAT_PHRASES = ['repeat', 'say again', 'pardon', 'come again', 'did not hear', "didn't hear", 'what did you say', 'మళ్ళీ చెప్పండి', 'మళ్లీ చెప్పండి', 'అర్థం కాలేదు', 'फिर से बोलिए', 'फिर से कहिए', 'दोबारा बोलिए', 'क्या बोले', 'மீண்டும் சொல்லுங்கள்'];
const UPSET_PHRASES = ['upset', 'angry', 'annoyed', 'frustrated', 'irritated', 'disturbing', 'stop bothering'];

const SIDE_EFFECT_TOOLS = new Set(['book_slot', 'cancel_booking', 'send_message', 'transfer_to_human', 'create_ticket']);
const QUESTION_PREFIX_RE = /^(what|when|where|why|how|who|which|can|could|do|does|did|is|are|will|would)\b/i;

const defaultClock = (c?: Clock): Clock => c ?? DEFAULT_CLOCK;
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

function isQuestion(text: string): boolean {
  const t = text.trim();
  return t.endsWith('?') || QUESTION_PREFIX_RE.test(t) || /(?:ఏంటి|ఎప్పుడు|ఎక్కడ|ఎంత|ఎలా|क्या|कब|कहाँ|कितना|कैसे|என்ன|எப்போது|எங்கே|எவ்வளவு)/.test(t);
}

function sameMeaning(a: string, b: string, lang: Lang): boolean {
  const strip = (s: string) => {
    const lex = lexicon(lang);
    const drop = new Set([...lex.backchannels, ...en.backchannels, ...lex.trailing, ...en.trailing].map(normalize));
    return normalize(s)
      .split(' ')
      .filter((w) => w && !drop.has(w))
      .join(' ');
  };
  return strip(a) === strip(b);
}

function proportionalWordCut(text: string, ratio: number): string {
  if (ratio <= 0 || !text) return '';
  if (ratio >= 1) return text;
  const approx = Math.floor(text.length * ratio);
  if (approx <= 0) return '';
  const slice = text.slice(0, approx);
  if (approx < text.length && !/\s/.test(text[approx]!)) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > 0) return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

function pickInitialLanguage(brain: Brain, info: CallInfo): Lang {
  const candidate = info.context.language ?? info.lead?.attributes.language;
  if (candidate) {
    const parsed = Lang.safeParse(candidate);
    if (parsed.success && brain.spec.languages.includes(parsed.data)) return parsed.data;
  }
  return brain.spec.languages[0]!;
}

/** Speech is sent while it is still being made, so how long a part lasts is a guess from its text until the last byte is in. */
type PartLength = { ms: number };

type OutQueueItem =
  | { type: 'chunk'; pcm: Buffer; ms: number; itemId: number; text: string | null; length: PartLength; turnGroupId: number }
  | { type: 'checkpoint'; name: string; itemId: number; text: string | null; isPartEnd: boolean; turnGroupId: number; heardMs: number; onComplete?: () => void };

type InFlightCheckpoint = {
  name: string;
  itemId: number;
  text: string | null;
  isPartEnd: boolean;
  turnGroupId: number;
  sentMsAtCheckpoint: number;
  heardMs: number; // of this part, once the checkpoint is played
  graceTimer: unknown;
  onComplete?: () => void;
};

type TurnGroup = {
  id: number;
  seq: number;
  language: Lang;
  nodeId: string | null;
  guardrailHits: string[];
  facts: Array<{ chunk_id: string; topic: string }>;
  latency: TurnLatency | null;
  startedMs: number;
  heardParts: string[];
  logged: boolean;
  ended: boolean;
  interrupted: boolean;
  expectingMore: boolean;
  pendingSynths: number;
  onGroupComplete?: () => void;
};

type SpeculativeRun = {
  text: string;
  ac: AbortController;
  startedAt: number;
  costEvents: CostEventIn[];
  parts: TurnPart[];
  partLang: Lang;
  guardHits: string[];
  facts: Array<{ chunk_id: string; topic: string }>;
  usedFacts: Fact[];
  doneTurn: Turn | null;
  error: Error | null;
  finished: boolean;
  firstTokenAt: number | null;
  firstPartAt: number | null;
  retrievalMs: number;
  usage: { in: number; cached_in: number; out: number } | null;
  committed: boolean;
  onCommitted: (() => void) | null;
  run: LlmRun | null; // what the running request writes to; the commit moves it onto the committed turn
};

type LlmRun = {
  text: string;
  seq: number;
  ac: AbortController;
  spec?: SpeculativeRun;
  group?: TurnGroup;
  latency?: TurnLatency;
  commitAt?: number;
  onFirstContent?: () => void;
  models?: string[];
  extraMessages?: Msg[];
};

type ActiveCommitted = {
  text: string;
  seq: number;
  ac: AbortController;
};

type SessionState = 'opening' | 'listening' | 'thinking' | 'speaking' | 'transferring' | 'ending' | 'finished';

/**
 * Owns one live voice call: Plivo PCM audio stream <-> VAD & TurnDetector <-> STT <-> LLM & Guardrail <-> Speaker TTS.
 */
export class CallSession {
  #brain: Brain;
  #info: CallInfo;
  #deps: Deps;
  #speaker: Speaker;
  #send: (m: PlivoOut) => void;
  #hangUp: () => void;
  #tools: ToolRunner;
  #sink: CallSink;
  #clock: Clock;

  #stt: SttStream;
  #vad = new EnergyVad();
  #detector: TurnDetector;
  #metrics = new CallMetricsTracker();

  #startedAt: number;
  #timers = new Set<unknown>();
  #maxCallTimer: unknown = null;
  #timeNoteTimer: unknown = null;
  #silenceTimer: unknown = null;
  #falseBargeTimer: unknown = null;

  #language: Lang;
  #sttLangLocked = false;
  #detectedLang: Lang | null = null;
  #detectedLangStreak = 0;
  #lowConfStreak = 0;

  #missionId: string;
  #missionSwitches = 0;
  #toolState: ToolCallState;
  #fields: Record<string, string> = {};
  #asks: Record<string, number> = {};
  #visited = new Set<string>();
  #unlocked = new Set<string>();
  #toolResults: string[] = [];
  #history: Msg[] = [];
  #customerTurns: string[] = [];

  #turnSeq = 0;
  #sinkSeq = 0;
  #ckptSeq = 0;
  #itemSeq = 0;
  #turnGroupSeq = 0;

  #state: SessionState = 'opening';
  #speaking = false;
  #interruptible = true;
  #minBargeWords: number;
  #ending = false;
  #finished = false;
  #finishPromise: Promise<void> | null = null;

  #outcome: string | null = null;
  #endedBy: CallResult['ended_by'] = 'customer';
  #saidGoodbye = false;
  #answeredBy: CallResult['answered_by'] = 'human';
  #callbackAt: Date | null = null;
  #transfer: { to: string; reason: string } | null = null;
  #error: string | null = null;

  #customerSpoke = false;
  #silenceStrikes = 0;
  #lastSoundAt = -Infinity;
  #holdPending = false;
  #timeNote = false;
  #whisper: string | null = null;
  #interruptedAfter: string | null = null;
  #lastCustomerIntent: Turn['intent'] | null = null;
  #heldSpeech: string | null = null;
  #currentSpokenText = '';

  #manners: Manners;
  #keypad: Keypad;
  #amd = new AmdJudge();
  #amdDone = false;
  #screeningHandled = false;
  #screeningWaitMs = 0;
  #speechSegStartMs: number | null = null;
  #keypadNode: FlowNode | null = null;
  #keypadOffered = new Set<string>();
  #pendingKeypadTurn: string | null = null;
  #waitingHello = false;
  #helloActive = false;
  #helloWaitTimer: unknown = null;
  #helloGapTimer: unknown = null;
  #pendingCutoffNote = false;
  #upsetThisTurn = false;
  #pendingUpsetHold = false;

  #spec: SpeculativeRun | null = null;
  #inflight: ActiveCommitted | null = null;
  #ttsAc: AbortController | null = null;
  #ttsQueue: Promise<void> = Promise.resolve();

  #outQueue: OutQueueItem[] = [];
  #inFlightCks: InFlightCheckpoint[] = [];
  #turnGroups = new Map<number, TurnGroup>();
  #activeGroupId: number | null = null;
  #activeItem: { itemId: number; text: string | null; length: PartLength; sentMs: number; confirmedMs: number; turnGroupId: number } | null = null;
  #queuedMs = 0;
  #totalSentMs = 0;
  #totalConfirmedMs = 0;
  #lastPlayedAt: number | null = null;
  #playStartedAt: number | null = null;
  #prevVadSpeechMs = 0;

  #pendingEmbedText: string | null = null;
  #pendingEmbedVec: Promise<Float32Array | null> | null = null;
  #speed: SpeedFlags;
  #hedgeTracker: HedgeTracker;
  #recorder: Recorder | null;
  #monitor: Monitor | null;
  #monitorAgentBuf: Buffer = Buffer.alloc(0);
  #transferring = false;
  #transferReady = false;
  #sentAudioQueue: Array<{ pcm: Buffer; ms: number; atMs: number; endSentMs: number }> = [];

  constructor(o: {
    brain: Brain;
    info: CallInfo;
    deps: Deps;
    speaker: Speaker;
    openStt: typeof openRoutedStt;
    send(m: PlivoOut): void;
    hangUp(): void;
    tools: ToolRunner;
    sink: CallSink;
    clock?: Clock;
    skipOpening?: boolean;
    waitForHello?: boolean;
    speed?: Partial<SpeedFlags>;
    hedgeTracker?: HedgeTracker;
    recorder?: Recorder;
    monitor?: Monitor;
  }) {
    this.#brain = o.brain;
    this.#info = o.info;
    this.#deps = o.deps;
    this.#speaker = o.speaker;
    this.#send = o.send;
    this.#hangUp = o.hangUp;
    this.#tools = o.tools;
    this.#sink = o.sink;
    this.#clock = defaultClock(o.clock);
    this.#speed = { ...SPEED, ...o.speed };
    this.#hedgeTracker = o.hedgeTracker ?? defaultHedgeTracker;
    this.#recorder = o.recorder ?? null;
    this.#monitor = o.monitor ?? null;
    this.#manners = new Manners({ now: () => this.#clock.now() });
    this.#keypad = new Keypad({
      clock: this.#clock,
      onComplete: (val, field) => this.#onKeypadComplete(val, field),
    });
    this.#startedAt = this.#clock.now();

    this.#language = o.info.initialLanguage ?? pickInitialLanguage(this.#brain, this.#info);
    if (o.info.initialFields) Object.assign(this.#fields, o.info.initialFields);
    if (o.info.initialSeq !== undefined) this.#sinkSeq = o.info.initialSeq;
    if (o.info.initialOutcome !== undefined) this.#outcome = o.info.initialOutcome;
    if (o.info.skipAmd) this.#amdDone = true;
    this.#missionId = this.#info.mission;
    this.#toolState = createToolState(this.#missionId);
    this.#minBargeWords = this.#brain.spec.turn_taking.bargein_min_words;

    const mission = missionOf(this.#brain.spec, this.#missionId);
    const firstNode = resolveNode(mission, this.#flowState());

    const autoStt = this.#brain.spec.languages.length > 1 && this.#brain.spec.allow_language_switch;
    const sttLang: Lang | 'auto' = autoStt ? 'auto' : this.#language;
    this.#sttLangLocked = !autoStt;

    this.#detector = new TurnDetector({
      cfg: this.#brain.spec.turn_taking,
      lang: this.#language,
      kind: firstNode?.answer_kind ?? 'free',
      emit: (e) => this.#onDetectorEvent(e),
      onCutoff: () => {
        this.#manners.heard({ text: '', lang: this.#language, cutOff: true, askedRepeat: false });
        if (this.#manners.slow) this.#detector.setSlow(true);
        this.#pendingCutoffNote = true;
      },
    });

    this.#stt = o.openStt({
      spec: this.#brain.spec,
      lang: sttLang,
      env: this.#deps.env,
      breakers: {},
      costs: this.#deps.costs,
      cost: { purpose: 'stt_live', tenantId: this.#info.tenantId, callId: this.#info.callId ?? undefined, agentId: this.#brain.agentId },
      sessionId: this.#info.sessionId,
      onEvent: (e) => this.#onStt(e),
      onFailover: () => { this.#metrics.recordFailover(); },
    });

    this.#armLimitTimers(Math.min(this.#brain.spec.policies.max_call_sec, this.#info.maxSeconds));

    this.#history.push(
      {
        role: 'user',
        content: callContext({
          lead: this.#info.lead,
          brief: this.#info.brief,
          previous: this.#info.previous,
          context: this.#info.context.context,
          now: this.#deps.now(),
          tz: this.#info.tz,
          direction: this.#info.direction,
        }),
      },
      ...(this.#info.initialHistory ?? []),
      {
        role: 'assistant',
        content: JSON.stringify({
          language: this.#language,
          parts: [{ line: this.#info.openingLine }],
          fields: {},
          intent: 'answer',
          tool: null,
          outcome: null,
          end_call: false,
        }),
      },
    );

    if (o.skipOpening) {
      this.#setState('listening', firstNode?.id ?? null);
      this.#armSilenceTimer();
    } else if (o.waitForHello !== false && this.#info.direction === 'outbound' && this.#brain.spec.turn_taking.hello_wait_ms > 0) {
      this.#setState('opening', firstNode?.id ?? null);
      this.#startHelloWait();
    } else {
      this.#setState('opening', firstNode?.id ?? null);
      this.#playOpening();
    }
  }

  #startHelloWait(): void {
    this.#waitingHello = true;
    this.#helloWaitTimer = this.#setTimer(() => {
      this.#triggerOpeningAfterHello();
    }, this.#brain.spec.turn_taking.hello_wait_ms);
  }

  #triggerOpeningAfterHello(): void {
    if (!this.#waitingHello || this.#ending || this.#finished) return;
    this.#waitingHello = false;
    this.#helloActive = false;
    this.#clearTimer(this.#helloWaitTimer);
    this.#helloWaitTimer = null;
    this.#clearTimer(this.#helloGapTimer);
    this.#helloGapTimer = null;
    this.#playOpening();
  }

  #setTimer(fn: () => void, ms: number): unknown {
    let handle: unknown;
    handle = this.#clock.setTimeout(() => {
      this.#timers.delete(handle);
      fn();
    }, ms);
    this.#timers.add(handle);
    return handle;
  }

  #clearTimer(h: unknown): void {
    if (h === null || h === undefined) return;
    this.#timers.delete(h);
    this.#clock.clearTimeout(h);
  }

  #armLimitTimers(limitSec: number): void {
    this.#clearTimer(this.#timeNoteTimer);
    this.#clearTimer(this.#maxCallTimer);
    this.#timeNoteTimer = null;
    this.#maxCallTimer = null;

    if (limitSec > 20) {
      this.#timeNoteTimer = this.#setTimer(() => {
        if (!this.#ending && !this.#finished) this.#timeNote = true;
      }, (limitSec - 20) * 1000);
    }
    this.#maxCallTimer = this.#setTimer(() => {
      if (!this.#ending && !this.#finished) {
        this.#endedBy = 'system';
        void this.#endWithLines(['time_limit'], this.#outcome ?? 'callback', true);
      }
    }, limitSec * 1000);
  }

  #flowState() {
    return {
      fields: this.#fields,
      asks: this.#asks,
      visited: this.#visited,
      direction: this.#info.direction,
    };
  }

  #currentMission() {
    return missionOf(this.#brain.spec, this.#missionId);
  }

  #currentNode() {
    if (this.#keypad.active && this.#keypadNode) return this.#keypadNode;
    return resolveNode(this.#currentMission(), this.#flowState());
  }

  #setState(status: SessionState, nodeId: string | null): void {
    this.#state = status;
    this.#sink.state(status, nodeId);
  }

  #lineVars(): Record<string, string> {
    return {
      name: this.#info.lead?.name ?? '',
      ...this.#fields,
      ...this.#info.context,
    };
  }

  #resolveLineText(key: string, lang: Lang): string {
    const raw = this.#brain.spec.lines[key]?.text[lang]
      ?? this.#brain.spec.lines[key]?.text[this.#brain.spec.languages[0]!]
      ?? Object.values(this.#brain.spec.lines[key]?.text ?? {})[0]
      ?? '';
    return raw.replace(/\{([a-z][a-z0-9_]*)\}/g, (m, k: string) => this.#lineVars()[k] ?? m);
  }

  #resolvePartText(part: TurnPart, lang: Lang): string {
    if ('text' in part) return part.text;
    if ('fact' in part) {
      const f = factNo(this.#brain, part.fact);
      return f ? (f.spoken[lang]?.trim() || f.content) : '';
    }
    return this.#resolveLineText(part.line, lang);
  }

  #playOpening(): void {
    const key = this.#info.openingLine;
    const text = this.#resolveLineText(key, this.#language);
    this.#interruptible = true;
    this.#minBargeWords = 1;
    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [],
      facts: [],
      latency: null,
      logged: true,
    });
    group.expectingMore = false;
    group.onGroupComplete = () => {
      if (this.#state === 'opening' && !this.#ending && !this.#finished) {
        this.#setState('listening', this.#currentNode()?.id ?? null);
        this.#armSilenceTimer();
      }
    };
    this.#enqueuePartSynthesis(group.id, { line: key }, text, this.#language);
  }

  onAudio(pcm: Buffer): void {
    if (this.#finished || pcm.length === 0) return;
    if (this.#monitor?.active) {
      let agentSlice: Buffer = Buffer.alloc(0);
      if (this.#monitorAgentBuf.length > 0) {
        const take = Math.min(pcm.length, this.#monitorAgentBuf.length);
        agentSlice = this.#monitorAgentBuf.subarray(0, take);
        this.#monitorAgentBuf = take < this.#monitorAgentBuf.length
          ? Buffer.from(this.#monitorAgentBuf.subarray(take))
          : Buffer.alloc(0);
      }
      this.#monitor.frame(pcm, agentSlice);
    }
    if (this.#recorder && this.#brain.spec.policies.record_calls) {
      this.#recorder.customer(pcm);
    }
    this.#vad.push(pcm);
    if (this.#vad.speaking) {
      this.#lastSoundAt = this.#clock.now();
      this.#speechSegStartMs ??= this.#clock.now();
      if (this.#vad.speechMs > this.#prevVadSpeechMs) {
        this.#metrics.addCustomerTalkMs(this.#vad.speechMs - this.#prevVadSpeechMs);
        this.#prevVadSpeechMs = this.#vad.speechMs;
      }
    } else {
      this.#prevVadSpeechMs = 0;
      this.#speechSegStartMs = null;
    }
    this.#stt.write(pcm);
    if (this.#waitingHello) {
      if (this.#vad.speaking) {
        if (!this.#helloActive) {
          this.#helloActive = true;
          this.#clearTimer(this.#helloWaitTimer);
          this.#clearTimer(this.#helloGapTimer);
          this.#helloGapTimer = null;
          this.#helloWaitTimer = this.#setTimer(() => {
            this.#triggerOpeningAfterHello();
          }, this.#brain.spec.turn_taking.hello_wait_ms + 1500);
        }
      } else if (this.#helloActive) {
        this.#helloActive = false;
        this.#clearTimer(this.#helloWaitTimer);
        this.#helloWaitTimer = null;
        this.#clearTimer(this.#helloGapTimer);
        this.#helloGapTimer = this.#setTimer(() => {
          this.#triggerOpeningAfterHello();
        }, HELLO_GAP_MS);
      }
      return;
    }
    this.#detector.onAudio(this.#vad);
  }

  onPlayed(name: string): void {
    if (this.#finished) return;
    const idx = this.#inFlightCks.findIndex((c) => c.name === name);
    if (idx === -1) return;

    const confirmed = this.#inFlightCks.splice(0, idx + 1);
    const groupsToCheck = new Set<TurnGroup>();
    for (const ck of confirmed) {
      this.#clearTimer(ck.graceTimer);
      this.#totalConfirmedMs = Math.max(this.#totalConfirmedMs, ck.sentMsAtCheckpoint);
      this.#queuedMs = Math.max(0, this.#totalSentMs - this.#totalConfirmedMs);
      this.#lastPlayedAt = this.#clock.now();
      if (this.#activeItem && this.#activeItem.itemId === ck.itemId) {
        this.#activeItem.confirmedMs = ck.heardMs;
      }
      const group = this.#turnGroups.get(ck.turnGroupId);
      if (group) {
        if (ck.isPartEnd && ck.text !== null) group.heardParts.push(ck.text);
        groupsToCheck.add(group);
      }
      ck.onComplete?.();
    }
    this.#flushPlayedAgentAudio(this.#totalConfirmedMs);
    for (const group of groupsToCheck) {
      if (!group.expectingMore && !this.#hasPendingForGroup(group.id)) {
        this.#finishTurnGroup(group);
      }
    }

    this.#drainOutQueue();
  }

  onCleared(): void {
    this.#queuedMs = 0;
    this.#totalConfirmedMs = this.#totalSentMs;
  }

  onDtmf(d: string): void {
    if (this.#finished || this.#ending) return;
    if (this.#keypad.active) {
      this.#keypad.digit(d);
      if (this.#keypad.active) this.#armSilenceTimer();
      return;
    }
    // Unprompted digits are accepted only when the active node collects a phone or number field.
    const node = this.#currentNode();
    if (!node || !/^[0-9]$/.test(d.trim())) return;
    for (const key of node.collects) {
      if (Object.hasOwn(this.#fields, key)) continue;
      const def = this.#brain.spec.fields.find((f) => f.key === key);
      if (def && (def.type === 'phone' || def.type === 'number')) {
        this.#keypadNode = node;
        this.#keypad.begin(def);
        this.#keypad.digit(d);
        if (this.#keypad.active) this.#armSilenceTimer();
        return;
      }
    }
  }

  #onKeypadComplete(val: string | null, field: Brain['spec']['fields'][number]): void {
    this.#keypadNode = null;
    if (this.#finished || this.#ending) return;
    if (val !== null) {
      this.#fields[field.key] = val;
      this.#sink.fields?.({ ...this.#fields });
      this.#detector.setNode(this.#currentNode()?.answer_kind ?? 'free');
      const prompt = `[customer entered ${field.key} via keypad]`;
      if (!this.#speaking && !this.#inflight) {
        this.#run(this.#startCommittedTurn(prompt, 'okay'));
      } else if (!this.#inflight) {
        this.#pendingKeypadTurn = prompt;
      }
      return;
    }
    this.#detector.setNode(this.#currentNode()?.answer_kind ?? 'free');
    this.#armSilenceTimer();
  }

  command(c: z.infer<typeof CallCommand>): string {
    if (this.#finished || this.#ending) return 'call_ended';
    switch (c.command) {
      case 'hangup':
        this.#endedBy = 'supervisor';
        this.#hangUp();
        void this.end('system');
        return 'ok';
      case 'whisper':
        this.#whisper = c.text;
        if (this.#spec && !this.#spec.committed) this.#discardSpeculative();
        this.#sink.turn({
          seq: ++this.#sinkSeq,
          role: 'supervisor',
          text: c.text,
          language: null,
          node_id: this.#currentNode()?.id ?? null,
          interrupted: false,
          guardrail_hits: [],
          facts: [],
          latency: null,
          started_ms: this.#clock.now() - this.#startedAt,
        });
        return 'ok';
      case 'say_line': {
        if (!Object.hasOwn(this.#brain.spec.lines, c.line)) return 'unknown_line';
        this.#clearTimer(this.#silenceTimer);
        this.#silenceTimer = null;
        if (this.#speaking && this.#interruptible) this.#interrupt();
        const text = this.#resolveLineText(c.line, this.#language);
        const group = this.#startTurnGroup({
          language: this.#language,
          nodeId: this.#currentNode()?.id ?? null,
          guardrailHits: [],
          facts: [],
          latency: null,
          logged: true,
        });
        group.expectingMore = false;
        group.onGroupComplete = () => {
          if (!this.#ending && !this.#finished && this.#state !== 'transferring') {
            this.#setState('listening', this.#currentNode()?.id ?? null);
            this.#armSilenceTimer();
          }
        };
        this.#enqueuePartSynthesis(group.id, { line: c.line }, text, this.#language);
        return 'ok';
      }
      case 'transfer': {
        if (this.#transferring || this.#state === 'transferring') return 'already_transferring';
        if (!c.to && !this.#brain.spec.transfer.to && !this.#info.callId) return 'no_transfer_target';
        this.#transferring = true;
        void this.#executeTransfer(c.to, 'supervisor transfer', true);
        return 'ok';
      }
      case 'monitor_start':
        this.#monitor?.start();
        return 'ok';
      case 'monitor_stop':
        this.#monitor?.stop();
        this.#monitorAgentBuf = Buffer.alloc(0);
        return 'ok';
    }
  }

  onAmd(machine: boolean): void {
    if (this.#info.direction !== 'outbound' || this.#finished || this.#ending || this.#amdDone) return;
    this.#amd.provider(machine);
    if (this.#amd.verdict() === 'machine') {
      void this.#handleMachineDetected();
    }
  }

  async end(by: 'customer' | 'provider' | 'system'): Promise<void> {
    if (this.#finishPromise) return this.#finishPromise;
    if (!this.#ending && this.#endedBy !== 'supervisor' && this.#endedBy !== 'agent') {
      this.#endedBy = by;
    }
    this.#finishPromise = this.#finish(by);
    return this.#finishPromise;
  }

  #onStt(e: SttEvent): void {
    if (this.#finished) return;

    if (e.type === 'closed') {
      if (!e.expected && !this.#ending && !this.#finished) {
        this.#endedBy = 'provider';
        this.#error = 'stt closed unexpectedly';
        void this.#endWithLines(['error'], 'error_callback', false);
      }
      return;
    }

    if (e.type === 'error') {
      log.warn({ sessionId: this.#info.sessionId, err: e.error.message }, 'stt_event_error');
      return;
    }

    if (e.type === 'speech_start') {
      this.#speechSegStartMs ??= this.#clock.now();
    }

    if (e.type === 'speech_start' || (e.type === 'partial' && e.text.trim()) || (e.type === 'final' && e.text.trim())) {
      this.#customerSpoke = true;
      this.#lastSoundAt = this.#clock.now();
      if (e.type !== 'speech_start') { // a sound alone may be noise: only words stop the silence timer
        this.#silenceStrikes = 0;
        this.#clearTimer(this.#silenceTimer);
        this.#silenceTimer = null;
      }
      if (this.#falseBargeTimer) {
        this.#clearTimer(this.#falseBargeTimer);
        this.#falseBargeTimer = null;
      }
    }

    if ((e.type === 'partial' || e.type === 'final') && e.text.trim()) {
      if (this.#info.direction === 'outbound' && !this.#amdDone) {
        const elapsed = this.#clock.now() - this.#startedAt;
        if (elapsed <= 12_000) {
          const segMs = Math.max(
            this.#vad.speechMs,
            this.#speechSegStartMs !== null ? this.#clock.now() - this.#speechSegStartMs : 0,
          );
          this.#amd.heard(e.text, segMs);
          const verdict = this.#amd.verdict();
          if (verdict === 'machine') {
            if (e.type === 'final') this.#speechSegStartMs = null;
            void this.#handleMachineDetected();
            return;
          }
          if (verdict === 'ivr') {
            this.#answeredBy = 'ivr';
          } else if (verdict === 'screening' && !this.#screeningHandled) {
            if (e.type === 'final') this.#speechSegStartMs = null;
            this.#handleScreeningDetected();
            return;
          }
        } else {
          this.#amdDone = true;
        }
      }
    }

    if (e.type === 'final' || e.type === 'end_of_turn') {
      this.#speechSegStartMs = null;
    }

    if (e.type === 'partial' && e.text.trim()) {
      if (this.#speaking && this.#interruptible) {
        const echoTarget = this.#state === 'opening' && wordCount(e.text) === 1 ? '' : this.#currentSpokenText;
        if (shouldInterrupt({ partial: e.text, speaking: echoTarget, lang: this.#language, minWords: this.#minBargeWords })) {
          this.#interrupt();
        }
      }
      this.#maybeTriggerBackgroundEmbed(e.text);
    }

    if (e.type === 'final') {
      this.#handleSttLanguage(e);
      if (e.text.trim()) this.#maybeTriggerBackgroundEmbed(e.text);
    }

    if (this.#waitingHello) {
      if (e.type === 'speech_start' || (e.type === 'partial' && e.text.trim())) {
        this.#helloActive = true;
        this.#clearTimer(this.#helloWaitTimer);
        this.#clearTimer(this.#helloGapTimer);
        this.#helloGapTimer = null;
        this.#helloWaitTimer = this.#setTimer(() => {
          this.#triggerOpeningAfterHello();
        }, this.#brain.spec.turn_taking.hello_wait_ms + 1500);
      } else if (((e.type === 'final' && e.text.trim()) || e.type === 'end_of_turn') && !this.#vad.speaking) {
        this.#helloActive = false;
        this.#clearTimer(this.#helloWaitTimer);
        this.#helloWaitTimer = null;
        this.#clearTimer(this.#helloGapTimer);
        this.#helloGapTimer = this.#setTimer(() => {
          this.#triggerOpeningAfterHello();
        }, HELLO_GAP_MS);
      }
      return;
    }

    this.#detector.onStt(e);
  }

  #handleSttLanguage(e: Extract<SttEvent, { type: 'final' }>): void {
    if (!this.#brain.spec.allow_language_switch || this.#brain.spec.languages.length <= 1) return;
    const emptyOrLow = !e.text.trim() || (e.confidence !== null && e.confidence < 0.7);
    if (emptyOrLow) {
      this.#lowConfStreak++;
      if (this.#sttLangLocked && this.#lowConfStreak >= 2) {
        this.#sttLangLocked = false;
        this.#detectedLang = null;
        this.#detectedLangStreak = 0;
        this.#stt.setLanguage('auto');
      }
      return;
    }
    this.#lowConfStreak = 0;
    if (e.language && this.#brain.spec.languages.includes(e.language) && (e.confidence === null || e.confidence >= 0.7)) {
      if (this.#detectedLang === e.language) this.#detectedLangStreak++;
      else {
        this.#detectedLang = e.language;
        this.#detectedLangStreak = 1;
      }
      if (!this.#sttLangLocked && this.#detectedLangStreak >= 2) {
        this.#sttLangLocked = true;
        this.#switchLanguage(e.language);
      }
    }
  }

  #switchLanguage(lang: Lang): void {
    if (!this.#brain.spec.languages.includes(lang)) return;
    if (this.#language !== lang) {
      this.#language = lang;
      this.#detector.setLang(lang);
    }
    if (this.#brain.spec.allow_language_switch && this.#brain.spec.languages.length > 1) {
      this.#sttLangLocked = true;
      this.#stt.setLanguage(lang);
    }
  }

  #maybeTriggerBackgroundEmbed(text: string): void {
    if (this.#brain.tier !== 'B') return;
    if (wordCount(text) < 4 || this.#pendingEmbedText === text) return;
    this.#pendingEmbedText = text;
    this.#pendingEmbedVec = this.#deps.llm
      .embed([text], { purpose: 'voice_turn', tenantId: this.#info.tenantId, callId: this.#info.callId ?? undefined, agentId: this.#brain.agentId })
      .then((vecs) => vecs[0] ?? null)
      .catch(() => null);
  }

  /** Work nobody waits for: an unexpected error ends the call with the error line, it never takes the process down. */
  #run(p: Promise<unknown>): void {
    p.catch((e) => {
      log.error({ sessionId: this.#info.sessionId, err: String(e) }, 'session_task_failed');
      return this.#fail(e instanceof Error ? e : new Error(String(e)));
    }).catch((e) => log.error({ sessionId: this.#info.sessionId, err: String(e) }, 'session_fail_failed'));
  }

  #onDetectorEvent(e: { type: 'eager' | 'resumed' | 'commit'; text: string }): void {
    if (this.#finished || this.#ending || this.#state === 'transferring') return;

    if (e.type === 'eager') {
      if (!this.#speed.earlyThinking || this.#speaking || this.#inflight || this.#spec || !recentStats.speculationAllowed(this.#brain.agentId)) return;
      this.#startSpeculative(e.text);
      return;
    }

    if (e.type === 'resumed') {
      if (this.#spec && !this.#spec.committed) {
        this.#discardSpeculative();
      }
      return;
    }

    // Commit
    if (this.#speaking) {
      const remaining = this.#estimatedRemainingMs();
      if (remaining <= 1500 && e.text.trim()) {
        this.#heldSpeech = this.#heldSpeech ? `${this.#heldSpeech} ${e.text}` : e.text;
      }
      return;
    }

    this.#run(this.#handleCommit(e.text));
  }

  #estimatedRemainingMs(): number {
    if (!this.#speaking) return 0;
    const queued = this.#outQueue.reduce((s, item) => s + (item.type === 'chunk' ? item.ms : 0), 0);
    const queuedInOut = Math.max(queued, this.#activeItem ? this.#activeItem.length.ms - this.#activeItem.sentMs : 0); // the rest of this part may still be on its way to us
    const sentUnconfirmed = Math.max(0, this.#totalSentMs - this.#totalConfirmedMs);
    const elapsedSinceLast = this.#lastPlayedAt !== null
      ? this.#clock.now() - this.#lastPlayedAt
      : this.#playStartedAt !== null
        ? this.#clock.now() - this.#playStartedAt
        : 0;
    return Math.max(0, sentUnconfirmed - elapsedSinceLast + queuedInOut);
  }

  #startSpeculative(rawText: string): void {
    const safeText = redactCards(rawText);
    if (!safeText.trim()) return;
    const ac = new AbortController();
    const spec: SpeculativeRun = {
      text: safeText,
      ac,
      startedAt: this.#clock.now(),
      costEvents: [],
      parts: [],
      partLang: this.#language,
      guardHits: [],
      facts: [],
      usedFacts: [],
      doneTurn: null,
      error: null,
      finished: false,
      firstTokenAt: null,
      firstPartAt: null,
      retrievalMs: 0,
      usage: null,
      committed: false,
      onCommitted: null,
      run: null,
    };
    this.#spec = spec;
    spec.run = { text: safeText, seq: this.#turnSeq, ac, spec };

    void this.#runLlmTurn(spec.run).catch(() => {});
  }

  #discardSpeculative(): void {
    const spec = this.#spec;
    if (!spec) return;
    this.#spec = null;
    spec.ac.abort();
    recentStats.recordSpeculative(this.#brain.agentId, false);
    this.#metrics.recordSpeculative(false);
    for (const ev of spec.costEvents) {
      this.#deps.costs.add({ ...ev, purpose: 'voice_speculative_wasted' });
    }
    spec.costEvents.length = 0;
  }

  async #handleCommit(rawText: string): Promise<void> {
    if (this.#ending || this.#finished || this.#state === 'transferring') return;
    const safeText = redactCards(rawText).trim();
    if (!safeText) return;

    this.#clearTimer(this.#silenceTimer);
    this.#silenceTimer = null;
    this.#silenceStrikes = 0;
    this.#customerSpoke = true;

    if (hasPhrase(safeText, [...lexicon(this.#language).hold, ...en.hold])) {
      this.#holdPending = true;
    }

    const askedRepeat = hasPhrase(safeText, REPEAT_PHRASES);
    this.#manners.heard({ text: safeText, lang: this.#language, cutOff: false, askedRepeat });
    if (this.#manners.slow) this.#detector.setSlow(true);

    const detected = detectIntent(safeText, this.#language);
    this.#upsetThisTurn = this.#pendingUpsetHold || detected === 'abusive' || hasPhrase(safeText, UPSET_PHRASES);
    this.#pendingUpsetHold = false;

    const node = this.#currentNode();
    this.#sink.turn({
      seq: ++this.#sinkSeq,
      role: 'customer',
      text: safeText,
      language: this.#language,
      node_id: node?.id ?? null,
      interrupted: false,
      guardrail_hits: [],
      facts: [],
      latency: null,
      started_ms: this.#clock.now() - this.#startedAt,
    });
    this.#customerTurns.push(safeText);

    if (detectIntent(safeText, this.#language) === 'do_not_call') {
      if (this.#spec) this.#discardSpeculative();
      this.#inflight?.ac.abort();
      this.#inflight = null;
      this.#turnSeq++;
      await this.#handleDnc();
      return;
    }

    if (this.#inflight) {
      // Customer spoke again while thinking: abort old request and answer merged text once.
      this.#inflight.ac.abort();
      const merged = `${this.#inflight.text} ${safeText}`;
      this.#inflight = null;
      await this.#startCommittedTurn(merged, safeText);
      return;
    }

    if (this.#spec && !this.#whisper && sameMeaning(this.#spec.text, safeText, this.#language)) {
      const spec = this.#spec;
      this.#spec = null;
      spec.committed = true;
      recentStats.recordSpeculative(this.#brain.agentId, true);
      this.#metrics.recordSpeculative(true);
      for (const ev of spec.costEvents) {
        this.#deps.costs.add({ ...ev, purpose: 'voice_turn' });
      }
      spec.costEvents.length = 0;
      await this.#promoteSpeculativeTurn(spec, safeText);
      return;
    }

    if (this.#spec) {
      this.#discardSpeculative();
    }
    await this.#startCommittedTurn(safeText, safeText);
  }

  async #promoteSpeculativeTurn(spec: SpeculativeRun, committedText: string): Promise<void> {
    // It broke before it said anything: ask again, with the fallback model behind it.
    if (spec.finished && !spec.doneTurn && spec.parts.length === 0) return this.#startCommittedTurn(committedText, committedText);
    const seq = ++this.#turnSeq;
    const ac = spec.ac;
    this.#inflight = { text: committedText, seq, ac };
    this.#interruptedAfter = null; // this reply was asked for with these notes
    this.#pendingCutoffNote = false;
    this.#setState('thinking', this.#currentNode()?.id ?? null);

    const commitAt = this.#clock.now();
    const latency: TurnLatency = {
      eager_at: spec.startedAt - this.#startedAt,
      committed_at: commitAt - this.#startedAt,
      llm_first_token: spec.firstTokenAt !== null ? spec.firstTokenAt - spec.startedAt : null,
      first_part: spec.firstPartAt !== null ? spec.firstPartAt - spec.startedAt : null,
      tts_first_byte: null,
      first_audio_sent: null,
      first_content_sent: null,
      speculative_hit: true,
      retrieval_ms: spec.retrievalMs,
      filler: false,
      hedged: false,
    };

    if (spec.partLang !== this.#language) this.#switchLanguage(spec.partLang);

    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [...spec.guardHits],
      facts: [...spec.facts],
      latency,
      logged: true,
    });
    Object.assign(spec.run!, { seq, group, latency, commitAt }); // what is still being written now belongs to this turn

    for (const part of spec.parts) {
      if ('text' in part && this.#manners.tooSimilar(part.text)) continue;
      const spoken = this.#resolvePartText(part, this.#language);
      this.#enqueuePartSynthesis(group.id, part, spoken, this.#language, undefined, latency, commitAt);
    }

    if (spec.finished) {
      await this.#finalizeCommittedTurn({
        seq,
        ac,
        userText: committedText,
        turn: spec.doneTurn,
        error: spec.error,
        partsQueued: spec.parts.length,
        guardHits: spec.guardHits,
        usedFacts: spec.usedFacts,
        usage: spec.usage,
        group,
        latency,
        commitAt,
        toolRound: 0,
      });
      return;
    }

    await new Promise<void>((resolve) => {
      spec.onCommitted = () => {
        resolve();
      };
    });
    if (seq !== this.#turnSeq || this.#finished || ac.signal.aborted) return;
    if (!spec.doneTurn && spec.parts.length === 0) {
      group.ended = true;
      return this.#startCommittedTurn(committedText, committedText);
    }

    await this.#finalizeCommittedTurn({
      seq,
      ac,
      userText: committedText,
      turn: spec.doneTurn,
      error: spec.error,
      partsQueued: spec.parts.length,
      guardHits: spec.guardHits,
      usedFacts: spec.usedFacts,
      usage: spec.usage,
      group,
      latency,
      commitAt,
      toolRound: 0,
    });
  }

  async #startCommittedTurn(llmInputText: string, lastCustomerUtterance: string): Promise<void> {
    const seq = ++this.#turnSeq;
    const ac = new AbortController();
    this.#inflight = { text: llmInputText, seq, ac };
    this.#setState('thinking', this.#currentNode()?.id ?? null);

    const commitAt = this.#clock.now();
    const latency: TurnLatency = {
      eager_at: null,
      committed_at: commitAt - this.#startedAt,
      llm_first_token: null,
      first_part: null,
      tts_first_byte: null,
      first_audio_sent: null,
      first_content_sent: null,
      speculative_hit: false,
      retrieval_ms: 0,
      filler: false,
      hedged: false,
    };

    const ackCancel = this.#scheduleMicroAck(lastCustomerUtterance, seq, ac.signal, latency, commitAt);

    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [],
      facts: [],
      latency,
      logged: true,
    });

    const result = await this.#runLlmTurnWithFallback({
      text: llmInputText,
      seq,
      ac,
      group,
      latency,
      commitAt,
      onFirstContent: ackCancel,
    });
    ackCancel();

    if (seq !== this.#turnSeq || this.#finished || ac.signal.aborted) return;

    await this.#finalizeCommittedTurn({
      seq,
      ac,
      userText: llmInputText,
      turn: result.turn,
      error: result.error,
      partsQueued: result.partsQueued,
      guardHits: result.guardHits,
      usedFacts: result.usedFacts,
      usage: result.usage,
      group,
      latency,
      commitAt,
      toolRound: 0,
    });
  }

  #scheduleMicroAck(
    utterance: string,
    seq: number,
    signal: AbortSignal,
    latency: TurnLatency,
    commitAt: number,
  ): () => void {
    const words = wordCount(utterance);
    if (words <= 1) return () => {};
    if (this.#upsetThisTurn) return () => {};
    const detected = detectIntent(utterance, this.#language);
    if (detected === 'abusive' || detected === 'do_not_call' || detected === 'wrong_person') return () => {};
    const inferredIntent = detected ?? (isQuestion(utterance) ? 'question' : 'answer');

    let fired = false;
    let cancelled = false;
    const playNow = () => {
      if (cancelled || fired || signal.aborted || seq !== this.#turnSeq || this.#ending || this.#finished) return;
      const key = this.#manners.ack({ intent: inferredIntent, words, lastIntent: this.#lastCustomerIntent });
      if (!key) return;
      fired = true;
      latency.filler = true;
      if (latency.first_audio_sent === null) latency.first_audio_sent = this.#clock.now() - commitAt;
      const ackGroup = this.#startTurnGroup({
        language: this.#language,
        nodeId: this.#currentNode()?.id ?? null,
        guardrailHits: [],
        facts: [],
        latency: null,
        logged: false,
      });
      ackGroup.expectingMore = false;
      this.#enqueuePartSynthesis(ackGroup.id, { line: key }, null, this.#language);
    };

    const avg = this.#metrics.movingAvgContentMs(5);
    let timer: unknown = null;
    if (avg !== null && avg > MICRO_ACK_WAIT_MS) {
      playNow();
    } else {
      timer = this.#setTimer(playNow, MICRO_ACK_WAIT_MS);
    }

    return () => {
      cancelled = true;
      this.#clearTimer(timer);
      timer = null;
    };
  }

  async #runLlmTurnWithFallback(o: {
    text: string;
    seq: number;
    ac: AbortController;
    group: TurnGroup;
    latency: TurnLatency;
    commitAt: number;
    onFirstContent: () => void;
    extraMessages?: Msg[];
  }): Promise<{
    turn: Turn | null;
    error: Error | null;
    partsQueued: number;
    guardHits: string[];
    usedFacts: Fact[];
    usage: { in: number; cached_in: number; out: number } | null;
    attemptedModels: number;
  }> {
    const models = this.#deps.env.LLM_TURN_MODELS;
    const first = await this.#runLlmTurn({
      text: o.text,
      seq: o.seq,
      ac: o.ac,
      group: o.group,
      latency: o.latency,
      commitAt: o.commitAt,
      onFirstContent: o.onFirstContent,
      models,
      extraMessages: o.extraMessages,
    });
    if (!first.error || first.partsQueued > 0 || o.ac.signal.aborted || o.seq !== this.#turnSeq || this.#finished) {
      return first;
    }
    const remaining = models.slice(first.attemptedModels);
    if (first.attemptedModels > 1 && remaining.length === 0) {
      return first;
    }
    const fallbackModels = remaining.length > 0 ? remaining : models;
    return this.#runLlmTurn({
      text: o.text,
      seq: o.seq,
      ac: o.ac,
      group: o.group,
      latency: o.latency,
      commitAt: o.commitAt,
      onFirstContent: o.onFirstContent,
      models: fallbackModels,
      extraMessages: o.extraMessages,
    });
  }

  /** The stream, until it has been quiet for LLM_STALL_MS: then `stop` closes the request and this throws. */
  async *#untilStall<T>(stream: AsyncIterable<T>, stop: AbortController): AsyncIterable<T> {
    const it = stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = it.next();
        next.catch(() => {}); // a late failure of a request we gave up
        let timer: unknown;
        const quiet = new Promise<null>((resolve) => { timer = this.#setTimer(() => resolve(null), LLM_STALL_MS); });
        let r: IteratorResult<T> | null;
        try { r = await Promise.race([next, quiet]); } finally { this.#clearTimer(timer); }
        if (r === null) throw new Error('llm stalled');
        if (r.done) return;
        yield r.value;
      }
    } finally {
      stop.abort();
      void it.return?.().catch(() => {}); // not awaited: a stalled stream may never answer
    }
  }

  async #runLlmTurn(o: LlmRun): Promise<{
    turn: Turn | null;
    error: Error | null;
    partsQueued: number;
    guardHits: string[];
    usedFacts: Fact[];
    usage: { in: number; cached_in: number; out: number } | null;
    attemptedModels: number;
  }> {
    const mission = this.#currentMission();
    const node = this.#currentNode();
    const fresh = unlock(this.#brain, o.text, this.#unlocked);
    for (const f of fresh) this.#unlocked.add(f.id);

    const tRet0 = this.#clock.now();
    let vec: Float32Array | undefined;
    if (this.#brain.tier === 'B' && this.#pendingEmbedText === o.text && this.#pendingEmbedVec) {
      const settled = await Promise.race([this.#pendingEmbedVec, Promise.resolve('pending' as const)]);
      if (settled !== 'pending' && settled !== null) vec = settled;
    }
    const hits = this.#brain.tier === 'B' ? this.#brain.search(o.text, vec ? { vector: vec } : undefined).map((h) => h.fact) : [];
    const retrievalMs = this.#clock.now() - tRet0;
    if (o.spec) o.spec.retrievalMs = retrievalMs;
    if (o.latency) o.latency.retrieval_ms = retrievalMs;

    const unlockedFacts = this.#brain.facts.filter((f) => this.#unlocked.has(f.id));
    let userContent = turnMessage({
      known: this.#fields,
      node,
      unlocked: unlockedFacts,
      hits,
      whisper: o.spec ? null : this.#whisper,
      interruptedAfter: this.#interruptedAfter,
      said: o.text,
      brain: this.#brain,
      slow: this.#manners.slow,
      upset: this.#upsetThisTurn,
      cutOff: o.spec ? false : this.#pendingCutoffNote,
      lastAgentSentences: this.#manners.recentSentences(3),
    });
    if (!o.spec) {
      this.#whisper = null;
      this.#interruptedAfter = null;
      this.#pendingCutoffNote = false;
    }
    if (this.#timeNote) {
      userContent += '\n[time_note: 20 seconds left in this call — wrap up politely now.]';
    }

    const messages: Msg[] = [
      { role: 'system', content: systemPrompt(this.#brain, mission), cache: true },
      ...this.#history,
      { role: 'user', content: userContent },
      ...(o.extraMessages ?? []),
    ];

    const hasCallerPhone = Boolean(this.#info.context.phone && this.#info.context.phone !== 'anonymous');
    const narrowed = turnSchemaFor(this.#brain, mission, node, { hasCallerPhone });
    const guardHits: string[] = [];
    const saidThisTurn: string[] = [];
    const usedFacts: Fact[] = [];
    let partLang: Lang = this.#language;
    let partsQueued = 0;
    let doneTurn: Turn | null = null;
    let parseErr: Error | null = null;
    let usage: { in: number; cached_in: number; out: number } | null = null;

    const emitPart = (rawPart: TurnPart) => {
      if (o.ac.signal.aborted || o.seq !== this.#turnSeq || this.#finished) return;
      const guardRes = guardPart(rawPart, {
        brain: this.#brain,
        unlocked: this.#unlocked,
        fields: this.#fields,
        toolResults: this.#toolResults,
        now: this.#deps.now(),
        tz: this.#info.tz,
        saidThisTurn,
        lang: partLang,
      });
      if (guardRes.hits.length) {
        guardHits.push(...guardRes.hits);
        this.#metrics.recordGuardrailHit(guardRes.hits.length);
        if (o.spec) o.spec.guardHits.push(...guardRes.hits);
        if (o.group) o.group.guardrailHits.push(...guardRes.hits);
      }
      if (guardRes.action === 'drop' || !guardRes.part) return;
      const partKey = 'line' in guardRes.part ? guardRes.part.line : 'fact' in guardRes.part ? guardRes.part.fact : guardRes.part.text;
      if (saidThisTurn.includes(partKey)) return;
      const rawKey = 'line' in rawPart ? rawPart.line : 'fact' in rawPart ? rawPart.fact : rawPart.text;
      saidThisTurn.push(rawKey, partKey);

      if ('fact' in guardRes.part) {
        const f = factNo(this.#brain, guardRes.part.fact);
        if (f) {
          usedFacts.push(f);
          const ref = { chunk_id: f.id, topic: f.topic };
          if (o.spec) {
            o.spec.usedFacts.push(f);
            o.spec.facts.push(ref);
          }
          if (o.group) o.group.facts.push(ref);
        }
      }

      if ('text' in guardRes.part) {
        const tooSim = o.spec && !o.spec.committed
          ? this.#manners.wouldBeTooSimilar(guardRes.part.text)
          : this.#manners.tooSimilar(guardRes.part.text);
        if (tooSim) return;
      }

      partsQueued++;
      if (o.spec) {
        if (o.spec.firstPartAt === null) o.spec.firstPartAt = this.#clock.now();
        o.spec.parts.push(guardRes.part);
        if (!o.spec.committed) return;
      }

      if (o.latency && o.commitAt !== undefined && o.latency.first_part === null) {
        o.latency.first_part = this.#clock.now() - o.commitAt;
      }
      o.onFirstContent?.();
      if (o.group) {
        const spoken = this.#resolvePartText(guardRes.part, partLang);
        this.#enqueuePartSynthesis(o.group.id, guardRes.part, spoken, partLang, undefined, o.latency, o.commitAt);
      }
    };

    const parser = createTurnParser({
      schema: narrowed.zod,
      now: () => this.#clock.now(),
      onLanguage: (l) => {
        partLang = l;
        if (o.spec && !o.spec.committed) {
          o.spec.partLang = l;
          return;
        }
        if (this.#brain.spec.allow_language_switch && this.#brain.spec.languages.includes(l)) {
          this.#switchLanguage(l);
        }
      },
      onLine: (key) => emitPart({ line: key }),
      onFact: (id) => emitPart({ fact: id }),
      onSentence: (text) => emitPart({ text }),
      onDone: (turn) => {
        doneTurn = turn;
        if (o.spec) o.spec.doneTurn = turn;
      },
      onError: (e) => {
        parseErr = e;
        if (o.spec) o.spec.error = e;
      },
    });

    const models = o.models ?? this.#deps.env.LLM_TURN_MODELS;
    const useHedge = !o.spec && this.#speed.hedge && models.length >= 2 && this.#hedgeTracker.allowed(this.#deps.now().getTime());
    let attemptedModels = 1;
    let didHedge = false;
    let firstPartAt: number | null = null;
    const reqStartedAt = this.#clock.now();
    const attempt = new AbortController(); // stops this request only; `o.ac` stops the turn
    const reqSignal = AbortSignal.any([o.ac.signal, attempt.signal]);

    type HedgeAttempt = {
      idx: number;
      role: 'pending' | 'winner' | 'loser';
      costEvents: CostEventIn[];
      sawFirstPart: boolean;
    };
    const attempts: HedgeAttempt[] = [];

    try {
      if (useHedge) {
        attemptedModels = Math.min(2, models.length);
        const raced = hedged({
          models: models.slice(0, 2),
          delayMs: this.#hedgeTracker.delayMs(),
          signal: reqSignal,
          clock: this.#clock,
          isFirstPart: (x) => x.firstPart,
          onHedge: () => {
            didHedge = true;
            if (o.latency) o.latency.hedged = true;
            this.#metrics.recordHedge();
          },
          onWin: (winnerIdx) => {
            firstPartAt = this.#clock.now();
            for (const a of attempts) {
              a.role = a.idx === winnerIdx ? 'winner' : 'loser';
              const purpose = a.role === 'winner' ? 'voice_turn' : 'voice_hedge';
              for (const ev of a.costEvents) this.#deps.costs.add({ ...ev, purpose });
              a.costEvents.length = 0;
            }
          },
          run: (model: string, attemptSignal: AbortSignal) => {
            const idx = attempts.length;
            const meta: HedgeAttempt = { idx, role: 'pending', costEvents: [], sawFirstPart: false };
            attempts.push(meta);
            const probe = createTurnParser({
              schema: narrowed.zod,
              now: () => this.#clock.now(),
              onLanguage: () => {},
              onLine: () => { meta.sawFirstPart = true; },
              onFact: () => { meta.sawFirstPart = true; },
              onSentence: () => { meta.sawFirstPart = true; },
              onDone: () => { meta.sawFirstPart = true; },
              onError: () => {},
            });
            const stream = this.#deps.llm.stream({
              models: [model],
              messages,
              schema: narrowed.json,
              maxTokens: 1024,
              signal: attemptSignal,
              cost: { purpose: 'voice_turn', tenantId: this.#info.tenantId, callId: this.#info.callId ?? undefined, agentId: this.#brain.agentId },
              onUsage: (u) => {
                const uNorm = { in: u.in, cached_in: u.cached_in, out: u.out };
                usage = uNorm;
                this.#metrics.addLlmUsage(uNorm);
              },
              onCost: (ev) => {
                if (meta.role === 'winner') this.#deps.costs.add({ ...ev, purpose: 'voice_turn' });
                else if (meta.role === 'loser') this.#deps.costs.add({ ...ev, purpose: 'voice_hedge' });
                else meta.costEvents.push(ev);
              },
            });
            return (async function* () {
              for await (const delta of stream) {
                probe.push(delta);
                yield { delta, firstPart: meta.sawFirstPart };
              }
              probe.end();
            })();
          },
        });

        for await (const item of this.#untilStall(raced, attempt)) {
          if (o.ac.signal.aborted || o.seq !== this.#turnSeq || this.#finished) break;
          if (o.latency && o.commitAt !== undefined && o.latency.llm_first_token === null) {
            o.latency.llm_first_token = this.#clock.now() - o.commitAt;
          }
          parser.push(item.delta);
        }
        if (!o.ac.signal.aborted && o.seq === this.#turnSeq && !this.#finished) {
          parser.end();
        }
      } else {
        const stream = this.#deps.llm.stream({
          models,
          messages,
          schema: narrowed.json,
          maxTokens: 1024,
          signal: reqSignal,
          cost: { purpose: 'voice_turn', tenantId: this.#info.tenantId, callId: this.#info.callId ?? undefined, agentId: this.#brain.agentId },
          onUsage: (u) => {
            usage = { in: u.in, cached_in: u.cached_in, out: u.out };
            this.#metrics.addLlmUsage(usage);
            if (o.spec) o.spec.usage = usage;
          },
          onCost: (ev) => {
            if (o.spec && !o.spec.committed) {
              o.spec.costEvents.push(ev);
            } else {
              this.#deps.costs.add({ ...ev, purpose: 'voice_turn' });
            }
          },
        });

        for await (const delta of this.#untilStall(stream, attempt)) {
          if (o.ac.signal.aborted || o.seq !== this.#turnSeq || this.#finished) break;
          if (o.spec && o.spec.firstTokenAt === null) o.spec.firstTokenAt = this.#clock.now();
          if (o.latency && o.commitAt !== undefined && o.latency.llm_first_token === null) {
            o.latency.llm_first_token = this.#clock.now() - o.commitAt;
          }
          parser.push(delta);
        }
        if (!o.ac.signal.aborted && o.seq === this.#turnSeq && !this.#finished) {
          parser.end();
        }
      }
    } catch (err) {
      if (!o.ac.signal.aborted) {
        parseErr = err instanceof Error ? err : new Error(String(err));
        if (o.spec) o.spec.error = parseErr;
      }
    } finally {
      for (const a of attempts) {
        if (a.costEvents.length > 0) {
          const purpose = a.role === 'loser' || (a.role === 'pending' && a.idx > 0) ? 'voice_hedge' : 'voice_turn';
          for (const ev of a.costEvents) this.#deps.costs.add({ ...ev, purpose });
          a.costEvents.length = 0;
        }
      }
      if (!o.spec && !o.ac.signal.aborted) {
        if (firstPartAt !== null && !didHedge) {
          this.#hedgeTracker.recordSample(firstPartAt - reqStartedAt);
        }
        if (useHedge) {
          this.#hedgeTracker.recordTurn(didHedge, this.#deps);
        }
      }
      if (o.spec) {
        o.spec.finished = true;
        o.spec.onCommitted?.();
      }
    }

    return { turn: doneTurn, error: parseErr, partsQueued, guardHits, usedFacts, usage, attemptedModels };
  }

  async #finalizeCommittedTurn(c: {
    seq: number;
    ac: AbortController;
    userText: string;
    turn: Turn | null;
    error: Error | null;
    partsQueued: number;
    guardHits: string[];
    usedFacts: Fact[];
    usage: { in: number; cached_in: number; out: number } | null;
    group: TurnGroup;
    latency: TurnLatency;
    commitAt: number;
    toolRound: number;
  }): Promise<void> {
    if (c.seq !== this.#turnSeq || this.#finished || c.ac.signal.aborted) return;

    if (!c.turn) {
      if (c.partsQueued > 0) {
        // 05 §2.4 rule 5: keep what was spoken, keep old fields, log llm_schema_error, continue to Listening.
        log.warn({ sessionId: this.#info.sessionId, err: c.error?.message }, 'llm_schema_error');
        c.group.expectingMore = false;
        this.#inflight = null;
        if (!this.#hasPendingForGroup(c.group.id)) this.#finishTurnGroup(c.group);
        this.#metrics.recordTurn(c.latency);
        if (!this.#speaking && !this.#ending) {
          this.#setState('listening', this.#currentNode()?.id ?? null);
          this.#armSilenceTimer();
        }
        return;
      }
      c.group.expectingMore = false;
      this.#inflight = null;
      await this.#fail(c.error ?? new Error('llm failed'));
      return;
    }

    const turn = c.turn;
    this.#lastCustomerIntent = turn.intent;

    if (turn.intent === 'unclear') {
      this.#manners.heard({ text: '', lang: this.#language, cutOff: false, askedRepeat: true });
      if (this.#manners.slow) this.#detector.setSlow(true);
    }

    if (turn.outcome === 'dnc' || turn.intent === 'do_not_call') {
      c.group.expectingMore = false;
      this.#inflight = null;
      await this.#handleDnc();
      return;
    }

    const nodeBefore = this.#currentNode(); // the step this reply was written for; the new fields may finish it
    const accepted = acceptFields(
      this.#brain.spec,
      turn.fields,
      this.#customerTurns.slice(-2),
      this.#deps.now(),
      this.#info.tz,
      this.#fields,
    ).fields;
    Object.assign(this.#fields, accepted);
    if (Object.keys(accepted).length > 0) this.#sink.fields?.({ ...this.#fields });
    const parsedCb = parseCallbackFields(this.#fields, this.#info.tz);
    if (parsedCb) this.#callbackAt = parsedCb;

    if (this.#keypad.active && this.#keypad.field && Object.hasOwn(accepted, this.#keypad.field.key)) {
      this.#keypad.cancel();
      this.#keypadNode = null;
    }

    const upsetTurn = this.#upsetThisTurn || turn.intent === 'abusive' || turn.intent === 'not_interested';
    if (turn.intent === 'abusive' || turn.intent === 'not_interested') {
      this.#pendingUpsetHold = true;
    }

    if (nodeBefore && !upsetTurn) {
      for (const f of nodeBefore.collects) {
        if (!Object.hasOwn(this.#fields, f)) this.#asks[f] = (this.#asks[f] ?? 0) + 1;
      }
      this.#visited.add(nodeBefore.id);
    }

    let keypadTriggered = false;
    if (nodeBefore && !this.#keypad.active) {
      for (const fKey of nodeBefore.collects) {
        if (Object.hasOwn(this.#fields, fKey) || this.#keypadOffered.has(fKey)) continue;
        if ((this.#asks[fKey] ?? 0) < 2) continue;
        const fDef = this.#brain.spec.fields.find((f) => f.key === fKey);
        if (fDef && (fDef.type === 'phone' || fDef.type === 'number' || fDef.type === 'enum')) {
          this.#keypadOffered.add(fKey);
          this.#keypadNode = nodeBefore;
          this.#keypad.begin(fDef);
          keypadTriggered = true;
          break;
        }
      }
    }

    // Ensure ask_if_ai always plays i_am_ai even if model missed it
    let partsQueued = c.partsQueued;
    if (
      detectIntent(c.userText, this.#language) === 'ask_if_ai'
      && !turn.parts.some((p) => 'line' in p && p.line === 'i_am_ai')
      && !c.guardHits.includes('denied_being_ai')
    ) {
      partsQueued++;
      const text = this.#resolveLineText('i_am_ai', this.#language);
      this.#enqueuePartSynthesis(c.group.id, { line: 'i_am_ai' }, text, this.#language, undefined, c.latency, c.commitAt);
    }

    if (keypadTriggered) {
      partsQueued++;
      const kpText = this.#resolveLineText('use_keypad', this.#language);
      this.#enqueuePartSynthesis(c.group.id, { line: 'use_keypad' }, kpText, this.#language, undefined, c.latency, c.commitAt);
      const kpField = this.#keypad.field;
      if (kpField?.type === 'enum' && kpField.options?.length) {
        const choicesText = kpField.options.slice(0, 4).map((opt, idx) => `${idx + 1} for ${opt}`).join(', ');
        this.#enqueuePartSynthesis(c.group.id, { text: choicesText }, choicesText, this.#language, undefined, c.latency, c.commitAt);
      }
    } else if (partsQueued === 0 && !turn.tool) {
      const text = this.#resolveLineText('ask_repeat', this.#language);
      this.#enqueuePartSynthesis(c.group.id, { line: 'ask_repeat' }, text, this.#language, undefined, c.latency, c.commitAt);
    }

    this.#history.push(
      { role: 'user', content: c.userText },
      { role: 'assistant', content: JSON.stringify(turn) },
    );

    if (turn.outcome) this.#outcome = turn.outcome;

    // Handle tool call (after commit, max 2 rounds per turn)
    if (turn.tool && c.toolRound < MAX_TOOL_ROUNDS) {
      const toolOut = await this.#runToolCall(turn.tool, nodeBefore, c.seq, c.ac.signal);
      if (c.seq !== this.#turnSeq || this.#finished || c.ac.signal.aborted) return;

      if (toolOut.transferred) {
        c.group.expectingMore = false;
        this.#inflight = null;
        if (!this.#hasPendingForGroup(c.group.id)) this.#finishTurnGroup(c.group);
        return;
      }

      this.#toolResults.push(toolOut.text);
      const toolMsg: Msg = { role: 'user', content: `[tool result] ${JSON.stringify({ ok: toolOut.ok, text: toolOut.text })}` };
      this.#history.push(toolMsg);

      const round2 = await this.#runLlmTurnWithFallback({
        text: c.userText,
        seq: c.seq,
        ac: c.ac,
        group: c.group,
        latency: c.latency,
        commitAt: c.commitAt,
        onFirstContent: () => {},
        extraMessages: [],
      });
      if (c.seq !== this.#turnSeq || this.#finished || c.ac.signal.aborted) return;
      await this.#finalizeCommittedTurn({
        ...c,
        turn: round2.turn,
        error: round2.error,
        partsQueued: partsQueued + round2.partsQueued,
        guardHits: [...c.guardHits, ...round2.guardHits],
        usedFacts: [...c.usedFacts, ...round2.usedFacts],
        usage: round2.usage,
        toolRound: c.toolRound + 1,
      });
      return;
    }

    this.#inflight = null;

    const nextNode = this.#currentNode();
    this.#detector.setNode(nextNode?.answer_kind ?? 'free');

    if (turn.end_call && !keypadTriggered && !c.group.interrupted) { // talked over the goodbye: they have more to say
      this.#ending = true;
      this.#endedBy = 'agent';
      this.#saidGoodbye = true;
    }

    c.group.expectingMore = false;
    c.group.onGroupComplete = () => {
      if (this.#ending) {
        this.#hangUp();
        void this.end('agent' as unknown as 'system');
      } else if (!this.#finished && this.#state !== 'transferring') {
        this.#setState('listening', this.#currentNode()?.id ?? null);
        this.#armSilenceTimer();
      }
    };
    if (c.group.ended) c.group.onGroupComplete(); // interrupted while the model was still writing
    else if (!this.#hasPendingForGroup(c.group.id)) this.#finishTurnGroup(c.group);
  }

  async #runToolCall(
    call: ToolCall,
    node: FlowNode | null,
    seq: number,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string; transferred?: boolean }> {
    const allowed = (node?.tools.includes(call.name) ?? false) || call.name === 'switch_mission';
    if (!allowed) {
      return { ok: false, text: `Tool ${call.name} is not allowed on this step.` };
    }
    const argCheck = TOOL_ARGS[call.name].safeParse(call.args);
    if (!argCheck.success) {
      return { ok: false, text: 'Invalid tool arguments.' };
    }

    if (call.name === 'switch_mission') {
      const check = checkMissionSwitch({
        spec: this.#brain.spec,
        currentMissionId: this.#missionId,
        targetMissionId: call.args.mission ?? '',
        direction: this.#info.direction,
        switches: this.#missionSwitches,
      });
      if (!check.ok) return check;
      this.#missionSwitches++;
      this.#missionId = check.target.id;
      this.#toolState.mission = check.target.id;
      this.#toolState.missionSwitches = this.#missionSwitches;
      this.#detector.setNode(this.#currentNode()?.answer_kind ?? 'free');
    }

    if (call.name === 'transfer_to_human') {
      if (!this.#brain.spec.transfer.enabled) {
        this.#outcome = 'callback';
        return { ok: false, text: 'Transfer is not enabled; offer a callback.' };
      }
      return this.#executeTransfer(undefined, call.args.reason ?? 'customer requested human');
    }

    let momentTimer: unknown = null;
    momentTimer = this.#setTimer(() => {
      if (seq !== this.#turnSeq || signal.aborted || this.#finished) return;
      const g = this.#startTurnGroup({
        language: this.#language,
        nodeId: this.#currentNode()?.id ?? null,
        guardrailHits: [],
        facts: [],
        latency: null,
        logged: false,
      });
      g.expectingMore = false;
      this.#enqueuePartSynthesis(g.id, { line: 'one_moment' }, null, this.#language);
    }, ONE_MOMENT_DELAY_MS);

    let timeoutTimer: unknown = null;
    try {
      const res = await Promise.race([
        this.#tools(call, {
          tenantId: this.#info.tenantId,
          callId: this.#info.callId,
          leadId: this.#info.lead?.id ?? null,
          phoneNumberId: this.#info.phoneNumberId,
          committed: true,
          deps: this.#deps,
          spec: this.#brain.spec,
          phone: this.#info.context.phone ?? null,
          direction: this.#info.direction,
          tz: this.#info.tz,
          mission: this.#missionId,
          missionSwitches: this.#missionSwitches,
          fields: { ...this.#fields },
          customerTurns: this.#customerTurns,
          state: this.#toolState,
        }),
        new Promise<{ ok: false; text: string }>((resolve) => {
          timeoutTimer = this.#setTimer(() => resolve({ ok: false, text: 'tool_timeout' }), TOOL_TIMEOUT_MS);
        }),
      ]);
      return res;
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : 'tool_failed' };
    } finally {
      this.#clearTimer(momentTimer);
      this.#clearTimer(timeoutTimer);
    }
  }

  async #executeTransfer(requestedTo: string | undefined, reason: string, isSupervisor = false): Promise<{ ok: boolean; text: string; transferred?: boolean }> {
    this.#transferring = true;
    const elapsedSec = Math.max(0, Math.round((this.#clock.now() - this.#startedAt) / 1000));
    if (this.#info.callId) {
      try {
        const rows = await this.#deps.db.query<{ secs: number | null }>(
          'select app.reserve_call($1, $2) as secs',
          [this.#info.callId, elapsedSec + 1800],
        );
        const secs = rows[0]?.secs ?? null;
        if (secs === null || secs - elapsedSec < 60) {
          this.#transferring = false;
          this.#outcome = 'callback';
          return { ok: false, text: 'Not enough credits for transfer; promise a callback.' };
        }
        this.#armLimitTimers(Math.min(this.#brain.spec.policies.max_call_sec + 1800, secs));
      } catch (err) {
        this.#transferring = false;
        log.warn({ sessionId: this.#info.sessionId, err: err instanceof Error ? err.message : String(err) }, 'transfer_reserve_failed');
        this.#outcome = 'callback';
        return { ok: false, text: 'Could not reserve time for transfer; promise a callback.' };
      }
    }

    let phoneNumberId = this.#info.phoneNumberId ?? null;
    if (!phoneNumberId && this.#info.callId && this.#deps.db) {
      const [row] = await this.#deps.db.query<{ phone_number_id: string }>(
        `select phone_number_id from public.calls where id = $1 and tenant_id = $2`,
        [this.#info.callId, this.#info.tenantId],
      ).catch(() => []);
      phoneNumberId = row?.phone_number_id ?? null;
    }

    const target = this.#deps.db && phoneNumberId
      ? await chooseTarget(this.#deps.db, {
          tenantId: this.#info.tenantId,
          spec: this.#brain.spec,
          phoneNumberId,
          requested: requestedTo,
        })
      : (requestedTo ?? this.#brain.spec.transfer.to)
        ? { to: (requestedTo ?? this.#brain.spec.transfer.to)!, userId: null }
        : null;

    if (!target) {
      this.#transferring = false;
      this.#outcome = 'callback';
      if (this.#info.callId && this.#deps.db) {
        await this.#deps.db.query(
          `update public.calls
           set transfer_reason = 'no_agent_available',
               metrics = jsonb_set(coalesce(metrics, '{}'::jsonb), '{transfer_unavailable}', 'true'::jsonb)
           where id = $1`,
          [this.#info.callId],
        ).catch(() => {});
      }
      return {
        ok: false,
        text: 'No person is available right now. Tell the customer honestly and offer to book a callback with a preferred time.',
      };
    }

    let res: { ok: boolean; text: string } = { ok: true, text: 'Transferring call to a person.' };
    if (!isSupervisor) {
      res = await this.#tools(
        { name: 'transfer_to_human', args: { reason } },
        {
          tenantId: this.#info.tenantId,
          callId: this.#info.callId,
          leadId: this.#info.lead?.id ?? null,
          phoneNumberId: phoneNumberId ?? undefined,
          committed: true,
          deps: this.#deps,
          spec: this.#brain.spec,
          phone: this.#info.context.phone ?? null,
          direction: this.#info.direction,
          tz: this.#info.tz,
          mission: this.#missionId,
          missionSwitches: this.#missionSwitches,
          fields: { ...this.#fields },
          customerTurns: this.#customerTurns,
          state: this.#toolState,
        },
      );
      if (!res.ok) {
        this.#transferring = false;
        this.#outcome = 'callback';
        return res;
      }
    }

    if (this.#finished || this.#ending) {
      this.#transferring = false;
      return { ok: false, text: 'Call already ending.' };
    }

    this.#waitingHello = false;
    this.#helloActive = false;
    this.#clearTimer(this.#helloWaitTimer);
    this.#helloWaitTimer = null;
    this.#clearTimer(this.#helloGapTimer);
    this.#helloGapTimer = null;
    this.#clearTimer(this.#silenceTimer);
    this.#silenceTimer = null;

    this.#spec?.ac.abort();
    this.#spec = null;
    if (isSupervisor) {
      this.#inflight?.ac.abort();
      this.#inflight = null;
      this.#turnSeq++;
      if (this.#speaking) this.#interrupt(true);
    }

    this.#interruptible = false;
    this.#transfer = { to: target.to, reason };
    this.#outcome = 'transferred';
    this.#saidGoodbye = true;

    if (this.#info.callId && this.#deps.db) {
      const summary = buildTransferSummary({
        leadName: this.#info.lead?.name,
        mission: this.#currentMission().label,
        reason,
        fields: this.#fields,
        customerTurns: this.#customerTurns,
      });
      const patchMetrics: Record<string, unknown> = { transfer_summary: summary };
      if (target.userId) patchMetrics.transfer_user_id = target.userId;
      await this.#deps.db.query(
        `update public.calls
         set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else 'transferring' end,
             -- same write as status: a hangup during the transfer line must see outcome='transferred' to mark it incomplete
             outcome = case when status in ('completed','failed','busy','no_answer','canceled') then outcome else coalesce(outcome, 'transferred') end,
             transfer_to_e164 = $2,
             transfer_reason = $3,
             fields = $4::jsonb,
             language = $5,
             metrics = coalesce(metrics, '{}'::jsonb) || $6::jsonb
         where id = $1`,
        [this.#info.callId, target.to, reason, JSON.stringify(this.#fields), this.#language, JSON.stringify(patchMetrics)],
      ).catch(() => {});
    }

    this.#setState('transferring', this.#currentNode()?.id ?? null);

    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [],
      facts: [],
      latency: null,
      logged: true,
    });
    group.expectingMore = false;
    group.onGroupComplete = () => {
      this.#endedBy = 'agent';
      this.#transferReady = true;
      void this.#finish('transfer');
    };
    const text = this.#resolveLineText('transfer', this.#language);
    this.#enqueuePartSynthesis(group.id, { line: 'transfer' }, text, this.#language);
    return { ...res, transferred: true };
  }

  async #handleDnc(): Promise<void> {
    if (this.#ending || this.#finished) return;
    this.#ending = true;
    this.#outcome = 'dnc';
    this.#endedBy = 'agent';
    this.#saidGoodbye = true;
    this.#interruptible = false;
    this.#dropGroups();

    let timer: unknown;
    await Promise.race([this.#writeDncImmediate(), new Promise<void>((resolve) => { timer = this.#setTimer(resolve, DNC_WRITE_MS); })]);
    this.#clearTimer(timer);
    await this.#endWithLines(['dnc'], 'dnc', false);
  }

  async #writeDncImmediate(): Promise<void> {
    const db = this.#deps.db;
    if (!db) return;
    try {
      if (this.#info.callId) {
        const inserted = await db.query<{ id: string }>(
          `insert into public.dnc_registry (tenant_id, phone_e164, reason, source_call_id)
           select tenant_id, customer_phone, 'caller_request', id from public.calls where id = $1 and tenant_id = $2
           on conflict (tenant_id, phone_e164) do nothing returning id`,
          [this.#info.callId, this.#info.tenantId],
        );
        if (inserted.length > 0) return;
      }
      const rawPhone = this.#info.context.phone ?? this.#info.lead?.attributes.phone;
      const phone = rawPhone ? normalizePhone(rawPhone) : null;
      if (phone) {
        await db.query(
          `insert into public.dnc_registry (tenant_id, phone_e164, reason, source_call_id)
           values ($1, $2, 'caller_request', $3)
           on conflict (tenant_id, phone_e164) do nothing`,
          [this.#info.tenantId, phone, this.#info.callId],
        );
      }
    } catch (err) {
      log.warn({ sessionId: this.#info.sessionId, phone: maskPhone(this.#info.context.phone ?? ''), err: err instanceof Error ? err.message : String(err) }, 'dnc_write_failed');
    }
  }

  async #endWithLines(lineKeys: string[], outcome: string, interruptible: boolean): Promise<void> {
    if (this.#finished) return;
    this.#ending = true;
    this.#outcome = outcome;
    if (this.#sentAudioQueue.length > 0) {
      const elapsed = Math.max(0, this.#clock.now() - (this.#lastPlayedAt ?? this.#playStartedAt ?? this.#clock.now()));
      const unconfirmedSent = Math.max(0, this.#totalSentMs - this.#totalConfirmedMs);
      this.#flushHeardPartialAudio(Math.min(elapsed, unconfirmedSent));
    }

    this.#spec?.ac.abort();
    this.#spec = null;
    this.#inflight?.ac.abort();
    this.#inflight = null;
    this.#turnSeq++;
    this.#dropGroups();

    this.#interruptible = interruptible;
    this.#setState('ending', this.#currentNode()?.id ?? null);

    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [],
      facts: [],
      latency: null,
      logged: true,
    });
    group.expectingMore = false;
    group.onGroupComplete = () => {
      this.#hangUp();
      void this.#finish('ending');
    };

    try {
      for (const k of lineKeys) {
        const text = this.#resolveLineText(k, this.#language);
        this.#enqueuePartSynthesis(group.id, { line: k }, text, this.#language);
      }
    } catch {
      this.#hangUp();
      await this.#finish('ending_error');
    }
  }

  async #fail(err: Error): Promise<void> {
    this.#error = err.message.slice(0, 500);
    if (!this.#ending && !this.#finished) {
      if (this.#endedBy === 'customer') this.#endedBy = 'agent';
      await this.#endWithLines(['error'], this.#outcome ?? 'error_callback', false);
      return;
    }
    if (!this.#finished) {
      this.#hangUp();
      await this.#finish('fail');
    }
  }

  async #handleMachineDetected(): Promise<void> {
    if (this.#amdDone || this.#finished || this.#ending) return;
    this.#amdDone = true;
    this.#answeredBy = 'machine';
    this.#outcome = 'machine';
    this.#endedBy = 'agent';
    this.#waitingHello = false;
    this.#clearTimer(this.#helloWaitTimer);
    this.#helloWaitTimer = null;
    this.#clearTimer(this.#helloGapTimer);
    this.#helloGapTimer = null;

    const msgText = this.#resolveLineText('machine_message', this.#language).trim();
    if (this.#brain.spec.policies.leave_machine_message && msgText) {
      await this.#endWithLines(['machine_message'], 'machine', false);
      return;
    }

    this.#ending = true;
    this.#interruptible = false;
    if (this.#speaking) this.#interrupt(true);
    this.#hangUp();
    await this.#finish('machine');
  }

  #handleScreeningDetected(): void {
    if (this.#screeningHandled || this.#finished || this.#ending) return;
    this.#screeningHandled = true;
    this.#answeredBy = 'screening';
    this.#waitingHello = false;
    this.#clearTimer(this.#helloWaitTimer);
    this.#helloWaitTimer = null;
    this.#clearTimer(this.#helloGapTimer);
    this.#helloGapTimer = null;
    this.#clearTimer(this.#silenceTimer);
    this.#silenceTimer = null;
    if (this.#speaking) this.#interrupt(true);

    const mission = this.#currentMission();
    const intro = `This is ${this.#brain.spec.persona.name} from ${this.#brain.spec.business.name} calling regarding ${mission.label}.`;
    this.#screeningWaitMs = 20_000;
    const group = this.#startTurnGroup({
      language: this.#language,
      nodeId: this.#currentNode()?.id ?? null,
      guardrailHits: [],
      facts: [],
      latency: null,
      logged: true,
    });
    group.expectingMore = false;
    group.onGroupComplete = () => {
      if (!this.#ending && !this.#finished) {
        this.#setState('listening', this.#currentNode()?.id ?? null);
        this.#armSilenceTimer();
      }
    };
    this.#enqueuePartSynthesis(group.id, { text: intro }, intro, this.#language);
  }

  #armSilenceTimer(): void {
    this.#clearTimer(this.#silenceTimer);
    this.#silenceTimer = null;
    if (this.#ending || this.#finished || this.#speaking || this.#inflight || this.#state === 'transferring') return;
    const screeningWait = this.#screeningWaitMs;
    this.#screeningWaitMs = 0;
    const baseMs = screeningWait > 0
      ? screeningWait
      : this.#holdPending
        ? HOLD_SILENCE_MS
        : this.#manners.slow
          ? Math.round(this.#brain.spec.policies.silence_ms * 1.25)
          : this.#brain.spec.policies.silence_ms;
    const ms = this.#keypad.active ? Math.max(baseMs, 6000) : baseMs;
    this.#holdPending = false;
    this.#silenceTimer = this.#setTimer(() => {
      this.#onSilence();
    }, ms);
  }

  #onSilence(): void {
    if (this.#speaking || this.#inflight || this.#ending || this.#finished || this.#state === 'transferring') return;
    if (this.#clock.now() - this.#lastSoundAt < RECENT_SOUND_MS) { // talking right now, and the words are still on their way
      this.#silenceTimer = this.#setTimer(() => this.#onSilence(), RECENT_SOUND_MS);
      return;
    }
    if (this.#silenceStrikes++ === 0) {
      const text = this.#resolveLineText('still_there', this.#language);
      const group = this.#startTurnGroup({
        language: this.#language,
        nodeId: this.#currentNode()?.id ?? null,
        guardrailHits: [],
        facts: [],
        latency: null,
        logged: true,
      });
      group.expectingMore = false;
      group.onGroupComplete = () => {
        if (!this.#ending && !this.#finished) {
          this.#setState('listening', this.#currentNode()?.id ?? null);
          this.#armSilenceTimer();
        }
      };
      this.#enqueuePartSynthesis(group.id, { line: 'still_there' }, text, this.#language);
      return;
    }
    this.#endedBy = 'agent';
    void this.#endWithLines(['silence_end'], this.#outcome ?? 'no_response', true);
  }

  #startTurnGroup(o: {
    language: Lang;
    nodeId: string | null;
    guardrailHits: string[];
    facts: Array<{ chunk_id: string; topic: string }>;
    latency: TurnLatency | null;
    logged: boolean;
  }): TurnGroup & { onGroupComplete?: () => void } {
    const id = ++this.#turnGroupSeq;
    const g: TurnGroup = {
      id,
      seq: o.logged ? ++this.#sinkSeq : 0,
      language: o.language,
      nodeId: o.nodeId,
      guardrailHits: o.guardrailHits,
      facts: o.facts,
      latency: o.latency,
      startedMs: this.#clock.now() - this.#startedAt,
      heardParts: [],
      logged: o.logged,
      ended: false,
      interrupted: false,
      expectingMore: true,
      pendingSynths: 0,
    };
    this.#turnGroups.set(id, g);
    return g;
  }

  #hasPendingForGroup(groupId: number): boolean {
    const group = this.#turnGroups.get(groupId);
    return (group?.pendingSynths ?? 0) > 0
      || this.#outQueue.some((i) => i.turnGroupId === groupId)
      || this.#inFlightCks.some((c) => c.turnGroupId === groupId);
  }

  #finishTurnGroup(group: TurnGroup): void {
    if (group.ended) return;
    group.ended = true;
    if (group.latency) this.#metrics.recordTurn(group.latency);
    if (group.logged) {
      const fullText = group.heardParts.join(' ').trim();
      this.#sink.turn({
        seq: group.seq,
        role: 'agent',
        text: fullText,
        language: group.language,
        node_id: group.nodeId,
        interrupted: group.interrupted,
        guardrail_hits: group.guardrailHits,
        facts: group.facts,
        latency: group.latency,
        started_ms: group.startedMs,
      });
    }
    if (this.#outQueue.length === 0 && this.#inFlightCks.length === 0) {
      this.#speaking = false;
      this.#currentSpokenText = '';
      this.#playStartedAt = null;
      this.#lastPlayedAt = null;
    }
    group.onGroupComplete?.();
    if (this.#heldSpeech && !this.#speaking && !this.#ending && !this.#finished && this.#state !== 'transferring') {
      const held = this.#heldSpeech;
      this.#heldSpeech = null;
      this.#run(this.#handleCommit(held));
    } else if (this.#pendingKeypadTurn && !this.#speaking && !this.#inflight && !this.#ending && !this.#finished && this.#state !== 'transferring') {
      const kpPrompt = this.#pendingKeypadTurn;
      this.#pendingKeypadTurn = null;
      this.#run(this.#startCommittedTurn(kpPrompt, 'okay'));
    }
  }

  #enqueuePartSynthesis(
    groupId: number,
    part: TurnPart,
    spokenText: string | null,
    lang: Lang,
    onDone?: () => void,
    latency?: TurnLatency,
    commitAt?: number,
  ): void {
    const ttsAc = (this.#ttsAc ??= new AbortController());
    const signal = ttsAc.signal;
    const group = this.#turnGroups.get(groupId);
    if (!group || this.#finished) return;

    const itemId = ++this.#itemSeq;
    const synthStart = this.#clock.now();
    group.pendingSynths++;

    this.#ttsQueue = this.#ttsQueue.then(async () => {
      try {
        if (signal.aborted || this.#finished || group.ended) return;
        const open = (): AsyncIterable<Buffer> => {
          if ('line' in part) return this.#speaker.line(this.#brain, part.line, lang, this.#lineVars(), this.#manners.slow);
          if ('text' in part) return this.#speaker.text(this.#brain.spec, part.text, lang, signal, this.#manners.slow);
          const f = factNo(this.#brain, part.fact);
          const ready = f && this.#speed.readyAnswers ? this.#speaker.fact(this.#brain, f.id, lang, this.#manners.slow) : null;
          return ready ?? this.#speaker.text(this.#brain.spec, f ? (f.spoken[lang]?.trim() || f.content) : '', lang, signal, this.#manners.slow);
        };

        // The first words go out while the rest of the sentence is still being made: waiting for all of it was dead air.
        const length: PartLength = { ms: (spokenText?.length ?? 0) * MS_PER_CHAR };
        let accMs = 0;
        let sinceCkMs = 0;
        let held: Buffer[] | null = []; // null once the part has started to play
        const checkpoint = (isPartEnd: boolean) => {
          this.#outQueue.push({ type: 'checkpoint', name: `c${++this.#ckptSeq}`, itemId, text: spokenText, isPartEnd, turnGroupId: groupId, heardMs: accMs, onComplete: isPartEnd ? onDone : undefined });
        };
        const emit = (pcm: Buffer) => {
          if (sinceCkMs >= PACING_CHECKPOINT_MS) { // before the next chunk, so the last one of a part has only its own
            sinceCkMs = 0;
            checkpoint(false);
          }
          const ms = pcmMs(pcm);
          accMs += ms;
          sinceCkMs += ms;
          this.#outQueue.push({ type: 'chunk', pcm, ms, itemId, text: spokenText, length, turnGroupId: groupId });
        };
        const start = () => {
          if (!held) return;
          const first = held;
          held = null;
          if (spokenText) {
            this.#currentSpokenText = this.#currentSpokenText ? `${this.#currentSpokenText} ${spokenText}` : spokenText;
          }
          if (latency && commitAt !== undefined) {
            const dt = this.#clock.now() - commitAt;
            if (latency.first_content_sent === null) latency.first_content_sent = dt;
            if (latency.first_audio_sent === null) latency.first_audio_sent = dt;
          }
          if (this.#state !== 'opening' && this.#state !== 'ending' && this.#state !== 'transferring') {
            this.#minBargeWords = this.#brain.spec.turn_taking.bargein_min_words;
            this.#setState('speaking', this.#currentNode()?.id ?? null);
          }
          for (const pcm of first) emit(pcm);
        };

        for (let attempt = 1; ; attempt++) {
          const chunker = createChunker();
          const take = (chunks: Buffer[]) => {
            if (chunks.length === 0) return;
            if (held) held.push(...chunks);
            else for (const pcm of chunks) emit(pcm);
            if (held && held.reduce((n, b) => n + pcmMs(b), 0) >= START_MS) start();
            if (!held) this.#drainOutQueue();
          };
          try {
            for await (const buf of open()) {
              if (signal.aborted || this.#finished || group.ended) return;
              if (latency && commitAt !== undefined && latency.tts_first_byte === null) {
                latency.tts_first_byte = this.#clock.now() - synthStart;
              }
              take(chunker.push(buf));
            }
            if (signal.aborted || this.#finished || group.ended) return;
            take(chunker.flush());
            break;
          } catch (err) {
            if (signal.aborted || this.#finished || group.ended) return;
            // The voice broke off in the middle of a sentence. A person would start the sentence again, so do we, once.
            if (attempt === 1 && (accMs > 0 || held?.length)) {
              log.warn({ callId: this.#info.callId, err: String(err) }, 'tts_broke_off');
              if (held) held = [];
              continue;
            }
            await this.#fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }

        start();
        if (accMs === 0) {
          onDone?.();
          return;
        }
        length.ms = accMs;
        checkpoint(true);
        this.#drainOutQueue();
      } finally {
        group.pendingSynths = Math.max(0, group.pendingSynths - 1);
        if (!group.expectingMore && !this.#hasPendingForGroup(group.id)) {
          this.#finishTurnGroup(group);
        }
      }
    });
  }

  #drainOutQueue(): void {
    if (this.#finished) return;
    while (this.#outQueue.length > 0) {
      const head = this.#outQueue[0]!;
      if (head.type === 'chunk') {
        if (this.#queuedMs > 0 && this.#queuedMs + head.ms > MAX_PLIVO_QUEUED_MS) break;
        this.#outQueue.shift();
        this.#speaking = true;
        if (this.#playStartedAt === null) this.#playStartedAt = this.#clock.now();
        if (!this.#activeItem || this.#activeItem.itemId !== head.itemId) {
          this.#activeItem = {
            itemId: head.itemId,
            text: head.text,
            length: head.length,
            sentMs: 0,
            confirmedMs: 0,
            turnGroupId: head.turnGroupId,
          };
        }
        this.#activeGroupId = head.turnGroupId;
        this.#activeItem.sentMs += head.ms;
        this.#queuedMs += head.ms;
        this.#totalSentMs += head.ms;
        this.#metrics.addAgentTalkMs(head.ms);
        const lastQueued = this.#sentAudioQueue[this.#sentAudioQueue.length - 1];
        const atMs = lastQueued ? lastQueued.atMs + lastQueued.ms : Math.max(0, this.#clock.now() - this.#startedAt);
        this.#sentAudioQueue.push({ pcm: head.pcm, ms: head.ms, atMs, endSentMs: this.#totalSentMs });
        if (this.#monitor?.active) {
          this.#monitorAgentBuf = this.#monitorAgentBuf.length === 0
            ? Buffer.from(head.pcm)
            : Buffer.concat([this.#monitorAgentBuf, head.pcm]);
        }
        this.#send({
          event: 'playAudio',
          media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: head.pcm.toString('base64') },
        });
      } else {
        this.#outQueue.shift();
        const sentMsAtCk = this.#totalSentMs;
        const waitMs = Math.max(0, sentMsAtCk - this.#totalConfirmedMs) + MARK_GRACE_MS;
        const name = head.name;
        const graceTimer = this.#setTimer(() => {
          this.onPlayed(name);
        }, waitMs);
        this.#inFlightCks.push({
          name,
          itemId: head.itemId,
          text: head.text,
          isPartEnd: head.isPartEnd,
          turnGroupId: head.turnGroupId,
          sentMsAtCheckpoint: sentMsAtCk,
          heardMs: head.heardMs,
          graceTimer,
          onComplete: head.onComplete,
        });
        this.#send({ event: 'checkpoint', streamId: this.#info.sessionId, name });
      }
    }
  }

  #flushPlayedAgentAudio(upToSentMs: number): void {
    while (this.#sentAudioQueue.length > 0 && this.#sentAudioQueue[0]!.endSentMs <= upToSentMs) {
      const item = this.#sentAudioQueue.shift()!;
      if (this.#recorder && this.#brain.spec.policies.record_calls) {
        this.#recorder.agent(item.pcm, item.atMs);
      }
    }
  }

  #flushHeardPartialAudio(heardMs: number): void {
    let rem = Math.max(0, heardMs);
    while (rem > 0 && this.#sentAudioQueue.length > 0) {
      const item = this.#sentAudioQueue.shift()!;
      if (item.ms <= rem) {
        if (this.#recorder && this.#brain.spec.policies.record_calls) {
          this.#recorder.agent(item.pcm, item.atMs);
        }
        rem -= item.ms;
      } else {
        const sliceBytes = Math.min(item.pcm.length, Math.floor(rem * 8) * 2);
        if (sliceBytes >= 2 && this.#recorder && this.#brain.spec.policies.record_calls) {
          this.#recorder.agent(item.pcm.subarray(0, sliceBytes), item.atMs);
        }
        rem = 0;
      }
    }
    this.#sentAudioQueue.length = 0;
  }

  #interrupt(suppressMetrics = false): void {
    if (!this.#speaking) return;

    const elapsed = Math.max(
      0,
      this.#clock.now() - (this.#lastPlayedAt ?? this.#playStartedAt ?? this.#clock.now()),
    );
    const unconfirmedSent = Math.max(0, this.#totalSentMs - this.#totalConfirmedMs);
    const heardUnconfirmedMs = Math.min(elapsed, unconfirmedSent);
    this.#flushHeardPartialAudio(heardUnconfirmedMs);

    const groupId = this.#activeGroupId;
    const group = groupId !== null ? this.#turnGroups.get(groupId) : undefined;
    if (group && !group.ended && group.logged && !suppressMetrics) {
      let prefix = '';
      const active = this.#activeItem;
      if (active && active.turnGroupId === group.id && active.text) {
        const heardMs = active.confirmedMs + heardUnconfirmedMs;
        const ratio = heardMs / Math.max(active.length.ms, active.sentMs, 1);
        prefix = proportionalWordCut(active.text, ratio);
      }
      const heardFull = [...group.heardParts, prefix].filter(Boolean).join(' ').trim();
      group.interrupted = true;
      group.heardParts = heardFull ? [heardFull] : [];
      this.#interruptedAfter = heardFull || null;
      this.#finishTurnGroup(group);
    }

    this.#send({ event: 'clearAudio', streamId: this.#info.sessionId });
    this.#monitorAgentBuf = Buffer.alloc(0);
    this.#ttsAc?.abort();
    this.#ttsAc = null;
    this.#outQueue.length = 0;
    for (const ck of this.#inFlightCks) this.#clearTimer(ck.graceTimer);
    this.#inFlightCks.length = 0;
    this.#activeItem = null;
    this.#queuedMs = 0;
    this.#totalConfirmedMs = this.#totalSentMs;
    this.#lastPlayedAt = null;
    this.#playStartedAt = null;
    this.#speaking = false;
    this.#currentSpokenText = '';

    if (!suppressMetrics) {
      this.#metrics.recordBargeIn();
      this.#clearTimer(this.#falseBargeTimer);
      this.#falseBargeTimer = this.#setTimer(() => {
        this.#metrics.recordFalseBargeIn();
      }, FALSE_BARGE_IN_MS);
    }
    if (!this.#ending && !this.#finished) {
      for (const g of this.#turnGroups.values()) { // a group that was waiting behind the one we cut has nothing left to play
        if (!g.ended && !g.expectingMore && !suppressMetrics) { g.interrupted = true; this.#finishTurnGroup(g); }
      }
      this.#setState('listening', this.#currentNode()?.id ?? null);
      this.#armSilenceTimer();
    }
  }

  /** Before our own last words: nothing older may still play, or hang up when it ends. */
  #dropGroups(): void {
    if (this.#speaking) this.#interrupt(true);
    this.#ttsAc?.abort();
    this.#ttsAc = null;
    this.#outQueue.length = 0;
    for (const g of this.#turnGroups.values()) {
      if (g.ended) continue;
      g.onGroupComplete = undefined;
      g.interrupted = true;
      if (g.heardParts.length > 0) this.#finishTurnGroup(g);
      else g.ended = true;
    }
  }

  async #finish(_reason: string): Promise<void> {
    if (this.#finished) return;
    this.#finished = true;

    if (this.#sentAudioQueue.length > 0) {
      const elapsed = Math.max(0, this.#clock.now() - (this.#lastPlayedAt ?? this.#playStartedAt ?? this.#clock.now()));
      const unconfirmedSent = Math.max(0, this.#totalSentMs - this.#totalConfirmedMs);
      this.#flushHeardPartialAudio(Math.min(elapsed, unconfirmedSent));
    }

    this.#spec?.ac.abort();
    this.#spec = null;
    this.#inflight?.ac.abort();
    this.#inflight = null;
    this.#ttsAc?.abort();
    this.#ttsAc = null;

    for (const h of [...this.#timers]) {
      this.#clearTimer(h);
    }
    this.#outQueue.length = 0;
    this.#inFlightCks.length = 0;

    this.#stt.close();
    this.#keypad.cancel();
    this.#speaker.done();
    this.#monitor?.stop();
    this.#monitorAgentBuf = Buffer.alloc(0);

    if (this.#info.callId && this.#toolState.activeHold) {
      await releaseCallHolds(this.#deps.db, this.#info.tenantId, this.#info.callId).catch((err) => {
        log.warn({ callId: this.#info.callId, err: String(err) }, 'release_call_holds_failed');
      });
    }
    clearToolState(this.#info.callId);

    if (!this.#outcome) {
      this.#outcome = this.#customerSpoke ? 'incomplete' : 'no_response';
    }

    const result: CallResult = {
      status: this.#error && this.#outcome !== 'error_callback' ? 'failed' : 'completed',
      outcome: this.#outcome,
      ended_by: this.#endedBy,
      answered_by: this.#answeredBy,
      language: this.#language,
      fields: { ...this.#fields },
      callback_at: this.#callbackAt,
      customer_turns: this.#customerTurns.length + (this.#info.initialCustomerTurns ?? 0),
      said_goodbye: this.#saidGoodbye,
      transfer: this.#transfer,
      transfer_ready: this.#transferReady,
      metrics: this.#metrics.snapshot(),
      error: this.#error,
    };

    this.#setState('finished', null);
    await this.#sink.finish(result);
  }
}

export { verbalize };
