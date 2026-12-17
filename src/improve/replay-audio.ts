import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentSpec, FlowNode, LocalText } from '../contracts/agent-spec.ts';
import type { GoldenSave, TurnRow } from '../contracts/api.ts';
import type { CostEventIn } from '../contracts/billing.ts';
import { LANGS, type Lang } from '../contracts/common.ts';
import { ProposalPatch, RegressionResult } from '../contracts/improve.ts';
import type { CallMetrics, ToolCall } from '../contracts/turn.ts';
import type { Brain } from '../knowledge/brain.ts';
import { verbalize } from '../knowledge/verbalize.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { CostSink, CostTag, Deps, Msg } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { Breaker } from '../llm/breaker.ts';
import { shouldInterrupt } from '../voice/barge-in.ts';
import { EnergyVad } from '../voice/energy-vad.ts';
import { missionOf } from '../voice/flow.ts';
import { normalize } from '../voice/lexicon/index.ts';
import { openRoutedStt } from '../voice/stt/router.ts';
import type { OpenStt, SttEvent, SttStream } from '../voice/stt/types.ts';
import { textTurn, type TextState } from '../voice/text-engine.ts';
import { createDeepgramTts } from '../voice/tts/deepgram.ts';
import { createSarvamTts } from '../voice/tts/sarvam.ts';
import { buildTtsCostEvent, cacheKey, ttsRoutesFor, type Tts } from '../voice/tts/types.ts';
import { TurnDetector } from '../voice/turn-detector.ts';
import { checkCall } from './checks.ts';
import { personaCustomer, scriptedCustomer, type CustomerDriver } from './customer.ts';

export type AudioNoise = 'none' | 'street' | 'speakerphone';

export type AudioReplayReport = z.infer<typeof RegressionResult> & {
  cutoffs: number;
  false_interruptions: number;
  cost_paise: number;
  status: 'ok' | 'error';
  error?: string;
};

export type ReplayAudioOptions = {
  brain: Brain;
  golden: z.infer<typeof GoldenSave> & { id: string };
  noise: AudioNoise;
  repeat?: number;
  arm?: 'base' | 'candidate';
  maxCostPaise?: number;
  judge?: (transcript: Array<{ role: 'agent' | 'customer'; text: string }>) => Promise<number>;
  customerTts?: Tts;
  agentTts?: Tts;
  openStt?: OpenStt;
  fetchFn?: typeof fetch;
};

const AUDIO_PATCH_KINDS = new Set<z.infer<typeof ProposalPatch>['kind']>([
  'endpointing_param',
  'stt_keyterm',
  'pronunciation',
]);

export const DEFAULT_MAX_REPLAY_AUDIO_COST_PAISE = 500;
const FRAME_BYTES = 320; // 20 ms at 8 kHz s16le mono
const FRAME_MS = 20;
const FALLBACK_USD_INR = 92;
const VALID_LANGS = new Set<string>(LANGS);
const JudgeScoreReply = z.object({ score: z.number().min(0).max(100) });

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

/** Audio replay is required only for endpointing, STT keyterm, and pronunciation changes (05 §7.5). */
export function needsAudioReplay(kind: z.infer<typeof ProposalPatch>['kind']): boolean {
  return AUDIO_PATCH_KINDS.has(kind);
}

/** Deterministic 8 kHz s16le line-noise mixer without mutating the input buffer. */
export function applyLineNoise(pcm: Buffer, noise: AudioNoise, echoPcm?: Buffer): Buffer {
  const out = Buffer.from(pcm);
  if (noise === 'none') return out;

  const amp = noise === 'street' ? 450 : 200;
  let state = 0x9e3779b9;
  const samples = Math.floor(out.length / 2);
  for (let i = 0; i < samples; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const rand = ((state >>> 16) / 32768 - 1) * amp;
    const echo =
      noise === 'speakerphone' && echoPcm && i * 2 + 1 < echoPcm.length
        ? echoPcm.readInt16LE(i * 2) * 0.25
        : 0;
    const mixed = Math.round(out.readInt16LE(i * 2) + rand + echo);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), i * 2);
  }
  return out;
}

function eventPaise(e: CostEventIn): number {
  if (e.cost_paise !== null && e.cost_paise !== undefined) return e.cost_paise;
  if (e.usd_micros !== null && e.usd_micros !== undefined) {
    return (e.usd_micros / 1_000_000) * FALLBACK_USD_INR * 100;
  }
  return 0;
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

function defaultTtsFor(
  provider: 'sarvam' | 'deepgram',
  deps: Deps,
  fetchFn?: typeof fetch,
): Tts {
  return provider === 'deepgram'
    ? createDeepgramTts(deps.env.DEEPGRAM_API_KEY, { fetchFn })
    : createSarvamTts(deps.env.SARVAM_API_KEY, { fetchFn });
}

async function synthText(o: {
  deps: Deps;
  spec: AgentSpec;
  text: string;
  lang: Lang;
  role: 'customer' | 'agent';
  cache: boolean;
  tts?: Tts;
  fetchFn?: typeof fetch;
  costs: CostSink;
  sessionId: string;
}): Promise<Buffer> {
  if (!o.text.trim()) return Buffer.alloc(0);
  const route = ttsRoutesFor(o.spec, o.lang, 1)[0]!;
  const key = `replay/${o.role}/${sha256Hex(
    `${o.role}:${cacheKey({ text: o.text, lang: o.lang, model: route.model, voice: route.voice, pace: route.pace })}`,
  )}`;

  if (o.cache) {
    const cached = await o.deps.storage.get('tts-cache', key);
    if (cached && cached.length > 0) return cached;
  }

  const tts = o.tts ?? defaultTtsFor(route.provider, o.deps, o.fetchFn);
  const ac = new AbortController();
  const chunks: Buffer[] = [];
  for await (const buf of tts({
    text: o.text,
    lang: o.lang,
    model: route.model,
    voice: route.voice,
    pace: route.pace,
    signal: ac.signal,
  })) {
    chunks.push(buf);
  }
  const pcm = Buffer.concat(chunks);
  if (o.cache && pcm.length > 0) {
    await o.deps.storage.put('tts-cache', key, pcm, 'audio/pcm');
  }

  const tag: CostTag = { purpose: 'replay', tenantId: null };
  o.costs.add(
    buildTtsCostEvent(tag, {
      key: `tts:${o.sessionId}:${o.role}:${sha256Hex(o.text).slice(0, 12)}`,
      provider: route.provider,
      model: route.model,
      chars: o.text.length,
      at: o.deps.now(),
    }),
  );
  return pcm;
}

function frameBuffer(pcm: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let off = 0; off < pcm.length; off += FRAME_BYTES) {
    const slice = pcm.subarray(off, off + FRAME_BYTES);
    if (slice.length === FRAME_BYTES) {
      frames.push(slice);
    } else {
      const padded = Buffer.alloc(FRAME_BYTES);
      slice.copy(padded);
      frames.push(padded);
    }
  }
  return frames;
}

/**
 * Audio-mode golden replay (05 §7.5): synthesises and caches customer audio once,
 * applies line noise (`none` | `street` | `speakerphone`), feeds through STT + EnergyVad +
 * TurnDetector + barge-in detector, tracks cut-offs, false interruptions, and stops with
 * `error` if cumulative cost exceeds `maxCostPaise`.
 */
export async function replayAudio(deps: Deps, o: ReplayAudioOptions): Promise<AudioReplayReport> {
  const { brain, golden } = o;
  const frozenAt = new Date(golden.script.now);
  if (Number.isNaN(frozenAt.getTime())) {
    throw new AppError('validation_failed', 'Golden script has an invalid timestamp');
  }

  const maxCostPaise = o.maxCostPaise ?? DEFAULT_MAX_REPLAY_AUDIO_COST_PAISE;
  let runCostPaise = 0;
  const runCosts: CostSink = {
    add(e) {
      runCostPaise += eventPaise(e);
      deps.costs.add(e);
    },
    async flush() {
      await deps.costs.flush();
    },
  };

  const sessionId = randomUUID();
  const replayCostTag: CostTag = { purpose: 'replay', tenantId: null, callId: sessionId };
  const replayLlm: Deps['llm'] = {
    ...deps.llm,
    async json<S extends z.ZodType>(req: { models: string[]; messages: Msg[]; schema: S; maxTokens: number; cost: CostTag; timeoutMs?: number }) {
      const res = await deps.llm.json<S>(req);
      if (res.usage.usd_micros !== null && res.usage.usd_micros > 0) {
        runCostPaise += (res.usage.usd_micros / 1_000_000) * FALLBACK_USD_INR * 100;
      }
      return res;
    },
  };

  const replayDeps: Deps = {
    ...deps,
    llm: replayLlm,
    now: () => new Date(frozenAt),
    realtime: { broadcast: () => {} },
    costs: runCosts,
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
  let cutoffs = 0;
  let falseInterruptions = 0;

  let agentSpeaking = false;
  let speakingText = '';
  let turnLang: Lang = VALID_LANGS.has(golden.language) ? golden.language : 'en-IN';
  let activeDetector: TurnDetector | null = null;
  let fallbackSttText = '';

  const sttEventHandler = (e: SttEvent) => {
    if (agentSpeaking && (e.type === 'partial' || e.type === 'final')) {
      if (
        shouldInterrupt({
          partial: e.text,
          speaking: speakingText,
          lang: turnLang,
          minWords: brain.spec.turn_taking.bargein_min_words,
        })
      ) {
        falseInterruptions++;
      }
      return;
    }
    if (e.type === 'final' && e.text.trim()) {
      fallbackSttText = [fallbackSttText, e.text.trim()].filter(Boolean).join(' ');
    }
    activeDetector?.onStt(e);
  };

  const sttCostTag: CostTag = replayCostTag;
  const stt: SttStream = o.openStt
    ? o.openStt({
        model: brain.spec.languages.length === 1 && brain.spec.languages[0] === 'en-IN' ? 'flux-general-en' : 'saaras:v4',
        lang: turnLang,
        keyterms: brain.spec.keyterms,
        apiKey: replayDeps.env.DEEPGRAM_API_KEY,
        onEvent: sttEventHandler,
      })
    : openRoutedStt({
        spec: brain.spec,
        lang: turnLang,
        env: replayDeps.env,
        breakers: {},
        costs: runCosts,
        cost: sttCostTag,
        sessionId,
        onEvent: sttEventHandler,
        onFailover: () => {},
        now: replayDeps.now,
      });

  const playAgentUtterance = async (rawText: string, lang: Lang): Promise<Buffer> => {
    const spoken = verbalize(rawText, lang, brain.spec);
    const pcm = await synthText({
      deps: replayDeps,
      spec: brain.spec,
      text: spoken,
      lang,
      role: 'agent',
      cache: false,
      tts: o.agentTts,
      fetchFn: o.fetchFn,
      costs: runCosts,
      sessionId,
    });
    if (pcm.length > 0 && o.noise === 'speakerphone') {
      agentSpeaking = true;
      speakingText = rawText;
      const echoStream = applyLineNoise(Buffer.alloc(pcm.length), 'speakerphone', pcm);
      for (const frame of frameBuffer(echoStream)) stt.write(frame);
      agentSpeaking = false;
      speakingText = '';
    }
    return pcm;
  };

  const makeErrorReport = (message: string): AudioReplayReport => {
    const base = RegressionResult.parse({
      golden_id: golden.id,
      arm: o.arm ?? 'candidate',
      repeat: o.repeat ?? 1,
      passed: false,
      failed_expectations: [`error: ${message}`],
      violations: [],
      score: null,
      transcript,
    });
    return {
      ...base,
      cutoffs,
      false_interruptions: falseInterruptions,
      cost_paise: Math.round(runCostPaise * 100) / 100,
      status: 'error',
      error: message,
    };
  };

  try {
    const openingRaw = inLanguage(brain.spec.lines[mission.opening]?.text ?? {}, golden.language);
    const openingText = fillPlaceholders(openingRaw, { ...golden.script.lead, ...initialFields }).trim();
    let lastAgentPcm: Buffer = Buffer.alloc(0);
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
      lastAgentPcm = await playAgentUtterance(openingText, turnLang);
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }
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
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }

      const cust = await driver.next({
        agentSaid: lastAgentText,
        turnIndex: i,
        language: state.language,
        history: transcript,
      });
      if (!cust) break;

      turnLang = state.language;
      const cleanCustomerPcm = await synthText({
        deps: replayDeps,
        spec: brain.spec,
        text: cust.text,
        lang: state.language,
        role: 'customer',
        cache: true,
        tts: o.customerTts,
        fetchFn: o.fetchFn,
        costs: runCosts,
        sessionId,
      });
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }

      const noisyPcm = applyLineNoise(cleanCustomerPcm, o.noise, lastAgentPcm);
      const currentNode: FlowNode | undefined =
        mission.flow.find((n) => !state.visited.includes(n.id)) ?? mission.flow[0];
      const commits: string[] = [];
      const vad = new EnergyVad();
      fallbackSttText = '';
      activeDetector = new TurnDetector({
        cfg: brain.spec.turn_taking,
        lang: state.language,
        kind: currentNode?.answer_kind ?? 'free',
        emit(ev) {
          if (ev.type === 'commit' && ev.text.trim()) commits.push(ev.text.trim());
        },
        onCutoff() {
          cutoffs++;
        },
      });

      for (const frame of frameBuffer(noisyPcm)) {
        stt.write(frame);
        vad.push(frame);
        activeDetector.onAudio(vad);
      }

      const trailingMs = brain.spec.turn_taking.max_silence_ms + 400;
      const silenceFrame = Buffer.alloc(FRAME_BYTES);
      for (let ms = 0; ms < trailingMs; ms += FRAME_MS) {
        stt.write(silenceFrame);
        vad.push(silenceFrame);
        activeDetector.onAudio(vad);
      }
      activeDetector = null;

      const recognized = (commits.join(' ').trim() || fallbackSttText || cust.text).trim();

      transcript.push({ role: 'customer', text: recognized });
      checkTurns.push({
        seq: ++seq,
        role: 'customer',
        text: recognized,
        language: state.language,
        node_id: null,
        interrupted: false,
        guardrail_hits: [],
        facts: [],
        latency: null,
        started_ms: seq * 1000,
      });

      const r = await textTurn(replayDeps, state, recognized, replayCostTag);
      turnsRun++;
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }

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

      lastAgentPcm = await playAgentUtterance(r.say, state.language);
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }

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
          cost: replayCostTag,
          messages: [
            { role: 'system', content: 'Score the quality of this call transcript from 0 to 100 as JSON {"score": N}.' },
            { role: 'user', content: transcript.map((t) => `${t.role}: ${t.text}`).join('\n') },
          ],
        });
        score = Math.round(value.score);
      }
      if (runCostPaise > maxCostPaise) {
        return makeErrorReport(`cost limit exceeded (${runCostPaise.toFixed(2)} > ${maxCostPaise} paise)`);
      }
    }

    const { violations } = checkCall({
      spec: brain.spec,
      facts: brain.facts,
      turns: checkTurns,
      outcome,
      metrics: { ...ZERO_METRICS, turns: turnsRun, false_barge_ins: falseInterruptions },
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

    const base = RegressionResult.parse({
      golden_id: golden.id,
      arm: o.arm ?? 'candidate',
      repeat: o.repeat ?? 1,
      passed: failed.length === 0,
      failed_expectations: failed,
      violations,
      score,
      transcript,
    });
    return {
      ...base,
      cutoffs,
      false_interruptions: falseInterruptions,
      cost_paise: Math.round(runCostPaise * 100) / 100,
      status: 'ok',
    };
  } catch (err) {
    return makeErrorReport(err instanceof Error ? err.message : String(err));
  } finally {
    stt.close();
  }
}
