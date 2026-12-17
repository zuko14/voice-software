import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { openSarvam } from '../../src/voice/stt/sarvam.ts';
import type { SttEvent } from '../../src/voice/stt/types.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startWsServer(onConn: (ws: WebSocket, req: IncomingMessage) => void) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => onConn(ws, req));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected address');
  const url = `ws://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(() => server.close(() => resolve()));
    });
  return { server, wss, url, close };
}

test('openSarvam connects with Sarvam parameters, header, keyterms capped at 50, and maps events per 05 §4.1', async (t) => {
  let reqUrl = '';
  let apiKeyHeader = '';
  const srv = await startWsServer((ws, req) => {
    reqUrl = req.url ?? '';
    apiKeyHeader = String(req.headers['api-subscription-key'] ?? '');
    ws.send(JSON.stringify({ event: 'vad.speech_start' }));
    ws.send(JSON.stringify({ event: 'transcript.partial', text: 'fees enta' }));
    ws.send(JSON.stringify({ event: 'transcript.final', text: 'ఫీజు ఎంత', language_code: 'te-IN', confidence: 0.92 }));
  });
  t.after(() => srv.close());

  const keyterms = Array.from({ length: 60 }, (_, i) => `term-${i + 1}`);
  const events: SttEvent[] = [];
  const stream = openSarvam({
    model: 'saaras:v4',
    lang: 'auto',
    keyterms,
    apiKey: 'sarvam-test-key',
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  await sleep(50);
  stream.close();
  await sleep(50);

  assert.equal(apiKeyHeader, 'sarvam-test-key');
  const parsed = new URL(reqUrl, 'http://127.0.0.1');
  assert.equal(parsed.searchParams.get('model'), 'saaras:v4');
  assert.equal(parsed.searchParams.get('mode'), 'codemix');
  assert.equal(parsed.searchParams.get('encoding'), 'linear16');
  assert.equal(parsed.searchParams.get('sample_rate'), '8000');
  assert.equal(parsed.searchParams.get('language_code'), 'auto');
  const sentTerms = JSON.parse(parsed.searchParams.get('keyterms') ?? '[]') as string[];
  assert.equal(sentTerms.length, 50);
  assert.equal(sentTerms[0], 'term-1');
  assert.equal(sentTerms[49], 'term-50');

  assert.deepEqual(events, [
    { type: 'speech_start' },
    { type: 'partial', text: 'fees enta' },
    { type: 'final', text: 'ఫీజు ఎంత', confidence: 0.92, language: 'te-IN' },
    { type: 'eager_end', text: 'ఫీజు ఎంత' },
    { type: 'closed', expected: true },
  ]);
});

test('audio goes as JSON audio_input base64 at most 500 ms (8000 bytes) per frame, pre-open capped at 2 s', async (t) => {
  const frames: Array<{ event: string; audio: string }> = [];
  const srv = await startWsServer((ws) => {
    ws.on('message', (data, isBinary) => {
      assert.equal(isBinary, false);
      const msg = JSON.parse(data.toString()) as { event: string; audio: string };
      if (msg.event === 'audio_input') frames.push(msg);
    });
  });
  t.after(() => srv.close());

  const stream = openSarvam({
    model: 'saaras:v4',
    lang: 'te-IN',
    keyterms: [],
    apiKey: 'sarvam-key',
    url: srv.url,
    onEvent: () => {},
  });

  // 5 * 8,000 = 40,000 bytes (2.5 s) before open -> oldest 8,000 dropped -> 32,000 kept
  for (let tag = 1; tag <= 5; tag++) stream.write(Buffer.alloc(8000, tag));
  assert.equal(stream.seconds(), 0);

  await sleep(60);
  assert.equal(stream.seconds(), 2);

  // Send 20,000 bytes (1.25 s) in one write -> must be split into <= 8,000-byte frames (8000, 8000, 4000)
  stream.write(Buffer.alloc(20_000, 9));
  await sleep(40);

  const decoded = frames.map((f) => Buffer.from(f.audio, 'base64'));
  for (const buf of decoded) assert.ok(buf.length <= 8000, `chunk exceeded 500 ms: ${buf.length}`);
  const all = Buffer.concat(decoded);
  assert.equal(all.length, 52_000);
  assert.equal(all[0], 2);
  assert.equal(all[32_000], 9);
  assert.equal(stream.seconds(), 3.25);

  stream.close();
  stream.write(Buffer.alloc(1600, 8));
  assert.equal(stream.seconds(), 3.25);
});

test('setLanguage sends config.update without reconnecting and ping runs every 30 s', async (t) => {
  let connections = 0;
  let pings = 0;
  const messages: Array<Record<string, unknown>> = [];
  const srv = await startWsServer((ws) => {
    connections++;
    ws.on('ping', () => { pings++; });
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
  });
  t.after(() => srv.close());

  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = openSarvam({
    model: 'saaras:v4',
    lang: 'auto',
    keyterms: [],
    apiKey: 'sarvam-key',
    url: srv.url,
    onEvent: () => {},
  });

  await sleep(50);
  stream.setLanguage('hi-IN');
  t.mock.timers.tick(30_000);
  await sleep(30);
  t.mock.timers.tick(30_000);
  await sleep(30);

  assert.equal(connections, 1);
  assert.equal(pings, 2);
  assert.deepEqual(messages, [{ event: 'config.update', language_code: 'hi-IN' }]);

  stream.close();
});

test('unexpected close emits closed {expected:false} once; close while CONNECTING emits closed {expected:true}; API key never leaks', async (t) => {
  const secret = 'sarvam-secret-9999';
  let serverWs: WebSocket | null = null;
  const srv = await startWsServer((ws) => {
    serverWs = ws;
    ws.send(JSON.stringify({ event: 'error', message: `bad key ${secret}` }));
  });
  t.after(() => srv.close());

  const events: SttEvent[] = [];
  const stream = openSarvam({
    model: 'saaras:v4',
    lang: 'en-IN',
    keyterms: [],
    apiKey: secret,
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  await sleep(50);
  stream.write(Buffer.alloc(16_000));
  await sleep(30);
  serverWs!.terminate();
  await sleep(50);
  stream.close();
  await sleep(30);

  const errors = events.filter((e): e is Extract<SttEvent, { type: 'error' }> => e.type === 'error');
  assert.ok(errors.length >= 1);
  for (const e of errors) assert.equal(e.error.message.includes(secret), false);
  assert.deepEqual(events.filter((e) => e.type === 'closed'), [{ type: 'closed', expected: false }]);
  assert.equal(stream.seconds(), 1);

  const earlyEvents: SttEvent[] = [];
  const early = openSarvam({
    model: 'saaras:v4',
    lang: 'en-IN',
    keyterms: [],
    apiKey: secret,
    url: srv.url,
    onEvent: (e) => earlyEvents.push(e),
  });
  early.close();
  await sleep(50);
  assert.deepEqual(earlyEvents, [{ type: 'closed', expected: true }]);
});
