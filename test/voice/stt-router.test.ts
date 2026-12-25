import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { RateCard } from '../../src/billing/cost.ts';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { Db } from '../../src/db/client.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import type { CostSink, CostTag } from '../../src/lib/deps.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { openRoutedStt } from '../../src/voice/stt/router.ts';
import type { SttEvent } from '../../src/voice/stt/types.ts';
import { getTemplate, fillTemplate } from '../../src/agents/templates/index.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ENV = loadEnv({
  SERVICE: 'voice',
  PUBLIC_WEB_URL: 'https://app.example.test',
  PUBLIC_VOICE_URL: 'https://voice.example.test',
  DATABASE_URL: 'postgres://unused',
  SUPABASE_URL: 'https://project.example.test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-test',
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  STREAM_SIGNING_KEY: 'stream-test',
  OPENROUTER_API_KEY: 'or-test',
  SARVAM_API_KEY: 'sarvam-test',
  DEEPGRAM_API_KEY: 'dg-test',
  LOG_LEVEL: 'silent',
});

const TAG: CostTag = {
  purpose: 'stt_live',
  tenantId: '11111111-1111-4111-8111-111111111111',
  callId: '22222222-2222-4222-8222-222222222222',
};

function makeSpec(languages: Array<'en-IN' | 'te-IN' | 'hi-IN'>): AgentSpec {
  const tpl = getTemplate('education')!;
  return fillTemplate(tpl, { name: 'Pace Creators', languages }).spec;
}

async function makeRateCard(): Promise<RateCard> {
  const fakeDb: Db = {
    async query<T>() {
      return [
        { provider: 'sarvam', service: 'stt', item: 'saaras:v4', unit: 'minute', price_paise: 49, price_usd_micros: null, effective_from: '2026-12-01' },
        { provider: 'deepgram', service: 'stt', item: 'flux-general-en', unit: 'minute', price_paise: null, price_usd_micros: 6500, effective_from: '2026-12-01' },
        { provider: 'deepgram', service: 'stt', item: 'nova-3', unit: 'minute', price_paise: null, price_usd_micros: 5800, effective_from: '2026-12-01' },
      ] as T[];
    },
    tx: (fn) => fn(fakeDb),
  };
  const card = new RateCard(fakeDb, () => new Date('2026-12-15T07:00:00Z'));
  await card.load();
  return card;
}

async function startMultiWs(
  onConn: (path: string, ws: WebSocket, req: IncomingMessage) => void,
  onUpgrade?: (path: string, req: IncomingMessage) => boolean,
) {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (onUpgrade && !onUpgrade(u.pathname, req)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (ws, req) => {
    ws.on('message', (data, isBinary) => {
      if (!isBinary && data.toString() === '{"type":"CloseStream"}') ws.close(1000);
    });
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    onConn(u.pathname, ws, req);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected address');
  const base = `ws://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => server.close(() => resolve()));
    });
  return {
    urls: { sarvam: `${base}/sarvam`, nova: `${base}/nova`, flux: `${base}/flux` },
    close,
  };
}

test('routes English-only to Flux and multilingual (including en-IN) to Sarvam per 05 §2.2', async (t) => {
  const hits: string[] = [];
  const srv = await startMultiWs((path, ws) => {
    hits.push(path);
    if (path === '/flux') ws.send(JSON.stringify({ type: 'TurnInfo', event: 'EndOfTurn', transcript: 'hello' }));
    if (path === '/sarvam') ws.send(JSON.stringify({ event: 'transcript.final', text: 'నమస్తే', language_code: 'te-IN' }));
  });
  t.after(() => srv.close());

  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };
  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };

  const fluxEvents: SttEvent[] = [];
  const enStream = openRoutedStt({
    spec: makeSpec(['en-IN']),
    lang: 'en-IN',
    env: ENV,
    breakers,
    costs: sink,
    cost: TAG,
    sessionId: 'sess-en',
    onEvent: (e) => fluxEvents.push(e),
    onFailover: () => assert.fail('unexpected failover'),
    urls: srv.urls,
  });

  const sarvamEvents: SttEvent[] = [];
  const multiStream = openRoutedStt({
    spec: makeSpec(['en-IN', 'te-IN']),
    lang: 'en-IN',
    env: ENV,
    breakers,
    costs: sink,
    cost: TAG,
    sessionId: 'sess-multi',
    onEvent: (e) => sarvamEvents.push(e),
    onFailover: () => assert.fail('unexpected failover'),
    urls: srv.urls,
  });

  await sleep(60);
  enStream.close();
  multiStream.close();
  await sleep(40);

  assert.deepEqual(hits, ['/flux', '/sarvam']);
  assert.ok(fluxEvents.some((e) => e.type === 'end_of_turn' && e.text === 'hello'));
  assert.ok(sarvamEvents.some((e) => e.type === 'final' && e.text === 'నమస్తే'));
});

test('after 3 failed reconnects, failover opens once, replays last 2 s of audio, and records per-connection costs', async (t) => {
  const card = await makeRateCard();
  const sarvamHits: number[] = [];
  const novaReceived: Buffer[] = [];
  let novaConns = 0;
  let sarvamAudio1 = 0;
  let onConn1Dropped!: () => void;
  const conn1Dropped = new Promise<void>((r) => { onConn1Dropped = r; });
  let onNovaReady!: () => void;
  const novaReady = new Promise<void>((r) => { onNovaReady = r; });

  const srv = await startMultiWs(
    (path, ws) => {
      if (path === '/sarvam') {
        ws.on('message', (data) => {
          const m = JSON.parse(data.toString()) as { event?: string };
          if (m.event === 'audio_input') {
            sarvamAudio1++;
            if (sarvamAudio1 === 2) {
              ws.terminate();
              onConn1Dropped();
            }
          }
        });
        return;
      }
      if (path === '/nova') {
        novaConns++;
        onNovaReady();
        ws.on('message', (data, isBinary) => {
          if (isBinary) novaReceived.push(Buffer.from(data as Buffer));
        });
      }
    },
    (path) => {
      if (path !== '/sarvam') return true;
      const attempt = sarvamHits.length + 1;
      sarvamHits.push(attempt);
      // Initial connection succeeds; 3 reconnects fail at handshake (503, 0 audio sent).
      return attempt === 1;
    },
  );
  t.after(() => srv.close());

  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };
  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };
  const failovers: Array<[string, string]> = [];
  const events: SttEvent[] = [];

  const stream = openRoutedStt({
    spec: makeSpec(['en-IN', 'te-IN']),
    lang: 'auto',
    env: ENV,
    breakers,
    costs: sink,
    cost: TAG,
    sessionId: 'call-1',
    onEvent: (e) => events.push(e),
    onFailover: (from, to) => failovers.push([from, to]),
    urls: srv.urls,
    card,
    now: () => new Date('2026-12-15T07:00:00Z'),
    reconnectDelayMs: 40,
  });

  await sleep(40);
  // Write 2 s (tags 1 and 2) on conn 1, triggering unexpected drop.
  stream.write(Buffer.alloc(16_000, 1));
  stream.write(Buffer.alloc(16_000, 2));
  await conn1Dropped;
  await sleep(15); // ensure client socket sees close and enters reconnect backoff
  // Write 1 s (tag 3) during reconnect gap -> rolling buffer now holds tags 2 & 3 (last 2 s).
  stream.write(Buffer.alloc(16_000, 3));

  // Wait for 3 failed reconnects + failover to open and receive replay.
  await novaReady;
  await sleep(30);

  assert.equal(sarvamHits.length, 4); // initial + 3 failed reconnects
  assert.equal(novaConns, 1);
  assert.deepEqual(failovers, [['sarvam', 'deepgram']]);

  const replayed = Buffer.concat(novaReceived);
  assert.equal(replayed.length, 32_000); // last 2 s replayed (tags 2 and 3, tag 1 dropped)
  assert.equal(replayed[0], 2);
  assert.equal(replayed[16_000], 3);

  // Write 1.5 s more on Nova, then close.
  stream.write(Buffer.alloc(24_000, 4));
  await sleep(40);
  stream.close();
  await sleep(40);

  // Only closed {expected:true} should reach caller (intermediate drops were absorbed).
  assert.deepEqual(events.filter((e) => e.type === 'closed'), [{ type: 'closed', expected: true }]);

  // Cost events: conn 1 (Sarvam, 2 s) + conn 5 (Nova, 3.5 s).
  // Conns 2, 3, 4 sent 0 audio -> no cost events.
  assert.equal(costs.length, 2);
  assert.equal(costs[0]!.idempotency_key, 'stt:call-1:1');
  assert.equal(costs[0]!.purpose, 'stt_live');
  assert.equal(costs[0]!.provider, 'sarvam');
  assert.equal(costs[0]!.model, 'saaras:v4');
  assert.equal(costs[0]!.quantity, 2);
  assert.equal(costs[0]!.cost_paise, Math.round((49 * (2 / 60)) * 1e4) / 1e4);
  assert.equal(costs[0]!.source, 'computed');

  assert.equal(costs[1]!.idempotency_key, 'stt:call-1:5');
  assert.equal(costs[1]!.purpose, 'stt_live');
  assert.equal(costs[1]!.provider, 'deepgram');
  assert.equal(costs[1]!.model, 'nova-3');
  assert.equal(costs[1]!.quantity, 3.5);
  assert.equal(costs[1]!.usd_micros, Math.round(5800 * (3.5 / 60)));
  assert.equal(costs[1]!.source, 'computed');
});

test('failover happens at most once per call and open breaker routes directly to failover', async (t) => {
  let novaConns = 0;
  let sarvamConns = 0;
  const srv = await startMultiWs((path, ws) => {
    if (path === '/sarvam') { sarvamConns++; return; }
    if (path === '/nova') {
      novaConns++;
      ws.close(1011); // failover also keeps failing
    }
  });
  t.after(() => srv.close());

  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };
  breakers.sarvam.fail();
  breakers.sarvam.fail();
  breakers.sarvam.fail();
  assert.equal(breakers.sarvam.state(), 'open');

  const failovers: Array<[string, string]> = [];
  const events: SttEvent[] = [];
  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };

  openRoutedStt({
    spec: makeSpec(['en-IN', 'te-IN']),
    lang: 'auto',
    env: ENV,
    breakers,
    costs: sink,
    cost: TAG,
    sessionId: 'call-2',
    onEvent: (e) => events.push(e),
    onFailover: (from, to) => failovers.push([from, to]),
    urls: srv.urls,
    reconnectDelayMs: 10,
  });

  await sleep(180);
  assert.equal(sarvamConns, 0); // skipped because sarvam breaker was open
  assert.equal(novaConns, 4); // initial failover + 3 reconnects on failover
  assert.deepEqual(failovers, [['sarvam', 'deepgram']]); // at most once
  assert.deepEqual(events.filter((e) => e.type === 'closed'), [{ type: 'closed', expected: false }]);
  assert.equal(costs.length, 0); // no audio sent = no cost event
});

test('English-only failover uses Sarvam saaras:v4 en-IN and setLanguage updates active and subsequent streams', async (t) => {
  const card = await makeRateCard();
  const sarvamMsgs: Array<Record<string, unknown>> = [];
  const sarvamUrls: string[] = [];
  let fluxConns = 0;

  const srv = await startMultiWs((path, ws, req) => {
    if (path === '/flux') {
      fluxConns++;
      ws.close(1011);
    } else if (path === '/sarvam') {
      sarvamUrls.push(req.url ?? '');
      ws.on('message', (d) => sarvamMsgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
    }
  });
  t.after(() => srv.close());

  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };
  const failovers: Array<[string, string]> = [];
  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };

  const stream = openRoutedStt({
    spec: makeSpec(['en-IN']),
    lang: 'auto',
    env: ENV,
    breakers,
    costs: sink,
    cost: TAG,
    sessionId: 'call-3',
    onEvent: () => {},
    onFailover: (from, to) => failovers.push([from, to]),
    urls: srv.urls,
    card,
    reconnectDelayMs: 10,
  });

  await sleep(180);
  assert.equal(fluxConns, 4);
  assert.deepEqual(failovers, [['deepgram', 'sarvam']]);
  assert.equal(sarvamUrls.length, 1);
  const parsed = new URL(sarvamUrls[0]!, 'http://127.0.0.1');
  assert.equal(parsed.searchParams.get('model'), 'saaras:v4');
  assert.equal(parsed.searchParams.get('language_code'), 'en-IN');

  stream.setLanguage('en-IN');
  await sleep(20);
  assert.deepEqual(sarvamMsgs, [{ event: 'config.update', language_code: 'en-IN' }]);

  stream.close();
  await sleep(30);
});

test('an open Deepgram stream follows the caller language: auto starts with the first language of the agent, a switch reopens the stream', async (t) => {
  const novaLangs: Array<string | null> = [];
  const srv = await startMultiWs((path, _ws, req) => { if (path === '/nova') novaLangs.push(new URL(req.url!, 'http://x').searchParams.get('language')); });
  t.after(() => srv.close());
  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };
  for (let i = 0; i < 3; i++) breakers.sarvam.fail();
  const events: SttEvent[] = [];
  const stream = openRoutedStt({
    spec: makeSpec(['te-IN', 'en-IN']), lang: 'auto', env: ENV, breakers, costs: { add() {}, flush: async () => {} }, cost: TAG, sessionId: 'call-lang',
    onEvent: (e) => events.push(e), onFailover: () => {}, urls: srv.urls, reconnectDelayMs: 10,
  });
  await sleep(60);
  stream.setLanguage('en-IN');
  stream.setLanguage('en-IN'); // the same again: nothing to do
  await sleep(80);
  assert.deepEqual(novaLangs, ['te', 'en']);
  assert.equal(events.length, 0, 'the session never sees the change');
  stream.close();
});

test('a caller who thinks for a while before the first word does not count as a slow provider', async (t) => {
  const srv = await startMultiWs((path, ws) => { if (path === '/sarvam') setTimeout(() => ws.send(JSON.stringify({ event: 'transcript.partial', text: 'hi' })), 20); });
  t.after(() => srv.close());
  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + (skew += 3000); // every look at the clock is 3 s later
  t.after(() => { Date.now = real; });
  for (let i = 0; i < 20; i++) {
    const s = openRoutedStt({ spec: makeSpec(['te-IN', 'en-IN']), lang: 'auto', env: ENV, breakers, costs: { add() {}, flush: async () => {} }, cost: TAG, sessionId: `c-${i}`, onEvent: () => {}, onFailover: () => {}, urls: srv.urls });
    await sleep(35);
    s.close();
  }
  assert.equal(breakers.sarvam.state(), 'closed');
});
