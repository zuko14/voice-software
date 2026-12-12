import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as db from './db.js';
import { normalizeIndianMobile } from './phone.js';
import { placeCall, EXOTEL_STATUS } from './exotel.js';
import { CallSession } from './session.js';
import { nextTurn } from './brain.js';
import { lineAudio, textAudio, warmLines, linesReady } from './tts.js';
import { openStt } from './stt.js';

const env = process.env;
const PORT = Number(env.PORT || 3000);
const REQUIRED = ['DEEPGRAM_API_KEY', 'OPENROUTER_API_KEY', 'DASHBOARD_PASSWORD', 'STREAM_TOKEN', 'PUBLIC_URL',
  'EXOTEL_SID', 'EXOTEL_API_KEY', 'EXOTEL_API_TOKEN', 'EXOTEL_CALLER_ID', 'EXOTEL_APP_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) console.warn('[boot] missing env:', missing.join(', '));

const deps = { brain: nextTurn, lineAudio, textAudio, openStt, db };
const sessions = new Set();
const lastDial = new Map();
const MAX_ACTIVE = 5;
const NO_STREAM_MS = 90_000; // ring (30 s) + answer + flow start; no stream by then means Exotel can't reach /media
const BOOT_ID = randomUUID();

// Exotel reaches us only through PUBLIC_URL. A restarted tunnel gets a new address and every call goes silent,
// so dialling first checks that PUBLIC_URL really lands on this server. Cached for 60 s.
let publicCheck = { at: 0, ok: false };
async function publicUrlOk() {
  if (Date.now() - publicCheck.at < 60_000) return publicCheck.ok;
  let ok = false;
  try { ok = (await (await fetch(`${env.PUBLIC_URL}/healthz`, { signal: AbortSignal.timeout(5000) })).json()).boot_id === BOOT_ID; } catch {}
  publicCheck = { at: Date.now(), ok };
  return ok;
}
const html = await readFile(new URL('../public/index.html', import.meta.url));

const safeEq = (a = '', b = '') => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
function authed(req) {
  const [scheme, value] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Basic' || !value || !env.DASHBOARD_PASSWORD) return false;
  const pass = Buffer.from(value, 'base64').toString().split(':').slice(1).join(':');
  return safeEq(pass, env.DASHBOARD_PASSWORD);
}

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

async function readBody(req, limit = 64 * 1024) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('body too large'), { code: 413 }); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString();
  if ((req.headers['content-type'] ?? '').includes('json')) return raw ? JSON.parse(raw) : {};
  return Object.fromEntries(new URLSearchParams(raw));
}

async function dial(req, res) {
  const { phone: input } = await readBody(req);
  const phone = normalizeIndianMobile(input);
  if (!phone) return json(res, 400, { error: 'Enter a valid 10-digit Indian mobile number.' });
  if (await db.isDnc(phone)) return json(res, 409, { error: 'This number asked not to be called again (do-not-call list).' });
  if (Date.now() - (lastDial.get(phone) ?? 0) < 30_000) return json(res, 429, { error: 'This number was just dialled. Please wait 30 seconds.' });
  if (sessions.size >= MAX_ACTIVE) return json(res, 429, { error: 'Too many calls in progress. Try again shortly.' });
  if (!(await publicUrlOk())) return json(res, 503, { error: `PUBLIC_URL (${env.PUBLIC_URL}) does not reach this server, so the call would be silent. If your tunnel restarted, set PUBLIC_URL and the Exotel Voicebot URL to the new address, then restart the server.` });
  lastDial.set(phone, Date.now());
  const call = await db.createCall({ phone });
  try {
    const sid = await placeCall(phone, `${env.PUBLIC_URL}/exotel/status?token=${encodeURIComponent(env.STREAM_TOKEN)}`);
    await db.updateCall(call.id, { call_sid: sid, status: 'ringing' });
    // Don't leave the dashboard on "ringing" forever. Exotel's status callback, if it arrives, still overrides this.
    setTimeout(async () => {
      const c = await db.getCall(call.id).catch(() => null);
      if (c && !c.started_at && c.status === 'ringing') await db.updateCall(call.id, { status: 'failed', error: 'IRA never connected: no audio stream reached the server. If the call was answered, check the Exotel Voicebot URL.' }).catch(() => {});
    }, NO_STREAM_MS).unref();
    return json(res, 201, { id: call.id, call_sid: sid });
  } catch (e) {
    console.error('[dial]', e.message);
    await db.updateCall(call.id, { status: 'failed', error: e.message.slice(0, 500) });
    return json(res, 502, { error: `Could not place the call: ${e.message}` });
  }
}

async function exotelStatus(req, res, url) {
  if (!safeEq(url.searchParams.get('token') ?? '', env.STREAM_TOKEN ?? '')) return json(res, 403, { error: 'forbidden' });
  const b = await readBody(req);
  const sid = b.CallSid ?? b.CallSID;
  const status = EXOTEL_STATUS[String(b.Status ?? '').toLowerCase()];
  const call = sid && (await db.findCallBySid(sid));
  if (call && status) {
    const patch = {};
    if (!call.started_at) { patch.status = status; if (status !== 'completed') patch.outcome = call.outcome ?? status; } // AI never connected
    const dur = Number(b.ConversationDuration ?? b.Duration);
    if (Number.isFinite(dur) && dur > 0) patch.duration_sec = dur;
    if (Object.keys(patch).length) await db.updateCall(call.id, patch);
  }
  json(res, 200, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, boot_id: BOOT_ID, db: await db.ping().catch(() => 'down'), lines_ready: linesReady(), active_calls: sessions.size });
    if (url.pathname === '/exotel/status' && req.method === 'POST') return await exotelStatus(req, res, url);
    if (!authed(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="IRA dashboard"' }); return res.end('Login required'); }
    if (url.pathname === '/' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (url.pathname === '/api/calls' && req.method === 'GET') return json(res, 200, await db.listCalls(100));
    if (url.pathname === '/api/calls' && req.method === 'POST') return await dial(req, res);
    const m = url.pathname.match(/^\/api\/calls\/([0-9a-f-]{36})$/);
    if (m && req.method === 'GET') { const c = await db.getCall(m[1]); return c ? json(res, 200, c) : json(res, 404, { error: 'not found' }); }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[http]', req.method, url.pathname, e);
    if (!res.headersSent) json(res, e.code === 413 ? 413 : 500, { error: e.code === 413 ? 'too large' : 'internal error' });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/media') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const s = new CallSession(ws, deps, { token: env.STREAM_TOKEN, urlToken: url.searchParams.get('token') });
    sessions.add(s);
    ws.on('close', () => sessions.delete(s));
  });
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
// Render sends SIGTERM on deploy: stop taking new calls, let live calls finish (up to 25 s).
process.on('SIGTERM', async () => {
  console.log(`[shutdown] waiting for ${sessions.size} live call(s)`);
  server.close();
  for (let i = 0; i < 50 && sessions.size; i++) await new Promise((r) => setTimeout(r, 500));
  process.exit(0);
});

server.listen(PORT, async () => {
  console.log(`[boot] IRA listening on :${PORT}`);
  if (env.PUBLIC_URL && !(await publicUrlOk())) console.warn(`[boot] WARNING: PUBLIC_URL ${env.PUBLIC_URL} does not reach this server. Calls will be silent until PUBLIC_URL and the Exotel Voicebot URL point here.`);
  else if (env.PUBLIC_URL) console.log(`[boot] PUBLIC_URL reachable: ${env.PUBLIC_URL}`);
});
if (env.DEEPGRAM_API_KEY) warmLines().then((n) => console.log(`[boot] ${n} script lines cached`)).catch((e) => console.error('[boot] line warm-up failed (will retry per call):', e.message));
