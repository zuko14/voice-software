import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { getTemplate } from '../src/agents/templates/index.ts';
import { AgentSpec } from '../src/contracts/agent-spec.ts';
import type { PlivoIn, PlivoOut } from '../src/contracts/plivo.ts';
import type { Db } from '../src/db/client.ts';
import { connect } from '../src/db/client.ts';
import { encrypt } from '../src/lib/crypto.ts';
import type { Deps } from '../src/lib/deps.ts';
import { loadEnv } from '../src/lib/env.ts';
import { log } from '../src/lib/log.ts';
import { plivoSignature } from '../src/telephony/plivo-signature.ts';
import { CallRegistry } from '../src/voice/registry.ts';
import { buildVoiceServer } from '../src/voice/server.ts';
import type { openRoutedStt } from '../src/voice/stt/router.ts';
import type { SttEvent } from '../src/voice/stt/types.ts';

const FRAME_BYTES = 320; // 20 ms @ 8 kHz s16le mono
const FRAME_MS = 20;
const SILENCE_FRAME = Buffer.alloc(FRAME_BYTES);
const PCM_MAGIC = Buffer.from('LOAD', 'ascii');
const MISSION_ALPHA_ID = 'alpha_admissions';
const MISSION_BETA_ID = 'beta_workshop';
const MISSION_ALPHA_TOKEN = 'AdmissionsBatchToken';
const MISSION_BETA_TOKEN = 'RoboticsWorkshopToken';

type MissionKind = 'alpha' | 'beta';

type SeededCall = {
  id: string;
  mission: string;
  missionKind: MissionKind;
  customerPhone: string;
  uniqueWord: string;
};

type ServerMetrics = {
  eld: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; samples: number };
  memory: { rssMB: number; heapUsedMB: number; externalMB: number };
  active: number;
  draining: boolean;
  promptCount: number;
};

type PromptSummary = {
  words: string[];
  hasAlphaToken: boolean;
  hasBetaToken: boolean;
};

type VerifyDump = {
  calls: Array<{ id: string; mission: string; status: string; outcome: string | null; fields: Record<string, string> | null }>;
  turns: Array<{ call_id: string; seq: number; role: string; text: string }>;
  promptsByCall: Record<string, PromptSummary>;
};

export type LoadReport = {
  callsConcurrent: number;
  minutes: number;
  totalStarted: number;
  totalCompleted: number;
  totalFailed: number;
  droppedCalls: number;
  missionCounts: { alpha: number; beta: number };
  isolationPassed: boolean;
  isolationErrors: string[];
  deployMidway?: {
    triggered: boolean;
    readyz503Observed: boolean;
    instance1Dropped: number;
    instance2Completed: number;
  };
  eld: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number };
  memory: {
    startHeapMB: number;
    endHeapMB: number;
    peakHeapMB: number;
    startRssMB: number;
    endRssMB: number;
    peakRssMB: number;
    growthMB: number;
  };
  passed: boolean;
  failures: string[];
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Encodes a pure alphabetic unique token (zero digits so guardrails never treat it as an ungrounded number). */
export function makeUniqueWord(index: number): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const toAlpha = (n: number, len: number) => {
    let v = n;
    let out = '';
    for (let i = 0; i < len; i++) {
      out = letters[v % 26]! + out;
      v = Math.floor(v / 26);
    }
    return out;
  };
  const rnd = randomBytes(3);
  const suffix =
    letters[rnd[0]! % 26]! +
    letters[rnd[1]! % 26]! +
    letters[rnd[2]! % 26]! +
    letters[(rnd[0]! + rnd[1]!) % 26]!;
  return `qxw${toAlpha(index, 4)}${suffix}`;
}

/**
 * Encodes UTF-8 utterance text into the low 4 bits of an 8 kHz 400 Hz tone PCM burst
 * so each WebSocket call transmits its own script over real audio frames with zero shared state.
 */
export function encodeUtterancePcm(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  const payload = Buffer.alloc(6 + utf8.length);
  PCM_MAGIC.copy(payload, 0);
  payload.writeUInt16BE(utf8.length, 4);
  utf8.copy(payload, 6);

  const minSamples = 1600; // 200 ms -> triggers EnergyVad (onset 80 ms) cleanly
  const neededSamples = Math.max(minSamples, payload.length * 2 + 32);
  const totalSamples = Math.ceil(neededSamples / 160) * 160;
  const pcm = Buffer.alloc(totalSamples * 2);

  for (let i = 0; i < totalSamples; i++) {
    const base = Math.round(Math.sin((2 * Math.PI * 400 * i) / 8000) * 4500);
    const masked = base & ~0xf;
    let nib = 0;
    const byteIdx = Math.floor(i / 2);
    if (byteIdx < payload.length) {
      const b = payload[byteIdx]!;
      nib = i % 2 === 0 ? (b >> 4) & 0xf : b & 0xf;
    }
    pcm.writeInt16LE((masked | nib) << 16 >> 16, i * 2);
  }
  return pcm;
}

/** Decodes UTF-8 utterance strings embedded by `encodeUtterancePcm` across arbitrary PCM frame boundaries. */
export function createPcmUtteranceDecoder(): { push(pcm: Buffer): string[] } {
  const nibbles: number[] = [];
  const magicNibbles = [0x4, 0xc, 0x4, 0xf, 0x4, 0x1, 0x4, 0x4]; // "LOAD"

  return {
    push(pcm: Buffer): string[] {
      const n = Math.floor(pcm.length / 2);
      for (let i = 0; i < n; i++) {
        const s = pcm.readInt16LE(i * 2);
        nibbles.push(s & 0xf);
      }
      const found: string[] = [];
      while (nibbles.length >= 12) {
        let matchIdx = -1;
        for (let i = 0; i <= nibbles.length - 12; i++) {
          let ok = true;
          for (let j = 0; j < 8; j++) {
            if (nibbles[i + j] !== magicNibbles[j]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            matchIdx = i;
            break;
          }
        }
        if (matchIdx === -1) {
          if (nibbles.length > 11) nibbles.splice(0, nibbles.length - 11);
          break;
        }
        if (matchIdx > 0) nibbles.splice(0, matchIdx);
        if (nibbles.length < 12) break;
        const lenHi = (nibbles[8]! << 4) | nibbles[9]!;
        const lenLo = (nibbles[10]! << 4) | nibbles[11]!;
        const byteLen = (lenHi << 8) | lenLo;
        if (byteLen === 0 || byteLen > 1024) {
          nibbles.shift();
          continue;
        }
        const totalNibbles = 12 + byteLen * 2;
        if (nibbles.length < totalNibbles) break;
        const bytes = Buffer.alloc(byteLen);
        for (let k = 0; k < byteLen; k++) {
          const hi = nibbles[12 + k * 2]!;
          const lo = nibbles[12 + k * 2 + 1]!;
          bytes[k] = (hi << 4) | lo;
        }
        nibbles.splice(0, totalNibbles);
        found.push(bytes.toString('utf8'));
      }
      return found;
    },
  };
}

function makeTonePcm(durationMs: number, freqHz = 440, amp = 3600): Buffer {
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

function buildLoadSpec(): AgentSpec {
  const tpl = getTemplate('education')!;
  const spec: AgentSpec = structuredClone(tpl.spec);
  spec.languages = ['en-IN'];
  spec.allow_language_switch = false;
  spec.voices = {
    'en-IN': {
      stt: { provider: 'sarvam', model: 'saaras:v4' },
      tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 },
    },
  };
  spec.fields = [
    { key: 'interest', label: 'Interest', type: 'text', required: false, confirm: false },
    { key: 'location', label: 'Location', type: 'text', required: false, confirm: false },
  ];
  spec.outcomes = [
    { key: 'visit_booked', label: 'Visit Booked', win: true, needs: [] },
    { key: 'callback', label: 'Callback', win: false, needs: [] },
  ];
  spec.policies = {
    ...spec.policies,
    record_calls: true,
    max_call_sec: 120,
    silence_ms: 8000,
  };
  spec.turn_taking = {
    hello_wait_ms: 0,
    min_silence_ms: 150,
    base_silence_ms: 220,
    max_silence_ms: 600,
    bargein_min_words: 2,
  };
  spec.lines.opening_alpha = {
    text: { 'en-IN': `Hello from Sunrise Academy regarding evening classes admissions. May I know your area?` },
    who: 'engine',
  };
  spec.lines.opening_beta = {
    text: { 'en-IN': `Namaste from Sunrise Academy regarding weekend robotics workshop. Which city are you from?` },
    who: 'engine',
  };
  spec.missions = [
    {
      id: MISSION_ALPHA_ID,
      label: 'Admissions Counselling',
      direction: 'outbound',
      purpose: 'promotional',
      objective: `Help caller with ${MISSION_ALPHA_TOKEN} admissions and book a visit.`,
      opening: 'opening_alpha',
      flow: [
        {
          id: 'alpha_collect',
          goal: `Collect caller interest and code for ${MISSION_ALPHA_TOKEN}`,
          when: [],
          collects: ['interest'],
          say: [],
          tools: [],
          answer_kind: 'free',
          max_asks: 2,
        },
      ],
      outcomes: ['visit_booked', 'callback'],
      default_inbound: true,
    },
    {
      id: MISSION_BETA_ID,
      label: 'Robotics Workshop',
      direction: 'outbound',
      purpose: 'service',
      objective: `Help caller register for ${MISSION_BETA_TOKEN} and confirm attendance.`,
      opening: 'opening_beta',
      flow: [
        {
          id: 'beta_collect',
          goal: `Collect caller city and code for ${MISSION_BETA_TOKEN}`,
          when: [],
          collects: ['location'],
          say: [],
          tools: [],
          answer_kind: 'free',
          max_asks: 2,
        },
      ],
      outcomes: ['visit_booked', 'callback'],
      default_inbound: false,
    },
  ];
  return AgentSpec.parse(spec);
}

function makeRealisticLlm(
  promptsByCall: Map<string, { words: Set<string>; hasAlphaToken: boolean; hasBetaToken: boolean }>,
  delays: { ttftMs: number; streamChunkMs: number },
): Deps['llm'] {
  return {
    async *stream(o) {
      const callId = o.cost.callId;
      const joinedPrompt = o.messages.map((m) => String(m.content)).join('\n');
      if (callId) {
        let entry = promptsByCall.get(callId);
        if (!entry) {
          entry = { words: new Set(), hasAlphaToken: false, hasBetaToken: false };
          promptsByCall.set(callId, entry);
        }
        if (joinedPrompt.includes(MISSION_ALPHA_TOKEN)) entry.hasAlphaToken = true;
        if (joinedPrompt.includes(MISSION_BETA_TOKEN)) entry.hasBetaToken = true;
        for (const m of joinedPrompt.match(/\bqxw[a-z]{8}\b/g) ?? []) {
          entry.words.add(m);
        }
      }

      const lastUser = [...o.messages].reverse().find((m) => m.role === 'user')?.content;
      const lastStr = typeof lastUser === 'string' ? lastUser : '';
      const saidMatch = /Customer said:\s*"([^"]*)"/.exec(lastStr);
      const said = saidMatch ? saidMatch[1]! : lastStr;
      const tokenMatch = /\b(qxw[a-z]{8})\b/.exec(said);
      const word = tokenMatch?.[1] ?? '';
      const isAlpha = joinedPrompt.includes(MISSION_ALPHA_TOKEN) || joinedPrompt.includes(MISSION_ALPHA_ID);
      const isConfirm = /\bconfirm\b/i.test(said);

      const fields: Record<string, string | null> = { interest: null, location: null };
      if (word) {
        if (isAlpha) fields.interest = word;
        else fields.location = word;
      }

      const replyText = isConfirm
        ? `Confirmed your registration ${word}. Thank you and goodbye.`
        : `Thank you, noted ${word} for ${isAlpha ? 'admissions' : 'workshop'}. Please confirm for Saturday.`;

      const payload = JSON.stringify({
        language: 'en-IN',
        parts: [{ text: replyText }],
        fields,
        intent: isConfirm ? 'goodbye' : 'answer',
        tool: null,
        outcome: isConfirm ? 'visit_booked' : null,
        end_call: isConfirm,
      });

      await sleep(delays.ttftMs);
      if (o.signal.aborted) return;
      const mid = Math.floor(payload.length / 2);
      yield payload.slice(0, mid);
      await sleep(delays.streamChunkMs);
      if (o.signal.aborted) return;
      yield payload.slice(mid);
      o.onUsage?.({ in: 420, cached_in: 300, out: 48, model: o.models[0] ?? 'fake-load', ms: delays.ttftMs + delays.streamChunkMs, usd_micros: 0 });
    },
    async json(o) {
      await sleep(delays.ttftMs);
      return {
        value: o.schema.parse({ say: 'Okay', dtmf: null, hangup: false }),
        usage: { in: 100, cached_in: 0, out: 12, model: 'fake-load', ms: delays.ttftMs, usd_micros: 0 },
      };
    },
    async embed(texts) {
      return texts.map(() => new Float32Array(1024).fill(0.03125));
    },
    async generationCost() {
      return 0;
    },
  };
}

function makeRealisticStt(
  o: { onEvent: (ev: SttEvent) => void },
  delays: { partialMs: number; finalMs: number },
) {
  const decoder = createPcmUtteranceDecoder();
  let speaking = false;
  let silentFrames = 0;
  let pendingText: string | null = null;
  let closed = false;
  let partialTimer: ReturnType<typeof setTimeout> | null = null;
  let finalTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    write(pcm: Buffer) {
      if (closed) return;
      const decoded = decoder.push(pcm);
      if (decoded.length > 0) {
        pendingText = decoded[decoded.length - 1]!;
      }
      const energy = rmsEnergy(pcm);
      if (energy > 200) {
        silentFrames = 0;
        if (!speaking) {
          speaking = true;
          o.onEvent({ type: 'speech_start' });
          if (partialTimer) clearTimeout(partialTimer);
          partialTimer = setTimeout(() => {
            if (!closed && pendingText) {
              o.onEvent({ type: 'partial', text: pendingText.slice(0, 16) });
            }
          }, delays.partialMs);
        }
      } else if (speaking) {
        silentFrames++;
        if (silentFrames >= 2) {
          speaking = false;
          silentFrames = 0;
          const textToEmit = pendingText;
          pendingText = null;
          if (textToEmit) {
            if (finalTimer) clearTimeout(finalTimer);
            finalTimer = setTimeout(() => {
              if (!closed) {
                o.onEvent({ type: 'final', text: textToEmit, language: 'en-IN', confidence: 0.96 });
              }
            }, delays.finalMs);
          }
        }
      }
    },
    setLanguage() {},
    close() {
      closed = true;
      if (partialTimer) clearTimeout(partialTimer);
      if (finalTimer) clearTimeout(finalTimer);
      o.onEvent({ type: 'closed', expected: true });
    },
    seconds: () => 2,
  };
}

async function seedEnvironment(
  db: Db,
  encryptionKey: string,
  tag: string,
): Promise<{
  tenantId: string;
  accountId: string;
  authToken: string;
  numberId: string;
  agentId: string;
  versionId: string;
}> {
  const spec = buildLoadSpec();
  const tenantId = (
    await db.query<{ id: string }>(
      `insert into tenants (name, slug, status, kyc_status) values ($1, $1, 'active', 'verified') returning id`,
      [`load-${tag}`],
    )
  )[0]!.id;
  const authToken = `load-plivo-token-${tag}`;
  const secretId = (
    await db.query<{ id: string }>(
      `insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`,
      [encrypt(JSON.stringify({ auth_token: authToken }), encryptionKey)],
    )
  )[0]!.id;
  const accountId = (
    await db.query<{ id: string }>(
      `insert into telephony_accounts (label, auth_id, secret_id) values ($1, $2, $3) returning id`,
      [`load-acc-${tag}`, `MA${tag.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase()}`, secretId],
    )
  )[0]!.id;
  const numberId = (
    await db.query<{ id: string }>(
      `insert into phone_numbers (telephony_account_id, tenant_id, e164, series, purpose) values ($1, $2, $3, '140', 'promotional') returning id`,
      [accountId, tenantId, `+91140${String(Math.floor(1000000 + Math.random() * 8999999))}`],
    )
  )[0]!.id;
  const agentId = (
    await db.query<{ id: string }>(
      `insert into agents (tenant_id, name) values ($1, $2) returning id`,
      [tenantId, 'Load Agent'],
    )
  )[0]!.id;
  const versionId = (
    await db.query<{ id: string }>(
      `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, 1, 'published', $3, $4) returning id`,
      [tenantId, agentId, JSON.stringify(spec), `h-${tag}`],
    )
  )[0]!.id;
  await db.query(`update agents set live_version_id = $1 where id = $2`, [versionId, agentId]);
  return { tenantId, accountId, authToken, numberId, agentId, versionId };
}

async function seedCallBatch(
  db: Db,
  envIds: { tenantId: string; accountId: string; numberId: string; agentId: string; versionId: string },
  count: number,
  startIndex: number,
): Promise<SeededCall[]> {
  const batch: SeededCall[] = [];
  for (let i = 0; i < count; i++) {
    const idx = startIndex + i;
    const missionKind: MissionKind = idx % 2 === 0 ? 'alpha' : 'beta';
    const mission = missionKind === 'alpha' ? MISSION_ALPHA_ID : MISSION_BETA_ID;
    const callId = randomUUID();
    const customerPhone = `+91987${String(1000000 + ((idx * 7919) % 8999999)).padStart(7, '0')}`;
    const uniqueWord = makeUniqueWord(idx);
    await db.query(
      `insert into public.calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
       values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, 'ringing')`,
      [callId, envIds.tenantId, envIds.agentId, envIds.versionId, envIds.numberId, envIds.accountId, mission, customerPhone],
    );
    batch.push({ id: callId, mission, missionKind, customerPhone, uniqueWord });
  }
  return batch;
}

async function runLoadServer(opts: { port: number; capacity: number; dbUrl?: string }): Promise<void> {
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();

  const recDir = join(tmpdir(), `ira-load-rec-${process.pid}`);
  mkdirSync(recDir, { recursive: true });

  const env = loadEnv({
    SERVICE: 'voice',
    PUBLIC_WEB_URL: 'https://app.example.test',
    PUBLIC_VOICE_URL: 'https://voice.example.test',
    DATABASE_URL: opts.dbUrl ?? 'postgres://unused',
    SUPABASE_URL: 'https://project.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'service-load-test',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    STREAM_SIGNING_KEY: 'load-test-stream-signing-key-32-chars',
    OPENROUTER_API_KEY: 'or-load-test',
    SARVAM_API_KEY: 'sarvam-load-test',
    DEEPGRAM_API_KEY: 'dg-load-test',
    VOICE_MAX_CALLS: String(opts.capacity),
    LOG_LEVEL: 'silent',
  });

  let db: Db;
  let closeDb: () => Promise<void>;
  if (opts.dbUrl) {
    const conn = connect(opts.dbUrl, { max: 20 });
    db = conn;
    closeDb = () => conn.close();
  } else {
    const { makeDb } = await import('../test/helpers/db.ts');
    db = await makeDb();
    closeDb = async () => {};
  }

  const promptsByCall = new Map<string, { words: Set<string>; hasAlphaToken: boolean; hasBetaToken: boolean }>();
  const seeded = await seedEnvironment(db, env.ENCRYPTION_KEY, randomUUID().slice(0, 8));
  const ttsToneBase64 = makeTonePcm(160, 440, 3600).toString('base64');

  const deps: Deps = {
    env,
    db,
    llm: makeRealisticLlm(promptsByCall, { ttftMs: 140, streamChunkMs: 40 }),
    storage: {
      signUpload: async () => ({ url: 'https://storage.example.test/up', expiresAt: new Date(Date.now() + 60_000) }),
      signDownload: async () => 'https://storage.example.test/down',
      put: async () => {},
      get: async () => null,
      remove: async () => {}, list: async () => [],
    },
    realtime: { broadcast() {} },
    auth: {
      verify: async () => null,
      invite: async () => ({ userId: randomUUID(), isNew: false }),
      setPassword: async () => {},
      signOutEverywhere: async () => {},
    },
    telephony: {
      placeCall: async () => ({ requestUuid: randomUUID() }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => null,
    },
    costs: { add() {}, async flush() {} },
    now: () => new Date(),
  };

  const registry = new CallRegistry(opts.capacity);
  const srv = buildVoiceServer(deps, {
    registry,
    hangupGraceMs: 25,
    recordingDir: recDir,
    logger: log,
    ttsFetch: async () => {
      await sleep(90);
      return new Response(JSON.stringify({ audios: [ttsToneBase64] }), { status: 200 });
    },
    openStt: ((o: { onEvent: (ev: SttEvent) => void }) =>
      makeRealisticStt(o, { partialMs: 60, finalMs: 90 })) as unknown as typeof openRoutedStt,
  });

  srv.app.get('/_load/metrics', async () => {
    const mem = process.memoryUsage();
    const nsToMs = (ns: number) => Number((ns / 1_000_000).toFixed(2));
    return {
      eld: {
        p50Ms: nsToMs(eld.percentile(50)),
        p95Ms: nsToMs(eld.percentile(95)),
        p99Ms: nsToMs(eld.percentile(99)),
        maxMs: nsToMs(eld.max),
        samples: eld.count,
      },
      memory: {
        rssMB: Number((mem.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMB: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
        externalMB: Number((mem.external / (1024 * 1024)).toFixed(2)),
      },
      active: registry.size,
      draining: registry.draining,
      promptCount: promptsByCall.size,
    } satisfies ServerMetrics;
  });

  srv.app.post('/_load/reset-eld', async () => {
    eld.reset();
    return { ok: true };
  });

  srv.app.post('/_load/seed', async (req) => {
    const body = (req.body ?? {}) as { count?: number; startIndex?: number };
    const count = Math.max(1, Math.min(500, body.count ?? 10));
    const startIndex = Math.max(0, body.startIndex ?? 0);
    const calls = await seedCallBatch(db, seeded, count, startIndex);
    return { accountId: seeded.accountId, authToken: seeded.authToken, calls };
  });

  srv.app.post('/_load/drain', async (req) => {
    const body = (req.body ?? {}) as { timeoutMs?: number };
    void srv.drain(body.timeoutMs ?? 60_000);
    return { ok: true, draining: true };
  });

  srv.app.get('/_load/verify', async () => {
    const calls = await db.query<{
      id: string;
      mission: string;
      status: string;
      outcome: string | null;
      fields: Record<string, string> | null;
    }>(`select id, mission, status, outcome, fields from public.calls where tenant_id = $1`, [seeded.tenantId]);
    const turns = await db.query<{ call_id: string; seq: number; role: string; text: string }>(
      `select call_id, seq, role, text from public.call_turns where tenant_id = $1 order by call_id, seq`,
      [seeded.tenantId],
    );
    const prompts: Record<string, PromptSummary> = {};
    for (const [k, v] of promptsByCall.entries()) {
      prompts[k] = { words: [...v.words], hasAlphaToken: v.hasAlphaToken, hasBetaToken: v.hasBetaToken };
    }
    return { calls, turns, promptsByCall: prompts } satisfies VerifyDump;
  });

  const addr = await srv.listen(opts.port, '127.0.0.1');
  deps.env = { ...deps.env, PUBLIC_VOICE_URL: 'https://voice.example.test' };

  const shutdown = async () => {
    await srv.drain(60_000);
    await srv.close();
    await closeDb();
    rmSync(recDir, { recursive: true, force: true });
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });

  process.stdout.write(`${JSON.stringify({ ready: true, url: addr, accountId: seeded.accountId })}\n`);
}

type SpawnedServer = {
  proc: ChildProcess;
  url: string;
  stop(): Promise<void>;
};

function spawnLoadServer(o: { port?: number; capacity?: number; dbUrl?: string } = {}): Promise<SpawnedServer> {
  return new Promise((resolve, reject) => {
    const args = ['--max-old-space-size=1536', 'scripts/load.ts', '--server', '--port', String(o.port ?? 0), '--capacity', String(o.capacity ?? 400)];
    if (o.dbUrl) args.push('--db', o.dbUrl);
    const proc = spawn(process.execPath, args, {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGKILL');
        reject(new Error(`Load server timed out booting. stderr: ${stderr}`));
      }
    }, 30_000);

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('exit', (code, sig) => {
      if (settled && code !== 0 && sig !== 'SIGTERM') {
        console.error(`[load-server exited code=${code} sig=${sig}] stderr:\n${stderr}`);
      }
    });

    let buf = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { ready?: boolean; url?: string };
          if (parsed.ready && parsed.url && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve({
              proc,
              url: parsed.url,
              stop: () =>
                new Promise<void>((res) => {
                  if (proc.exitCode !== null) return res();
                  proc.once('exit', () => res());
                  proc.kill('SIGTERM');
                  setTimeout(() => {
                    if (proc.exitCode === null) proc.kill('SIGKILL');
                    res();
                  }, 10_000).unref();
                }),
            });
          }
        } catch {
          // ignore non-JSON stdout
        }
      }
    });

    proc.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Load server exited early with code ${code}. stderr: ${stderr}`));
      }
    });
  });
}

type ActiveClient = {
  call: SeededCall;
  ws: WebSocket;
  streamId: string;
  seq: number;
  custQueue: Buffer[];
  agentPlayQueue: Array<{ type: 'audio'; buf: Buffer; pos: number } | { type: 'checkpoint'; name: string }>;
  turnStep: number;
  agentStarted: boolean;
  waitingTurnSend: boolean;
  pendingSpeechTimer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  resolveDone: (ok: boolean) => void;
};

/**
 * Runs concurrent simulated calls against `primaryUrl` (and optionally drains `primaryUrl` midway
 * while routing subsequent calls to `secondaryUrl` to prove zero dropped calls during a deploy).
 */
export async function runLoad(opts: {
  calls: number;
  minutes: number;
  url?: string;
  url2?: string;
  publicUrl?: string;
  deployMidway?: boolean;
  dbUrl?: string;
  reportPath?: string;
}): Promise<LoadReport> {
  let owned1: SpawnedServer | null = null;
  let owned2: SpawnedServer | null = null;

  let primaryUrl = opts.url;
  let secondaryUrl = opts.url2;

  if (!primaryUrl) {
    owned1 = await spawnLoadServer({ capacity: Math.max(400, opts.calls * 2), dbUrl: opts.dbUrl });
    primaryUrl = owned1.url;
  }
  if (opts.deployMidway && !secondaryUrl) {
    owned2 = await spawnLoadServer({ capacity: Math.max(400, opts.calls * 2), dbUrl: opts.dbUrl });
    secondaryUrl = owned2.url;
  }

  let extDb: (Db & { close(): Promise<void> }) | null = null;
  let extSeeded: Awaited<ReturnType<typeof seedEnvironment>> | null = null;

  const isHarnessServer = await fetch(`${primaryUrl}/_load/metrics`, { signal: AbortSignal.timeout(2000) })
    .then((r) => r.ok)
    .catch(() => false);

  if (!isHarnessServer) {
    const dbUrl = opts.dbUrl ?? process.env.DATABASE_URL;
    if (!dbUrl) {
      throw new Error('External --url provided without /_load/metrics requires DATABASE_URL (or --db) to seed and verify calls.');
    }
    extDb = connect(dbUrl, { max: 10 });
    extSeeded = await seedEnvironment(extDb, process.env.ENCRYPTION_KEY ?? Buffer.alloc(32, 7).toString('base64'), randomUUID().slice(0, 8));
  }

  const activeClients = new Set<ActiveClient>();
  const callMeta = new Map<string, { call: SeededCall; instance: 1 | 2; completed: boolean; dropped: boolean }>();
  const dropReasons: string[] = [];
  const publicVoiceBase = opts.publicUrl ?? (isHarnessServer ? 'https://voice.example.test' : (process.env.PUBLIC_VOICE_URL ?? primaryUrl));

  let ticker: ReturnType<typeof setInterval> | null = null;
  let memTimer: ReturnType<typeof setInterval> | null = null;

  try {
  // Shared 20 ms real-time audio ticker for all active WebSocket callers
  ticker = setInterval(() => {
    for (const c of activeClients) {
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      const frame = c.custQueue.shift() ?? SILENCE_FRAME;
      c.ws.send(
        JSON.stringify({
          event: 'media',
          sequenceNumber: c.seq++,
          streamId: c.streamId,
          media: { payload: frame.toString('base64') },
        }),
      );

      let filled = 0;
      while (filled < FRAME_BYTES && c.agentPlayQueue.length > 0) {
        const head = c.agentPlayQueue[0]!;
        if (head.type === 'checkpoint') {
          c.agentPlayQueue.shift();
          c.ws.send(JSON.stringify({ event: 'playedStream', streamId: c.streamId, name: head.name }));
          if (c.agentPlayQueue.length === 0 && !c.waitingTurnSend) {
            scheduleCustomerSpeech(c);
          }
          continue;
        }
        const avail = head.buf.length - head.pos;
        const take = Math.min(FRAME_BYTES - filled, avail);
        filled += take;
        head.pos += take;
        if (head.pos >= head.buf.length) c.agentPlayQueue.shift();
      }
      while (c.agentPlayQueue.length > 0 && c.agentPlayQueue[0]!.type === 'checkpoint') {
        const ck = c.agentPlayQueue.shift() as { type: 'checkpoint'; name: string };
        c.ws.send(JSON.stringify({ event: 'playedStream', streamId: c.streamId, name: ck.name }));
        if (c.agentPlayQueue.length === 0 && !c.waitingTurnSend) {
          scheduleCustomerSpeech(c);
        }
      }
    }
  }, FRAME_MS);

  function scheduleCustomerSpeech(c: ActiveClient): void {
    if (c.turnStep >= 2) return;
    c.waitingTurnSend = true;
    const step = c.turnStep++;
    c.pendingSpeechTimer = setTimeout(() => {
      c.pendingSpeechTimer = null;
      c.waitingTurnSend = false;
      if (c.ws.readyState !== WebSocket.OPEN) return;
      const text =
        step === 0
          ? `Hello my code is ${c.call.uniqueWord} for ${c.call.missionKind === 'alpha' ? 'admissions' : 'workshop'}.`
          : `Yes please confirm ${c.call.uniqueWord} for Saturday.`;
      const pcm = encodeUtterancePcm(text);
      for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
        const slice = pcm.subarray(i, i + FRAME_BYTES);
        c.custQueue.push(slice.length === FRAME_BYTES ? slice : Buffer.concat([slice, Buffer.alloc(FRAME_BYTES - slice.length)]));
      }
    }, 80);
  }

  let nextCallIndex = 0;

  async function seedCallsFor(baseUrl: string, count: number): Promise<{ accountId: string; authToken: string; calls: SeededCall[] }> {
    const startIdx = nextCallIndex;
    nextCallIndex += count;
    if (isHarnessServer) {
      const res = await fetch(`${baseUrl}/_load/seed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ count, startIndex: startIdx }),
      });
      if (!res.ok) throw new Error(`Seed failed on ${baseUrl}: ${res.status}`);
      return (await res.json()) as { accountId: string; authToken: string; calls: SeededCall[] };
    }
    const calls = await seedCallBatch(extDb!, extSeeded!, count, startIdx);
    return { accountId: extSeeded!.accountId, authToken: extSeeded!.authToken, calls };
  }

  async function startOneCall(baseUrl: string, instance: 1 | 2, accountId: string, authToken: string, call: SeededCall): Promise<boolean> {
    callMeta.set(call.id, { call, instance, completed: false, dropped: false });
    const path = `/plivo/${accountId}/answer?c=${call.id}`;
    const params = {
      CallUUID: `cu-${call.id}`,
      From: '+911400009999',
      To: call.customerPhone,
      Direction: 'outbound',
      CallStatus: 'in-progress',
    };
    const publicUrl = new URL(path, publicVoiceBase).href;
    const sig = plivoSignature({ token: authToken, method: 'POST', url: publicUrl, params, nonce: 'load-1' });

    const ansRes = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-plivo-signature-v3': sig,
        'x-plivo-signature-v3-nonce': 'load-1',
      },
      body: new URLSearchParams(params).toString(),
    });
    const xml = await ansRes.text();
    const tokMatch = /\/media\/([^<]+)<\/Stream>/.exec(xml);
    if (!ansRes.ok || !tokMatch) {
      const meta = callMeta.get(call.id)!;
      meta.dropped = true;
      if (dropReasons.length < 5) dropReasons.push(`answer HTTP ${ansRes.status} for ${call.id}: ${xml.slice(0, 120)}`);
      return false;
    }

    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/media/${tokMatch[1]!}`;
    const ws = new WebSocket(wsUrl);

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean, reason?: string) => {
        if (settled) return;
        settled = true;
        if (client.pendingSpeechTimer) {
          clearTimeout(client.pendingSpeechTimer);
          client.pendingSpeechTimer = null;
        }
        activeClients.delete(client);
        const meta = callMeta.get(call.id)!;
        if (ok) meta.completed = true;
        else {
          meta.dropped = true;
          if (reason && dropReasons.length < 5) dropReasons.push(reason);
        }
        resolve(ok);
      };

      const client: ActiveClient = {
        call,
        ws,
        streamId: `st-${call.id}`,
        seq: 1,
        custQueue: [],
        agentPlayQueue: [],
        turnStep: 0,
        agentStarted: false,
        waitingTurnSend: false,
        pendingSpeechTimer: null,
        settled: false,
        resolveDone: finish,
      };

      const safety = setTimeout(() => {
        if (ws.readyState <= WebSocket.OPEN) ws.close();
        finish(false, `timeout 25s (agentStarted=${client.agentStarted}, turnStep=${client.turnStep})`);
      }, 25_000);

      ws.once('open', () => {
        activeClients.add(client);
        ws.send(
          JSON.stringify({
            event: 'start',
            start: {
              callId: call.id,
              streamId: client.streamId,
              accountId,
              mediaFormat: { encoding: 'audio/x-l16', sampleRate: 8000 },
            },
          }),
        );
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as PlivoOut;
        if (msg.event === 'playAudio') {
          if (client.pendingSpeechTimer) {
            clearTimeout(client.pendingSpeechTimer);
            client.pendingSpeechTimer = null;
            client.waitingTurnSend = false;
            client.turnStep = Math.max(0, client.turnStep - 1);
          }
          client.agentStarted = true;
          client.agentPlayQueue.push({ type: 'audio', buf: Buffer.from(msg.media.payload, 'base64'), pos: 0 });
        } else if (msg.event === 'checkpoint') {
          client.agentPlayQueue.push({ type: 'checkpoint', name: msg.name });
        } else if (msg.event === 'clearAudio') {
          client.agentPlayQueue.length = 0;
          ws.send(JSON.stringify({ event: 'clearedAudio', streamId: client.streamId }));
        }
      });

      ws.once('close', (code) => {
        clearTimeout(safety);
        const ok = client.agentStarted && client.turnStep >= 2 && code !== 1006;
        finish(ok, ok ? undefined : `ws close code=${code} agentStarted=${client.agentStarted} turnStep=${client.turnStep}`);
      });

      ws.once('error', (err) => {
        clearTimeout(safety);
        finish(false, `ws error: ${err.message}`);
      });
    });
  }

  // Warmup + initial metrics baseline
  if (isHarnessServer) {
    await fetch(`${primaryUrl}/_load/reset-eld`, { method: 'POST' });
  }
  const memSamples: Array<{ rssMB: number; heapUsedMB: number }> = [];
  const sampleMetrics = async (url: string): Promise<ServerMetrics | null> => {
    if (!isHarnessServer) return null;
    try {
      const r = await fetch(`${url}/_load/metrics`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return null;
      const m = (await r.json()) as ServerMetrics;
      memSamples.push({ rssMB: m.memory.rssMB, heapUsedMB: m.memory.heapUsedMB });
      return m;
    } catch {
      return null;
    }
  };

  await sampleMetrics(primaryUrl);

  const durationMs = Math.max(1000, opts.minutes * 60_000);
  const startMs = Date.now();
  const endDeadline = startMs + durationMs;
  const deployAt = opts.deployMidway ? startMs + Math.floor(durationMs * 0.4) : Infinity;

  let currentUrl = primaryUrl;
  let currentInstance: 1 | 2 = 1;
  let deployTriggered = false;
  let readyz503Observed = false;
  let drainPromise: Promise<void> | null = null;

  const memTimerRef = setInterval(() => {
    void sampleMetrics(currentUrl);
  }, 1500);
  memTimer = memTimerRef;

  // Maintain `opts.calls` concurrent calls across the run window
  const inflight = new Set<Promise<void>>();
  const launchBatch = async (size: number, targetUrl: string, inst: 1 | 2) => {
    const seededBatch = await seedCallsFor(targetUrl, size);
    for (const c of seededBatch.calls) {
      const p = startOneCall(targetUrl, inst, seededBatch.accountId, seededBatch.authToken, c)
        .then(() => undefined)
        .finally(() => {
          inflight.delete(p);
        });
      inflight.add(p);
    }
  };

  await launchBatch(opts.calls, currentUrl, currentInstance);

  while (Date.now() < endDeadline) {
    if (opts.deployMidway && !deployTriggered && Date.now() >= deployAt && secondaryUrl) {
      deployTriggered = true;
      if (isHarnessServer) {
        await fetch(`${primaryUrl}/_load/drain`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ timeoutMs: 30_000 }),
        });
      } else if (owned1) {
        owned1.proc.kill('SIGTERM');
      }
      const rz = await fetch(`${primaryUrl}/readyz`).catch(() => null);
      if (rz && rz.status === 503) readyz503Observed = true;

      currentUrl = secondaryUrl;
      currentInstance = 2;
      drainPromise = (async () => {
        // Wait for instance 1 to finish draining all active calls
        for (let i = 0; i < 200; i++) {
          const m = await fetch(`${primaryUrl}/_load/metrics`).then((r) => r.json() as Promise<ServerMetrics>).catch(() => null);
          if (!m || m.active === 0) break;
          await sleep(100);
        }
      })();
      // Immediately route a post-deploy batch to instance 2 while instance 1 drains active calls
      await launchBatch(Math.max(2, Math.floor(opts.calls / 2)), currentUrl, currentInstance);
    }

    const deficit = opts.calls - inflight.size;
    if (deficit > 0) {
      await launchBatch(deficit, currentUrl, currentInstance);
    }
    await sleep(80);
  }

  await Promise.all([...inflight]);
  if (drainPromise) await drainPromise;
  clearInterval(memTimer);
  clearInterval(ticker);

  // Wait briefly for sink.finish() DB updates to commit after WebSocket close
  if (isHarnessServer) {
    for (const targetUrl of secondaryUrl ? [primaryUrl, secondaryUrl] : [primaryUrl]) {
      for (let i = 0; i < 50; i++) {
        const m = await fetch(`${targetUrl}/_load/metrics`).then((r) => r.json() as Promise<ServerMetrics>).catch(() => null);
        if (!m || m.active === 0) break;
        await sleep(50);
      }
    }
  } else if (extDb && extSeeded) {
    for (let i = 0; i < 40; i++) {
      const [row] = await extDb.query<{ n: number }>(
        `select count(*)::int as n from public.calls where tenant_id = $1 and status = 'in_progress'`,
        [extSeeded.tenantId],
      );
      if (!row || row.n === 0) break;
      await sleep(50);
    }
  }

  const finalMetrics = (await sampleMetrics(currentUrl)) ?? (await sampleMetrics(primaryUrl));

  // Verify DB records + prompts for isolation and mission split
  const isolationErrors: string[] = [];
  let verifyDump1: VerifyDump = { calls: [], turns: [], promptsByCall: {} };
  let verifyDump2: VerifyDump = { calls: [], turns: [], promptsByCall: {} };

  if (isHarnessServer) {
    verifyDump1 = (await fetch(`${primaryUrl}/_load/verify`).then((r) => r.json())) as VerifyDump;
    if (secondaryUrl) {
      verifyDump2 = (await fetch(`${secondaryUrl}/_load/verify`).then((r) => r.json())) as VerifyDump;
    }
  } else if (extDb && extSeeded) {
    const calls = await extDb.query<{ id: string; mission: string; status: string; outcome: string | null; fields: Record<string, string> | null }>(
      `select id, mission, status, outcome, fields from public.calls where tenant_id = $1`,
      [extSeeded.tenantId],
    );
    const turns = await extDb.query<{ call_id: string; seq: number; role: string; text: string }>(
      `select call_id, seq, role, text from public.call_turns where tenant_id = $1 order by call_id, seq`,
      [extSeeded.tenantId],
    );
    verifyDump1 = { calls, turns, promptsByCall: {} };
  }

  const allDbCalls = new Map<string, VerifyDump['calls'][number]>();
  for (const c of [...verifyDump1.calls, ...verifyDump2.calls]) allDbCalls.set(c.id, c);

  const turnsByCall = new Map<string, string>();
  for (const t of [...verifyDump1.turns, ...verifyDump2.turns]) {
    turnsByCall.set(t.call_id, `${turnsByCall.get(t.call_id) ?? ''}\n${t.text}`);
  }

  const allPrompts = new Map<string, PromptSummary>();
  for (const [cid, summary] of Object.entries(verifyDump1.promptsByCall)) {
    allPrompts.set(cid, summary);
  }
  for (const [cid, summary] of Object.entries(verifyDump2.promptsByCall)) {
    allPrompts.set(cid, summary);
  }

  // Check every call's unique word & mission isolation
  const allWordEntries: Array<{ callId: string; word: string; missionKind: MissionKind }> = [];
  let missionAlphaCount = 0;
  let missionBetaCount = 0;
  let instance1Dropped = 0;
  let instance2Completed = 0;

  for (const [callId, meta] of callMeta.entries()) {
    if (meta.call.missionKind === 'alpha') missionAlphaCount++;
    else missionBetaCount++;

    if (meta.instance === 1 && meta.dropped) instance1Dropped++;
    if (meta.instance === 2 && meta.completed) instance2Completed++;

    const dbCall = allDbCalls.get(callId);
    const transcript = turnsByCall.get(callId) ?? '';
    const promptSummary = allPrompts.get(callId);
    const resultJson = JSON.stringify(dbCall?.fields ?? {});

    if (!dbCall || dbCall.status !== 'completed' || dbCall.outcome !== 'visit_booked') {
      isolationErrors.push(`Call ${callId} did not finish visit_booked (status=${dbCall?.status ?? 'missing'}, outcome=${dbCall?.outcome ?? 'null'})`);
    }
    if (!transcript.includes(meta.call.uniqueWord)) {
      isolationErrors.push(`Call ${callId} missing uniqueWord ${meta.call.uniqueWord} in transcript`);
    }
    if (!resultJson.includes(meta.call.uniqueWord)) {
      isolationErrors.push(`Call ${callId} missing uniqueWord ${meta.call.uniqueWord} in result fields`);
    }
    if (isHarnessServer && (!promptSummary || !promptSummary.words.includes(meta.call.uniqueWord))) {
      isolationErrors.push(`Call ${callId} missing uniqueWord ${meta.call.uniqueWord} in LLM prompt`);
    }

    // Check mission token isolation
    if (isHarnessServer && promptSummary) {
      if (meta.call.missionKind === 'alpha') {
        if (promptSummary.hasBetaToken) isolationErrors.push(`Alpha call ${callId} leaked beta mission token`);
        if (transcript.includes('robotics workshop')) isolationErrors.push(`Alpha call ${callId} leaked beta opening`);
      } else {
        if (promptSummary.hasAlphaToken) isolationErrors.push(`Beta call ${callId} leaked alpha mission token`);
        if (transcript.includes('evening classes admissions')) isolationErrors.push(`Beta call ${callId} leaked alpha opening`);
      }
    }

    allWordEntries.push({ callId, word: meta.call.uniqueWord, missionKind: meta.call.missionKind });
  }

  // Build inverted search across every call's transcript, prompt, and result to verify 0 cross-call leaks
  for (const entry of allWordEntries) {
    const transcript = turnsByCall.get(entry.callId) ?? '';
    const promptWords = allPrompts.get(entry.callId)?.words ?? [];
    const resultJson = JSON.stringify(allDbCalls.get(entry.callId)?.fields ?? {});
    const combined = `${transcript}\n${resultJson}`;
    const matches = [...(combined.match(/\bqxw[a-z]{8}\b/g) ?? []), ...promptWords];
    for (const m of matches) {
      if (m !== entry.word) {
        isolationErrors.push(`Cross-call word leak! Call ${entry.callId} (expected ${entry.word}) contained ${m}`);
        break;
      }
    }
  }

  const totalStarted = callMeta.size;
  const totalCompleted = [...callMeta.values()].filter((m) => m.completed).length;
  const totalFailed = totalStarted - totalCompleted;
  const droppedCalls = [...callMeta.values()].filter((m) => m.dropped).length;

  const startMem = memSamples[0] ?? { rssMB: 0, heapUsedMB: 0 };
  const endMem = memSamples[memSamples.length - 1] ?? startMem;
  const peakHeapMB = memSamples.reduce((a, b) => Math.max(a, b.heapUsedMB), 0);
  const peakRssMB = memSamples.reduce((a, b) => Math.max(a, b.rssMB), 0);
  const eld = finalMetrics?.eld ?? { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, samples: 0 };

  const failures: string[] = [];
  if (droppedCalls > 0) {
    const detail = dropReasons.length > 0 ? ` (${dropReasons.join('; ')})` : '';
    failures.push(`${droppedCalls} dropped call(s)${detail}`);
  }
  if (isolationErrors.length > 0) failures.push(`isolation errors (${isolationErrors.length}): ${isolationErrors.slice(0, 3).join('; ')}`);
  if (missionAlphaCount === 0 || missionBetaCount === 0) failures.push('both missions must run');
  if (isHarnessServer && eld.p99Ms > 30) failures.push(`event-loop delay p99 ${eld.p99Ms} ms > 30 ms`);
  if (opts.deployMidway) {
    if (!deployTriggered) failures.push('deploy midway did not trigger');
    if (!readyz503Observed) failures.push('/readyz did not return 503 during drain');
    if (instance1Dropped > 0) failures.push(`instance 1 dropped ${instance1Dropped} call(s) during deploy`);
    if (instance2Completed === 0) failures.push('instance 2 completed 0 calls after deploy');
  }

  const report: LoadReport = {
    callsConcurrent: opts.calls,
    minutes: opts.minutes,
    totalStarted,
    totalCompleted,
    totalFailed,
    droppedCalls,
    missionCounts: { alpha: missionAlphaCount, beta: missionBetaCount },
    isolationPassed: isolationErrors.length === 0,
    isolationErrors: isolationErrors.slice(0, 20),
    ...(opts.deployMidway
      ? {
          deployMidway: {
            triggered: deployTriggered,
            readyz503Observed,
            instance1Dropped,
            instance2Completed,
          },
        }
      : {}),
    eld: { p50Ms: eld.p50Ms, p95Ms: eld.p95Ms, p99Ms: eld.p99Ms, maxMs: eld.maxMs },
    memory: {
      startHeapMB: startMem.heapUsedMB,
      endHeapMB: endMem.heapUsedMB,
      peakHeapMB,
      startRssMB: startMem.rssMB,
      endRssMB: endMem.rssMB,
      peakRssMB,
      growthMB: Number((endMem.heapUsedMB - startMem.heapUsedMB).toFixed(2)),
    },
    passed: failures.length === 0,
    failures,
  };

  if (opts.reportPath) {
    mkdirSync(dirname(opts.reportPath), { recursive: true });
    writeFileSync(opts.reportPath, JSON.stringify(report, null, 2));
  }

  return report;
  } finally {
    if (memTimer) clearInterval(memTimer);
    if (ticker) clearInterval(ticker);
    for (const c of activeClients) {
      try {
        c.ws.terminate();
      } catch {
        // ignore
      }
    }
    await owned1?.stop();
    await owned2?.stop();
    await extDb?.close();
  }
}

/** Benchmarks the database SQL workload of `concurrency` simultaneous voice calls (claim, answer, turns, finish, settle). */
export async function runDbBenchmark(concurrency = 200, dbUrl?: string): Promise<{
  concurrency: number;
  totalQueries: number;
  wallMs: number;
  queriesPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}> {
  let db: Db;
  let closeDb: () => Promise<void>;
  if (dbUrl) {
    const conn = connect(dbUrl, { max: 25 });
    db = conn;
    closeDb = () => conn.close();
  } else {
    const { makeDb } = await import('../test/helpers/db.ts');
    db = await makeDb();
    closeDb = async () => {};
  }

  const seeded = await seedEnvironment(db, Buffer.alloc(32, 7).toString('base64'), `db-${randomUUID().slice(0, 6)}`);
  const latencies: number[] = [];

  const timedQuery = async (sql: string, params: unknown[]) => {
    const t0 = performance.now();
    await db.query(sql, params);
    latencies.push(performance.now() - t0);
  };

  const tStart = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const callId = randomUUID();
      const phone = `+91988${String(1000000 + i).padStart(7, '0')}`;
      await timedQuery(
        `insert into public.calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
         values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, 'ringing')`,
        [callId, seeded.tenantId, seeded.agentId, seeded.versionId, seeded.numberId, seeded.accountId, MISSION_ALPHA_ID, phone],
      );
      await timedQuery(
        `update public.calls set stream_id = $1, status = 'in_progress', answered_at = now() where id = $2`,
        [`st-${callId}`, callId],
      );
      for (let seq = 1; seq <= 6; seq++) {
        await timedQuery(
          `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, started_ms)
           values ($1, $2, $3, $4, $5, 'en-IN', $6)`,
          [seeded.tenantId, callId, seq, seq % 2 === 1 ? 'agent' : 'customer', `Turn ${seq} text`, seq * 1000],
        );
      }
      await timedQuery(
        `update public.calls set status = 'completed', outcome = 'visit_booked', ended_at = now(), duration_sec = 45 where id = $1`,
        [callId],
      );
    }),
  );
  const wallMs = performance.now() - tStart;
  await closeDb();

  latencies.sort((a, b) => a - b);
  const pct = (p: number) => Number((latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0).toFixed(2));
  return {
    concurrency,
    totalQueries: latencies.length,
    wallMs: Number(wallMs.toFixed(1)),
    queriesPerSec: Number(((latencies.length / wallMs) * 1000).toFixed(1)),
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
  };
}

async function runSelfTest(): Promise<void> {
  // 1. Verify PCM utterance encoder/decoder survives arbitrary chunk splits
  const sample = `Hello my code is ${makeUniqueWord(42)} for admissions`;
  const pcm = encodeUtterancePcm(sample);
  const decoder = createPcmUtteranceDecoder();
  const decoded: string[] = [];
  for (let i = 0; i < pcm.length; i += 320) {
    decoded.push(...decoder.push(pcm.subarray(i, i + 320)));
  }
  if (decoded[0] !== sample) {
    throw new Error(`PCM round-trip mismatch: expected "${sample}", got "${decoded[0]}"`);
  }

  // 2. Run 20 concurrent calls (half Mission A, half Mission B) with mid-run deploy drain
  const r1 = await runLoad({
    calls: 20,
    minutes: 0.16,
    deployMidway: true,
  });
  if (!r1.passed) {
    throw new Error(`Self-test load run failed: ${r1.failures.join('; ')}`);
  }

  // 3. Run 200-call concurrent DB query benchmark
  const dbBench = await runDbBenchmark(200);
  if (dbBench.p99Ms > 250) {
    throw new Error(`DB 200-call benchmark p99 too high: ${dbBench.p99Ms} ms`);
  }

  console.log(
    JSON.stringify(
      {
        selfTest: 'ok',
        callsStarted: r1.totalStarted,
        callsCompleted: r1.totalCompleted,
        droppedCalls: r1.droppedCalls,
        missions: r1.missionCounts,
        isolationPassed: r1.isolationPassed,
        deployMidway: r1.deployMidway,
        eld: r1.eld,
        memory: r1.memory,
        db200: dbBench,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      calls: { type: 'string', default: '40' },
      minutes: { type: 'string', default: '10' },
      url: { type: 'string' },
      url2: { type: 'string' },
      'public-url': { type: 'string' },
      'deploy-midway': { type: 'boolean', default: false },
      sweep: { type: 'string' },
      'db-bench': { type: 'string' },
      db: { type: 'string' },
      report: { type: 'string' },
      'self-test': { type: 'boolean', default: false },
      server: { type: 'boolean', default: false },
      port: { type: 'string', default: '0' },
      capacity: { type: 'string', default: '400' },
    },
  });

  if (values.server) {
    await runLoadServer({
      port: Number.parseInt(values.port, 10) || 0,
      capacity: Number.parseInt(values.capacity, 10) || 400,
      dbUrl: values.db,
    });
    return;
  }

  if (values['self-test']) {
    await runSelfTest();
    return;
  }

  if (values['db-bench']) {
    const n = Math.max(1, Number.parseInt(values['db-bench'], 10) || 200);
    const res = await runDbBenchmark(n, values.db);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (values.sweep) {
    const levels = values.sweep
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    const minutes = Math.max(0.05, Number.parseFloat(values.minutes) || 0.25);
    const rows: LoadReport[] = [];
    for (const c of levels) {
      const r = await runLoad({ calls: c, minutes, url: values.url, publicUrl: values['public-url'], dbUrl: values.db });
      rows.push(r);
      console.log(
        `calls=${c} started=${r.totalStarted} completed=${r.totalCompleted} dropped=${r.droppedCalls} eld_p50=${r.eld.p50Ms}ms eld_p95=${r.eld.p95Ms}ms eld_p99=${r.eld.p99Ms}ms heap=${r.memory.peakHeapMB}MB rss=${r.memory.peakRssMB}MB isolated=${r.isolationPassed}`,
      );
    }
    const maxSafe = rows.filter((r) => r.passed && r.eld.p99Ms < 30).reduce((m, r) => Math.max(m, r.callsConcurrent), 0);
    console.log(`Max concurrent calls with ELD p99 < 30 ms: ${maxSafe}; 70% VOICE_MAX_CALLS = ${Math.floor(maxSafe * 0.7)}`);
    if (values.report) {
      mkdirSync(dirname(values.report), { recursive: true });
      writeFileSync(values.report, JSON.stringify({ levels: rows, maxSafe, recommendedVoiceMaxCalls: Math.floor(maxSafe * 0.7) }, null, 2));
    }
    return;
  }

  const calls = Math.max(1, Number.parseInt(values.calls, 10) || 40);
  const minutes = Math.max(0.02, Number.parseFloat(values.minutes) || 10);
  const report = await runLoad({
    calls,
    minutes,
    url: values.url,
    url2: values.url2,
    publicUrl: values['public-url'],
    deployMidway: values['deploy-midway'],
    dbUrl: values.db,
    reportPath: values.report,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    console.error(`LOAD TEST FAILED: ${report.failures.join('; ')}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
