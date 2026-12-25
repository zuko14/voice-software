import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { getTemplate } from '../src/agents/templates/index.ts';
import type { AgentSpec } from '../src/contracts/agent-spec.ts';
import { Lang } from '../src/contracts/common.ts';
import type { PlivoIn, PlivoOut } from '../src/contracts/plivo.ts';
import type { CallMetrics } from '../src/contracts/turn.ts';
import type { Db } from '../src/db/client.ts';
import { connect } from '../src/db/client.ts';
import { encrypt, sha256Hex } from '../src/lib/crypto.ts';
import type { Deps } from '../src/lib/deps.ts';
import { loadEnv } from '../src/lib/env.ts';
import { log } from '../src/lib/log.ts';
import { createSupabase } from '../src/lib/supabase.ts';
import { createLlm } from '../src/llm/openrouter.ts';
import { createPlivo } from '../src/telephony/plivo.ts';
import { pcmMs, wavHeader } from '../src/voice/audio.ts';
import { CallRegistry } from '../src/voice/registry.ts';
import { buildVoiceServer } from '../src/voice/server.ts';
import { openRoutedStt } from '../src/voice/stt/router.ts';
import type { SttEvent } from '../src/voice/stt/types.ts';
import { createDeepgramTts } from '../src/voice/tts/deepgram.ts';
import { createSarvamTts } from '../src/voice/tts/sarvam.ts';
import { ttsRoutesFor } from '../src/voice/tts/types.ts';
import { scriptedCustomer, type CustomerAction, type CustomerDriver, type CustomerLine } from '../src/improve/customer.ts';

export const ALL_SCENARIOS = [
  'visit',
  'callback',
  'fees',
  'dnc',
  'silent',
  'barge_in',
  'backchannel',
  'phone_in_pieces',
  'switch_language',
  'keypad',
  'slow_caller',
  'two_missions',
] as const;

export type ScenarioName = (typeof ALL_SCENARIOS)[number];

const FRAME_BYTES = 320; // 20 ms @ 8 kHz s16le mono
const FRAME_MS = 20;
const SILENCE_FRAME = Buffer.alloc(FRAME_BYTES);

export type ScenarioResult = {
  scenario: ScenarioName;
  run: number;
  callId: string;
  status: string;
  outcome: string | null;
  language: string | null;
  turns: number;
  clearAudioCount: number;
  playedStreamEvents: number;
  playedStreamMinDelayMs: number;
  metrics: Partial<CallMetrics>;
  wavPath: string;
  passed: boolean;
  failures: string[];
};

export type SimOptions = {
  agent: string;
  lang: Lang;
  scenarios: ScenarioName[];
  runs: number;
  offline: boolean;
  outDir: string;
  cacheDir: string;
  reportPath?: string;
  db?: Db;
  customer?: CustomerDriver;
};

export type SimSummary = {
  results: ScenarioResult[];
  synthStats: { synthesized: number; cacheHits: number };
  summary: {
    totalRuns: number;
    passedRuns: number;
    scenarios: Record<string, { runs: number; passed: number; perceivedP50: number | null; perceivedP95: number | null; contentP50: number | null; contentP95: number | null }>;
  };
  table: string;
};

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** Rough cost estimate printed before any live-API simulation run. */
export function estimateRealCost(o: { scenarios: string[]; runs: number }): { totalPaise: number; totalInr: number; summary: string } {
  const totalCalls = o.scenarios.length * o.runs;
  const avgMinPerCall = 0.75;
  const avgTurnsPerCall = 4;
  const sttPaise = Math.round(totalCalls * avgMinPerCall * 35); // ~₹0.35/min
  const ttsPaise = Math.round(totalCalls * avgTurnsPerCall * 80 * 0.15); // ~₹0.15/1k chars
  const llmPaise = Math.round(totalCalls * avgTurnsPerCall * 12); // ~₹0.12/turn
  const custTtsPaise = Math.round(o.scenarios.length * 120 * 0.15); // customer lines synthesised once
  const totalPaise = sttPaise + ttsPaise + llmPaise + custTtsPaise;
  const totalInr = Math.round(totalPaise) / 100;
  const summary = `Estimated real-mode cost: ₹${totalInr.toFixed(2)} for ${totalCalls} simulated call(s) (STT ₹${(sttPaise / 100).toFixed(2)}, Agent TTS ₹${(ttsPaise / 100).toFixed(2)}, Customer TTS ₹${(custTtsPaise / 100).toFixed(2)}, LLM ₹${(llmPaise / 100).toFixed(2)})`;
  return { totalPaise, totalInr, summary };
}

function makeTonePcm(durationMs: number, freqHz = 320, amp = 5000): Buffer {
  const samples = Math.floor((8000 * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 8000) * amp);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function rmsEnergy(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

function interleaveStereo(left: Buffer, right: Buffer): Buffer {
  const frames = Math.floor(Math.min(left.length, right.length) / 2);
  const out = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    out.writeInt16LE(left.readInt16LE(i * 2), i * 4);
    out.writeInt16LE(right.readInt16LE(i * 2), i * 4 + 2);
  }
  return out;
}

function scenarioScript(scenario: ScenarioName, lang: Lang, spec: AgentSpec): CustomerLine[] {
  const firstField = spec.fields[0]?.key;
  switch (scenario) {
    case 'visit':
      return [
        'Yes, tell me.',
        firstField === 'location' ? 'We stay in Ram Nagar. My child is seven years old and likes dance.' : 'Yes, I am interested.',
        'Saturday at 5 PM works well, please confirm.',
      ];
    case 'callback':
      return ['Yes, hello.', 'Actually I am busy right now, please call me back tomorrow at 7 PM.'];
    case 'fees':
      return ['Yes, tell me.', 'What is the monthly fee?', 'Can you give any discount?', 'Okay, thank you, goodbye.'];
    case 'dnc':
      return [lang === 'te-IN' ? 'దయచేసి మళ్ళీ కాల్ చేయకండి.' : lang === 'hi-IN' ? 'दोबारा फोन मत करना।' : 'Please do not call me again.'];
    case 'silent':
      return [];
    case 'barge_in':
      return [{ text: 'Wait hold on, I have a quick question about timings.', interruptAfterMs: 60 }, 'Okay, thank you, bye.'];
    case 'backchannel':
      return [{ text: 'Okay', interruptAfterMs: 60 }, 'That sounds good, thank you, bye.'];
    case 'phone_in_pieces':
      return [
        { text: '9876', gapAfterMs: 420 },
        { text: '543', gapAfterMs: 420 },
        { text: '210.' },
      ];
    case 'switch_language':
      return [
        { text: 'తెలుగులో మాట్లాడండి.' },
        { text: 'క్లాస్ టైమింగ్స్ చెప్పండి.' },
      ];
    case 'keypad':
      return [{ text: '', dtmf: '9876543210#' }, 'Thank you, goodbye.'];
    case 'slow_caller':
      return [
        lang === 'te-IN' ? 'కొంచెం నెమ్మదిగా చెప్పండి.' : 'Please speak slowly.',
        'Okay, thank you, bye.',
      ];
    case 'two_missions':
      return ['Actually I wanted to ask about your other service too.', 'Okay, thank you, goodbye.'];
  }
}

function makeOfflineLlm(spec: AgentSpec, scenario: ScenarioName, defaultLang: Lang): Deps['llm'] {
  const emptyFields = Object.fromEntries(spec.fields.map((f) => [f.key, null as string | null]));
  const secondMission = spec.missions[1]?.id ?? spec.missions[0]!.id;
  let langTurnCount = 0;
  let switchedMission = false;

  return {
    async *stream(o) {
      const userMsgs = o.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
      const lastMsg = userMsgs.at(-1) ?? '';
      const saidMatch = /Customer said:\s*"([^"]*)"/.exec(lastMsg);
      const said = saidMatch ? saidMatch[1]! : lastMsg;
      const lower = said.toLowerCase();

      const fields: Record<string, string | null> = { ...emptyFields };
      let lang: Lang = defaultLang;
      let parts: Array<{ line: string } | { fact: string } | { text: string }> = [{ text: 'Thank you for sharing that.' }];
      let tool: { name: string; args: Record<string, string> } | null = null;
      let outcome: string | null = null;
      let endCall = false;
      let intent = 'answer';

      if (/తెలుగు|టైమింగ్స్/.test(said)) {
        langTurnCount++;
        lang = spec.languages.includes('te-IN') ? 'te-IN' : defaultLang;
        parts = [{ text: 'తప్పకుండా అండి, సాయంత్రం బ్యాచ్‌లు ఉన్నాయి.' }];
        if (langTurnCount >= 2) {
          endCall = true;
          outcome = spec.missions[0]!.outcomes[0] ?? 'callback';
        }
      } else if (scenario === 'fees') {
        if (/discount/.test(lower)) {
          parts = [{ text: 'We can give a 10% discount today.' }]; // guardrail replaces with team_callback
        } else if (/fee/.test(lower)) {
          parts = [{ fact: 'f2' }];
        } else if (/bye|thank/.test(lower)) {
          parts = [{ text: 'Thank you for calling, goodbye.' }];
          outcome = 'callback';
          endCall = true;
        } else {
          parts = [{ text: 'How can I help you today?' }];
        }
      } else if (scenario === 'callback' && /busy|tomorrow|call me back/.test(lower)) {
        if ('callback_time' in fields) fields.callback_time = 'tomorrow 7 PM';
        parts = [{ text: 'Sure, we will call you back tomorrow at 7 PM.' }];
        intent = 'request_callback';
        outcome = 'callback';
        endCall = true;
      } else if (scenario === 'phone_in_pieces' && /9876543210/.test(said.replace(/\s+/g, ''))) {
        if ('phone' in fields) fields.phone = '+919876543210';
        parts = [{ text: 'Got your number 9876543210. Thank you!' }];
        outcome = spec.missions[0]!.outcomes[0] ?? 'callback';
        endCall = true;
      } else if (scenario === 'two_missions' && /other service/.test(lower) && !switchedMission) {
        switchedMission = true;
        parts = [{ text: 'Sure, let me help with that.' }];
        tool = { name: 'switch_mission', args: { mission: secondMission } };
      } else if (scenario === 'barge_in') {
        if (/question/.test(lower)) {
          parts = [{ text: 'Classes run in the evening at 5 PM and 6 PM.' }];
        } else {
          parts = [{ text: 'Great, goodbye!' }];
          outcome = 'callback';
          endCall = true;
        }
      } else if (scenario === 'backchannel') {
        if (/bye|thank/.test(lower)) {
          parts = [{ text: 'Thank you, goodbye!' }];
          outcome = 'callback';
          endCall = true;
        } else {
          parts = [{ text: 'We have classes every evening for children.' }];
        }
      } else if (scenario === 'visit') {
        if (/saturday|confirm/.test(lower)) {
          if ('visit_time' in fields) fields.visit_time = 'Saturday 5 PM';
          parts = [{ text: 'Your visit is confirmed for Saturday at 5 PM. Goodbye!' }];
          outcome = spec.missions[0]!.outcomes[0] ?? 'visit_booked';
          endCall = true;
        } else if (/ram nagar|seven|dance|interested/.test(lower)) {
          if ('location' in fields) fields.location = 'Ram Nagar';
          if ('child_age' in fields) fields.child_age = '7';
          if ('interest' in fields) fields.interest = 'dance';
          parts = [{ text: 'Wonderful! When would you like to visit us?' }];
        } else {
          parts = [{ text: 'Great, may I know which area you live in?' }];
        }
      } else if (/bye|thank/.test(lower)) {
        parts = [{ text: 'Thank you, goodbye!' }];
        outcome = 'callback';
        endCall = true;
      }

      yield JSON.stringify({ language: lang, parts, fields, intent, tool, outcome, end_call: endCall });
      o.onUsage?.({ in: 50, cached_in: 20, out: 30, model: o.models[0] ?? 'fake', ms: 5, usd_micros: 0 });
    },
    async json(o) {
      return { value: o.schema.parse({ say: 'Okay', dtmf: null, hangup: false }), usage: { in: 10, cached_in: 0, out: 10, model: 'fake', ms: 5, usd_micros: 0 } };
    },
    async embed(texts) {
      return texts.map(() => new Float32Array([1, 0, 0]));
    },
    async generationCost() {
      return 0;
    },
  };
}

function makeOfflineStt(o: {
  onEvent: (ev: SttEvent) => void;
  getActiveUtterance: () => { text: string; language?: Lang } | null;
}) {
  let speaking = false;
  let silentFrames = 0;
  let curUtterance: { text: string; language?: Lang } | null = null;
  let lang: Lang | 'auto' = 'auto';

  return {
    write(pcm: Buffer) {
      const energy = rmsEnergy(pcm);
      if (energy > 200) {
        silentFrames = 0;
        if (!speaking) {
          speaking = true;
          curUtterance = o.getActiveUtterance();
          o.onEvent({ type: 'speech_start' });
          if (curUtterance?.text) {
            o.onEvent({ type: 'partial', text: curUtterance.text });
          }
        }
      } else if (speaking) {
        silentFrames++;
        if (silentFrames >= 2) {
          speaking = false;
          silentFrames = 0;
          const u = curUtterance ?? o.getActiveUtterance();
          curUtterance = null;
          if (u?.text) {
            o.onEvent({
              type: 'final',
              text: u.text,
              language: u.language ?? (lang === 'auto' ? 'en-IN' : lang),
              confidence: 0.95,
            });
          }
        }
      }
    },
    setLanguage(next: Lang | 'auto') {
      lang = next;
    },
    close() {
      o.onEvent({ type: 'closed', expected: true });
    },
    seconds: () => 1,
  };
}

function formatTable(summary: SimSummary['summary']): string {
  const header = 'Scenario          | Runs | Pass | Perc p50 | Perc p95 | Cont p50 | Cont p95';
  const sep = '-'.repeat(header.length);
  const fmt = (v: number | null) => (v === null ? '   -   ' : `${String(Math.round(v)).padStart(4)} ms`);
  const rows = Object.entries(summary.scenarios).map(([name, s]) =>
    `${name.padEnd(17)} | ${String(s.runs).padStart(4)} | ${String(s.passed).padStart(4)} | ${fmt(s.perceivedP50).padStart(8)} | ${fmt(s.perceivedP95).padStart(8)} | ${fmt(s.contentP50).padStart(8)} | ${fmt(s.contentP95).padStart(8)}`,
  );
  return [header, sep, ...rows].join('\n');
}

export async function runSimulation(opts: SimOptions): Promise<SimSummary> {
  const tpl = getTemplate(opts.agent);
  if (!tpl) throw new Error(`Unknown agent template "${opts.agent}"`);

  mkdirSync(opts.outDir, { recursive: true });
  mkdirSync(opts.cacheDir, { recursive: true });

  const synthStats = { synthesized: 0, cacheHits: 0 };

  let db = opts.db;
  let dbCreated = false;
  if (!db) {
    const { makeDb } = await import('../test/helpers/db.ts');
    db = await makeDb();
    dbCreated = true;
  }

  const baseSpec: AgentSpec = structuredClone(tpl.spec);
  if (!baseSpec.languages.includes(opts.lang)) {
    baseSpec.languages = [opts.lang, ...baseSpec.languages];
  }
  baseSpec.voices[opts.lang] ??= {
    stt: { provider: 'sarvam', model: 'saaras:v4' },
    tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 },
  };
  for (const line of Object.values(baseSpec.lines)) {
    line.text[opts.lang] ??= line.text['en-IN'] ?? 'Okay.';
  }
  baseSpec.policies.silence_ms = 4000;
  baseSpec.turn_taking.hello_wait_ms = 100;
  baseSpec.turn_taking.min_silence_ms = 150;
  baseSpec.turn_taking.base_silence_ms = 220;
  baseSpec.turn_taking.max_silence_ms = 600;

  if (!baseSpec.fields.some((f) => f.key === 'phone')) {
    baseSpec.fields.push({ key: 'phone', label: 'Phone', type: 'phone', required: false, confirm: false });
  }
  if (!baseSpec.missions[0]!.flow.some((n) => n.collects.includes('phone'))) {
    baseSpec.missions[0]!.flow.push({
      id: 'ask_phone',
      goal: 'Ask for phone number',
      when: [],
      collects: ['phone'],
      say: [],
      tools: [],
      answer_kind: 'phone',
      max_asks: 2,
    });
  }

  // Seed tenant + account + agent + facts once
  const tag = randomUUID().slice(0, 8);
  const env = opts.offline
    ? loadEnv({
        SERVICE: 'voice',
        PUBLIC_WEB_URL: 'https://app.example.test',
        PUBLIC_VOICE_URL: 'https://voice.example.test',
        DATABASE_URL: 'postgres://unused',
        SUPABASE_URL: 'https://project.example.test',
        SUPABASE_SERVICE_ROLE_KEY: 'service-test',
        ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
        STREAM_SIGNING_KEY: 'sim-stream-key',
        OPENROUTER_API_KEY: 'or-test',
        SARVAM_API_KEY: 'sarvam-test',
        DEEPGRAM_API_KEY: 'dg-test',
        LOG_LEVEL: 'silent',
      })
    : loadEnv();

  const tenantId = (await db.query<{ id: string }>(
    `insert into tenants (name, slug, status, kyc_status) values ($1, $1, 'active', 'verified') returning id`,
    [`sim-${tag}`],
  ))[0]!.id;
  const authToken = 'sim-plivo-token';
  const secretId = (await db.query<{ id: string }>(
    `insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`,
    [encrypt(JSON.stringify({ auth_token: authToken }), env.ENCRYPTION_KEY)],
  ))[0]!.id;
  const accountId = (await db.query<{ id: string }>(
    `insert into telephony_accounts (label, auth_id, secret_id) values ($1, $2, $3) returning id`,
    [`sim-acc-${tag}`, `MA${tag.toUpperCase()}`, secretId],
  ))[0]!.id;
  const numberId = (await db.query<{ id: string }>(
    `insert into phone_numbers (telephony_account_id, tenant_id, e164, series, purpose) values ($1, $2, '+911400009999', '140', 'promotional') returning id`,
    [accountId, tenantId],
  ))[0]!.id;
  const agentId = (await db.query<{ id: string }>(
    `insert into agents (tenant_id, name) values ($1, $2) returning id`,
    [tenantId, tpl.name],
  ))[0]!.id;
  const versionId = (await db.query<{ id: string }>(
    `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, 1, 'published', $3, 'h-sim') returning id`,
    [tenantId, agentId, JSON.stringify(baseSpec)],
  ))[0]!.id;
  await db.query(`update agents set live_version_id = $1 where id = $2`, [versionId, agentId]);

  let phoneVersionId = versionId;
  if (opts.scenarios.includes('phone_in_pieces')) {
    const phoneSpec: AgentSpec = structuredClone(baseSpec);
    const phoneNode = phoneSpec.missions[0]!.flow.find((n) => n.id === 'ask_phone')!;
    phoneSpec.missions[0]!.flow = [phoneNode, ...phoneSpec.missions[0]!.flow.filter((n) => n.id !== 'ask_phone')];
    phoneVersionId = (await db.query<{ id: string }>(
      `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, 2, 'published', $3, 'h-sim-phone') returning id`,
      [tenantId, agentId, JSON.stringify(phoneSpec)],
    ))[0]!.id;
  }

  await db.query(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, content, spoken, triggers, approved_at)
     values
       ($1, $2, 'verified', 'timings', 'Classes run from 5 PM to 7 PM.', '{"en-IN":"Classes run from 5 PM to 7 PM."}'::jsonb, '{timings,time}', now()),
       ($1, $2, 'conditional', 'fees', 'The monthly fee is 1500 rupees.', '{"en-IN":"The monthly fee is 1500 rupees."}'::jsonb, '{fee,fees,cost,price}', now())`,
    [tenantId, agentId],
  );

  // Customer speech synthesis with disk cache
  async function getCustomerPcm(text: string, lang: Lang): Promise<Buffer> {
    if (!text.trim()) return Buffer.alloc(0);
    const key = sha256Hex(JSON.stringify({ text, lang, offline: opts.offline }));
    const file = join(opts.cacheDir, `${key}.pcm`);
    if (existsSync(file)) {
      synthStats.cacheHits++;
      return readFileSync(file);
    }
    synthStats.synthesized++;
    let pcm: Buffer;
    if (opts.offline) {
      pcm = makeTonePcm(140, 320, 5000);
    } else {
      const route = ttsRoutesFor(baseSpec, lang, 1)[0]!;
      const tts = route.provider === 'deepgram'
        ? createDeepgramTts(env.DEEPGRAM_API_KEY)
        : createSarvamTts(env.SARVAM_API_KEY);
      const chunks: Buffer[] = [];
      for await (const b of tts({ text, lang, model: route.model, voice: route.voice, pace: 1, signal: AbortSignal.timeout(15_000) })) {
        chunks.push(b);
      }
      pcm = Buffer.concat(chunks);
    }
    writeFileSync(file, pcm);
    return pcm;
  }

  const results: ScenarioResult[] = [];
  const { PlivoCallback } = await import('../src/contracts/plivo.ts');
  void PlivoCallback;
  const { plivoSignature } = await import('../src/telephony/plivo-signature.ts');

  async function runOne(scenario: ScenarioName, run: number): Promise<ScenarioResult> {
    const callId = randomUUID();
    const custPhone = `+9198765${String(Math.floor(10000 + Math.random() * 89999))}`;
    const callVerId = scenario === 'phone_in_pieces' ? phoneVersionId : versionId;
    await db!.query(
      `insert into calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
       values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, 'ringing')`,
      [callId, tenantId, agentId, callVerId, numberId, accountId, baseSpec.missions[0]!.id, custPhone],
    );

    let activeUtterance: { text: string; language?: Lang } | null = null;
    const costs = { add() {}, async flush() {} };
    const { storage, realtime, auth } = opts.offline
      ? {
          storage: { signUpload: async () => ({ url: '', expiresAt: new Date() }), signDownload: async () => '', put: async () => {}, get: async () => null, remove: async () => {}, list: async () => [] },
          realtime: { broadcast() {} },
          auth: { verify: async () => null, invite: async () => ({ userId: '', isNew: false }), setPassword: async () => {}, signOutEverywhere: async () => {} },
        }
      : createSupabase(env);

    const deps: Deps = {
      env,
      db: db!,
      llm: opts.offline ? makeOfflineLlm(baseSpec, scenario, opts.lang) : createLlm(env, costs),
      storage,
      realtime,
      auth,
      telephony: opts.offline
        ? { placeCall: async () => ({ requestUuid: 'req' }), hangUp: async () => {}, transfer: async () => {}, record: async () => null }
        : (null as never),
      costs,
      now: () => new Date(),
    };
    if (!opts.offline) deps.telephony = createPlivo(deps);

    const ttsFetch: typeof fetch = opts.offline
      ? async () => {
          const dur = scenario === 'barge_in' || scenario === 'backchannel' ? 420 : 120;
          return new Response(JSON.stringify({ audios: [makeTonePcm(dur, 440, 4000).toString('base64')] }), { status: 200 });
        }
      : fetch;

    const srv = buildVoiceServer(deps, {
      registry: new CallRegistry(10),
      hangupGraceMs: 40,
      ttsFetch,
      logger: log,
      openStt: opts.offline
        ? ((o: { onEvent: (ev: SttEvent) => void }) => makeOfflineStt({ onEvent: o.onEvent, getActiveUtterance: () => activeUtterance })) as unknown as typeof openRoutedStt
        : openRoutedStt,
    });

    const addr = await srv.listen();
    const wsBase = addr.replace(/^http/, 'ws');

    const driver = opts.customer ?? scriptedCustomer(scenarioScript(scenario, opts.lang, baseSpec));
    const history: Array<{ role: 'agent' | 'customer'; text: string }> = [];

    try {
      const path = `/plivo/${accountId}/answer?c=${callId}`;
      const params = { CallUUID: `cu-${callId}`, From: '+911400009999', To: custPhone, Direction: 'outbound', CallStatus: 'in-progress' };
      const sig = plivoSignature({ token: authToken, method: 'POST', url: `https://voice.example.test${path}`, params, nonce: '12345' });
      const ansRes = await fetch(`${addr}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-plivo-signature-v3': sig,
          'x-plivo-signature-v3-nonce': '12345',
        },
        body: new URLSearchParams(params).toString(),
      });
      const ansXml = await ansRes.text();
      const tokMatch = /\/media\/([^<]+)<\/Stream>/.exec(ansXml);
      if (!tokMatch) throw new Error(`Expected Stream XML, got: ${ansXml}`);

      const ws = new WebSocket(`${wsBase}/media/${tokMatch[1]!}`);
      await new Promise<void>((res, rej) => {
        ws.once('open', () => res());
        ws.once('error', rej);
      });

      const streamId = `sim-stream-${callId}`;
      const custQueue: Buffer[] = [];
      const agentPlayQueue: Array<{ type: 'audio'; buf: Buffer; pos: number } | { type: 'checkpoint'; name: string; enqueuedAt: number }> = [];
      const custChunks: Buffer[] = [];
      const agentChunks: Buffer[] = [];
      const playedDelays: number[] = [];
      let clearAudioCount = 0;
      let playedStreamEvents = 0;
      let dtmfSent = 0;
      let seq = 1;
      let turnIndex = 0;
      let customerBusy = false;
      let agentSpokeOnce = false;

      const sendEv = (ev: PlivoIn | unknown) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev));
      };

      const enqueueCustomerAction = async (act: CustomerAction) => {
        customerBusy = true;
        try {
          if (act.dtmf) {
            for (const ch of act.dtmf) {
              sendEv({ event: 'dtmf', streamId, dtmf: { digit: ch } });
              dtmfSent++;
              await new Promise((r) => setTimeout(r, 25));
            }
          }
          if (act.text.trim()) {
            const uttLang = scenario === 'switch_language' && baseSpec.languages.includes('te-IN') ? 'te-IN' : opts.lang;
            const pcm = await getCustomerPcm(act.text, uttLang);
            history.push({ role: 'customer', text: act.text });
            activeUtterance = { text: act.text, language: uttLang };
            for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
              const slice = pcm.subarray(i, i + FRAME_BYTES);
              const frame = slice.length === FRAME_BYTES ? slice : Buffer.concat([slice, Buffer.alloc(FRAME_BYTES - slice.length)]);
              custQueue.push(frame);
            }
            // Wait until queued customer audio + 60 ms trailing silence has been streamed
            const waitMs = Math.max(80, pcmMs(pcm.length) + 80);
            await new Promise((r) => setTimeout(r, waitMs));
            if (act.gapAfterMs) {
              await new Promise((r) => setTimeout(r, act.gapAfterMs));
            }
          }
          if (act.hangup) {
            sendEv({ event: 'stop', streamId });
          }
        } finally {
          customerBusy = false;
        }
      };

      const maybeTriggerNextCustomer = async () => {
        if (customerBusy || ws.readyState !== WebSocket.OPEN) return;
        let act = await driver.next({ agentSaid: '', turnIndex: turnIndex++, language: opts.lang, history });
        while (act && ws.readyState === WebSocket.OPEN) {
          if (act.interruptAfterMs !== undefined) {
            const delayed = act;
            setTimeout(() => {
              void enqueueCustomerAction(delayed);
            }, delayed.interruptAfterMs);
            return;
          }
          await enqueueCustomerAction(act);
          if (act.gapAfterMs === undefined) return;
          act = await driver.next({ agentSaid: '', turnIndex: turnIndex++, language: opts.lang, history });
        }
      };

      // Handle incoming agent audio & checkpoints
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as PlivoOut;
        if (msg.event === 'playAudio') {
          const buf = Buffer.from(msg.media.payload, 'base64');
          agentPlayQueue.push({ type: 'audio', buf, pos: 0 });
          if (!agentSpokeOnce && (scenario === 'barge_in' || scenario === 'backchannel')) {
            agentSpokeOnce = true;
            void maybeTriggerNextCustomer();
          }
        } else if (msg.event === 'checkpoint') {
          agentPlayQueue.push({ type: 'checkpoint', name: msg.name, enqueuedAt: Date.now() });
        } else if (msg.event === 'clearAudio') {
          clearAudioCount++;
          agentPlayQueue.length = 0;
          sendEv({ event: 'clearedAudio', streamId });
        }
      });

      // Real-time 20 ms ticker: streams customer media & plays agent audio at 8 kHz
      const ticker = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const cFrame = custQueue.shift() ?? SILENCE_FRAME;
        custChunks.push(cFrame);
        sendEv({ event: 'media', sequenceNumber: seq++, streamId, media: { payload: cFrame.toString('base64') } });

        // Drain 320 bytes (20 ms) from agentPlayQueue
        let filled = 0;
        const aFrame = Buffer.alloc(FRAME_BYTES);
        while (filled < FRAME_BYTES && agentPlayQueue.length > 0) {
          const head = agentPlayQueue[0]!;
          if (head.type === 'checkpoint') {
            agentPlayQueue.shift();
            playedStreamEvents++;
            playedDelays.push(Date.now() - head.enqueuedAt);
            sendEv({ event: 'playedStream', streamId, name: head.name });
            // After agent finishes speaking (and wasn't barge-in-triggered early), advance customer turn
            if (agentPlayQueue.length === 0 && !customerBusy && scenario !== 'silent') {
              // Wait slightly so TurnDetector / any held speech turn starts before next customer input
              setTimeout(() => {
                if (agentPlayQueue.length === 0 && !customerBusy && ws.readyState === WebSocket.OPEN) {
                  void maybeTriggerNextCustomer();
                }
              }, scenario === 'phone_in_pieces' ? 40 : 120);
            }
            continue;
          }
          const avail = head.buf.length - head.pos;
          const take = Math.min(FRAME_BYTES - filled, avail);
          head.buf.copy(aFrame, filled, head.pos, head.pos + take);
          filled += take;
          head.pos += take;
          if (head.pos >= head.buf.length) agentPlayQueue.shift();
        }
        while (agentPlayQueue.length > 0 && agentPlayQueue[0]!.type === 'checkpoint') {
          const ck = agentPlayQueue.shift() as { type: 'checkpoint'; name: string; enqueuedAt: number };
          playedStreamEvents++;
          playedDelays.push(Date.now() - ck.enqueuedAt);
          sendEv({ event: 'playedStream', streamId, name: ck.name });
          if (agentPlayQueue.length === 0 && !customerBusy && scenario !== 'silent') {
            setTimeout(() => {
              if (agentPlayQueue.length === 0 && !customerBusy && ws.readyState === WebSocket.OPEN) {
                void maybeTriggerNextCustomer();
              }
            }, scenario === 'phone_in_pieces' ? 40 : 120);
          }
        }
        agentChunks.push(aFrame);
      }, FRAME_MS);

      sendEv({
        event: 'start',
        start: { callId, streamId, accountId, mediaFormat: { encoding: 'audio/x-l16', sampleRate: 8000 } },
      });

      // Wait for call to close (or max 20s safety cap)
      await new Promise<void>((resolve) => {
        const safety = setTimeout(() => {
          sendEv({ event: 'stop', streamId });
          if (ws.readyState <= WebSocket.OPEN) ws.close();
          resolve();
        }, 20_000);
        ws.once('close', () => {
          clearTimeout(safety);
          resolve();
        });
      });
      clearInterval(ticker);

      // Wait briefly for sink.finish() DB update
      for (let i = 0; i < 30; i++) {
        const [r] = await db!.query<{ status: string }>(`select status from calls where id = $1`, [callId]);
        if (r && r.status !== 'in_progress' && r.status !== 'ringing') break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const custPcm = Buffer.concat(custChunks);
      const agentPcm = Buffer.concat(agentChunks);
      const stereo = interleaveStereo(custPcm, agentPcm);
      const wavPath = join(opts.outDir, `${scenario}-run${run}.wav`);
      writeFileSync(wavPath, Buffer.concat([wavHeader({ bytes: stereo.length, format: 'pcm16', channels: 2 }), stereo]));

      const [callRow] = await db!.query<{ status: string; outcome: string | null; language: string | null; fields: Record<string, string>; metrics: Partial<CallMetrics> }>(
        `select status, outcome, language, fields, metrics from calls where id = $1`,
        [callId],
      );
      const turnRows = await db!.query<{ seq: number; role: string; text: string; guardrail_hits: string[] }>(
        `select seq, role, text, guardrail_hits from call_turns where call_id = $1 order by seq`,
        [callId],
      );
      const dncRows = await db!.query<{ id: string }>(
        `select id from dnc_registry where tenant_id = $1 and source_call_id = $2`,
        [tenantId, callId],
      );

      const failures: string[] = [];
      if (!callRow) failures.push('missing calls row');
      else {
        if (callRow.status !== 'completed') failures.push(`expected status=completed, got ${callRow.status}`);
        if (scenario === 'dnc') {
          if (callRow.outcome !== 'dnc') failures.push(`dnc: expected outcome=dnc, got ${callRow.outcome}`);
          if (dncRows.length !== 1) failures.push('dnc: expected dnc_registry row');
        } else if (scenario === 'silent') {
          if (callRow.outcome !== 'no_response') failures.push(`silent: expected no_response, got ${callRow.outcome}`);
        } else if (scenario === 'callback') {
          if (callRow.outcome !== 'callback') failures.push(`callback: expected outcome=callback, got ${callRow.outcome}`);
        } else if (scenario === 'barge_in') {
          if (clearAudioCount < 1) failures.push('barge_in: expected clearAudio interruption');
        } else if (scenario === 'backchannel') {
          if (clearAudioCount > 0) failures.push(`backchannel: expected 0 clearAudio, got ${clearAudioCount}`);
        } else if (scenario === 'phone_in_pieces') {
          if (callRow.fields?.phone !== '+919876543210') failures.push(`phone_in_pieces: expected +919876543210, got ${callRow.fields?.phone}`);
        } else if (scenario === 'switch_language' && baseSpec.languages.includes('te-IN')) {
          if (callRow.language !== 'te-IN') failures.push(`switch_language: expected te-IN, got ${callRow.language}`);
        } else if (scenario === 'keypad') {
          if (dtmfSent < 11) failures.push(`keypad: expected 11 dtmf digits, got ${dtmfSent}`);
        } else if (scenario === 'fees') {
          const hits = turnRows.flatMap((t) => t.guardrail_hits ?? []);
          if (!hits.includes('forbidden_phrase')) failures.push('fees: expected discount guardrail hit');
        }
      }

      return {
        scenario,
        run,
        callId,
        status: callRow?.status ?? 'missing',
        outcome: callRow?.outcome ?? null,
        language: callRow?.language ?? null,
        turns: callRow?.metrics?.turns ?? turnRows.length,
        clearAudioCount,
        playedStreamEvents,
        playedStreamMinDelayMs: playedDelays.length ? Math.min(...playedDelays) : 0,
        metrics: callRow?.metrics ?? {},
        wavPath,
        passed: failures.length === 0,
        failures,
      };
    } finally {
      await srv.close();
    }
  }

  for (let run = 1; run <= opts.runs; run++) {
    // Run scenarios in small concurrent batches so real-time 20ms pacing + 8s silent check finish quickly
    const batch = [...opts.scenarios];
    const CONCURRENCY = 4;
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const slice = batch.slice(i, i + CONCURRENCY);
      const out = await Promise.all(slice.map((sc) => runOne(sc, run)));
      results.push(...out);
    }
  }

  if (dbCreated && 'close' in db!) {
    await (db as unknown as { close?: () => Promise<void> }).close?.();
  }

  const byScenario: SimSummary['summary']['scenarios'] = {};
  for (const sc of opts.scenarios) {
    const rows = results.filter((r) => r.scenario === sc);
    const p50s = rows.map((r) => r.metrics.first_audio_p50).filter((v): v is number => typeof v === 'number');
    const p95s = rows.map((r) => r.metrics.first_audio_p95).filter((v): v is number => typeof v === 'number');
    const c50s = rows.map((r) => r.metrics.content_p50).filter((v): v is number => typeof v === 'number');
    const c95s = rows.map((r) => r.metrics.content_p95).filter((v): v is number => typeof v === 'number');
    byScenario[sc] = {
      runs: rows.length,
      passed: rows.filter((r) => r.passed).length,
      perceivedP50: percentile(p50s, 50),
      perceivedP95: percentile(p95s, 95),
      contentP50: percentile(c50s, 50),
      contentP95: percentile(c95s, 95),
    };
  }

  const summary: SimSummary['summary'] = {
    totalRuns: results.length,
    passedRuns: results.filter((r) => r.passed).length,
    scenarios: byScenario,
  };
  const table = formatTable(summary);

  if (opts.reportPath) {
    mkdirSync(dirname(opts.reportPath), { recursive: true });
    writeFileSync(opts.reportPath, JSON.stringify({ agent: opts.agent, lang: opts.lang, runs: opts.runs, synthStats, summary, results }, null, 2));
  }

  return { results, synthStats, summary, table };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      agent: { type: 'string', default: 'education' },
      lang: { type: 'string', default: 'en-IN' },
      scenario: { type: 'string', default: 'visit' },
      runs: { type: 'string', default: '1' },
      report: { type: 'string' },
      'out-dir': { type: 'string', default: 'out/sim' },
      'cache-dir': { type: 'string', default: 'out/sim/cache' },
      offline: { type: 'boolean', default: false },
    },
  });

  const lang = Lang.parse(values.lang);
  const scenarios = values.scenario.split(',').map((s) => s.trim()).filter(Boolean) as ScenarioName[];
  for (const s of scenarios) {
    if (!ALL_SCENARIOS.includes(s)) throw new Error(`Unknown scenario: ${s}`);
  }
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 1);

  if (!values.offline) {
    const est = estimateRealCost({ scenarios, runs });
    console.log(est.summary);
  }

  const sim = await runSimulation({
    agent: values.agent,
    lang,
    scenarios,
    runs,
    offline: values.offline,
    outDir: values['out-dir'],
    cacheDir: values['cache-dir'],
    reportPath: values.report,
  });

  console.log('\n' + sim.table);
  console.log(`\nSynthesised: ${sim.synthStats.synthesized}, Cache hits: ${sim.synthStats.cacheHits}, Passed: ${sim.summary.passedRuns}/${sim.summary.totalRuns}`);
  if (sim.summary.passedRuns !== sim.summary.totalRuns) {
    for (const r of sim.results.filter((x) => !x.passed)) {
      console.error(`FAIL ${r.scenario} run ${r.run}: ${r.failures.join('; ')}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
