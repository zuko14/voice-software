import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { openNova } from '../../src/voice/stt/deepgram-nova.ts';
import { openFlux } from '../../src/voice/stt/deepgram-flux.ts';
import type { SttEvent } from '../../src/voice/stt/types.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const novaFixture = JSON.parse(readFileSync(new URL('../fixtures/stt/nova.json', import.meta.url), 'utf8')) as unknown[];
const fluxFixture = JSON.parse(readFileSync(new URL('../fixtures/stt/flux.json', import.meta.url), 'utf8')) as unknown[];

async function startWsServer(onConn: (ws: WebSocket, req: IncomingMessage) => void) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    ws.on('message', (data, isBinary) => {
      if (!isBinary && data.toString() === '{"type":"CloseStream"}') ws.close(1000);
    });
    onConn(ws, req);
  });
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

test('openNova connects with Nova-3 parameters and maps recorded fixture messages', async (t) => {
  let reqUrl = '';
  let authHeader = '';
  const srv = await startWsServer((ws, req) => {
    reqUrl = req.url ?? '';
    authHeader = String(req.headers.authorization ?? '');
    for (const msg of novaFixture) ws.send(JSON.stringify(msg));
  });
  t.after(() => srv.close());

  const events: SttEvent[] = [];
  const stream = openNova({
    model: 'nova-3',
    lang: 'auto',
    keyterms: ['Pace Creators', 'MVP Colony'],
    apiKey: 'dg-test-key',
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  await sleep(50);
  stream.setLanguage('te-IN');
  stream.close();
  await sleep(50);

  assert.equal(authHeader, 'Token dg-test-key');
  const parsed = new URL(reqUrl, 'http://127.0.0.1');
  assert.equal(parsed.searchParams.get('model'), 'nova-3');
  assert.equal(parsed.searchParams.get('language'), 'multi');
  assert.equal(parsed.searchParams.get('encoding'), 'linear16');
  assert.equal(parsed.searchParams.get('sample_rate'), '8000');
  assert.equal(parsed.searchParams.get('channels'), '1');
  assert.equal(parsed.searchParams.get('interim_results'), 'true');
  assert.equal(parsed.searchParams.get('vad_events'), 'true');
  assert.deepEqual(parsed.searchParams.getAll('keyterm'), ['Pace Creators', 'MVP Colony']);

  assert.deepEqual(events, [
    { type: 'speech_start' },
    { type: 'partial', text: 'yes I stay' },
    { type: 'final', text: 'yes I stay in', confidence: 0.94, language: 'en-IN' },
    { type: 'final', text: 'MVP Colony', confidence: 0.97, language: 'en-IN' },
    { type: 'eager_end', text: 'MVP Colony' },
    { type: 'final', text: 'ఫీజు ఎంత', confidence: 0.91, language: 'te-IN' },
    { type: 'eager_end', text: 'ఫీజు ఎంత' },
    { type: 'closed', expected: true },
  ]);
});

test('openFlux omits keyterm (V-08) and maps TurnInfo fixture events per 05 §4.1', async (t) => {
  let reqUrl = '';
  let authHeader = '';
  const srv = await startWsServer((ws, req) => {
    reqUrl = req.url ?? '';
    authHeader = String(req.headers.authorization ?? '');
    for (const msg of fluxFixture) ws.send(JSON.stringify(msg));
  });
  t.after(() => srv.close());

  const events: SttEvent[] = [];
  const stream = openFlux({
    model: 'flux-general-en',
    lang: 'en-IN',
    keyterms: ['Pace Creators', 'Vizag'],
    apiKey: 'dg-flux-key',
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  await sleep(50);
  stream.close();
  await sleep(50);

  assert.equal(authHeader, 'Token dg-flux-key');
  const parsed = new URL(reqUrl, 'http://127.0.0.1');
  assert.equal(parsed.searchParams.get('model'), 'flux-general-en');
  assert.equal(parsed.searchParams.get('encoding'), 'linear16');
  assert.equal(parsed.searchParams.get('sample_rate'), '8000');
  assert.ok(parsed.searchParams.get('eager_eot_threshold'));
  assert.equal(parsed.searchParams.has('keyterm'), false);

  assert.deepEqual(events, [
    { type: 'speech_start' },
    { type: 'partial', text: 'what are your' },
    { type: 'eager_end', text: 'what are your batch timings' },
    { type: 'resumed' },
    { type: 'end_of_turn', text: 'what are your batch timings for kids' },
    { type: 'closed', expected: true },
  ]);
});

test('audio written before socket opens keeps at most 2 s and drops oldest', async (t) => {
  const received: Buffer[] = [];
  const srv = await startWsServer((ws) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) received.push(Buffer.from(data as Buffer));
    });
  });
  t.after(() => srv.close());

  const stream = openNova({
    model: 'nova-3',
    lang: 'en-IN',
    keyterms: [],
    apiKey: 'dg-key',
    url: srv.url,
    onEvent: () => {},
  });

  // Write 5 chunks * 8,000 bytes = 40,000 bytes (2.5 s) before the socket opens.
  for (let tag = 1; tag <= 5; tag++) {
    stream.write(Buffer.alloc(8000, tag));
  }
  assert.equal(stream.seconds(), 0); // nothing sent until socket opens

  await sleep(60);
  const all = Buffer.concat(received);
  assert.equal(all.length, 32_000); // max 2 s kept (8 kHz * 2 bytes * 2 s)
  assert.equal(all[0], 2); // chunk 1 dropped
  assert.equal(all[8000], 3);
  assert.equal(all[16000], 4);
  assert.equal(all[24000], 5);
  assert.equal(stream.seconds(), 2);

  stream.write(Buffer.alloc(8000, 6));
  await sleep(30);
  assert.equal(stream.seconds(), 2.5);

  stream.close();
  stream.write(Buffer.alloc(1600, 7)); // ignored after close
  assert.equal(stream.seconds(), 2.5);
});

test('keep-alive sends JSON KeepAlive on Nova and WS ping on Flux every 4000 ms', async (t) => {
  const novaTexts: string[] = [];
  const fluxTexts: string[] = [];
  let fluxPings = 0;

  const novaSrv = await startWsServer((ws) => {
    ws.on('message', (data, isBinary) => {
      if (!isBinary) novaTexts.push(data.toString());
    });
  });
  const fluxSrv = await startWsServer((ws) => {
    ws.on('message', (data, isBinary) => {
      if (!isBinary) fluxTexts.push(data.toString());
    });
    ws.on('ping', () => { fluxPings++; });
  });
  t.after(async () => {
    await novaSrv.close();
    await fluxSrv.close();
  });

  t.mock.timers.enable({ apis: ['setInterval'] });
  const nova = openNova({ model: 'nova-3', lang: 'en-IN', keyterms: [], apiKey: 'k1', url: novaSrv.url, onEvent: () => {} });
  const flux = openFlux({ model: 'flux-general-en', lang: 'en-IN', keyterms: [], apiKey: 'k2', url: fluxSrv.url, onEvent: () => {} });

  await sleep(50);
  t.mock.timers.tick(4000);
  await sleep(30);
  t.mock.timers.tick(4000);
  await sleep(30);

  assert.deepEqual(novaTexts, ['{"type":"KeepAlive"}', '{"type":"KeepAlive"}']);
  assert.equal(fluxTexts.length, 0);
  assert.equal(fluxPings, 2);

  nova.close();
  flux.close();
  await sleep(30);
  assert.ok(novaTexts.includes('{"type":"CloseStream"}'));
  assert.ok(fluxTexts.includes('{"type":"CloseStream"}'));
});

test('unexpected close emits closed {expected:false} once and seconds() remains readable', async (t) => {
  let serverSocket: WebSocket | null = null;
  const srv = await startWsServer((ws) => {
    serverSocket = ws;
  });
  t.after(() => srv.close());

  const events: SttEvent[] = [];
  const stream = openFlux({
    model: 'flux-general-en',
    lang: 'en-IN',
    keyterms: [],
    apiKey: 'dg-secret',
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  await sleep(40);
  stream.write(Buffer.alloc(16_000)); // 1.0 s
  await sleep(30);
  assert.equal(stream.seconds(), 1);

  serverSocket!.terminate();
  await sleep(50);
  stream.close(); // calling close after unexpected drop must not emit a second closed event
  await sleep(30);

  const closedEvents = events.filter((e) => e.type === 'closed');
  assert.deepEqual(closedEvents, [{ type: 'closed', expected: false }]);
  assert.equal(stream.seconds(), 1);
});

test('API key never appears in emitted errors or logs', async (t) => {
  const secret = 'dg-super-secret-api-key-99999';
  const srv = await startWsServer((ws) => {
    ws.send(JSON.stringify({ type: 'Error', message: `invalid credentials for Token ${secret}` }));
    ws.close(1008);
  });
  t.after(() => srv.close());

  const errors: Error[] = [];
  const stream = openNova({
    model: 'nova-3',
    lang: 'en-IN',
    keyterms: [],
    apiKey: secret,
    url: srv.url,
    onEvent: (e) => {
      if (e.type === 'error') errors.push(e.error);
    },
  });

  await sleep(50);
  stream.close();
  assert.ok(errors.length >= 1);
  for (const err of errors) {
    assert.equal(err.message.includes(secret), false);
    assert.equal((err.stack ?? '').includes(secret), false);
  }

  // Also test connection-level failure with a key in URL/headers
  const connErrors: Error[] = [];
  const badStream = openFlux({
    model: 'flux-general-en',
    lang: 'en-IN',
    keyterms: [],
    apiKey: secret,
    url: `ws://127.0.0.1:1/?token=${secret}`,
    onEvent: (e) => {
      if (e.type === 'error') connErrors.push(e.error);
    },
  });
  await sleep(80);
  badStream.close();
  for (const err of connErrors) {
    assert.equal(err.message.includes(secret), false);
    assert.equal((err.stack ?? '').includes(secret), false);
  }
});

test('close() while CONNECTING emits closed {expected:true} once without error', async (t) => {
  const srv = await startWsServer(() => {});
  t.after(() => srv.close());

  const events: SttEvent[] = [];
  const stream = openNova({
    model: 'nova-3',
    lang: 'en-IN',
    keyterms: [],
    apiKey: 'dg-key',
    url: srv.url,
    onEvent: (e) => events.push(e),
  });

  stream.write(Buffer.alloc(320));
  stream.close();
  await sleep(50);

  assert.deepEqual(events, [{ type: 'closed', expected: true }]);
  assert.equal(stream.seconds(), 0);
});

test('a server that accepts the connection but never finishes the handshake is given up after 3 s', async (t) => {
  const { createServer } = await import('node:net');
  const { openSarvam } = await import('../../src/voice/stt/sarvam.ts');
  const srv = createServer(() => {});
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); });
  const url = `ws://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const closed = [openNova, openSarvam].map((open) => new Promise((resolve) => {
    open({ model: '', lang: 'en-IN', keyterms: [], apiKey: 'k', url, onEvent: (e) => { if (e.type === 'closed') resolve(e.expected); } });
  }));
  const r = await Promise.race([Promise.all(closed), new Promise((res) => setTimeout(() => res('hung'), 5000))]);
  assert.deepEqual(r, [false, false]);
});
