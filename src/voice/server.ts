import { randomUUID } from 'node:crypto';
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
import { log, maskPhone } from '../lib/log.ts';
import { Breaker } from '../llm/breaker.ts';
import { createTask } from '../omni/tasks.ts';
import { plivoLogin } from '../telephony/accounts.ts';
import { plivoSignature, verifyPlivo } from '../telephony/plivo-signature.ts';
import { HANGUP_XML, streamXml } from '../telephony/plivo-xml.ts';
import { signStream, verifyStream } from '../telephony/stream-token.ts';
import { chunkPcm, pcmMs } from './audio.ts';
import { resolveInbound } from './inbound.ts';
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

function logWsSignatureHint(reqUrl: string, headers: Record<string, string | string[] | undefined>, env: Env, token: string): void {
  const sig = headerStr(headers['x-plivo-signature-v3']);
  const nonce = headerStr(headers['x-plivo-signature-v3-nonce']);
  if (!sig || !nonce) return;
  const httpsUrl = new URL(reqUrl, env.PUBLIC_VOICE_URL).href;
  const wssUrl = httpsUrl.replace(/^http/, 'ws');
  for (const candidate of [httpsUrl, wssUrl]) {
    if (plivoSignature({ token, method: 'GET', url: candidate, nonce }) === sig) {
      log.info({ scheme: candidate.startsWith('wss') ? 'wss' : 'https' }, 'plivo_ws_sig_matched');
      return;
    }
  }
}

/** Boot self-check from prototype: verifies PUBLIC_VOICE_URL reaches this exact process. */
export async function checkPublicReachable(env: Env, bootId: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const url = new URL('/healthz', env.PUBLIC_VOICE_URL).href;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return false;
    const j = (await res.json()) as { boot_id?: string };
    return j.boot_id === bootId;
  } catch {
    return false;
  }
}

export function buildVoiceServer(deps: Deps, o: VoiceServerOpts = {}) {
  const bootId = randomUUID();
  const workerId = o.workerId ?? `${hostname()}-${process.pid}-${bootId.slice(0, 6)}`;
  const registry = o.registry ?? new CallRegistry(deps.env.VOICE_MAX_CALLS);
  const hangupGraceMs = o.hangupGraceMs ?? DEFAULT_HANGUP_GRACE_MS;
  const openSttFn = o.openStt ?? openRoutedStt;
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
  const usedWebTokens = new Set<string>();
  const MAX_USED_WEB_TOKENS = 10_000;
  let inFlightStarts = 0;
  // shortcut: tracked per voice instance in memory; share via Postgres/Redis when voice scales beyond one instance.
  const webCallsByTenant = new Map<string, Set<string>>();

  const app: FastifyInstance = Fastify({ logger: false, trustProxy: true, genReqId: () => randomUUID() });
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
      const token = signStream(deps.env.STREAM_SIGNING_KEY, subject, deps.now());
      const wssBase = deps.env.PUBLIC_VOICE_URL.replace(/^http/, 'ws').replace(/\/$/, '');
      const wss = `${wssBase}/media/${token}`;
      const statusUrlObj = new URL(`/plivo/${account}/stream-status`, deps.env.PUBLIC_VOICE_URL);
      if (resolved.callId) statusUrlObj.searchParams.set('c', resolved.callId);
      return sendXml(reply, streamXml({ wss, statusUrl: statusUrlObj.href }));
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

    const token = signStream(deps.env.STREAM_SIGNING_KEY, call.id, deps.now());
    const wssBase = deps.env.PUBLIC_VOICE_URL.replace(/^http/, 'ws').replace(/\/$/, '');
    const wss = `${wssBase}/media/${token}`;
    const statusUrlObj = new URL(`/plivo/${account}/stream-status`, deps.env.PUBLIC_VOICE_URL);
    statusUrlObj.searchParams.set('c', call.id);
    return sendXml(reply, streamXml({ wss, statusUrl: statusUrlObj.href }));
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
      `select id, tenant_id, lead_id, phone_number_id, telephony_account_id, status, answered_at
       from public.calls
       where telephony_account_id = $1 and (provider_call_uuid = $2 or ($3::text is not null and provider_request_id = $3))
       limit 1`,
      [account, cb.CallUUID, cb.RequestUUID ?? null],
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
    } else if (!TERMINAL_STATUSES.has(call.status)) {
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

  registerTransferRoutes(app, deps, { verifySignedPlivo, sendXml, logger });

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
    logWsSignatureHint(req.url ?? path, req.headers, deps.env, deps.env.STREAM_SIGNING_KEY);
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleMediaSocket(ws, verified.subject, token);
    });
  });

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
            detail: 'Inbound call missed (capacity)',
            leadId: call.lead_id,
            callId: call.id,
            dueAt: deps.now(),
          }).catch(() => {});
        }
        const [ver] = await deps.db.query<{ spec: unknown }>(
          `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
          [call.tenant_id, call.agent_version_id],
        );
        if (ver) {
          const spec = AgentSpec.parse(ver.spec);
          const lite = makeBrain({ versionId: call.agent_version_id, revision: 0, tenantId: call.tenant_id, agentId: call.agent_id, spec, actions: [] }, []);
          const lang = await pickCallerLang(spec, call.tenant_id, call.lead_id);
          const chunks: Buffer[] = [];
          const iter = spec.lines.lines_busy?.text[lang]
            ? speaker.line(lite, 'lines_busy', lang)
            : speaker.text(spec, FALLBACK_BUSY_TEXT, lang, AbortSignal.timeout(BUSY_CLOSE_CAP_MS));
          for await (const b of iter) chunks.push(b);
          const pcm = Buffer.concat(chunks);
          audioMs = pcmMs(pcm.length);
          for (const c of chunkPcm(pcm)) {
            sendWs(ws, { event: 'playAudio', media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: c.toString('base64') } });
          }
          sendWs(ws, { event: 'checkpoint', streamId, name: 'busy-1' });
        }
      } else {
        const minSpec = AgentSpec.parse({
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
        });
        const chunks: Buffer[] = [];
        for await (const b of speaker.text(minSpec, FALLBACK_BUSY_TEXT, 'en-IN', AbortSignal.timeout(BUSY_CLOSE_CAP_MS))) chunks.push(b);
        const pcm = Buffer.concat(chunks);
        audioMs = pcmMs(pcm.length);
        for (const c of chunkPcm(pcm)) {
          sendWs(ws, { event: 'playAudio', media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: c.toString('base64') } });
        }
        sendWs(ws, { event: 'checkpoint', streamId, name: 'busy-1' });
      }
      await waitPlayed('busy-1', Math.min(BUSY_CLOSE_CAP_MS, Math.max(250, audioMs + 800)));
    } catch (err) {
      logger.warn({ callId: call?.id ?? null, err: String(err) }, 'lines_busy_failed');
    } finally {
      speaker.done();
      await new Promise((r) => setTimeout(r, 40));
      if (ws.readyState <= WebSocket.OPEN) ws.close();
      if (call) {
        await deps.db.query(
          `update public.calls
           set status = 'completed',
               outcome = coalesce(outcome, 'callback'),
               ended_at = coalesce(ended_at, now()),
               metrics = jsonb_set(coalesce(metrics, '{}'::jsonb), '{busy_reason}', coalesce(metrics->'busy_reason', '"capacity"'::jsonb))
           where id = $1 and status not in ('completed','failed','busy','no_answer','canceled')`,
          [call.id],
        ).catch(() => {});
      }
    }
  }

  function handleMediaSocket(ws: WebSocket, subject: string, rawToken: string): void {
    let session: CallSession | null = null;
    let started = false;
    let closed = false;
    let callRow: CallRow | null = null;
    let transferHandedOff = false;
    let webSlot: { tenantId: string; sessionId: string } | null = null;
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
      const set = webCallsByTenant.get(webSlot.tenantId);
      set?.delete(webSlot.sessionId);
      if (set && set.size === 0) webCallsByTenant.delete(webSlot.tenantId);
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
          void startPromise.finally(() => {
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
      const tokHash = sha256Hex(rawToken);
      if (usedWebTokens.has(tokHash)) {
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'token_reused');
        return;
      }
      usedWebTokens.add(tokHash);
      while (usedWebTokens.size > MAX_USED_WEB_TOKENS) {
        const oldest = usedWebTokens.keys().next().value;
        if (oldest === undefined) break;
        usedWebTokens.delete(oldest);
      }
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
      let set = webCallsByTenant.get(ver.tenant_id);
      if (set && set.size >= MAX_WEB_CALLS_PER_TENANT) {
        sendJsonWs(ws, { event: 'error', code: 'rate_limited', message: 'At most 2 browser test calls can run at once.' });
        if (ws.readyState <= WebSocket.OPEN) ws.close(1008, 'too_many_web_calls');
        return;
      }
      const sessionId = `web-${randomUUID()}`;
      if (!set) {
        set = new Set();
        webCallsByTenant.set(ver.tenant_id, set);
      }
      set.add(sessionId);
      webSlot = { tenantId: ver.tenant_id, sessionId };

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

      let openingOverride: string | null = null;
      const transferResume = !busySubject && Boolean(claimed.metrics?.transfer_resume);
      if (transferResume) {
        openingOverride = 'team_callback';
        await deps.db.query(
          `update public.calls set metrics = coalesce(metrics, '{}'::jsonb) - 'transfer_resume' where id = $1`,
          [claimed.id],
        ).catch(() => {});
      }
      const leadContext: Record<string, string> = {};
      if (claimed.campaign_lead_id && !busySubject) {
        const [clRow] = await deps.db.query<{ context: Record<string, unknown> | null }>(
          `update public.campaign_leads
           set state = case when state = 'dialing' then 'in_call' else state end
           where id = $1 and tenant_id = $2
           returning context`,
          [claimed.campaign_lead_id, claimed.tenant_id],
        );
        if (clRow?.context) {
          for (const [k, v] of Object.entries(clRow.context)) {
            if (typeof v === 'string' && v.trim()) leadContext[k] = v;
          }
          if (clRow.context.opening === 'reconnect_opening') {
            openingOverride = 'reconnect_opening';
          }
        }
      }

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

      if (transferResume) {
        context.context = 'The transfer did not connect because nobody answered. You just played team_callback; apologise briefly and book a callback with a preferred time.';
        initialOutcome = 'callback';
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
          const cbText = brain.spec.lines.team_callback?.text[langUsed]
            ?? brain.spec.lines.team_callback?.text[brain.spec.languages[0]!]
            ?? Object.values(brain.spec.lines.team_callback?.text ?? {})[0]
            ?? '';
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
        if (!transferResume || claimed.max_seconds === null || !claimed.answered_at) {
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
        brief: '',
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
        skipAmd: transferResume || undefined,
      };

      const live = new LiveFeed(deps.realtime, claimed.tenant_id, claimed.id);
      live.state('in_progress', null);
      const pendingTurnWrites = new Set<Promise<void>>();

      const sink: CallSink = {
        turn(t: z.infer<typeof TurnRow>) {
          live.turn({ seq: t.seq, role: t.role, text: t.text, node_id: t.node_id });
          const p = deps.db.query(
            `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, node_id, interrupted, guardrail_hits, chunk_ids, latency, started_ms)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11::jsonb, $12)
             on conflict (call_id, seq) do nothing`,
            [
              claimed.tenant_id,
              claimed.id,
              t.seq,
              t.role,
              t.text,
              t.language,
              t.node_id,
              t.interrupted,
              t.guardrail_hits,
              t.facts.map((f) => f.chunk_id),
              t.latency ? JSON.stringify(t.latency) : null,
              Math.round(t.started_ms),
            ],
          )
            .then(() => undefined)
            .catch((err) => { logger.warn({ callId: claimed.id, phone: maskPhone(claimed.customer_phone), err: String(err) }, 'turn_persist_failed'); })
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
            if (pendingTurnWrites.size > 0) await Promise.allSettled([...pendingTurnWrites]);
            const recPath = `${claimed.tenant_id}/${claimed.id}.wav`;
            const rec = recorder ? await recorder.finish(deps.storage, recPath) : null;
            const metricsToSave = rec ? { ...r.metrics, peaks: rec.peaks } : r.metrics;
            await deps.db.query(
              `update public.calls
               set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else $1 end,
                   outcome = coalesce(outcome, $2),
                   ended_by = coalesce(ended_by, $3),
                   answered_by = case when answered_by in ('machine', 'ivr', 'screening') and $4 = 'human' then answered_by else $4 end,
                   language = $5,
                   fields = $6::jsonb,
                   transfer_to_e164 = $7,
                   transfer_reason = $8,
                   metrics = coalesce(metrics, '{}'::jsonb) || $9::jsonb,
                   error = coalesce(error, $10),
                   recording_path = coalesce(recording_path, $11),
                   ended_at = coalesce(ended_at, $13::timestamptz)
               where id = $12`,
              [
                r.status,
                r.outcome,
                r.ended_by,
                r.answered_by,
                r.language,
                JSON.stringify(r.fields),
                r.transfer?.to ?? null,
                r.transfer?.reason ?? null,
                JSON.stringify(metricsToSave),
                r.error,
                rec ? recPath : null,
                claimed.id,
                deps.now(),
              ],
            ).catch((err) => logger.error({ callId: claimed.id, err: String(err) }, 'call_finish_db_failed'));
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
        waitForHello: transferResume ? false : undefined,
        speed: o.speed,
        recorder: recorder ?? undefined,
        monitor,
      });

      registry.add(claimed.id, session);
      for (const ev of bufferedEvents.splice(0)) {
        dispatchToSession(session, ev);
      }
      } catch (err) {
        startSpeaker?.done();
        bufferedEvents.length = 0;
        logger.warn({ subject, err: String(err) }, 'media_start_failed');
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

  async function drain(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> {
    registry.draining = true;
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

  return { app, bootId, workerId, registry, listen, close, heartbeat, drain };
}
