import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { askCredits, decideRequest } from '../../src/billing/credits.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { PlivoCallRecord } from '../../src/contracts/plivo.ts';
import type { Db } from '../../src/db/client.ts';
import { createCampaign, actCampaign } from '../../src/dialer/campaigns.ts';
import { dispatchOnce } from '../../src/dialer/dispatcher.ts';
import { reapCalls } from '../../src/dialer/reap.ts';
import { parseLead } from '../../src/leads/sources.ts';
import { upsertLeads, type LeadInput } from '../../src/leads/dedupe.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import type { Llm } from '../../src/lib/deps.ts';
import type { log as appLog } from '../../src/lib/log.ts';
import { localParts } from '../../src/lib/time.ts';
import { createPlivo } from '../../src/telephony/plivo.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import type { SttEvent } from '../../src/voice/stt/types.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let plivo: FakePlivo;
let plivoBaseUrl: string;

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_E2E_THOUSAND', authToken: 'e2e-plivo-secret-token' });
  plivoBaseUrl = await plivo.start();
});

after(async () => {
  await plivo.stop();
});

type CallScenario =
  | 'win'
  | 'not_interested'
  | 'dnc'
  | 'callback'
  | 'no_answer'
  | 'busy'
  | 'machine'
  | 'drop_reconnect'
  | 'crash_in_progress'
  | 'crash_dialing';

function buildMultiMissionSpec(missions: Array<{ id: string; label: string; purpose: 'promotional' | 'service'; openingText: string; winOutcome: string }>): AgentSpec {
  const base = structuredClone(getTemplate('education')!.spec);
  base.policies.record_calls = false;
  base.policies.max_call_sec = 300;
  base.policies.leave_machine_message = false;
  base.turn_taking = {
    base_silence_ms: 200,
    min_silence_ms: 150,
    max_silence_ms: 600,
    bargein_min_words: 2,
    hello_wait_ms: 0,
  };
  base.fields = [
    ...base.fields.filter((f) => f.key !== 'callback_at'),
    { key: 'callback_at', label: 'Callback time', type: 'datetime', required: false, confirm: false },
  ];
  for (const m of missions) {
    base.lines[`open_${m.id}`] = { who: 'engine', text: { 'en-IN': m.openingText } };
    base.lines[`done_${m.id}`] = { who: 'model', text: { 'en-IN': `Confirmed for ${m.label}. Thank you!` } };
    if (!base.outcomes.some((o) => o.key === m.winOutcome)) {
      base.outcomes.push({ key: m.winOutcome, label: m.label, win: true, needs: [] });
    }
  }
  base.missions = missions.map((m, idx) => ({
    id: m.id,
    label: m.label,
    direction: 'both' as const,
    purpose: m.purpose,
    objective: `Handle ${m.label} (${m.id})`,
    opening: `open_${m.id}`,
    flow: [{ id: `step_${m.id}`, goal: `Complete ${m.label}`, when: [], collects: [], say: [], tools: [], answer_kind: 'free' as const, max_asks: 2 }],
    outcomes: [m.winOutcome, 'callback', 'not_interested'],
    default_inbound: idx === 0,
  }));
  return base;
}

async function setupHarness(opts: {
  credits: number;
  maxConcurrentTenant?: number;
  inboundReserved?: number;
  maxDailyCalls?: number;
  maxCallSeconds?: number;
  carrierDndScrub?: boolean;
  spec: AgentSpec;
  startTime: Date;
}) {
  // Clean up any leftover active state from earlier tests so each run starts isolated
  await db.query(`update campaigns set status = 'paused' where status in ('running', 'scheduled')`);
  await db.query(`update calls set status = 'completed', ended_at = coalesce(ended_at, now()) where status in ('dialing', 'ringing', 'in_progress', 'transferring')`);
  await db.query(`delete from worker_heartbeats where service = 'voice'`);

  const s = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date(opts.startTime));

  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  const [existingAcc] = await db.query<{ id: string }>(`select id from telephony_accounts where auth_id = $1`, [plivo.authId]);
  if (existingAcc) {
    await db.query(`update phone_numbers set telephony_account_id = $1 where id = $2`, [existingAcc.id, s.numberId]);
    s.accountId = existingAcc.id;
  }
  await db.query(
    `update telephony_accounts
     set auth_id = $1, secret_id = $2, max_concurrent_calls = 50,
         bucket_capacity = 100, tokens = 100, refill_per_sec = 100, refilled_at = $3,
         paused_until = null, amount_currency = 'INR'
     where id = $4`,
    [plivo.authId, sec!.id, deps.now(), s.accountId],
  );
  await db.query(
    `update phone_numbers set carrier_dnd_scrub = $1 where id = $2`,
    [opts.carrierDndScrub ?? false, s.numberId],
  );

  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4::jsonb, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(opts.spec), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  await db.query(
    `update tenant_limits
     set max_concurrent_calls = $1, inbound_reserved_lines = $2, max_daily_calls = $3, max_call_seconds = $4
     where tenant_id = $5`,
    [
      opts.maxConcurrentTenant ?? 20,
      opts.inboundReserved ?? 2,
      opts.maxDailyCalls ?? 20_000,
      opts.maxCallSeconds ?? 300,
      s.tenantId,
    ],
  );

  await db.query(
    `select app.consume_credits($1, 'adjustment', (select monthly_left + extra_left from subscriptions where tenant_id = $1), $2, false)`,
    [s.tenantId, `reset-${randomUUID()}`],
  );
  if (opts.credits > 0) {
    await db.query(`select app.grant_credits($1, 'topup', $2, 0, $3)`, [s.tenantId, opts.credits, `init-${randomUUID()}`]);
  }

  // Scenarios & per-call tracking
  const phoneScenario = new Map<string, CallScenario>();
  const sttHandlers = new Map<string, (e: SttEvent) => void>();
  const callPlacedAt = new Map<string, Date>();
  const callBillDelayCount = new Map<string, number>();
  const delayedRecordCalls = new Set<string>();
  const activeWsPhones = new Set<string>();

  const ttsFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ audios: [Buffer.alloc(320, 1).toString('base64')] }), { status: 200 });

  const openStt = ((o: { cost: { callId?: string }; onEvent: (e: SttEvent) => void }) => {
    if (o.cost.callId) sttHandlers.set(o.cost.callId, o.onEvent);
    let bytes = 0;
    return {
      write(buf: Buffer) { bytes += buf.length; },
      setLanguage() {},
      close() {},
      seconds: () => Math.ceil(bytes / 16000),
    };
  }) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt;

  const llm: Llm = {
    async *stream(o) {
      if (o.cost.purpose === 'voice_warm') {
        yield '{}';
        return;
      }
      const sys = String(o.messages.find((m) => m.role === 'system')?.content ?? '');
      const missionMatch = /Handle\s+[^\(]+\(([a-z0-9_]+)\)/i.exec(sys);
      const missionId = missionMatch?.[1] ?? 'invite_visit';
      const scenario = o.cost.callId ? (phoneScenario.get(o.cost.callId) ?? 'win') : 'win';
      const winOutcome = opts.spec.missions.find((m) => m.id === missionId)?.outcomes[0] ?? 'booked';
      const emptyFields = Object.fromEntries(opts.spec.fields.map((f) => [f.key, null])) as Record<string, string | null>;

      if (scenario === 'dnc') {
        yield JSON.stringify({
          language: 'en-IN',
          parts: [{ text: 'Understood, we will not call you again.' }],
          fields: emptyFields,
          intent: 'do_not_call',
          tool: null,
          outcome: 'dnc',
          end_call: true,
        });
        return;
      }
      if (scenario === 'not_interested') {
        yield JSON.stringify({
          language: 'en-IN',
          parts: [{ text: `Understood, thanks regarding ${missionId}.` }],
          fields: emptyFields,
          intent: 'not_interested',
          tool: null,
          outcome: 'not_interested',
          end_call: true,
        });
        return;
      }
      if (scenario === 'callback') {
        const nextDay = new Date(deps.now().getTime() + 2 * 3_600_000);
        const lp = localParts(nextDay, 'Asia/Kolkata');
        const cbVal = `${lp.date}T16:00`;
        yield JSON.stringify({
          language: 'en-IN',
          parts: [{ text: `Sure, we will call you back later for ${missionId}.` }],
          fields: { ...emptyFields, callback_at: cbVal },
          intent: 'request_callback',
          tool: null,
          outcome: 'callback',
          end_call: true,
        });
        return;
      }
      yield JSON.stringify({
        language: 'en-IN',
        parts: [{ text: `Mission ${missionId} confirmed!` }],
        fields: emptyFields,
        intent: 'answer',
        tool: null,
        outcome: winOutcome,
        end_call: true,
      });
    },
    async json(o) {
      if (o.cost.purpose === 'llm_judge') {
        return {
          value: o.schema.parse({
            scores: { goal: 4, accuracy: 4, listening: 4, naturalness: 4, objection: 4, language: 4 },
            goal_met: true,
            failures: [],
            summary: 'Customer completed the call.',
          }),
          usage: { in: 10, cached_in: 0, out: 10, model: 'fake-judge', ms: 1, usd_micros: 0 },
        };
      }
      return {
        value: o.schema.parse({
          intent: 'completed',
          interest_score: 70,
          sentiment: 'positive',
          summary: 'Customer completed the call.',
          next_action: 'none',
          reread: {},
        }),
        usage: { in: 10, cached_in: 0, out: 10, model: 'fake-finalize', ms: 1, usd_micros: 0 },
      };
    },
    async embed(texts) {
      return texts.map(() => new Float32Array(3));
    },
    async generationCost() {
      return null;
    },
  };
  deps.llm = llm;

  const baseTelephony = createPlivo(deps, { baseUrl: plivoBaseUrl, timeoutMs: 2000 });
  deps.telephony = {
    async placeCall(accId, o) {
      // Assert zero concurrent calls for the same customer phone
      assert.equal(activeWsPhones.has(o.to), false, `duplicate active call to ${o.to}`);
      callPlacedAt.set(o.callId, new Date(deps.now()));
      return baseTelephony.placeCall(accId, o);
    },
    hangUp: (accId, uuid) => baseTelephony.hangUp(accId, uuid),
    transfer: (accId, uuid, url) => baseTelephony.transfer(accId, uuid, url),
    async record(accId, uuid) {
      if (delayedRecordCalls.has(uuid)) {
        const n = (callBillDelayCount.get(uuid) ?? 0) + 1;
        callBillDelayCount.set(uuid, n);
        if (n <= 2) return null; // simulate delayed Plivo record on first 2 attempts
      }
      return baseTelephony.record(accId, uuid);
    },
  };

  const workerId = `voice-e2e-${randomUUID().slice(0, 6)}`;
  const silentLog = { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, trace() {}, child() { return silentLog; } } as unknown as typeof appLog;
  const voiceSrv = buildVoiceServer(deps, {
    workerId,
    hangupGraceMs: 5000,
    ttsFetch,
    openStt,
    logger: silentLog,
    speed: { warmStart: false, earlyThinking: false, hedge: false },
  });
  const voiceAddr = await voiceSrv.listen();
  const voiceWsBase = voiceAddr.replace(/^http/, 'ws');

  async function refreshHeartbeats() {
    await voiceSrv.heartbeat();
    await db.query(
      `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, version, seen_at)
       values ('worker-e2e', 'worker', 0, 10, false, '1.0.0', $1)
       on conflict (worker_id) do update set seen_at = excluded.seen_at`,
      [deps.now()],
    );
    await db.query(`update telephony_accounts set refilled_at = $1, tokens = bucket_capacity where id = $2`, [deps.now(), s.accountId]);
  }

  async function drainJobs(optsDrain: { makeBillReady?: boolean } = {}) {
    if (optsDrain.makeBillReady !== false) {
      await db.query(`update job_queue set run_at = now() where status = 'queued' and tenant_id = $1`, [s.tenantId]);
    }
    while (true) {
      const claimed = await db.query<{ id: string; kind: string; payload: unknown; tenant_id: string | null; attempts: number }>(
        `select * from app.claim_jobs('worker-e2e', 50, 120)`,
      );
      if (!claimed.length) break;
      await Promise.all(
        claimed.map(async (job) => {
          const handler = handlers[job.kind as keyof typeof handlers];
          if (!handler) {
            await db.query(`select app.fail_job($1, 'worker-e2e', 'no handler')`, [job.id]);
            return;
          }
          try {
            await handler(job.payload as never, {
              deps,
              tenantId: job.tenant_id,
              attempt: job.attempts,
              signal: new AbortController().signal,
            });
            await db.query(`select app.finish_job($1, 'worker-e2e')`, [job.id]);
          } catch (err) {
            await db.query(`select app.fail_job($1, 'worker-e2e', $2)`, [job.id, String(err)]);
            if (optsDrain.makeBillReady !== false) {
              await db.query(`update job_queue set run_at = now() where id = $1 and status = 'queued'`, [job.id]);
            }
          }
        }),
      );
    }
  }

  const handledPlivoUuids = new Set<string>();
  const deferredCrashWs: Array<() => Promise<void>> = [];
  let callbackCounter = 0;

  async function simulateCall(callUuid: string, dbCall: { id: string; customer_phone: string; provider_request_id: string; mission: string }, scenario: CallScenario) {
    phoneScenario.set(dbCall.id, scenario);
    const repeatCallback = (++callbackCounter) % 3 === 0; // 1/3 repeated or late callbacks

    if (scenario === 'crash_dialing') {
      // Worker dies before answer: assign to dead voice worker and do NOT send answer/hangup
      await db.query(`update public.calls set worker_id = 'voice-dead-worker', created_at = $2 where id = $1`, [dbCall.id, deps.now()]);
      return;
    }

    // Ring callback
    await plivo.sendCallback({
      targetUrl: `${voiceAddr}/plivo/${s.accountId}/ring`,
      publicUrl: `https://voice.example.test/plivo/${s.accountId}/ring`,
      params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'ringing' },
    });

    if (scenario === 'no_answer' || scenario === 'busy') {
      const code = scenario === 'no_answer' ? '3010' : '3020';
      const sendHangup = () =>
        plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/hangup`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/hangup`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, HangupCauseCode: code, Duration: '0' },
        });
      await sendHangup();
      if (repeatCallback) {
        await sendHangup();
        await sendHangup();
        const lateRing = await plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/ring`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/ring`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'ringing' },
        });
        assert.equal(lateRing.status, 200);
      }
      return;
    }

    // Answered call -> /answer -> WebSocket -> CallSession
    const ansUrlPath = `/plivo/${s.accountId}/answer?c=${dbCall.id}`;
    const ansRes = await plivo.sendCallback({
      targetUrl: `${voiceAddr}${ansUrlPath}`,
      publicUrl: `https://voice.example.test${ansUrlPath}`,
      params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'in-progress' },
    });
    if (repeatCallback) {
      // Duplicate /answer callback must be harmless
      await plivo.sendCallback({
        targetUrl: `${voiceAddr}${ansUrlPath}`,
        publicUrl: `https://voice.example.test${ansUrlPath}`,
        params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'in-progress' },
      });
    }
    const match = /<Stream[^>]*>([^<]+)<\/Stream>/.exec(ansRes.text);
    assert.ok(match, `expected <Stream> XML for ${dbCall.id}, got ${ansRes.text}`);
    const wssPath = new URL(match[1]!).pathname;

    activeWsPhones.add(dbCall.customer_phone);
    try {
      const ws = await plivo.connectStream(`${voiceWsBase}${wssPath}`, { callId: callUuid, autoAck: true });
      await ws.waitFor((list) => list.some((m) => m.event === 'checkpoint'));
      // Wait briefly so CallSession finishes processing playedStream into listening state
      for (let i = 0; i < 40 && !sttHandlers.has(dbCall.id); i++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      await new Promise((r) => setTimeout(r, 4));
      const emitStt = sttHandlers.get(dbCall.id);
      assert.ok(emitStt, `expected STT handler for ${dbCall.id}`);

      if (scenario === 'crash_in_progress') {
        // Customer speaks once, then voice worker freezes/dies mid-call (heartbeat stops, call stays in_progress for reaper)
        emitStt({ type: 'final', text: 'Yes, hello I am listening', confidence: 0.99, language: 'en-IN' });
        await new Promise((r) => setTimeout(r, 15));
        await db.query(`update public.calls set worker_id = 'voice-dead-worker', created_at = $2 where id = $1`, [dbCall.id, deps.now()]);
        const fc = plivo.calls.get(callUuid)!;
        fc.bill_duration = 15;
        fc.total_amount = '0.1900';
        deferredCrashWs.push(() => ws.close());
        return;
      }

      if (scenario === 'drop_reconnect') {
        // Customer says one thing, then line drops abruptly (stop + hangup before goodbye)
        emitStt({ type: 'final', text: 'Hello yes tell me', confidence: 0.99, language: 'en-IN' });
        await new Promise((r) => setTimeout(r, 10));
        const fc = plivo.calls.get(callUuid)!;
        fc.bill_duration = 20;
        fc.total_amount = '0.1900';
        ws.sendEvent({ event: 'stop' });
        await new Promise((r) => ws.ws.once('close', r));
        await plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/hangup`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/hangup`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, HangupCauseCode: '4000', Duration: '20' },
        });
        return;
      }

      if (scenario === 'machine') {
        emitStt({ type: 'final', text: 'Please leave a message after the tone', confidence: 0.99, language: 'en-IN' });
        await new Promise((r) => ws.ws.once('close', r));
        const fc = plivo.calls.get(callUuid)!;
        fc.bill_duration = 10;
        fc.total_amount = '0.1900';
        await plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/hangup`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/hangup`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, HangupCauseCode: '4000', Duration: '10' },
        });
        if (repeatCallback) {
          const lateAmd = await plivo.sendCallback({
            targetUrl: `${voiceAddr}/plivo/${s.accountId}/amd`,
            publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
            params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, Machine: 'true' },
          });
          assert.equal(lateAmd.status, 200);
        }
        return;
      }

      const utterance = scenario === 'dnc'
        ? 'Do not call me again'
        : scenario === 'callback'
          ? 'Call me back at 4 pm'
          : scenario === 'not_interested'
            ? 'No thanks not interested'
            : `Yes I want to proceed with ${dbCall.mission}`;
      emitStt({ type: 'final', text: utterance, confidence: 0.99, language: 'en-IN' });
      emitStt({ type: 'end_of_turn', text: utterance });

      await new Promise<void>((resolve) => {
        if (ws.ws.readyState === ws.ws.CLOSED) return resolve();
        ws.ws.once('close', () => resolve());
      });

      // Vary durations across pulse boundaries: 25s (1cr), 35s (2cr), 65s (3cr)
      const dur = scenario === 'win' ? 35 : scenario === 'callback' ? 65 : 25;
      const pulses = Math.ceil(dur / 30);
      const fc = plivo.calls.get(callUuid)!;
      fc.bill_duration = dur;
      fc.total_amount = (pulses * 0.19).toFixed(4);
      if (repeatCallback) delayedRecordCalls.add(callUuid);

      const sendHangup = () =>
        plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/hangup`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/hangup`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, HangupCauseCode: '4000', Duration: String(dur) },
        });
      await sendHangup();
      if (repeatCallback) {
        await sendHangup();
        await sendHangup();
        // Late /ring, /answer, and /amd callbacks arriving after hangup must not reopen or corrupt the ended call
        const lateRing = await plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/ring`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/ring`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'ringing' },
        });
        assert.equal(lateRing.status, 200);
        const lateAnswer = await plivo.sendCallback({
          targetUrl: `${voiceAddr}${ansUrlPath}`,
          publicUrl: `https://voice.example.test${ansUrlPath}`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, From: '+911400000001', To: dbCall.customer_phone, Direction: 'outbound', CallStatus: 'in-progress' },
        });
        assert.equal(lateAnswer.status, 200);
        assert.ok(lateAnswer.text.includes('<Hangup/>'), 'late /answer on ended call must return Hangup XML');
        const lateAmd = await plivo.sendCallback({
          targetUrl: `${voiceAddr}/plivo/${s.accountId}/amd`,
          publicUrl: `https://voice.example.test/plivo/${s.accountId}/amd`,
          params: { CallUUID: callUuid, RequestUUID: dbCall.provider_request_id, Machine: 'false' },
        });
        assert.equal(lateAmd.status, 200);
      }
    } finally {
      activeWsPhones.delete(dbCall.customer_phone);
    }
  }

  async function processPlacedBatch(pickScenario: (call: { id: string; customer_phone: string; mission: string; attemptIndex: number }) => CallScenario) {
    const newCalls: Array<{ callUuid: string; dbCall: { id: string; customer_phone: string; provider_request_id: string; mission: string } }> = [];
    const reqUuids: string[] = [];
    const uuidByReq = new Map<string, string>();
    for (const [callUuid, fc] of plivo.calls) {
      if (handledPlivoUuids.has(callUuid)) continue;
      handledPlivoUuids.add(callUuid);
      reqUuids.push(fc.request_uuid);
      uuidByReq.set(fc.request_uuid, callUuid);
    }
    if (!reqUuids.length) return 0;

    const rows = await db.query<{ id: string; customer_phone: string; provider_request_id: string; mission: string }>(
      `select id, customer_phone, provider_request_id, mission from calls where tenant_id = $1 and provider_request_id = any($2::text[])`,
      [s.tenantId, reqUuids],
    );
    // Align created_at with simulated clock so daily caps and quality checks stay consistent across fast-clock jumps
    await db.query(`update calls set created_at = $2 where id = any($1::uuid[])`, [rows.map((r) => r.id), deps.now()]);
    for (const r of rows) {
      newCalls.push({ callUuid: uuidByReq.get(r.provider_request_id)!, dbCall: r });
    }

    await Promise.all(
      newCalls.map(async ({ callUuid, dbCall }) => {
        const [attemptRow] = await db.query<{ c: number }>(
          `select count(*)::int as c from calls where tenant_id = $1 and customer_phone = $2`,
          [s.tenantId, dbCall.customer_phone],
        );
        const scenario = pickScenario({ id: dbCall.id, customer_phone: dbCall.customer_phone, mission: dbCall.mission, attemptIndex: attemptRow!.c });
        await simulateCall(callUuid, dbCall, scenario);
      }),
    );
    return newCalls.length;
  }

  return {
    ...s,
    deps,
    voiceSrv,
    voiceAddr,
    callPlacedAt,
    refreshHeartbeats,
    drainJobs,
    processPlacedBatch,
    close: async () => {
      for (const closeWs of deferredCrashWs.splice(0)) await closeWs().catch(() => {});
      await voiceSrv.close();
    },
    closeCrashSockets: async () => {
      for (const closeWs of deferredCrashWs.splice(0)) await closeWs().catch(() => {});
    },
  };
}

test('Run 1: 1,000 mixed leads end to end (DND, duplicates, opted out, old consent, household, hours, caps, retries, crash recovery, instant lead, ledger & cost reconciliation)', { timeout: 120_000 }, async () => {
  const start = new Date('2026-12-15T06:00:00Z'); // Tue 11:30 IST
  const spec = buildMultiMissionSpec([
    { id: 'invite_visit', label: 'Campus Visit', purpose: 'promotional', openingText: 'Hello from Pace Creators.', winOutcome: 'booked' },
  ]);
  const h = await setupHarness({ credits: 50_000, maxConcurrentTenant: 22, inboundReserved: 2, maxDailyCalls: 5000, spec, startTime: start });

  try {
    await h.refreshHeartbeats();

    // 1. Prepare 1,000 mixed rows:
    // - 750 unique callable leads (explicit consent)
    // - 50 DND-registered leads (blocked, existing_customer)
    // - 50 opted-out leads (in dnc_registry)
    // - 50 old-consent leads (digital_inquiry 60 days old, dnd unknown -> inquiry_expired)
    // - 50 duplicate rows (repeat first 50 callable numbers)
    // - 50 household rows (25 pairs sharing phones with different member names -> merged + max 3/day)
    const explicitRows: LeadInput[] = [];
    for (let i = 0; i < 750; i++) {
      explicitRows.push({ phone: `+919100${String(i).padStart(6, '0')}`, name: `Lead ${i}`, attributes: { tag: 'callable' } });
    }
    for (let i = 0; i < 50; i++) {
      explicitRows.push({ phone: `+919100${String(i).padStart(6, '0')}`, name: `Dup ${i}`, attributes: { dup: '1' } });
    }
    for (let i = 0; i < 25; i++) {
      const famPhone = `+919150${String(i).padStart(6, '0')}`;
      explicitRows.push({ phone: famPhone, name: `Parent ${i}`, attributes: { member: 'parent' } });
      explicitRows.push({ phone: famPhone, name: `Spouse ${i}`, attributes: { member: 'spouse' } });
    }
    const optedOutRows: LeadInput[] = Array.from({ length: 50 }, (_, i) => ({
      phone: `+919200${String(i).padStart(6, '0')}`,
      name: `OptOut ${i}`,
      attributes: { tag: 'optout' },
    }));
    const dndRows: LeadInput[] = Array.from({ length: 50 }, (_, i) => ({
      phone: `+919300${String(i).padStart(6, '0')}`,
      name: `Dnd ${i}`,
      attributes: { tag: 'dnd' },
    }));
    const oldConsentRows: LeadInput[] = Array.from({ length: 50 }, (_, i) => ({
      phone: `+919400${String(i).padStart(6, '0')}`,
      name: `Old ${i}`,
      attributes: { tag: 'old' },
    }));
    assert.equal(explicitRows.length + optedOutRows.length + dndRows.length + oldConsentRows.length, 1000);

    const rExplicit = await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'explicit', at: start, proof: 'form-2026' },
      rows: explicitRows,
    });
    assert.equal(rExplicit.created, 775); // 750 + 25 unique household
    assert.equal(rExplicit.merged, 75);   // 50 duplicates + 25 household merges

    await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'explicit', at: start, proof: 'form-2026' },
      rows: optedOutRows,
    });
    await db.query(
      `insert into dnc_registry (tenant_id, phone_e164, reason)
       select $1, p, 'caller_request' from unnest($2::text[]) as p`,
      [h.tenantId, optedOutRows.map((r) => r.phone)],
    );

    await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'existing_customer', at: start, proof: 'old-cust' },
      rows: dndRows,
    });
    await db.query(
      `update leads set dnd_status = 'blocked' where tenant_id = $1 and phone_e164 = any($2::text[])`,
      [h.tenantId, dndRows.map((r) => r.phone)],
    );

    await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'digital_inquiry', at: new Date(start.getTime() - 60 * 86_400_000), proof: 'old-form' },
      rows: oldConsentRows,
    });

    const bulk = await createCampaign(
      db,
      h.tenantId,
      {
        name: 'Thousand Bulk',
        kind: 'bulk',
        mission: 'invite_visit',
        brief: '',
        agent_id: h.agentId,
        phone_number_id: h.numberId,
        priority: 5,
        max_concurrent: 18, // < tenant outbound cap (22 - 2 = 20)
        timezone: 'Asia/Kolkata',
        window_start: '09:00',
        window_end: '21:00',
        days_of_week: [1, 2, 3, 4, 5, 6, 7],
        blackout_dates: [],
        retry_policy: { max_attempts: 4, no_answer_min: [60, 240, 1440], busy_min: [15, 60, 240], failed_min: [10, 60] },
        starts_at: null,
        ends_at: null,
        pilot_size: null,
        max_new_per_day: null,
        missed_call_template_id: null,
        audience: { stages: ['new'] },
      },
      h.adminId,
      h.deps.now(),
    );
    await actCampaign(db, h.tenantId, bulk.id, 'launch', h.adminId, h.deps.now());

    // Create an instant campaign + lead source for the mid-run instant-lead test
    const instantCamp = await createCampaign(
      db,
      h.tenantId,
      {
        name: 'Instant Inquiry',
        kind: 'instant',
        mission: 'invite_visit',
        brief: '',
        agent_id: h.agentId,
        phone_number_id: h.numberId,
        priority: 9,
        max_concurrent: 5,
        timezone: 'Asia/Kolkata',
        window_start: '09:00',
        window_end: '21:00',
        days_of_week: [1, 2, 3, 4, 5, 6, 7],
        blackout_dates: [],
        retry_policy: { max_attempts: 3, no_answer_min: [60, 240], busy_min: [15, 60], failed_min: [10, 60] },
        starts_at: null,
        ends_at: null,
        pilot_size: null,
        max_new_per_day: null,
        missed_call_template_id: null,
        audience: {},
      },
      h.adminId,
      h.deps.now(),
    );
    await db.query(`update campaigns set status = 'running' where id = $1`, [instantCamp.id]);

    const blockedPhones = new Set([
      ...optedOutRows.map((r) => r.phone),
      ...dndRows.map((r) => r.phone),
      ...oldConsentRows.map((r) => r.phone),
    ]);
    const instantPhone = '+919899999999';
    let instantIngestedAt: Date | null = null;
    let instantDialedAt: Date | null = null;
    let testedOutsideHours = false;
    let testedWorkerCrash = false;
    let sawDailyAttemptCap = false;
    let peakPerTick = 0;

    const pickScenario = (c: { id: string; customer_phone: string; attemptIndex: number }): CallScenario => {
      if (c.customer_phone === instantPhone) return 'win';
      const tail = Number(c.customer_phone.slice(-3));
      // Exercise max_attempts (exhausted) and daily_attempt_cap (3/day) on a few leads
      if (tail % 200 === 6) return 'busy';
      // On 1st attempt: mix outcomes, keeping dnc < 2% so quality guard (~5%) doesn't pause the 1,000-lead run
      if (c.attemptIndex === 1) {
        if (tail % 100 === 99) return 'dnc';
        if (tail % 20 === 1) return 'no_answer';
        if (tail % 20 === 2) return 'busy';
        if (tail % 20 === 3) return 'machine';
        if (tail % 25 === 4) return 'callback';
        if (tail % 50 === 5) return 'drop_reconnect';
        if (tail % 7 === 0) return 'not_interested';
        return 'win';
      }
      return 'win';
    };

    const plivoBaseline = plivo.calls.size;

    for (let step = 0; step < 300; step++) {
      await h.refreshHeartbeats();

      // Halfway through: inject instant lead while bulk still has pending leads
      if (step === 10 && !instantIngestedAt) {
        const [pendingRow] = await db.query<{ pending: number }>(
          `select count(*)::int as pending from campaign_leads where campaign_id = $1 and state = 'pending'`,
          [bulk.id],
        );
        assert.ok(pendingRow!.pending > 100, 'bulk campaign must still be mid-run when instant lead arrives');
        instantIngestedAt = new Date(h.deps.now());
        const parsed = await parseLead('generic', { phone: instantPhone, name: 'Instant VIP' }, {}, { fetchMeta: async () => ({}) });
        assert.ok(parsed.phone);
        await upsertLeads(db, {
          tenantId: h.tenantId,
          batchId: null,
          consent: { basis: 'digital_inquiry', at: instantIngestedAt, proof: 'instant-webhook' },
          rows: [{ phone: parsed.phone!, name: 'Instant VIP', attributes: {} }],
        });
        const [instLead] = await db.query<{ id: string }>(`select id from leads where tenant_id = $1 and phone_e164 = $2`, [h.tenantId, instantPhone]);
        await db.query(
          `select app.add_campaign_lead($1, $2, $3, $4, 1, '{}'::jsonb, true)`,
          [h.tenantId, instantCamp.id, instLead!.id, instantIngestedAt],
        );
      }

      // Test outside legal hours (21:05 IST and clamped 09:30 IST -> 0 calls placed, then advance to 10:00 IST)
      if (step === 15 && !testedOutsideHours) {
        testedOutsideHours = true;
        h.deps.fake.clock.set(new Date('2026-12-15T15:35:00Z')); // 21:05 IST
        await h.refreshHeartbeats();
        const nightRes = await dispatchOnce(h.deps);
        assert.deepEqual(nightRes, { claimed: 0, placed: 0, failed: 0 }, 'zero calls may be placed after 21:00 IST');
        h.deps.fake.clock.set(new Date('2026-12-16T04:00:00Z')); // Wed 09:30 IST (clamped to 10:00 promotional window)
        await h.refreshHeartbeats();
        const earlyRes = await dispatchOnce(h.deps);
        assert.deepEqual(earlyRes, { claimed: 0, placed: 0, failed: 0 }, 'zero promotional calls may be placed before 10:00 IST');
        h.deps.fake.clock.set(new Date('2026-12-16T04:30:00Z')); // Wed 10:00 IST
        await h.refreshHeartbeats();
      }

      // Test worker killed halfway: leave 2 calls stuck on dead voice worker + expired job lease, then reap + recover
      if (step === 22 && !testedWorkerCrash) {
        testedWorkerCrash = true;
        const crashDispatch = await dispatchOnce(h.deps);
        assert.ok(crashDispatch.claimed >= 2);
        let idx = 0;
        await h.processPlacedBatch((c) => {
          idx++;
          if (idx === 1) return 'crash_in_progress';
          if (idx === 2) return 'crash_dialing';
          return pickScenario(c);
        });
        // Also simulate a job worker dying mid-lease on a queued job
        await db.query(
          `update job_queue set status = 'running', worker_id = 'dead-job-worker', lease_until = now() - interval '60 seconds'
           where id = (select id from job_queue where tenant_id = $1 and status = 'queued' limit 1)`,
          [h.tenantId],
        );
        // Advance clock by 4 minutes so stale worker heartbeat (>30s) & dialing (>3m) reap
        h.deps.fake.clock.advance(4 * 60_000);
        await h.refreshHeartbeats();
        const reapRes = await reapCalls(h.deps);
        assert.ok(reapRes.reaped >= 2, `expected >= 2 reaped calls from killed worker, got ${reapRes.reaped}`);
        await h.closeCrashSockets();
        await h.drainJobs();
        continue;
      }

      const d = await dispatchOnce(h.deps);
      if (d.claimed > peakPerTick) peakPerTick = d.claimed;
      assert.ok(d.claimed <= 20, `never claim more than tenant outbound cap 20, got ${d.claimed}`);
      const [capCheck] = await db.query<{ bulk_active: number; tenant_outbound: number; daily_capped: number }>(
        `select
           (select count(*)::int from calls where campaign_id = $1 and status in ('dialing', 'ringing', 'in_progress', 'transferring')) as bulk_active,
           (select count(*)::int from calls where tenant_id = $2 and direction = 'outbound' and status in ('dialing', 'ringing', 'in_progress', 'transferring')) as tenant_outbound,
           (select count(*)::int from campaign_leads where campaign_id = $1 and block_reason = 'daily_attempt_cap') as daily_capped`,
        [bulk.id, h.tenantId],
      );
      assert.ok(capCheck!.bulk_active <= 18, `bulk active ${capCheck!.bulk_active} exceeded campaign cap 18`);
      assert.ok(capCheck!.tenant_outbound <= 20, `tenant outbound active ${capCheck!.tenant_outbound} exceeded cap 20`);
      if (capCheck!.daily_capped > 0) sawDailyAttemptCap = true;

      if (d.placed > 0) {
        await h.processPlacedBatch(pickScenario);
        if (instantIngestedAt && !instantDialedAt) {
          const [instCall] = await db.query<{ id: string }>(`select id from calls where tenant_id = $1 and customer_phone = $2`, [h.tenantId, instantPhone]);
          if (instCall) instantDialedAt = h.callPlacedAt.get(instCall.id) ?? null;
        }
        h.deps.fake.clock.advance(35_000);
        await h.drainJobs();
        continue;
      }

      // Advance fast clock to the next retry/callback due time if any waiting leads remain
      const [nextDue] = await db.query<{ next_at: Date | null }>(
        `select min(next_attempt_at) as next_at from campaign_leads
         where campaign_id in ($1, $2) and state in ('pending', 'retry_wait', 'callback_wait')`,
        [bulk.id, instantCamp.id],
      );
      if (!nextDue?.next_at) break;
      const targetMs = Math.max(h.deps.now().getTime() + 5_000, nextDue.next_at.getTime() + 1_000);
      const target = new Date(targetMs);
      const lp = localParts(target, 'Asia/Kolkata');
      if (lp.time >= '21:00' || lp.time < '10:00') {
        const nextDay = lp.time >= '21:00'
          ? new Date(Date.parse(`${lp.date}T04:30:00Z`) + 86_400_000) // next day 10:00 IST
          : new Date(Date.parse(`${lp.date}T04:30:00Z`));             // same day 10:00 IST
        h.deps.fake.clock.set(nextDay);
      } else {
        h.deps.fake.clock.set(target);
      }
      await h.drainJobs();
    }

    await h.refreshHeartbeats();
    await dispatchOnce(h.deps); // marks bulk completed
    await h.drainJobs();

    // Assertions:
    // 1. Instant lead dialed within 30 s while bulk was running
    assert.ok(instantIngestedAt && instantDialedAt, 'instant lead must be dialed');
    assert.ok(instantDialedAt.getTime() - instantIngestedAt.getTime() <= 30_000, 'instant lead must ring within 30s');

    // 2. Every callable lead reached a final state and bulk campaign completed
    const [campAfter] = await db.query<{ status: string }>(`select status from campaigns where id = $1`, [bulk.id]);
    assert.equal(campAfter!.status, 'completed');
    const [stateCounts] = await db.query<{ unfinished: number; done: number; exhausted: number; blocked: number }>(
      `select
         count(*) filter (where state not in ('done', 'exhausted', 'blocked'))::int as unfinished,
         count(*) filter (where state = 'done')::int as done,
         count(*) filter (where state = 'exhausted')::int as exhausted,
         count(*) filter (where state = 'blocked')::int as blocked
       from campaign_leads where campaign_id in ($1, $2)`,
      [bulk.id, instantCamp.id],
    );
    assert.equal(stateCounts!.unfinished, 0);
    assert.equal(stateCounts!.blocked, 150, 'all 150 DND / DNC / expired leads must be blocked');
    assert.ok(stateCounts!.exhausted >= 4, `expected exhausted leads from max_attempts=4, got ${stateCounts!.exhausted}`);
    assert.equal(stateCounts!.done + stateCounts!.exhausted + stateCounts!.blocked, 926);
    assert.ok(sawDailyAttemptCap, 'daily_attempt_cap (3 attempts/day) must hold 4th same-day retry');

    // 3. Zero calls to blocked people, zero calls outside legal promotional hours (10:00-21:00), and daily cap <= 3/day
    const blockedCalls = await db.query<{ c: number }>(
      `select count(*)::int as c from calls where tenant_id = $1 and customer_phone = any($2::text[])`,
      [h.tenantId, [...blockedPhones]],
    );
    assert.equal(blockedCalls[0]!.c, 0, 'zero calls to DND / opted-out / expired-consent leads');
    for (const [cid, at] of h.callPlacedAt) {
      const lp = localParts(at, 'Asia/Kolkata');
      assert.ok(lp.time >= '10:00' && lp.time < '21:00', `call ${cid} placed outside promotional hours at ${lp.time}`);
    }
    const [overDailyPhone] = await db.query<{ c: number }>(
      `select count(*)::int as c from (
         select customer_phone, (created_at at time zone 'Asia/Kolkata')::date as day
         from calls
         where tenant_id = $1 and direction = 'outbound' and status <> 'failed'
         group by 1, 2
         having count(*) > 3
       ) t`,
      [h.tenantId],
    );
    assert.equal(overDailyPhone!.c, 0, 'no phone number may exceed 3 attempts in a single local day');
    const [missingDnc] = await db.query<{ c: number }>(
      `select count(*)::int as c from calls c
       where c.tenant_id = $1 and c.outcome = 'dnc'
         and not exists (select 1 from dnc_registry d where d.tenant_id = c.tenant_id and d.phone_e164 = c.customer_phone)`,
      [h.tenantId],
    );
    assert.equal(missingDnc!.c, 0, 'every dnc call must add the phone to dnc_registry');
    assert.ok(peakPerTick <= 20, `peak concurrent ${peakPerTick} exceeded tenant outbound cap 20`);

    // 4. Ledger reconciliation: credits left === sum(ledger), reserved === 0
    const [sub] = await db.query<{ monthly_left: number; extra_left: number; reserved: number; pulse_seconds: number; credits_per_pulse: number }>(
      `select monthly_left, extra_left, reserved, pulse_seconds, credits_per_pulse from subscriptions where tenant_id = $1`,
      [h.tenantId],
    );
    assert.equal(sub!.reserved, 0, 'nothing may stay held');
    const [ledgerSum] = await db.query<{ s: number }>(`select coalesce(sum(credits), 0)::int as s from credit_ledger where tenant_id = $1`, [h.tenantId]);
    assert.equal(sub!.monthly_left + sub!.extra_left, ledgerSum!.s, 'credits left must equal sum of ledger');

    // 5. Credits used === pulses of FakePlivo records, and sum(total_amount) === provider_cost_events
    const runPlivoCalls = [...plivo.calls.values()].slice(plivoBaseline);
    const expectedPulses = runPlivoCalls.reduce(
      (acc, fc) => acc + Math.ceil(fc.bill_duration / sub!.pulse_seconds) * sub!.credits_per_pulse,
      0,
    );
    const [usedCredits] = await db.query<{ u: number }>(
      `select coalesce(-sum(credits), 0)::int as u from credit_ledger where tenant_id = $1 and kind = 'call'`,
      [h.tenantId],
    );
    assert.equal(usedCredits!.u, expectedPulses, 'credits used must equal FakePlivo pulses');

    const expectedPaise = Math.round(runPlivoCalls.reduce((acc, fc) => acc + Number(fc.total_amount) * 100, 0) * 100) / 100;
    const [costSum] = await db.query<{ p: number }>(
      `select coalesce(sum(cost_paise), 0)::float8 as p from provider_cost_events where tenant_id = $1 and provider = 'plivo' and service = 'telephony'`,
      [h.tenantId],
    );
    assert.ok(Math.abs(costSum!.p - expectedPaise) < 0.01, `Plivo cost ${costSum!.p} must match FakePlivo total_amount paise ${expectedPaise}`);
  } finally {
    await h.close();
  }
});

test('Run 2: one agent, three missions, three campaigns, 300 leads each at the same time — zero mission mix-ups', { timeout: 120_000 }, async () => {
  const start = new Date('2026-12-15T06:00:00Z');
  const missions = [
    { id: 'mission_alpha', label: 'Alpha Mission', purpose: 'promotional' as const, openingText: 'Alpha opening line.', winOutcome: 'alpha_won' },
    { id: 'mission_beta', label: 'Beta Mission', purpose: 'promotional' as const, openingText: 'Beta opening line.', winOutcome: 'beta_won' },
    { id: 'mission_gamma', label: 'Gamma Mission', purpose: 'promotional' as const, openingText: 'Gamma opening line.', winOutcome: 'gamma_won' },
  ];
  const spec = buildMultiMissionSpec(missions);
  const h = await setupHarness({ credits: 50_000, maxConcurrentTenant: 32, inboundReserved: 2, maxDailyCalls: 5000, spec, startTime: start });

  try {
    await h.refreshHeartbeats();
    const campIds: Record<string, string> = {};

    const sharedHouseholdPhone = '+919599999999';
    await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'explicit', at: start, proof: 'shared-household' },
      rows: [{ phone: sharedHouseholdPhone, name: 'Shared Household', attributes: {} }],
    });
    const [sharedLead] = await db.query<{ id: string }>(
      `select id from leads where tenant_id = $1 and phone_e164 = $2`,
      [h.tenantId, sharedHouseholdPhone],
    );

    for (let m = 0; m < missions.length; m++) {
      const mis = missions[m]!;
      const rows: LeadInput[] = Array.from({ length: 299 }, (_, i) => ({
        phone: `+9195${m}${String(i).padStart(7, '0')}`,
        name: `M${m} Lead ${i}`,
        attributes: {},
      }));
      await upsertLeads(db, {
        tenantId: h.tenantId,
        batchId: null,
        consent: { basis: 'explicit', at: start, proof: `m-${m}` },
        rows,
      });
      const leads = await db.query<{ id: string }>(
        `select id from leads where tenant_id = $1 and phone_e164 like $2`,
        [h.tenantId, `+9195${m}%`],
      );
      const audienceLeadIds = [sharedLead!.id, ...leads.map((l) => l.id)];
      const created = await createCampaign(
        db,
        h.tenantId,
        {
          name: `Camp ${mis.id}`,
          kind: 'bulk',
          mission: mis.id,
          brief: '',
          agent_id: h.agentId,
          phone_number_id: h.numberId,
          priority: 5,
          max_concurrent: 10,
          timezone: 'Asia/Kolkata',
          window_start: '09:00',
          window_end: '21:00',
          days_of_week: [1, 2, 3, 4, 5, 6, 7],
          blackout_dates: [],
          retry_policy: { max_attempts: 3, no_answer_min: [60, 240], busy_min: [15, 60], failed_min: [10, 60] },
          starts_at: null,
          ends_at: null,
          pilot_size: null,
          max_new_per_day: null,
          missed_call_template_id: null,
          audience: { lead_ids: audienceLeadIds },
        },
        h.adminId,
        h.deps.now(),
      );
      await actCampaign(db, h.tenantId, created.id, 'launch', h.adminId, h.deps.now());
      campIds[mis.id] = created.id;
    }

    // Advance 1 s past the 1ms-per-row launch offsets so all 300 leads per campaign are immediately due
    h.deps.fake.clock.advance(1_000);
    await h.refreshHeartbeats();

    // First tick must serve all 3 campaigns fairly side by side
    const first = await dispatchOnce(h.deps);
    assert.equal(first.claimed, 20);
    await h.processPlacedBatch(() => 'win');
    const firstMissions = await db.query<{ mission: string; c: number }>(
      `select mission, count(*)::int as c from calls where tenant_id = $1 group by 1`,
      [h.tenantId],
    );
    assert.equal(firstMissions.length, 3, 'all 3 missions must start from the very first batch');

    for (let step = 0; step < 120; step++) {
      await h.refreshHeartbeats();
      const d = await dispatchOnce(h.deps);
      if (d.placed === 0) break;
      await h.processPlacedBatch(() => 'win');
      h.deps.fake.clock.advance(35_000);
      await h.drainJobs();
    }
    await h.drainJobs();

    // Every call's transcript and outcome belong strictly to its own campaign's mission
    for (const mis of missions) {
      const cid = campIds[mis.id]!;
      const wrongCalls = await db.query<{ c: number }>(
        `select count(*)::int as c from calls where campaign_id = $1 and (mission <> $2 or outcome <> $3)`,
        [cid, mis.id, mis.winOutcome],
      );
      assert.equal(wrongCalls[0]!.c, 0, `campaign ${mis.id} must only have ${mis.id}/${mis.winOutcome}`);

      const wrongTurns = await db.query<{ c: number }>(
        `select count(*)::int as c
         from call_turns ct
         join calls ca on ca.id = ct.call_id
         where ca.campaign_id = $1 and ct.role = 'agent'
           and ct.text not like $2 and ct.text not like $3`,
        [cid, `%${mis.openingText.slice(0, 10)}%`, `%${mis.id}%`],
      );
      assert.equal(wrongTurns[0]!.c, 0, `agent turns in ${mis.id} must belong to ${mis.id}`);

      const [doneCnt] = await db.query<{ c: number }>(
        `select count(*)::int as c from campaign_leads where campaign_id = $1 and state = 'done' and outcome = $2`,
        [cid, mis.winOutcome],
      );
      assert.equal(doneCnt!.c, 300);
    }
  } finally {
    await h.close();
  }
});

test('Run 3: credits for 100 calls -> stops, request approved -> continues where it stopped', { timeout: 120_000 }, async () => {
  const start = new Date('2026-12-15T06:00:00Z');
  const spec = buildMultiMissionSpec([
    { id: 'invite_visit', label: 'Campus Visit', purpose: 'promotional', openingText: 'Hello from Run 3.', winOutcome: 'booked' },
  ]);
  // 100 credits, max_call_seconds = 60 -> at 25s/call (1 credit/call), 100 calls exhaust all 100 credits
  const h = await setupHarness({ credits: 100, maxConcurrentTenant: 12, inboundReserved: 2, maxCallSeconds: 60, spec, startTime: start });

  try {
    await h.refreshHeartbeats();
    const rows: LeadInput[] = Array.from({ length: 150 }, (_, i) => ({
      phone: `+919600${String(i).padStart(6, '0')}`,
      name: `Credit Lead ${i}`,
      attributes: {},
    }));
    await upsertLeads(db, {
      tenantId: h.tenantId,
      batchId: null,
      consent: { basis: 'explicit', at: start, proof: 'credit-run' },
      rows,
    });
    const camp = await createCampaign(
      db,
      h.tenantId,
      {
        name: 'Credit Pause Resume',
        kind: 'bulk',
        mission: 'invite_visit',
        brief: '',
        agent_id: h.agentId,
        phone_number_id: h.numberId,
        priority: 5,
        max_concurrent: 10,
        timezone: 'Asia/Kolkata',
        window_start: '09:00',
        window_end: '21:00',
        days_of_week: [1, 2, 3, 4, 5, 6, 7],
        blackout_dates: [],
        retry_policy: { max_attempts: 3, no_answer_min: [60, 240], busy_min: [15, 60], failed_min: [10, 60] },
        starts_at: null,
        ends_at: null,
        pilot_size: null,
        max_new_per_day: null,
        missed_call_template_id: null,
        audience: { stages: ['new'] },
      },
      h.adminId,
      h.deps.now(),
    );
    await actCampaign(db, h.tenantId, camp.id, 'launch', h.adminId, h.deps.now());

    // Run until credits run out and campaign pauses with pause_reason = 'credits'
    for (let step = 0; step < 50; step++) {
      await h.refreshHeartbeats();
      const d = await dispatchOnce(h.deps);
      if (d.placed > 0) {
        await h.processPlacedBatch(() => 'not_interested'); // 25s = 1 credit each
        h.deps.fake.clock.advance(35_000);
        await h.drainJobs();
      }
      const [cState] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [camp.id]);
      if (cState!.status === 'paused') break;
    }

    const [pausedCamp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [camp.id]);
    assert.equal(pausedCamp!.status, 'paused');
    assert.equal(pausedCamp!.pause_reason, 'credits');

    const [midStats] = await db.query<{ done: number; pending: number }>(
      `select count(*) filter (where state = 'done')::int as done,
              count(*) filter (where state = 'pending')::int as pending
       from campaign_leads where campaign_id = $1`,
      [camp.id],
    );
    assert.equal(midStats!.done, 100);
    assert.equal(midStats!.pending, 50);

    // Client asks for credits, owner approves -> campaign automatically resumes from lead 101
    const req = await askCredits(h.deps, {
      tenantId: h.tenantId,
      userId: h.adminId,
      body: { credits: 200, note: 'Please add credits', resume_campaigns: true },
    });
    const res = await decideRequest(
      h.deps,
      req.id,
      { action: 'approve', credits: 200, amount_paise: 50_000, gst_paise: 9_000, invoice_no: 'INV-E2E-1', payment_ref: 'UTR-1', paid: true, reply: 'Approved' },
      h.adminId,
    );
    assert.equal(res.added, true);
    assert.equal(res.resumed_campaigns, 1);

    const [resumedCamp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [camp.id]);
    assert.equal(resumedCamp!.status, 'running');
    assert.equal(resumedCamp!.pause_reason, null);

    // Finish remaining 50 leads
    for (let step = 0; step < 30; step++) {
      await h.refreshHeartbeats();
      const d = await dispatchOnce(h.deps);
      if (d.placed === 0) break;
      await h.processPlacedBatch(() => 'not_interested');
      h.deps.fake.clock.advance(35_000);
      await h.drainJobs();
    }
    await dispatchOnce(h.deps);

    const [finalCamp] = await db.query<{ status: string }>(`select status from campaigns where id = $1`, [camp.id]);
    assert.equal(finalCamp!.status, 'completed');
    const [totalCalls] = await db.query<{ c: number }>(`select count(*)::int as c from calls where campaign_id = $1`, [camp.id]);
    assert.equal(totalCalls!.c, 150, 'must not re-call the first 100 leads');
    const [doneAfter] = await db.query<{ c: number }>(`select count(*)::int as c from campaign_leads where campaign_id = $1 and state = 'done'`, [camp.id]);
    assert.equal(doneAfter!.c, 150);
  } finally {
    await h.close();
  }
});
