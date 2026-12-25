import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { Db } from '../../src/db/client.ts';
import { RateCard } from '../../src/billing/cost.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import type { CostSink, CostTag } from '../../src/lib/deps.ts';
import { makeBrain, type Brain, type Fact } from '../../src/knowledge/brain.ts';
import { verbalize } from '../../src/knowledge/verbalize.ts';
import { getTemplate, fillTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { createSarvamTts } from '../../src/voice/tts/sarvam.ts';
import { createDeepgramTts } from '../../src/voice/tts/deepgram.ts';
import { LineCache, Speaker, cacheKey } from '../../src/voice/tts/speaker.ts';

const TAG: CostTag = {
  purpose: 'tts_live',
  tenantId: '11111111-1111-4111-8111-111111111111',
  callId: '22222222-2222-4222-8222-222222222222',
};

function makeTestBrain(langs: Array<'en-IN' | 'te-IN'> = ['en-IN', 'te-IN']): Brain {
  const tpl = getTemplate('education')!;
  const { spec } = fillTemplate(tpl, { name: 'Pace Creators', languages: langs });
  spec.lines.greet = {
    text: { 'en-IN': 'Hello {name}, welcome to Pace Creators.', ...(langs.includes('te-IN') ? { 'te-IN': 'నమస్తే {name}, స్వాగతం.' } : {}) },
    who: 'engine',
  };
  const facts: Fact[] = [
    {
      id: 'fact-fee',
      class: 'verified',
      topic: 'fees',
      question: 'What is the fee?',
      content: 'Monthly fee is ₹3,500.',
      spoken: { 'en-IN': 'Monthly fee is 3500 rupees.', 'te-IN': 'నెలవారీ ఫీజు 3500 రూపాయలు.' },
      triggers: ['fee'],
      variants: [],
      embedding: null,
    },
    {
      id: 'fact-bad',
      class: 'forbidden',
      topic: 'discount',
      question: 'Discount?',
      content: 'Never offer discounts.',
      spoken: { 'en-IN': 'No discounts.' },
      triggers: [],
      variants: [],
      embedding: null,
    },
  ];
  return makeBrain({ versionId: 'v1', revision: 1, tenantId: TAG.tenantId!, agentId: 'a1', spec, actions: [] }, facts);
}

async function makeRateCard(): Promise<RateCard> {
  const db: Db = {
    async query<T>() {
      return [
        { provider: 'sarvam', service: 'tts', item: 'bulbul:v4-flash', unit: '1k_chars', price_paise: 200, price_usd_micros: null, effective_from: '2026-12-01' },
        { provider: 'sarvam', service: 'tts', item: 'bulbul:v3', unit: '1k_chars', price_paise: 300, price_usd_micros: null, effective_from: '2026-12-01' },
        { provider: 'deepgram', service: 'tts', item: 'aura-2', unit: '1k_chars', price_paise: null, price_usd_micros: 30_000, effective_from: '2026-12-01' },
      ] as T[];
    },
    tx: (fn) => fn(db),
  };
  const card = new RateCard(db, () => new Date('2026-12-15T07:00:00Z'));
  await card.load();
  return card;
}

async function collect(it: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of it) chunks.push(c);
  return Buffer.concat(chunks);
}

test('sarvamTts sends linear16 8000 Hz POST to stream endpoint and abort closes request', async (t) => {
  const seen: Array<{ url: string; method: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
  let aborted = false;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
      if (seen.length === 1) {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.write(Buffer.alloc(3200, 1));
        res.end(Buffer.alloc(1600, 2));
      } else {
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.write(Buffer.alloc(1600, 3));
        res.on('close', () => { aborted = true; });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

  const addr = server.address() as { port: number };
  const tts = createSarvamTts('sarvam-secret', { url: `http://127.0.0.1:${addr.port}/text-to-speech/stream` });

  const pcm = await collect(tts({
    text: 'నమస్తే',
    lang: 'te-IN',
    model: 'bulbul:v4-flash',
    voice: 'kavitha_te_conversation',
    pace: 1,
    signal: new AbortController().signal,
  }));
  assert.equal(pcm.length, 4800);
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.headers['api-subscription-key'], 'sarvam-secret');
  assert.deepEqual(seen[0]!.body, {
    text: 'నమస్తే',
    target_language_code: 'te-IN',
    model: 'bulbul:v4-flash',
    speaker: 'kavitha_te_conversation',
    pace: 1,
    output_audio_codec: 'linear16',
    speech_sample_rate: 8000,
  });

  // Abort mid-stream closes the HTTP request
  const ac = new AbortController();
  const got: Buffer[] = [];
  for await (const c of tts({
    text: 'Stop me',
    lang: 'en-IN',
    model: 'bulbul:v4-flash',
    voice: 'simran_en_customer',
    pace: 1,
    signal: ac.signal,
  })) {
    got.push(c);
    ac.abort();
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(got.length, 1);
  assert.equal(aborted, true);
});

test('deepgramTts sends Token header, linear16 8000 container=none', async () => {
  const calls: Array<{ url: string; auth: string; body: unknown }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse(String(init.body)) });
    return new Response(Buffer.alloc(1600, 7), { status: 200 });
  }) as unknown as typeof fetch;

  const tts = createDeepgramTts('dg-secret', { fetchFn });
  const pcm = await collect(tts({
    text: 'Hello there',
    lang: 'en-IN',
    model: 'aura-2',
    voice: 'aura-2-thalia-en',
    pace: 1,
    signal: new AbortController().signal,
  }));
  assert.equal(pcm.length, 1600);
  const u = new URL(calls[0]!.url);
  assert.equal(u.pathname, '/v1/speak');
  assert.equal(u.searchParams.get('model'), 'aura-2-thalia-en');
  assert.equal(u.searchParams.get('encoding'), 'linear16');
  assert.equal(u.searchParams.get('sample_rate'), '8000');
  assert.equal(u.searchParams.get('container'), 'none');
  assert.equal(calls[0]!.auth, 'Token dg-secret');
  assert.deepEqual(calls[0]!.body, { text: 'Hello there' });
});

test('LineCache enforces LRU size, checks memory then tts-cache bucket, and never caches person names or cut-off audio', async () => {
  const deps = fakeDeps();
  const card = await makeRateCard();
  const brain = makeTestBrain(['en-IN', 'te-IN']);
  const requests: string[] = [];
  let cutOffNext = false;

  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { text: string };
    requests.push(body.text);
    if (cutOffNext) {
      cutOffNext = false;
      return new Response(new ReadableStream({
        start(ctl) {
          ctl.enqueue(Buffer.alloc(800, 9));
          ctl.enqueue(Buffer.alloc(800, 9));
        },
      }), { status: 200 });
    }
    return new Response(Buffer.alloc(1600, 5), { status: 200 });
  }) as unknown as typeof fetch;

  // Small 3200-byte LRU: fits 2 x 1600-byte entries, 3rd evicts oldest
  const cache = new LineCache(deps.storage, 3200);
  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };
  const speaker = new Speaker({ env: deps.env, cache, breakers: {}, costs: sink, cost: TAG, sessionId: 's1', card, fetchFn });

  // 1. Line without person name -> stored in memory & bucket; 2nd call hits memory (0 requests, 0 extra cost)
  const pcm1 = await collect(speaker.line(brain, 'ack', 'en-IN'));
  assert.equal(pcm1.length, 1600);
  const ackKey = cacheKey({ text: 'Okay.', lang: 'en-IN', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 });
  assert.ok(await deps.storage.get('tts-cache', ackKey));

  const pcm2 = await collect(speaker.line(brain, 'ack', 'en-IN'));
  assert.deepEqual(pcm2, pcm1);
  assert.equal(requests.length, 1);

  // 2. Line with person's name -> NEVER written to bucket
  const pcmName = await collect(speaker.line(brain, 'greet', 'en-IN', { name: 'Ravi' }));
  assert.equal(pcmName.length, 1600);
  const nameKey = cacheKey({ text: 'Hello Ravi, welcome to Pace Creators.', lang: 'en-IN', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 });
  assert.equal(await deps.storage.get('tts-cache', nameKey), null);

  // 3. Evict 'ack' from memory LRU by caching 2 more items (still_there + ack_2), then verify 'ack' reloads from bucket without calling provider
  await collect(speaker.line(brain, 'still_there', 'en-IN'));
  await collect(speaker.line(brain, 'ack_2', 'en-IN'));
  const beforeBucketHit = requests.length;
  const pcmBucketHit = await collect(speaker.line(brain, 'ack', 'en-IN'));
  assert.equal(pcmBucketHit.length, 1600);
  assert.equal(requests.length, beforeBucketHit); // served from tts-cache bucket!

  // 4. Cut-off response (consumer breaks early) is NOT cached, but characters ARE counted
  cutOffNext = true;
  for await (const _chunk of speaker.line(brain, 'one_moment', 'en-IN')) break;
  const oneMomentKey = cacheKey({ text: 'One moment please.', lang: 'en-IN', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 });
  assert.equal(await deps.storage.get('tts-cache', oneMomentKey), null);

  // Next request for one_moment must hit provider again because cut-off was not cached
  const beforeRetry = requests.length;
  await collect(speaker.line(brain, 'one_moment', 'en-IN'));
  assert.equal(requests.length, beforeRetry + 1);

  // 5. Speaker.text() streams directly without writing to tts-cache bucket and counts chars on abort
  const acText = new AbortController();
  let textBytes = 0;
  for await (const buf of speaker.text(brain.spec, 'Hello Ravi', 'en-IN', acText.signal)) {
    textBytes += buf.length;
    acText.abort();
  }
  assert.equal(textBytes, 1600);
  const textKey = cacheKey({ text: 'Hello Ravi', lang: 'en-IN', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 });
  assert.equal(await deps.storage.get('tts-cache', textKey), null);

  // 6. done() emits one cost event per model summing all uncached chars (including cut-off) and 0 for cache hits
  speaker.done();
  speaker.done(); // idempotent
  assert.equal(costs.length, 1);
  assert.equal(costs[0]!.idempotency_key, 'tts:s1:bulbul:v4-flash');
  assert.equal(costs[0]!.purpose, 'tts_live');
  const expectedChars = requests.reduce((sum, s) => sum + s.length, 0);
  assert.equal(costs[0]!.quantity, expectedChars);
  assert.equal(costs[0]!.source, 'computed');
});

test('Speaker fact(), ready(), and failover per 05 §2.2', async () => {
  const deps = fakeDeps();
  const card = await makeRateCard();
  const enBrain = makeTestBrain(['en-IN']);
  const multiBrain = makeTestBrain(['en-IN', 'te-IN']);

  const calls: Array<{ url: string; model?: string }> = [];
  let failV4 = false;
  const fetchFn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model?: string; text: string };
    const u = new URL(url);
    const model = u.hostname.includes('deepgram') ? u.searchParams.get('model') ?? 'aura-2' : body.model;
    calls.push({ url, model });
    if (u.hostname.includes('deepgram')) return new Response(null, { status: 500 });
    if (failV4 && body.model === 'bulbul:v4-flash') return new Response(null, { status: 502 });
    return new Response(Buffer.alloc(1600, 4), { status: 200 });
  }) as unknown as typeof fetch;

  const cache = new LineCache(deps.storage);
  const costs: CostEventIn[] = [];
  const sink: CostSink = { add: (e) => { costs.push(e); }, flush: async () => {} };
  const breakers = { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') };

  // English-only: Deepgram 500 -> fails over to Sarvam (bulbul:v4-flash)
  const enSpeaker = new Speaker({ env: deps.env, cache, breakers, costs: sink, cost: TAG, sessionId: 's-en', card, fetchFn });
  assert.equal(enSpeaker.fact(enBrain, 'missing', 'en-IN'), null);
  assert.equal(enSpeaker.fact(enBrain, 'fact-bad', 'en-IN'), null);
  const factAudio = await collect(enSpeaker.fact(enBrain, 'fact-fee', 'en-IN')!);
  assert.equal(factAudio.length, 1600);
  assert.deepEqual(calls.map((c) => c.model), ['aura-2-thalia-en', 'bulbul:v4-flash']);
  assert.equal(breakers.deepgram.state(), 'closed'); // 1 failure so far
  enSpeaker.done();
  assert.equal(costs.length, 1);
  assert.equal(costs[0]!.model, 'bulbul:v4-flash');

  // Multilingual: bulbul:v4-flash 502 -> fails over to bulbul:v3
  failV4 = true;
  calls.length = 0;
  const v3Speaker = new Speaker({ env: deps.env, cache, breakers, costs: sink, cost: TAG, sessionId: 's-v3', card, fetchFn });
  const teAudio = await collect(v3Speaker.line(multiBrain, 'still_there', 'te-IN'));
  assert.equal(teAudio.length, 1600);
  assert.deepEqual(calls.map((c) => c.model), ['bulbul:v4-flash', 'bulbul:v3']);
  v3Speaker.done();
  assert.equal(costs[1]!.model, 'bulbul:v3');

  // Multilingual with open sarvam breaker: uncached fails, cached plays!
  const cachedKey = cacheKey({ text: 'సరే.', lang: 'te-IN', model: 'bulbul:v4-flash', voice: 'kavitha_te_conversation', pace: 1 });
  await cache.put(cachedKey, Buffer.alloc(800, 8));
  breakers.sarvam.fail();
  breakers.sarvam.fail();
  breakers.sarvam.fail();
  assert.equal(breakers.sarvam.state(), 'open');

  const multiSpeaker = new Speaker({ env: deps.env, cache, breakers, costs: sink, cost: TAG, sessionId: 's-multi', card, fetchFn });
  const before = calls.length;
  const cachedOut = await collect(multiSpeaker.line(multiBrain, 'ack', 'te-IN'));
  assert.equal(cachedOut.length, 800);
  assert.equal(calls.length, before); // no provider call
  await assert.rejects(() => collect(multiSpeaker.line(multiBrain, 'ack_2', 'te-IN')));

  // ready(brain, lang): false until all fixed lines (without placeholders) and facts are in memory
  const readyCache = new LineCache(deps.storage);
  const readySpeaker = new Speaker({ env: deps.env, cache: readyCache, breakers: {}, costs: sink, cost: TAG, sessionId: 's-ready' });
  assert.equal(readySpeaker.ready(enBrain, 'en-IN'), false);
  for (const l of Object.values(enBrain.spec.lines)) {
    const t = l.text['en-IN'];
    if (!t || /\{[a-z][a-z0-9_]*\}/.test(t)) continue;
    readyCache.setMem(cacheKey({ text: verbalize(t, 'en-IN', enBrain.spec), lang: 'en-IN', model: 'aura-2', voice: 'aura-2-thalia-en', pace: 1 }), Buffer.alloc(160));
  }
  assert.equal(readySpeaker.ready(enBrain, 'en-IN'), false); // fact-fee still missing
  readyCache.setMem(cacheKey({ text: 'Monthly fee is 3500 rupees.', lang: 'en-IN', model: 'aura-2', voice: 'aura-2-thalia-en', pace: 1 }), Buffer.alloc(160));
  assert.equal(readySpeaker.ready(enBrain, 'en-IN'), true);
});

const db = await makeDb();
beforeEach(async () => {
  await db.query('truncate tenants cascade');
});

test('POST /api/v1/voices/preview returns phone-quality WAV, costs 0 credits, records voice_preview cost, and limits to 60/hr', async (t) => {
  const s1 = await seedTenant(db);
  const s2 = await seedTenant(db);
  const deps = fakeDeps({ db });

  const ttsFetch = (async () => new Response(Buffer.alloc(3200, 6), { status: 200 })) as unknown as typeof fetch;
  const app = buildServer(deps, { checkReplies: true, ttsFetch });
  t.after(() => app.close());

  const [beforeCredits] = await db.query<{ monthly_left: number; extra_left: number }>(
    'select monthly_left, extra_left from subscriptions where tenant_id = $1',
    [s1.tenantId],
  );

  // Supervisor (< admin) cannot preview
  const supTok = deps.fake.signIn(s1.supervisorId);
  const forbidden = await app.inject({
    method: 'POST',
    url: '/api/v1/voices/preview',
    headers: { authorization: `Bearer ${supTok}`, 'x-tenant-id': s1.tenantId },
    payload: { language: 'te-IN', provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'kavitha_te_conversation', pace: 1, text: 'నమస్తే' },
  });
  assert.equal(forbidden.statusCode, 403);

  // Admin succeeds with audio/wav
  const adminTok = deps.fake.signIn(s1.adminId);
  const ok = await app.inject({
    method: 'POST',
    url: '/api/v1/voices/preview',
    headers: { authorization: `Bearer ${adminTok}`, 'x-tenant-id': s1.tenantId },
    payload: { language: 'te-IN', provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'kavitha_te_conversation', pace: 1, text: 'నమస్తే' },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'audio/wav');
  const wav = ok.rawPayload;
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.length, 44 + 3200);

  // Credits untouched
  const [afterCredits] = await db.query<{ monthly_left: number; extra_left: number }>(
    'select monthly_left, extra_left from subscriptions where tenant_id = $1',
    [s1.tenantId],
  );
  assert.deepEqual(afterCredits, beforeCredits);

  // Cost recorded with tts:preview:<reqId>
  assert.equal(deps.fake.costs.length, 1);
  assert.match(deps.fake.costs[0]!.idempotency_key, /^tts:preview:/);
  assert.equal(deps.fake.costs[0]!.purpose, 'voice_preview');
  assert.equal(deps.fake.costs[0]!.quantity, 6);

  // 59 more previews succeed, 61st is rate_limited; Client B still works
  for (let i = 0; i < 59; i++) {
    await db.query(`insert into audit_log(tenant_id, actor_user_id, action, target, detail) values($1,$2,'voice.preview','sarvam','{}')`, [s1.tenantId, s1.adminId]);
  }
  const limited = await app.inject({
    method: 'POST',
    url: '/api/v1/voices/preview',
    headers: { authorization: `Bearer ${adminTok}`, 'x-tenant-id': s1.tenantId },
    payload: { language: 'te-IN', provider: 'sarvam', model: 'bulbul:v4-flash', voice: 'kavitha_te_conversation', pace: 1, text: 'hello' },
  });
  assert.equal(limited.statusCode, 429);

  const bTok = deps.fake.signIn(s2.adminId);
  const bOk = await app.inject({
    method: 'POST',
    url: '/api/v1/voices/preview',
    headers: { authorization: `Bearer ${bTok}`, 'x-tenant-id': s2.tenantId },
    payload: { language: 'en-IN', provider: 'deepgram', model: 'aura-2', voice: 'aura-2-thalia-en', pace: 1, text: 'hello' },
  });
  assert.equal(bOk.statusCode, 200);
});

test('a voice that goes quiet is given up and the next one speaks; storage trouble never stops or delays speech', async () => {
  const deps = fakeDeps();
  const brain = makeTestBrain(['en-IN', 'te-IN']);
  const never = () => new Promise<never>(() => {});
  const cache = new LineCache({ ...deps.storage, get: async () => { throw new Error('storage down'); }, put: never });
  const models: string[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body)) as { model: string };
    models.push(model);
    if (models.length > 1) return new Response(Buffer.alloc(1600, 4), { status: 200 });
    return new Response(new ReadableStream({ start(c) { init.signal!.addEventListener('abort', () => c.error(init.signal!.reason)); } }), { status: 200 }); // accepted, then silence
  }) as unknown as typeof fetch;
  const speaker = new Speaker({ env: deps.env, cache, breakers: {}, costs: { add() {}, flush: async () => {} }, cost: TAG, sessionId: 's-stall', fetchFn, stallMs: 40 });
  const audio = await Promise.race([collect(speaker.line(brain, 'still_there', 'te-IN')), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  assert.equal(audio?.length, 1600);
  assert.equal(models.length, 2);
  // Storage that never answers is not waited for either.
  const slow = new LineCache({ ...deps.storage, get: never }, undefined, 40);
  assert.equal(await Promise.race([slow.get('k'), new Promise((r) => setTimeout(() => r('hung'), 1000))]), null);
});
