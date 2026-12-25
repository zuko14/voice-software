import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import type { z } from 'zod';
import { AgentSpec } from '../contracts/agent-spec.ts';
import type { TurnRow } from '../contracts/api.ts';
import { Lang } from '../contracts/common.ts';
import { PLIVO_HANGUP, PlivoAmd, PlivoCallback, PlivoHangup, PlivoIn, type PlivoOut } from '../contracts/plivo.ts';
import { applyPlivoHangupAction, handleCallEnded } from '../dialer/retry.ts';
import { loadBrain, makeBrain, type Brain } from '../knowledge/brain.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';
import type { Env } from '../lib/env.ts';
import { TRUSTED_PROXIES } from '../lib/http.ts';
import { log, maskPhone } from '../lib/log.ts';
import { Breaker } from '../llm/breaker.ts';
import { createTask } from '../omni/tasks.ts';
import { plivoLogin } from '../telephony/accounts.ts';
import { plivoSignature, verifyPlivo } from '../telephony/plivo-signature.ts';
import { HANGUP_XML, streamXml } from '../telephony/plivo-xml.ts';
import { signStream, verifyStream } from '../telephony/stream-token.ts';
import { chunkPcm, pcmMs } from './audio.ts';
import { resolveInbound } from './inbound.ts';
import { replayKept, saveOrKeep } from './keep.ts';
import { LiveFeed } from './live.ts';
import { Monitor } from './monitor.ts';
import { Recorder } from './recorder.ts';
import { CallRegistry } from './registry.ts';
import { releaseCallHolds } from '../omni/calendar.ts';
import { CallSession, type CallInfo, type CallResult, type CallSink, type ToolRunner } from './session.ts';
import { runTool } from './tools/index.ts';
import { registerTransferRoutes } from './transfer-routes.ts';
import { openRoutedStt } from './stt/router.ts';
import { LineCache, Speaker } from './tts/speaker.ts';
import { SPEED, type SpeedFlags, warmCall } from './warm.ts';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);
const DEFAULT_HANGUP_GRACE_MS = 3000;
const DEFAULT_DRAIN_TIMEOUT_MS = 270_000;
const WS_MAX_PAYLOAD = 2 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESUME_WAIT_MS = 700; // a live owner notes the end of its call within this time; a dead one cannot
const MAX_RESUMES = 3;

type CallRow = {
  id: string;
  tenant_id: string;
  direction: 'inbound' | 'outbound';
  lead_id: string | null;
  campaign_id: string | null;
  campaign_lead_id: string | null;
  agent_id: string;
  agent_version_id: string;
  phone_number_id: string;
  telephony_account_id: string;
  mission: string;
  customer_phone: string;
  provider_call_uuid: string | null;
  status: string;
  max_seconds: number | null;
  answered_at: string | Date | null;
  fields?: Record<string, unknown> | null;
  language?: string | null;
  metrics?: Record<string, unknown> | null;
  elsewhere?: boolean;
};

const MAX_WEB_CALLS_PER_TENANT = 2;
const MAX_WEB_CALL_SECONDS = 300;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const BUSY_CLOSE_CAP_MS = 8500;
const FALLBACK_BUSY_TEXT = 'All our lines are busy. We will call you back soon.';

export type VoiceServerOpts = {
  registry?: CallRegistry;
  workerId?: string;
  hangupGraceMs?: number;
  ttsFetch?: typeof fetch;
  openStt?: typeof openRoutedStt;
  tools?: ToolRunner;
  logger?: typeof log;
  onInbound?: (o: { accountId: string; callback: PlivoCallback }) => Promise<string>;
  speed?: Partial<SpeedFlags>;
  recordingDir?: string;
  resumeWaitMs?: number;
};

function parseForm(raw: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    const cur = out[k];
    out[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
  }
  return out;
}

function headerStr(h: string | string[] | undefined): string | undefined {
  if (h === undefined) return undefined;
  return Array.isArray(h) ? h[0] : h;
}

/** The agent behind the busy line when there is no agent: an unknown number, or a database that does not answer. */
const BUSY_SPEC = AgentSpec.parse({
  spec_version: 1,
  persona: { name: 'Assistant', role: 'Assistant', style: 'Polite' },
  business: { name: 'Support', summary: 'Support' },
  languages: ['en-IN'],
  voices: { 'en-IN': { stt: { provider: 'sarvam', model: 'saaras:v4' }, tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 } } },
  fields: [],
  missions: [{ id: 'busy', label: 'Busy', direction: 'inbound', purpose: 'service', objective: 'Busy', flow: [{ id: 'b1', goal: 'Busy' }], outcomes: ['callback'], default_inbound: true }],
  lines: {},
  outcomes: [{ key: 'callback', label: 'Callback', win: false }],
  transfer: { enabled: false, to: null, when: [] },
  policies: {},
});

/** V-22: which of the four possible texts does Plivo sign in the handshake? Logged until a real one has been seen; the stream token decides. */
function logWsSignatureHint(reqUrl: string, headers: Record<string, string | string[] | undefined>, env: Env, token: string): void {
  const sig = headerStr(headers['x-plivo-signature-v3']);
  const nonce = headerStr(headers['x-plivo-signature-v3-nonce']);
  if (!sig || !nonce) return;
  const httpsUrl = new URL(reqUrl, env.PUBLIC_VOICE_URL).href;
  const wssUrl = httpsUrl.replace(/^http/, 'ws');
  for (const candidate of [httpsUrl, wssUrl]) {
    const scheme = candidate.startsWith('wss') ? 'wss' : 'https';
    const signed = [plivoSignature({ token, method: 'GET', url: candidate, nonce }), createHmac('sha256', token).update(candidate + nonce).digest('base64')];
    const at = signed.findIndex((s) => sig.split(',').some((x) => x.trim() === s));
    if (at >= 0) return log.info({ scheme, dot: at === 0 }, 'plivo_ws_sig_matched');
  }
  log.warn('plivo_ws_sig_no_match');
}

/** Boot self-check: does PUBLIC_VOICE_URL reach this process? With several instances behind one address a request lands on any of them, so it asks a few times. */
export async function checkPublicReachable(env: Env, bootId: string, fetchFn: typeof fetch = fetch, tries = 8): Promise<boolean> {
  try {
    const url = new URL('/healthz', env.PUBLIC_VOICE_URL).href;
    for (let i = 0; i < tries; i++) {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok && ((await res.json()) as { boot_id?: string }).boot_id === bootId) return true;
    }
  } catch { /* not reachable */ }
  return false;
}

export function buildVoiceServer(deps: Deps, o: VoiceServerOpts = {}) {
  const bootId = randomUUID();
  const workerId = o.workerId ?? `${hostname()}-${process.pid}-${bootId.slice(0, 6)}`;
  const registry = o.registry ?? new CallRegistry(deps.env.VOICE_MAX_CALLS);
  const hangupGraceMs = o.hangupGraceMs ?? DEFAULT_HANGUP_GRACE_MS;
  const sttBreakers: Record<string, Breaker> = {}; // one per provider for the whole process: a provider that is down is skipped by every call
  const openSttFn: typeof openRoutedStt = (x) => (o.openStt ?? openRoutedStt)({ ...x, breakers: sttBreakers });
  const toolsFn: ToolRunner = o.tools ?? runTool;
  const logger = o.logger ?? log;
  const recordingDir = o.recordingDir ?? join(tmpdir(), 'ira-recordings');

  const lineCache = new LineCache(deps.storage);
  const ttsBreakers: Record<string, Breaker> = {
    sarvam: new Breaker('sarvam'),
    deepgram: new Breaker('deepgram'),
  };
  const warmedBrains = new Set<string>();
  const MAX_WARMED_BRAINS = 200;
  function markBrainWarmed(key: string): void {
    if (warmedBrains.has(key)) warmedBrains.delete(key);
    warmedBrains.add(key);
    while (warmedBrains.size > MAX_WARMED_BRAINS) {
      const oldest = warmedBrains.keys().next().value;
      if (oldest === undefined) break;
      warmedBrains.delete(oldest);
    }
  }
  const hangupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const hangupSeen = new Set<string>();
  const MAX_HANGUP_SEEN = 10_000;
  let inFlightStarts = 0;

  const app: FastifyInstance = Fastify({ logger: false, trustProxy: TRUSTED_PROXIES, genReqId: () => randomUUID() });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, parseForm(typeof body === 'string' ? body : body.toString('utf8')));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.addHook('onResponse', async (req, reply) => {
    logger.info({ reqId: req.id, method: req.method, route: req.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'voice_request');
  });

  async function verifySignedPlivo(req: FastifyRequest, reply: FastifyReply, accountId: string): Promise<Record<string, string | string[]> | null> {
    if (!UUID_RE.test(accountId)) {
      void reply.code(403).send({ error: { code: 'forbidden', message: 'Forbidden', request_id: req.id } });
      return null;
    }
    let authToken: string;
    try {
      const login = await plivoLogin(deps, accountId);
      authToken = login.authToken;
    } catch {
      void reply.code(403).send({ error: { code: 'forbidden', message: 'Forbidden', request_id: req.id } });
      return null;
    }
    const rawParams = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, string | string[]>;
    const fullUrl = new URL(req.url, deps.env.PUBLIC_VOICE_URL).href;
    const valid = verifyPlivo({
      token: authToken,
      method: 'POST',
      url: fullUrl,
      params: rawParams,
      signature: headerStr(req.headers['x-plivo-signature-v3']),
      nonce: headerStr(req.headers['x-plivo-signature-v3-nonce']),
    });
    if (!valid) {
      void reply.code(403).send({ error: { code: 'forbidden', message: 'Forbidden', request_id: req.id } });
      return null;
    }
    return rawParams;
  }

  function warmBrainAsync(tenantId: string, versionId: string, missionId?: string): void {
    const key = `${tenantId}:${versionId}`;
    const triggerWarm = (brain: Brain) => {
      if (!(o.speed?.warmStart ?? SPEED.warmStart)) return;
      const mission = (missionId ? brain.spec.missions.find((m) => m.id === missionId) : undefined) ?? brain.spec.missions[0];
      if (mission) warmCall(deps, brain, mission);
    };
    void loadBrain(deps.db, tenantId, versionId)
      .then((brain) => {
        markBrainWarmed(key);
        triggerWarm(brain);
      })
      .catch((err) => { logger.warn({ tenantId, versionId, err: String(err) }, 'warm_brain_failed'); });
  }

  function scheduleHangupFallback(callId: string, accountId: string, callUuid: string | null): void {
    if (!callUuid || hangupSeen.has(callId) || hangupTimers.has(callId)) return;
    const t = setTimeout(() => {
      hangupTimers.delete(callId);
      if (hangupSeen.has(callId)) return;
      void deps.telephony.hangUp(accountId, callUuid)
        .catch((err) => logger.warn({ callId, err: String(err) }, 'hangup_fallback_failed'));
    }, hangupGraceMs);
    t.unref();
    hangupTimers.set(callId, t);
  }

  function clearHangupFallback(callId: string): void {
    if (hangupSeen.has(callId)) hangupSeen.delete(callId);
    hangupSeen.add(callId);
    while (hangupSeen.size > MAX_HANGUP_SEEN) {
      const oldest = hangupSeen.keys().next().value;
      if (oldest === undefined) break;
      hangupSeen.delete(oldest);
    }
    const t = hangupTimers.get(callId);
    if (t) {
      clearTimeout(t);
      hangupTimers.delete(callId);
    }
  }

  /** The XML that connects a call to a new socket on whichever instance answers. */
  function streamTo(account: string, subject: string, callId: string | null): string {
    const url = (path: string) => {
      const u = new URL(`/plivo/${account}/${path}`, deps.env.PUBLIC_VOICE_URL);
      if (callId) u.searchParams.set('c', callId);
      return u.href;
    };
    const wssBase = deps.env.PUBLIC_VOICE_URL.replace(/^http/, 'ws').replace(/\/$/, '');
    return streamXml({
      wss: `${wssBase}/media/${signStream(deps.env.STREAM_SIGNING_KEY, subject, deps.now())}`,
      statusUrl: url('stream-status'),
      resumeUrl: callId && subject === callId ? url('resume') : undefined, // a busy message is not worth picking up again
    });
  }

  function sendXml(reply: FastifyReply, xml: string) {
    return reply.code(200).header('content-type', 'application/xml; charset=utf-8').send(xml);
  }

  app.get('/healthz', async () => ({ ok: true, boot_id: bootId }));

  app.get('/readyz', async (_req, reply) => {
    const ready = !registry.full && !registry.draining;
    return reply.code(ready ? 200 : 503).send({
      ok: ready,
      active: registry.size,
      capacity: registry.capacity,
      draining: registry.draining,
    });
  });

  app.post('/plivo/:account/answer', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    const cb = PlivoCallback.parse(rawParams);
    const q = req.query as { c?: string };
    const callId = typeof q.c === 'string' && UUID_RE.test(q.c) ? q.c : null;

    if (!callId) {
      if (cb.Direction?.toLowerCase() === 'outbound') return sendXml(reply, HANGUP_XML);
      if (o.onInbound) return sendXml(reply, await o.onInbound({ accountId: account, callback: cb }));
      const resolved = await resolveInbound(deps, account, cb);
      if (!resolved.callId && !resolved.busy) return sendXml(reply, HANGUP_XML);
      const subject = resolved.busy
        ? (resolved.callId ? `b.${resolved.callId}` : `b.none.${resolved.busy}`)
        : resolved.callId;
      if (resolved.callId && !resolved.busy) {
        const [cRow] = await deps.db.query<{ tenant_id: string; agent_version_id: string; mission: string }>(
          `select tenant_id, agent_version_id, mission from public.calls where id = $1`,
          [resolved.callId],
        );
        if (cRow) warmBrainAsync(cRow.tenant_id, cRow.agent_version_id, cRow.mission);
      }
      return sendXml(reply, streamTo(account, subject!, resolved.callId ?? null));
    }

    const [call] = await deps.db.query<CallRow>(
      `select id, tenant_id, direction, lead_id, campaign_id, agent_id, agent_version_id, phone_number_id,
              telephony_account_id, mission, customer_phone, provider_call_uuid, status, max_seconds, answered_at
       from public.calls where id = $1`,
      [callId],
    );
    if (!call || call.telephony_account_id !== account || TERMINAL_STATUSES.has(call.status)) {
      return sendXml(reply, HANGUP_XML);
    }

    await deps.db.query(
      `update public.calls
       set provider_call_uuid = coalesce(provider_call_uuid, $1),
           status = case when status in ('dialing','ringing') then 'in_progress' else status end,
           answered_at = coalesce(answered_at, $3::timestamptz)
       where id = $2`,
      [cb.CallUUID, call.id, deps.now()],
    );

    warmBrainAsync(call.tenant_id, call.agent_version_id, call.mission);

    return sendXml(reply, streamTo(account, call.id, call.id));
  });

  // The socket of a call closed and the caller is still on the line. Either we ended the call (hang up), or the process that ran it is gone, or it was full: go on elsewhere.
  app.post('/plivo/:account/resume', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;
    PlivoCallback.parse(rawParams);
    const q = req.query as { c?: string };
    const callId = typeof q.c === 'string' && UUID_RE.test(q.c) ? q.c : null;
    if (!callId) return sendXml(reply, HANGUP_XML);

    const read = async () => (await deps.db.query<{ status: string; stream_id: string | null; done: boolean }>(
      `select status, stream_id, coalesce(metrics, '{}'::jsonb) ? 'stream_done' as done from public.calls where id = $1 and telephony_account_id = $2`,
      [callId, account],
    ))[0];
    let call = await read();
    if (call?.status === 'in_progress' && call.stream_id && !call.done) {
      await new Promise((res) => setTimeout(res, o.resumeWaitMs ?? RESUME_WAIT_MS));
      call = await read();
    }
    if (!call || call.status !== 'in_progress' || call.done) return sendXml(reply, HANGUP_XML);

    // Taking the stream away and noting its end (`stream_done`) are two updates of one row: only one of them can win.
    const [taken] = await deps.db.query<{ tenant_id: string; agent_version_id: string; mission: string; crashed: boolean }>(
      `update public.calls
       set stream_id = null, worker_id = null,
           metrics = coalesce(metrics, '{}'::jsonb) || jsonb_build_object('resumes', coalesce((metrics->>'resumes')::int, 0) + 1)
             || case when stream_id is not null then '{"crash_resume": true}'::jsonb else '{}'::jsonb end
       where id = $1 and status = 'in_progress' and stream_id is not distinct from $2
         and not coalesce(metrics, '{}'::jsonb) ? 'stream_done' and coalesce((metrics->>'resumes')::int, 0) < $3
       returning tenant_id, agent_version_id, mission, coalesce(metrics, '{}'::jsonb) ? 'crash_resume' as crashed`,
      [callId, call.stream_id, MAX_RESUMES],
    );
    if (!taken) return sendXml(reply, HANGUP_XML);
    logger.warn({ callId, crashed: taken.crashed }, 'call_picked_up_again');
    warmBrainAsync(taken.tenant_id, taken.agent_version_id, taken.mission);
    return sendXml(reply, streamTo(account, callId, callId));
  });

  app.post('/plivo/:account/ring', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    const cb = PlivoCallback.parse(rawParams);
    const [call] = await deps.db.query<CallRow>(
      `select id, tenant_id, agent_version_id, mission, status from public.calls
       where telephony_account_id = $1 and (provider_call_uuid = $2 or ($3::text is not null and provider_request_id = $3))
       limit 1`,
      [account, cb.CallUUID, cb.RequestUUID ?? null],
    );
    if (call) {
      if (call.status === 'dialing') {
        await deps.db.query(
          `update public.calls set status = 'ringing', provider_call_uuid = coalesce(provider_call_uuid, $1)
           where id = $2 and status = 'dialing'`,
          [cb.CallUUID, call.id],
        );
        new LiveFeed(deps.realtime, call.tenant_id, call.id).state('ringing', null);
      }
      warmBrainAsync(call.tenant_id, call.agent_version_id, call.mission);
    }
    return { ok: true };
  });

  app.post('/plivo/:account/hangup', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    const cb = PlivoHangup.parse(rawParams);
    const [call] = await deps.db.query<CallRow>(
      `select id, tenant_id, lead_id, phone_number_id, telephony_account_id, status, answered_at,
              worker_id is distinct from $4 and stream_id is not null and exists (
                select 1 from public.worker_heartbeats wh where wh.worker_id = calls.worker_id and wh.seen_at >= $5::timestamptz - interval '30 seconds') as elsewhere
       from public.calls
       where telephony_account_id = $1 and (provider_call_uuid = $2 or ($3::text is not null and provider_request_id = $3))
       limit 1`,
      [account, cb.CallUUID, cb.RequestUUID ?? null, workerId, deps.now()],
    );
    if (!call) return { ok: true };

    clearHangupFallback(call.id);

    const mapped = cb.HangupCauseCode !== undefined ? PLIVO_HANGUP[cb.HangupCauseCode] : undefined;
    const dur = cb.Duration !== undefined && Number.isFinite(cb.Duration) ? Math.round(cb.Duration) : null;

    let terminalStatus: string | null = null;
    if (!TERMINAL_STATUSES.has(call.status)) {
      const nextStatus = mapped ? mapped.status : (call.answered_at ? 'completed' : 'failed');
      terminalStatus = nextStatus;
      const now = deps.now();
      await deps.db.query(
        `update public.calls
         set provider_call_uuid = coalesce(provider_call_uuid, $1),
             status = $2,
             outcome = case
               when status = 'transferring'
                and outcome = 'transferred'
                and coalesce(metrics->>'dial_done_status', '') <> 'completed'
               then 'incomplete'
               else outcome
             end,
             ended_at = coalesce(ended_at, $5::timestamptz),
             ended_by = coalesce(ended_by, 'provider'),
             duration_sec = coalesce(duration_sec, $3)
         where id = $4 and status not in ('completed','failed','busy','no_answer','canceled')`,
        [cb.CallUUID, nextStatus, dur, call.id, now],
      );

      await applyPlivoHangupAction(deps, {
        callId: call.id,
        tenantId: call.tenant_id,
        leadId: call.lead_id,
        phoneNumberId: call.phone_number_id,
        telephonyAccountId: call.telephony_account_id,
        causeCode: cb.HangupCauseCode,
        causeName: cb.HangupCauseName,
        now,
      });
    } else if (dur !== null) {
      await deps.db.query(
        `update public.calls set duration_sec = coalesce(duration_sec, $1) where id = $2`,
        [dur, call.id],
      );
    }

    const session = registry.get(call.id);
    if (session) {
      void session.end('provider');
    } else if (!TERMINAL_STATUSES.has(call.status) && !call.elsewhere) { // the instance that runs the call knows its outcome and ends it when its socket closes
      if (terminalStatus) new LiveFeed(deps.realtime, call.tenant_id, call.id).state(terminalStatus, null);
      await handleCallEnded(deps, call.id).catch((err) => {
        logger.warn({ callId: call.id, err: String(err) }, 'hangup_lead_advance_failed');
      });
    }

    return { ok: true };
  });

  app.post('/plivo/:account/amd', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    const cb = PlivoAmd.parse(rawParams);
    const [call] = await deps.db.query<CallRow>(
      `select id, direction, status
       from public.calls
       where telephony_account_id = $1 and (provider_call_uuid = $2 or ($3::text is not null and provider_request_id = $3))
       limit 1`,
      [account, cb.CallUUID, cb.RequestUUID ?? null],
    );
    if (!call) {
      logger.info({ accountId: account, callUuid: cb.CallUUID, machine: cb.Machine }, 'plivo_amd_unknown_call');
      return { ok: true };
    }
    if (call.direction === 'inbound') return { ok: true };
    if (!cb.Machine) return { ok: true };

    if (TERMINAL_STATUSES.has(call.status)) {
      await deps.db.query(`update public.calls set answered_by = 'machine' where id = $1`, [call.id]);
      return { ok: true };
    }

    await deps.db.query(`update public.calls set answered_by = 'machine' where id = $1`, [call.id]);
    const session = registry.get(call.id);
    if (session) session.onAmd(true);
    return { ok: true };
  });

  app.post('/plivo/:account/stream-status', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await verifySignedPlivo(req, reply, account);
    if (!rawParams) return;
    PlivoCallback.parse(rawParams);
    return { ok: true };
  });

  registerTransferRoutes(app, deps, { verifySignedPlivo, sendXml, streamTo, logger });

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });

  app.server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const match = /^\/media\/([^/]+)$/.exec(path);
    if (!match) {
      socket.destroy();
      return;
    }
    let token: string;
    try {
      token = decodeURIComponent(match[1]!);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const verified = verifyStream(deps.env.STREAM_SIGNING_KEY, token, deps.now());
    if (!verified) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleMediaSocket(ws, verified.subject, token, (authToken) => logWsSignatureHint(req.url ?? path, req.headers, deps.env, authToken));
    });
  });

  /** Our own word that this stream ended on purpose. False = another instance took the call over, so its end is not ours to write. */
  async function noteStreamDone(callId: string, streamId: string): Promise<boolean> {
    try {
      const rows = await deps.db.query(
        `update public.calls set metrics = coalesce(metrics, '{}'::jsonb) || '{"stream_done": true}'::jsonb where id = $1 and stream_id = $2 returning id`,
        [callId, streamId],
      );
      return rows.length > 0;
    } catch (err) {
      logger.warn({ callId, err: String(err) }, 'stream_done_failed');
      return true; // the end is saved again and again until the database answers
    }
  }

  function sendWs(ws: WebSocket, m: PlivoOut): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }

  function sendJsonWs(ws: WebSocket, m: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }

  async function pickCallerLang(spec: AgentSpec, tenantId: string, leadId: string | null): Promise<Lang> {
    const hasBusyText = (l: Lang) => Boolean(spec.lines.lines_busy?.text[l]?.trim());
    const [tenant] = await deps.db.query<{ default_language: string }>(`select default_language from public.tenants where id = $1`, [tenantId]);
    if (leadId) {
      const [lead] = await deps.db.query<{ language: string | null }>(`select language from public.leads where tenant_id = $1 and id = $2`, [tenantId, leadId]);
      const parsed = lead?.language ? Lang.safeParse(lead.language) : null;
      if (parsed?.success && spec.languages.includes(parsed.data) && (!spec.lines.lines_busy || hasBusyText(parsed.data))) {
        return parsed.data;
      }
    }
    const defParsed = tenant?.default_language ? Lang.safeParse(tenant.default_language) : null;
    if (defParsed?.success && spec.languages.includes(defParsed.data) && (!spec.lines.lines_busy || hasBusyText(defParsed.data))) {
      return defParsed.data;
    }
    return spec.languages.find(hasBusyText) ?? spec.languages[0]!;
  }

  async function playBusyAndClose(
    ws: WebSocket,
    call: CallRow | null,
    speaker: Speaker,
    streamId: string,
    waitPlayed: (name: string, timeoutMs: number) => Promise<void>,
    why: 'capacity' | 'error' = 'capacity',
  ): Promise<void> {
    let audioMs = 0;
    try {
      if (call) {
        if (call.direction === 'inbound') {
          await deps.db.query(`select app.settle_call($1, 0)`, [call.id]).catch(() => {});
          await createTask(deps, {
            tenantId: call.tenant_id,
            kind: 'callback',
            title: `Call back ${call.customer_phone === 'anonymous' ? 'inbound caller' : call.customer_phone}`.slice(0, 200),
            detail: why === 'capacity' ? 'Inbound call missed (capacity)' : 'Inbound call missed (our system had a problem)',
            leadId: call.lead_id,
            callId: call.id,
            dueAt: deps.now(),
          }).catch(() => {});
        }
      }
      // Without the call's own agent (nobody was found, or the database is the problem) the general English line still plays.
      const own = call && await (async () => {
        const [ver] = await deps.db.query<{ spec: unknown }>(
          `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
          [call.tenant_id, call.agent_version_id],
        );
        if (!ver) return null;
        const spec = AgentSpec.parse(ver.spec);
        const lang = await pickCallerLang(spec, call.tenant_id, call.lead_id).catch(() => spec.languages[0]!);
        if (!spec.lines.lines_busy?.text[lang]) return speaker.text(spec, FALLBACK_BUSY_TEXT, lang, AbortSignal.timeout(BUSY_CLOSE_CAP_MS));
        const lite = makeBrain({ versionId: call.agent_version_id, revision: 0, tenantId: call.tenant_id, agentId: call.agent_id, spec, actions: [] }, []);
        return speaker.line(lite, 'lines_busy', lang);
      })().catch((err) => { logger.warn({ callId: call.id, err: String(err) }, 'busy_spec_failed'); return null; });
      const chunks: Buffer[] = [];
      for await (const b of own ?? speaker.text(BUSY_SPEC, FALLBACK_BUSY_TEXT, 'en-IN', AbortSignal.timeout(BUSY_CLOSE_CAP_MS))) chunks.push(b);
      const pcm = Buffer.concat(chunks);
      audioMs = pcmMs(pcm.length);
      for (const c of chunkPcm(pcm)) {
        sendWs(ws, { event: 'playAudio', media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: c.toString('base64') } });
      }
      sendWs(ws, { event: 'checkpoint', streamId, name: 'busy-1' });
      await waitPlayed('busy-1', Math.min(BUSY_CLOSE_CAP_MS, Math.max(250, audioMs + 800)));
    } catch (err) {
      logger.warn({ callId: call?.id ?? null, err: String(err) }, 'lines_busy_failed');
    } finally {
      speaker.done();
      await new Promise((r) => setTimeout(r, 40));
      if (call) await noteStreamDone(call.id, streamId); // before the socket closes, or /resume would call it a crash
      if (ws.readyState <= WebSocket.OPEN) ws.close();
      if (call) {
        await deps.db.query(
          `update public.calls
           set status = 'completed',
               outcome = coalesce(outcome, 'callback'),
               ended_at = coalesce(ended_at, now()),
               metrics = jsonb_set(coalesce(metrics, '{}'::jsonb), '{busy_reason}', coalesce(metrics->'busy_reason', to_jsonb($2::text)))
           where id = $1 and status not in ('completed','failed','busy','no_answer','canceled')`,
          [call.id, why],
        ).catch((err) => logger.warn({ callId: call.id, err: String(err) }, 'busy_close_db_failed'));
        await handleCallEnded(deps, call.id, { customerTurns: 0, saidGoodbye: true }) // a campaign lead goes back to its campaign
          .catch((err) => logger.warn({ callId: call.id, err: String(err) }, 'call_finish_lead_failed'));
      }
    }
  }

  function handleMediaSocket(ws: WebSocket, subject: string, rawToken: string, checkSignature: (authToken: string) => void): void {
    let session: CallSession | null = null;
    let started = false;
    let closed = false;
    let callRow: CallRow | null = null;
    let transferHandedOff = false;
    let webSlot: { tokenHash: string; sessionId: string } | null = null;
    const bufferedEvents: Array<z.infer<typeof PlivoIn>> = [];
    const playedWaiters = new Map<string, () => void>();

    const waitPlayed = (name: string, timeoutMs: number): Promise<void> =>
      new Promise((resolve) => {
        if (closed || ws.readyState > WebSocket.OPEN) return resolve();
        const timer = setTimeout(() => {
          playedWaiters.delete(name);
          resolve();
        }, timeoutMs);
        timer.unref();
        playedWaiters.set(name, () => {
          clearTimeout(timer);
          playedWaiters.delete(name);
          resolve();
        });
      });

    const releaseWebSlot = () => {
      if (!webSlot) return;
      void deps.db.query(`update public.web_call_tickets set ended_at = $2 where token_hash = $1`, [webSlot.tokenHash, deps.now()])
        .catch((err) => logger.warn({ err: String(err) }, 'web_ticket_release_failed')); // it frees itself when the longest call is over
      registry.remove(webSlot.sessionId);
      webSlot = null;
    };

    const closeSocket = () => {
      if (ws.readyState <= WebSocket.OPEN) ws.close();
      if (callRow && !transferHandedOff) scheduleHangupFallback(callRow.id, callRow.telephony_account_id, callRow.provider_call_uuid);
    };

    ws.on('close', () => {
      closed = true;
      for (const resolve of playedWaiters.values()) resolve();
      playedWaiters.clear();
      releaseWebSlot();
      if (session) void session.end('provider');
      if (callRow && !transferHandedOff) scheduleHangupFallback(callRow.id, callRow.telephony_account_id, callRow.provider_call_uuid);
    });

    ws.on('error', (err) => {
      logger.warn({ subject, err: err.message }, 'ws_error');
    });

    ws.on('message', (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const res = PlivoIn.safeParse(parsedJson);
      if (!res.success) return;
      const msg = res.data;

      if (!started) {
        if (msg.event === 'stop') {
          closed = true;
          if (ws.readyState <= WebSocket.OPEN) ws.close();
          return;
        }
        if (msg.event === 'start') {
          started = true;
          inFlightStarts++;
          const startPromise = subject.startsWith('w.') ? onWebCallStart(msg) : onStart(msg);
          void startPromise
            .catch((err) => { // a browser test call that failed before it was set up
              logger.warn({ subject, err: String(err) }, 'media_start_failed');
              closeSocket();
            })
            .finally(() => {
              inFlightStarts = Math.max(0, inFlightStarts - 1);
            });
        }
        return;
      }

      if (msg.event === 'playedStream') {
        const waiter = playedWaiters.get(msg.name);
        if (waiter) waiter();
      }

      if (!session) {
        bufferedEvents.push(msg);
        return;
      }
      dispatchToSession(session, msg);
    });

    function dispatchToSession(s: CallSession, msg: z.infer<typeof PlivoIn>): void {
      switch (msg.event) {
        case 'media':
          s.onAudio(Buffer.from(msg.media.payload, 'base64'));
          break;
        case 'playedStream':
          s.onPlayed(msg.name);
          break;
        case 'clearedAudio':
          s.onCleared();
          break;
        case 'dtmf':
          s.onDtmf(msg.dtmf.digit);
          break;
        case 'stop':
          void s.end('customer');
          closeSocket();
          break;
      }
    }

    async function onWebCallStart(msg: Extract<z.infer<typeof PlivoIn>, { event: 'start' }>): Promise<void> {
      const tokenHash = sha256Hex(rawToken);
      const parts = subject.split('.');
      const versionId = parts[1];
      const missionId = parts[2];
      const langRaw = parts[3];
      if (!versionId || !UUID_RE.test(versionId) || !missionId) {
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'bad_web_ticket');
        return;
      }
      const [ver] = await deps.db.query<{ id: string; tenant_id: string; agent_id: string; spec: unknown }>(
        `select id, tenant_id, agent_id, spec from public.agent_versions where id = $1`,
        [versionId],
      );
      if (!ver || closed) {
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'not_found');
        return;
      }
      if (registry.full || registry.draining) {
        sendJsonWs(ws, { event: 'error', code: 'busy', message: 'Voice service is busy. Try again in a moment.' });
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'busy');
        return;
      }
      // One row per ticket, shared by all instances: a ticket works once, and a client has at most two test calls at a time.
      const now = deps.now();
      const ticket = await deps.db.tx(async (tx): Promise<'ok' | 'reused' | 'too_many'> => {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`web_call:${ver.tenant_id}`]);
        await tx.query(`delete from public.web_call_tickets where created_at < $1::timestamptz - interval '1 day'`, [now]);
        const [used] = await tx.query(`select 1 from public.web_call_tickets where token_hash = $1`, [tokenHash]);
        if (used) return 'reused';
        const [open] = await tx.query<{ n: number }>(
          `select count(*)::int as n from public.web_call_tickets where tenant_id = $1 and ended_at is null and created_at > $2::timestamptz - make_interval(secs => $3)`,
          [ver.tenant_id, now, MAX_WEB_CALL_SECONDS + 60],
        );
        if (open!.n >= MAX_WEB_CALLS_PER_TENANT) return 'too_many';
        await tx.query(`insert into public.web_call_tickets (token_hash, tenant_id, created_at) values ($1, $2, $3)`, [tokenHash, ver.tenant_id, now]);
        return 'ok';
      });
      if (ticket === 'reused') {
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'token_reused');
        return;
      }
      if (ticket === 'too_many') {
        sendJsonWs(ws, { event: 'error', code: 'rate_limited', message: 'At most 2 browser test calls can run at once.' });
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'too_many_web_calls');
        return;
      }
      const sessionId = `web-${randomUUID()}`;
      webSlot = { tokenHash, sessionId };

      try {
        const brain = await loadBrain(deps.db, ver.tenant_id, ver.id);
        if (closed) {
          releaseWebSlot();
          return;
        }
        const [tenant] = await deps.db.query<{ timezone: string }>(`select timezone from public.tenants where id = $1`, [ver.tenant_id]);
        const missionObj = brain.spec.missions.find((m) => m.id === missionId) ?? brain.spec.missions[0]!;
        const parsedLang = langRaw ? Lang.safeParse(langRaw) : null;
        const factClass = new Map(brain.facts.map((f) => [f.id, f.class]));

        const speaker = new Speaker({
          env: deps.env,
          cache: lineCache,
          breakers: ttsBreakers,
          costs: deps.costs,
          cost: { purpose: 'tts_live', tenantId: ver.tenant_id, agentId: ver.agent_id },
          sessionId,
          fetchFn: o.ttsFetch,
        });

        const info: CallInfo = {
          callId: null,
          sessionId,
          maxSeconds: Math.min(MAX_WEB_CALL_SECONDS, brain.spec.policies.max_call_sec),
          tenantId: ver.tenant_id,
          direction: missionObj.direction === 'inbound' ? 'inbound' : 'outbound',
          lead: null,
          mission: missionObj.id,
          brief: '',
          context: parsedLang?.success ? { language: parsedLang.data } : {},
          previous: null,
          openingLine: missionObj.opening,
          tz: tenant?.timezone ?? 'Asia/Kolkata',
        };

        const sink: CallSink = {
          turn(t: z.infer<typeof TurnRow>) {
            sendJsonWs(ws, {
              event: 'turn',
              seq: t.seq,
              role: t.role,
              text: t.text,
              language: t.language,
              node_id: t.node_id,
              interrupted: t.interrupted,
              guardrail_hits: t.guardrail_hits,
              facts: t.facts.map((f) => ({ ...f, class: factClass.get(f.chunk_id) ?? 'verified' })),
            });
          },
          state(status, nodeId) {
            sendJsonWs(ws, { event: 'state', status, node_id: nodeId });
          },
          async finish(r: CallResult) {
            releaseWebSlot();
            sendJsonWs(ws, { event: 'ended', outcome: r.outcome, fields: r.fields, language: r.language });
            closeSocket();
          },
        };

        session = new CallSession({
          brain,
          info,
          deps,
          speaker,
          openStt: openSttFn,
          send: (out) => sendWs(ws, out),
          hangUp: closeSocket,
          tools: toolsFn,
          sink,
          waitForHello: false,
          speed: o.speed,
        });

        registry.add(sessionId, session);
        for (const ev of bufferedEvents.splice(0)) {
          dispatchToSession(session, ev);
        }
      } catch (err) {
        releaseWebSlot();
        logger.warn({ subject, err: String(err) }, 'web_call_start_failed');
        if (ws.readyState <= WebSocket.OPEN) ws.close(1011, 'web_call_failed');
      }
    }

    async function onStart(msg: Extract<z.infer<typeof PlivoIn>, { event: 'start' }>): Promise<void> {
      let startSpeaker: Speaker | null = null;
      try {
      const busySubject = subject.startsWith('b.');
      if (subject.startsWith('b.none.')) {
        const speaker = new Speaker({
          env: deps.env,
          cache: lineCache,
          breakers: ttsBreakers,
          costs: deps.costs,
          cost: { purpose: 'tts_live', tenantId: null },
          sessionId: msg.start.streamId,
          fetchFn: o.ttsFetch,
        });
        startSpeaker = speaker;
        await playBusyAndClose(ws, null, speaker, msg.start.streamId, waitPlayed);
        return;
      }

      const targetCallId = busySubject ? subject.slice(2) : subject;
      if (!busySubject && (registry.full || registry.draining)) {
        // New sockets land on any instance. This one has no room: leave the call unclaimed and close, so /resume offers it to one that has.
        const [room] = await deps.db.query(
          `select 1 from public.worker_heartbeats wh, public.calls c
           where wh.service = 'voice' and wh.worker_id <> $1 and not wh.draining and wh.active_calls < wh.capacity and wh.seen_at >= $2::timestamptz - interval '30 seconds'
             and c.id = $3 and c.status = 'in_progress' and coalesce((c.metrics->>'resumes')::int, 0) < $4 limit 1`,
          [workerId, deps.now(), targetCallId, MAX_RESUMES],
        );
        if (room) {
          if (ws.readyState <= WebSocket.OPEN) ws.close(1000, 'no_room_here');
          return;
        }
      }
      const [claimed] = await deps.db.query<CallRow>(
        `update public.calls
         set stream_id = $1,
             worker_id = $2,
             status = 'in_progress',
             answered_at = coalesce(answered_at, $4::timestamptz)
         where id = $3 and stream_id is null and status not in ('completed','failed','busy','no_answer','canceled')
         returning id, tenant_id, direction, lead_id, campaign_id, campaign_lead_id, agent_id, agent_version_id, phone_number_id,
                   telephony_account_id, mission, customer_phone, provider_call_uuid, status, max_seconds, answered_at, fields, language, metrics`,
        [msg.start.streamId, workerId, targetCallId, deps.now()],
      );
      if (!claimed || closed) {
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'already_claimed');
        return;
      }
      callRow = claimed;
      void plivoLogin(deps, claimed.telephony_account_id).then((l) => checkSignature(l.authToken)).catch(() => {}); // for the log only; nothing waits for it

      let openingOverride: string | null = null;
      const transferResume = !busySubject && Boolean(claimed.metrics?.transfer_resume);
      if (transferResume) {
        openingOverride = 'team_callback';
        await deps.db.query(
          `update public.calls set metrics = coalesce(metrics, '{}'::jsonb) - 'transfer_resume' where id = $1`,
          [claimed.id],
        ).catch(() => {});
      }
      const crashResume = !busySubject && Boolean(claimed.metrics?.crash_resume);
      const resumed = transferResume || crashResume;
      const leadContext: Record<string, string> = {};
      let campaignBrief = '';
      if (claimed.campaign_lead_id && !busySubject) {
        const [clRow] = await deps.db.query<{ context: Record<string, unknown> | null; brief: string | null }>(
          `update public.campaign_leads
           set state = case when state = 'dialing' then 'in_call' else state end
           where id = $1 and tenant_id = $2
           returning context, (select c.brief from public.campaigns c where c.id = campaign_id) as brief`,
          [claimed.campaign_lead_id, claimed.tenant_id],
        );
        campaignBrief = clRow?.brief ?? '';
        if (clRow?.context) {
          for (const [k, v] of Object.entries(clRow.context)) {
            if (typeof v === 'string' && v.trim()) leadContext[k] = v;
          }
          if (clRow.context.opening === 'reconnect_opening') {
            openingOverride = 'reconnect_opening';
          }
        }
      }
      if (crashResume && !transferResume) openingOverride = 'reconnect_opening';

      const speaker = new Speaker({
        env: deps.env,
        cache: lineCache,
        breakers: ttsBreakers,
        costs: deps.costs,
        cost: {
          purpose: 'tts_live',
          tenantId: claimed.tenant_id,
          callId: claimed.id,
          campaignId: claimed.campaign_id ?? undefined,
          agentId: claimed.agent_id,
        },
        sessionId: claimed.id,
        fetchFn: o.ttsFetch,
      });
      startSpeaker = speaker;

      if (busySubject || Boolean(claimed.metrics?.busy_reason) || registry.full || registry.draining) {
        await playBusyAndClose(ws, claimed, speaker, msg.start.streamId, waitPlayed);
        return;
      }

      const [tenant] = await deps.db.query<{ timezone: string }>('select timezone from public.tenants where id = $1', [claimed.tenant_id]);
      const leadRows = claimed.lead_id
        ? await deps.db.query<{ id: string; name: string; language: string | null; attributes: Record<string, string> }>(
          'select id, name, language, attributes from public.leads where tenant_id = $1 and id = $2',
          [claimed.tenant_id, claimed.lead_id],
        )
        : [];
      const leadRow = leadRows[0] ?? null;

      const key = `${claimed.tenant_id}:${claimed.agent_version_id}`;
      let brain: Brain;
      let openingSentEarly = false;
      let earlyOpeningPcm: Buffer | null = null;
      let earlyOpeningLang: Lang | null = null;

      if (warmedBrains.has(key)) {
        markBrainWarmed(key);
        brain = await loadBrain(deps.db, claimed.tenant_id, claimed.agent_version_id);
      } else {
        // Instance does not have the brain cached yet: play opening at once while loading the full brain in parallel.
        const brainPromise = loadBrain(deps.db, claimed.tenant_id, claimed.agent_version_id).then((b) => {
          markBrainWarmed(key);
          return b;
        });
        try {
          const [ver] = await deps.db.query<{ spec: unknown }>(
            `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
            [claimed.tenant_id, claimed.agent_version_id],
          );
          if (ver && !closed) {
            const spec = AgentSpec.parse(ver.spec);
            const lite = makeBrain({ versionId: claimed.agent_version_id, revision: 0, tenantId: claimed.tenant_id, agentId: claimed.agent_id, spec, actions: [] }, []);
            const missionSpec = spec.missions.find((m) => m.id === claimed.mission) ?? spec.missions[0]!;
            const openingKey = openingOverride ?? missionSpec.opening ?? 'opening';
            const prefLangRaw = claimed.language ?? leadRow?.language ?? null;
            const prefLang = prefLangRaw ? Lang.safeParse(prefLangRaw) : null;
            const lang: Lang = prefLang?.success && spec.languages.includes(prefLang.data) ? prefLang.data : spec.languages[0]!;
            const chunks: Buffer[] = [];
            for await (const b of speaker.line(lite, openingKey, lang)) chunks.push(b);
            if (!closed) {
              const fullOpening = Buffer.concat(chunks);
              for (const c of chunkPcm(fullOpening)) {
                sendWs(ws, { event: 'playAudio', media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: c.toString('base64') } });
              }
              sendWs(ws, { event: 'checkpoint', streamId: msg.start.streamId, name: 'opening-0' });
              earlyOpeningPcm = fullOpening;
              earlyOpeningLang = lang;
              openingSentEarly = true;
            }
          }
        } catch (err) {
          logger.warn({ callId: claimed.id, err: String(err) }, 'early_opening_failed');
        }
        brain = await brainPromise;
      }

      if (closed) {
        speaker.done();
        return;
      }

      const recorder = brain.spec.policies.record_calls ? new Recorder(recordingDir, claimed.id) : null;
      if (openingSentEarly && earlyOpeningPcm && recorder) {
        let recorded = false;
        const recordEarly = () => {
          if (recorded) return;
          recorded = true;
          playedWaiters.delete('opening-0');
          recorder.agent(earlyOpeningPcm!, 0);
        };
        if (bufferedEvents.some((e) => e.event === 'playedStream' && e.name === 'opening-0')) {
          recordEarly();
        } else {
          playedWaiters.set('opening-0', recordEarly);
        }
      }

      const missionObj = brain.spec.missions.find((m) => m.id === claimed.mission) ?? brain.spec.missions[0]!;
      const context: Record<string, string> = { ...leadContext, phone: claimed.customer_phone };
      if (leadRow?.language) context.language = leadRow.language;

      let initialFields: Record<string, string> | undefined;
      let initialLanguage: Lang | undefined;
      let initialSeq: number | undefined;
      let initialOutcome: string | null | undefined;
      let initialHistory: Array<{ role: 'user' | 'assistant'; content: string }> | undefined;
      let initialCustomerTurns: number | undefined;

      if (resumed) {
        if (transferResume) {
          context.context = 'The transfer did not connect because nobody answered. You just played team_callback; apologise briefly and book a callback with a preferred time.';
          initialOutcome = 'callback';
        } else {
          context.context = 'The line dropped for a moment in the middle of this call and you just apologised. Go on exactly where you were. Do not start over, do not introduce yourself again and do not ask again for what they already told you.';
        }
        if (claimed.fields && typeof claimed.fields === 'object') {
          initialFields = {};
          for (const [k, v] of Object.entries(claimed.fields)) {
            if (typeof v === 'string') initialFields[k] = v;
          }
        }
        const parsedCallLang = claimed.language ? Lang.safeParse(claimed.language) : null;
        if (parsedCallLang?.success && brain.spec.languages.includes(parsedCallLang.data)) {
          initialLanguage = parsedCallLang.data;
        }
        const prevTurns = await deps.db.query<{ seq: number; role: string; text: string }>(
          `select seq, role, text from public.call_turns where call_id = $1 order by seq asc`,
          [claimed.id],
        );
        if (prevTurns.length > 0) {
          initialSeq = prevTurns[prevTurns.length - 1]!.seq;
          initialCustomerTurns = prevTurns.filter((t) => t.role === 'customer').length;
          initialHistory = prevTurns
            .filter((t) => t.role === 'customer' || t.role === 'agent')
            .map((t) => ({ role: t.role === 'customer' ? 'user' as const : 'assistant' as const, content: t.text }));
        } else {
          initialSeq = 0;
          initialCustomerTurns = 0;
        }
        if (openingSentEarly) {
          const langUsed = earlyOpeningLang ?? initialLanguage ?? brain.spec.languages[0]!;
          const said = brain.spec.lines[transferResume ? 'team_callback' : 'reconnect_opening']?.text;
          const cbText = said?.[langUsed] ?? said?.[brain.spec.languages[0]!] ?? Object.values(said ?? {})[0] ?? '';
          initialSeq += 1;
          await deps.db.query(
            `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, started_ms)
             values ($1, $2, $3, 'agent', $4, $5, 0)
             on conflict (call_id, seq) do nothing`,
            [claimed.tenant_id, claimed.id, initialSeq, cbText, langUsed],
          ).catch(() => {});
        }
      }

      let previous: string | null = null;
      if (claimed.direction === 'inbound' && leadRow) {
        const [lastSum] = await deps.db.query<{ summary: string }>(
          `select summary from public.calls
           where tenant_id = $1 and lead_id = $2 and id <> $3 and summary is not null
           order by created_at desc limit 1`,
          [claimed.tenant_id, leadRow.id, claimed.id],
        );
        const since = new Date(deps.now().getTime() - SEVEN_DAYS_MS);
        const [recentOut] = await deps.db.query<{ mission: string; outcome: string | null }>(
          `select mission, outcome from public.calls
           where tenant_id = $1 and lead_id = $2 and id <> $3 and direction = 'outbound' and created_at >= $4
           order by created_at desc limit 1`,
          [claimed.tenant_id, leadRow.id, claimed.id, since],
        );
        const isCallbackSameMission = Boolean(
          recentOut && recentOut.outcome !== 'dnc' && missionObj.direction === 'both' && recentOut.mission === missionObj.id,
        );
        if (isCallbackSameMission) {
          const backNote = `You are calling back about ${missionObj.label}.`;
          previous = lastSum?.summary ? `${backNote} Previous call summary: ${lastSum.summary}` : backNote;
          context.calling_back_about = missionObj.label;
        } else {
          previous = lastSum?.summary ?? null;
        }
      }

      const remainingMaxSec = (() => {
        if (!resumed || claimed.max_seconds === null || !claimed.answered_at) {
          return claimed.max_seconds ?? brain.spec.policies.max_call_sec;
        }
        const elapsed = Math.max(0, Math.round((deps.now().getTime() - new Date(claimed.answered_at).getTime()) / 1000));
        return Math.max(30, claimed.max_seconds - elapsed);
      })();

      const info: CallInfo = {
        callId: claimed.id,
        sessionId: msg.start.streamId,
        maxSeconds: remainingMaxSec,
        tenantId: claimed.tenant_id,
        phoneNumberId: claimed.phone_number_id,
        direction: claimed.direction,
        lead: leadRow ? { id: leadRow.id, name: leadRow.name, attributes: leadRow.attributes } : null,
        mission: missionObj.id,
        brief: campaignBrief,
        context,
        previous,
        openingLine: openingOverride ?? missionObj.opening,
        tz: tenant?.timezone ?? 'Asia/Kolkata',
        initialFields,
        initialLanguage,
        initialSeq,
        initialOutcome,
        initialHistory,
        initialCustomerTurns,
        skipAmd: resumed || undefined,
      };

      const live = new LiveFeed(deps.realtime, claimed.tenant_id, claimed.id);
      live.state('in_progress', null);
      const pendingTurnWrites = new Set<Promise<unknown>>();

      const sink: CallSink = {
        turn(t: z.infer<typeof TurnRow>) {
          live.turn({ seq: t.seq, role: t.role, text: t.text, node_id: t.node_id });
          const p = saveOrKeep(deps, { what: 'turn', callId: claimed.id, tenantId: claimed.tenant_id, turn: t })
            .finally(() => { pendingTurnWrites.delete(p); });
          pendingTurnWrites.add(p);
        },
        state(status, _node) {
          if (status !== 'finished') live.state(status, null);
          if (status === 'transferring') {
            void deps.db.query(
              `update public.calls set status = 'transferring' where id = $1 and status = 'in_progress'`,
              [claimed.id],
            ).catch(() => {});
          }
        },
        fields(f) { // so that another instance can go on if this one dies
          void deps.db.query(`update public.calls set fields = $2::jsonb where id = $1 and status = 'in_progress' and stream_id = $3`, [claimed.id, JSON.stringify(f), msg.start.streamId])
            .catch((err) => logger.warn({ callId: claimed.id, err: String(err) }, 'call_fields_save_failed'));
        },
        async finish(r: CallResult) {
          if (r.transfer && r.transfer_ready) {
            transferHandedOff = true;
            try {
              const recPath = `${claimed.tenant_id}/${claimed.id}.wav`;
              const rec = recorder ? await recorder.finish(deps.storage, recPath) : null;
              const metricsToSave = rec ? { ...r.metrics, peaks: rec.peaks } : r.metrics;
              await deps.db.query(
                `update public.calls
                 set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else 'transferring' end,
                     outcome = coalesce(outcome, 'transferred'),
                     language = $1,
                     fields = $2::jsonb,
                     transfer_to_e164 = $3,
                     transfer_reason = $4,
                     metrics = coalesce(metrics, '{}'::jsonb) || $5::jsonb,
                     recording_path = coalesce(recording_path, $6)
                 where id = $7`,
                [
                  r.language,
                  JSON.stringify(r.fields),
                  r.transfer.to,
                  r.transfer.reason,
                  JSON.stringify(metricsToSave),
                  rec ? recPath : null,
                  claimed.id,
                ],
              ).catch((err) => logger.error({ callId: claimed.id, err: String(err) }, 'call_transfer_db_failed'));

              const [fresh] = await deps.db.query<{ provider_call_uuid: string | null; status: string }>(
                `select provider_call_uuid, status from public.calls where id = $1`,
                [claimed.id],
              );
              const callUuid = fresh?.provider_call_uuid ?? claimed.provider_call_uuid;
              if (callUuid && fresh && !TERMINAL_STATUSES.has(fresh.status)) {
                try {
                  await deps.telephony.transfer(claimed.telephony_account_id, callUuid, claimed.id);
                } catch (err) {
                  logger.warn({ callId: claimed.id, err: String(err) }, 'plivo_transfer_rest_failed');
                  transferHandedOff = false;
                  await deps.db.query(
                    `update public.calls
                     set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else 'completed' end,
                         outcome = 'callback',
                         ended_by = coalesce(ended_by, 'agent'),
                         error = coalesce(error, 'transfer_failed'),
                         ended_at = coalesce(ended_at, $2::timestamptz)
                     where id = $1`,
                    [claimed.id, deps.now()],
                  ).catch(() => {});
                  live.state('completed', 'callback');
                  await handleCallEnded(deps, claimed.id, {
                    customerTurns: r.customer_turns,
                    saidGoodbye: r.said_goodbye,
                    callbackAt: r.callback_at,
                  }).catch(() => {});
                }
              }
              if (ws.readyState <= WebSocket.OPEN) ws.close();
              if (!transferHandedOff) closeSocket();
            } finally {
              registry.remove(claimed.id);
            }
            return;
          }

          closeSocket();
          try {
            if (!(await noteStreamDone(claimed.id, msg.start.streamId))) {
              recorder?.discard();
              logger.warn({ callId: claimed.id }, 'call_taken_over');
              return;
            }
            if (pendingTurnWrites.size > 0) await Promise.allSettled([...pendingTurnWrites]);
            const recPath = `${claimed.tenant_id}/${claimed.id}.wav`;
            const rec = recorder ? await recorder.finish(deps.storage, recPath) : null;
            const metricsToSave = rec ? { ...r.metrics, peaks: rec.peaks } : r.metrics;
            const { callback_at, ...result } = r;
            await saveOrKeep(deps, {
              what: 'end', callId: claimed.id, tenantId: claimed.tenant_id, result: { ...result, metrics: metricsToSave },
              callbackAt: callback_at?.toISOString() ?? null, endedAt: deps.now().toISOString(), recordingPath: rec ? recPath : null,
            });
            live.state(r.status, r.outcome);
            await releaseCallHolds(deps.db, claimed.tenant_id, claimed.id).catch((err) =>
              logger.warn({ callId: claimed.id, err: String(err) }, 'release_call_holds_failed'),
            );
            await handleCallEnded(deps, claimed.id, {
              customerTurns: r.customer_turns,
              saidGoodbye: r.said_goodbye,
              callbackAt: r.callback_at,
            }).catch((err) => logger.warn({ callId: claimed.id, err: String(err) }, 'call_finish_lead_failed'));
          } finally {
            registry.remove(claimed.id);
          }
        },
      };

      const monitor = new Monitor(deps.realtime, claimed.tenant_id, claimed.id);

      session = new CallSession({
        brain,
        info,
        deps,
        speaker,
        openStt: openSttFn,
        send: (out) => sendWs(ws, out),
        hangUp: closeSocket,
        tools: toolsFn,
        sink,
        skipOpening: openingSentEarly,
        waitForHello: resumed ? false : undefined,
        speed: o.speed,
        recorder: recorder ?? undefined,
        monitor,
      });

      registry.add(claimed.id, session);
      for (const ev of bufferedEvents.splice(0)) {
        dispatchToSession(session, ev);
      }
      } catch (err) {
        bufferedEvents.length = 0;
        logger.warn({ subject, err: String(err) }, 'media_start_failed');
        if (callRow && startSpeaker && !session && !closed) await playBusyAndClose(ws, callRow, startSpeaker, msg.start.streamId, waitPlayed, 'error'); // never silence because of our own error
        else startSpeaker?.done();
        closeSocket();
      }
    }
  }

  async function heartbeat(): Promise<void> {
    await deps.db.query(
      `insert into public.worker_heartbeats (worker_id, service, active_calls, capacity, draining, version, seen_at)
       values ($1, 'voice', $2, $3, $4, $5, $6)
       on conflict (worker_id) do update
       set active_calls = excluded.active_calls,
           capacity = excluded.capacity,
           draining = excluded.draining,
           version = excluded.version,
           seen_at = excluded.seen_at`,
      [workerId, registry.size, registry.capacity, registry.draining, VERSION, deps.now()],
    );
  }

  let replaying = false;
  /** Runs with the heartbeat, about once a minute: what an outage kept from the database goes in as soon as it is back. */
  async function replay(): Promise<void> {
    if (replaying) return;
    replaying = true;
    try { await replayKept(deps); } finally { replaying = false; }
  }

  async function drain(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> {
    registry.draining = true;
    await heartbeat().catch((err) => logger.warn({ err: String(err) }, 'voice_heartbeat_failed')); // the dialler stops counting on us now, not at the next beat
    const deadline = Date.now() + timeoutMs;
    while ((registry.size > 0 || inFlightStarts > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (registry.size > 0) {
      await Promise.all(registry.ids().map((id) => registry.get(id)?.end('system')));
    }
    await deps.costs.flush().catch(() => {});
  }

  async function listen(port = 0, host = '127.0.0.1'): Promise<string> {
    return app.listen({ port, host });
  }

  async function close(): Promise<void> {
    for (const t of hangupTimers.values()) clearTimeout(t);
    hangupTimers.clear();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await app.close();
  }

  return { app, bootId, workerId, registry, listen, close, heartbeat, replay, drain };
}
