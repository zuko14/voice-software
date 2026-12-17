import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { z } from 'zod';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { CostTag } from '../../src/lib/deps.ts';
import { log } from '../../src/lib/log.ts';
import { createLlm } from '../../src/llm/openrouter.ts';
import { fakeDeps } from '../helpers/fakes.ts';

const TAG: CostTag = { purpose: 'voice_turn', tenantId: '11111111-1111-4111-8111-111111111111', callId: '22222222-2222-4222-8222-222222222222' };
const enc = new TextEncoder();
const sseLine = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const delta = (text: string, id = 'gen-1') => sseLine({ id, model: 'anthropic/claude-haiku-5.5', choices: [{ delta: { content: text } }] });
const last = (cost: number | undefined, id = 'gen-1') => sseLine({ id, model: 'anthropic/claude-haiku-5.5', choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 }, ...(cost === undefined ? {} : { cost }) } });

type Call = { url: string; method: string; headers: Record<string, string>; body: any; signal?: AbortSignal | null };
function harness(responses: Array<(c: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const costs: CostEventIn[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const c: Call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined, signal: init.signal };
    calls.push(c);
    const next = responses.shift();
    if (!next) throw new Error('unscripted fetch');
    return next(c);
  }) as unknown as typeof fetch;
  const llm = createLlm(fakeDeps().env, { add: (e) => { costs.push(e); }, flush: async () => {} }, fetchFn);
  return { llm, calls, costs };
}

const body = (chunks: string[]) => new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const jsonRes = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
async function collect(it: AsyncIterable<string>) { let s = ''; for await (const x of it) s += x; return s; }
const SCHEMA = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
const opts = (extra = {}) => ({ models: ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna'], messages: [{ role: 'system' as const, content: 'You are IRA.', cache: true }, { role: 'user' as const, content: 'hi' }], schema: SCHEMA, maxTokens: 300, signal: new AbortController().signal, cost: TAG, ...extra });

test('stream sends the prototype request: strict schema, reasoning off, latency sort, cache marker on the system block', async () => {
  const h = harness([() => body([delta('{"a":"x"}'), last(0.00021), 'data: [DONE]\n\n'])]);
  await collect(h.llm.stream(opts()));
  const c = h.calls[0]!;
  assert.equal(c.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(c.headers.Authorization, 'Bearer or-test');
  assert.equal(c.body.stream, true);
  assert.deepEqual(c.body.models, ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna']);
  assert.deepEqual(c.body.response_format, { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema: SCHEMA } });
  assert.deepEqual(c.body.reasoning, { effort: 'none' });
  assert.deepEqual(c.body.provider, { sort: 'latency', require_parameters: true });
  assert.equal(c.body.max_tokens, 300);
  assert.deepEqual(c.body.messages[0].content, [{ type: 'text', text: 'You are IRA.', cache_control: { type: 'ephemeral' } }]);
  assert.equal(c.body.messages[1].content, 'hi'); // no cache flag, no marker
  assert.equal(c.body.messages[0].cache, undefined);
});

test('images go as data URLs', async () => {
  const h = harness([() => body([delta('{"a":"x"}'), last(0.0001), 'data: [DONE]\n\n'])]);
  await collect(h.llm.stream(opts({ messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, { type: 'image', base64: 'QUJD', mime: 'image/png' }] }] })));
  assert.deepEqual(h.calls[0]!.body.messages[0].content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
});

test('SSE: a line split across chunks, a comment line and [DONE] are handled', async () => {
  const whole = delta('{"a":') + delta('"hello"}');
  const cut = whole.indexOf('"content"') + 4; // the middle of a line
  const h = harness([() => body([': OPENROUTER PROCESSING\n\n', whole.slice(0, cut), whole.slice(cut), ': keep-alive\r\n', last(0.0002), 'data: [DONE]\n\n', 'data: {"never":"read"}\n\n'])]);
  assert.equal(await collect(h.llm.stream(opts())), '{"a":"hello"}');
});

test('the last event becomes one cost event keyed openrouter:<generation id>, and onUsage sees the same numbers', async () => {
  const h = harness([() => body([delta('{"a":"x"}'), last(0.000213), 'data: [DONE]\n\n'])]);
  const seen: unknown[] = [];
  await collect(h.llm.stream(opts({ onUsage: (u: unknown) => seen.push(u) })));
  assert.equal(h.costs.length, 1);
  const e = h.costs[0]!;
  assert.equal(e.idempotency_key, 'openrouter:gen-1');
  assert.equal(e.provider, 'openrouter'); assert.equal(e.service, 'llm'); assert.equal(e.purpose, 'voice_turn');
  assert.equal(e.tenant_id, TAG.tenantId); assert.equal(e.call_id, TAG.callId);
  assert.equal(e.model, 'anthropic/claude-haiku-5.5');
  assert.equal(e.usd_micros, 213); assert.equal(e.cost_paise ?? null, null);
  assert.equal(e.source, 'provider_reported');
  assert.deepEqual([e.tokens_in, e.tokens_cached, e.tokens_out], [120, 100, 7]);
  assert.equal(seen.length, 1);
  const u = seen[0]! as { in: number; cached_in: number; out: number; model: string; usd_micros: number | null; ms: number };
  assert.deepEqual([u.in, u.cached_in, u.out, u.model, u.usd_micros], [120, 100, 7, 'anthropic/claude-haiku-5.5', 213]);
  assert.ok(u.ms >= 0);
});

test('with onCost the caller gets the event and the sink gets nothing', async () => {
  const h = harness([() => body([delta('{"a":"x"}'), last(0.0001), 'data: [DONE]\n\n'])]);
  const got: CostEventIn[] = [];
  await collect(h.llm.stream(opts({ onCost: (e: CostEventIn) => got.push(e) })));
  assert.equal(got.length, 1);
  assert.equal(got[0]!.idempotency_key, 'openrouter:gen-1');
  assert.equal(h.costs.length, 0);
});

test('abort closes the HTTP connection, ends the stream quietly, and stores an estimated event with the same key', async () => {
  const ac = new AbortController();
  const h = harness([(c) => new Response(new ReadableStream({
    start(ctl) { ctl.enqueue(enc.encode(delta('{"a":"par'))); c.signal?.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError'))); },
  }), { status: 200 })]);
  let got = '';
  for await (const d of h.llm.stream(opts({ signal: ac.signal }))) { got += d; ac.abort(); }
  assert.equal(got, '{"a":"par');
  assert.equal(h.calls[0]!.signal?.aborted, true); // the signal is the fetch signal, so the socket is closed
  assert.equal(h.costs.length, 1);
  assert.equal(h.costs[0]!.idempotency_key, 'openrouter:gen-1');
  assert.equal(h.costs[0]!.source, 'estimated');
});

test('a consumer that stops reading cancels the body and also leaves an estimated event', async () => {
  let cancelled = false;
  const h = harness([() => new Response(new ReadableStream({
    start(ctl) { ctl.enqueue(enc.encode(delta('{"a":"x'))); },
    cancel() { cancelled = true; },
  }), { status: 200 })]);
  for await (const _ of h.llm.stream(opts())) break;
  assert.equal(cancelled, true);
  assert.equal(h.costs[0]!.source, 'estimated');
  assert.equal(h.costs[0]!.idempotency_key, 'openrouter:gen-1');
});

test('a reply without usage.cost is estimated, and logged once per model', async () => {
  const warn = mock.method(log, 'warn', () => {});
  try {
    const h = harness([() => body([delta('{"a":"x"}'), last(undefined), 'data: [DONE]\n\n']), () => body([delta('{"a":"y"}', 'gen-2'), last(undefined, 'gen-2'), 'data: [DONE]\n\n'])]);
    await collect(h.llm.stream(opts()));
    await collect(h.llm.stream(opts()));
    assert.equal(h.costs.length, 2);
    assert.equal(h.costs[0]!.source, 'estimated');
    assert.equal(h.costs[0]!.idempotency_key, 'openrouter:gen-1');
    assert.equal(h.costs[0]!.tokens_in, 120);
    const noCost = warn.mock.calls.filter((c) => JSON.stringify(c.arguments).includes('no_usage_cost'));
    assert.equal(noCost.length, 1);
  } finally { warn.mock.restore(); }
});

test('one retry on a 503 before any text; a 4xx is not retried', async () => {
  const h = harness([() => jsonRes({ error: { message: 'down' } }, 503), () => body([delta('{"a":"x"}'), last(0.0001), 'data: [DONE]\n\n'])]);
  assert.equal(await collect(h.llm.stream(opts())), '{"a":"x"}');
  assert.equal(h.calls.length, 2);
  const bad = harness([() => jsonRes({ error: { message: 'bad' } }, 400)]);
  await assert.rejects(collect(bad.llm.stream(opts())));
  assert.equal(bad.calls.length, 1);
});

test('HTTP 402 logs provider_no_money and counts against the breaker: after 3 the client stops calling', async () => {
  const error = mock.method(log, 'error', () => {});
  try {
    const h = harness([() => jsonRes({ error: { message: 'credits' } }, 402), () => jsonRes({ error: {} }, 402), () => jsonRes({ error: {} }, 402)]);
    for (let i = 0; i < 3; i++) await assert.rejects(collect(h.llm.stream(opts())));
    assert.equal(h.calls.length, 3); // 402 is never retried
    assert.ok(error.mock.calls.some((c) => JSON.stringify(c.arguments).includes('provider_no_money')));
    await assert.rejects(collect(h.llm.stream(opts())), /unavailable|breaker/i);
    assert.equal(h.calls.length, 3); // breaker open: no fourth request
  } finally { error.mock.restore(); }
});

const ok = (content: string, id: string, cost = 0.0003) => jsonRes({ id, model: 'anthropic/claude-haiku-5.5', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 }, cost } });
const S = z.object({ n: z.number() });

test('json returns the parsed value, the usage and one cost event', async () => {
  const h = harness([() => ok('{"n":4}', 'gen-j1')]);
  const r = await h.llm.json({ models: ['m/a'], messages: [{ role: 'user', content: 'x' }], schema: S, maxTokens: 50, cost: TAG });
  assert.deepEqual(r.value, { n: 4 });
  assert.equal(r.usage.usd_micros, 300);
  assert.equal(h.calls[0]!.body.stream ?? false, false);
  assert.equal(h.calls[0]!.body.response_format.json_schema.strict, true);
  assert.deepEqual(h.costs.map((e) => e.idempotency_key), ['openrouter:gen-j1']);
});

test('json retries once when validation fails, sends the validation message back, and pays twice', async () => {
  const h = harness([() => ok('{"n":"four"}', 'gen-j1'), () => ok('{"n":4}', 'gen-j2')]);
  const r = await h.llm.json({ models: ['m/a'], messages: [{ role: 'user', content: 'x' }], schema: S, maxTokens: 50, cost: TAG });
  assert.deepEqual(r.value, { n: 4 });
  assert.equal(h.calls.length, 2);
  const second = h.calls[1]!.body.messages;
  assert.equal(second.at(-2).role, 'assistant');
  assert.equal(second.at(-2).content, '{"n":"four"}');
  assert.equal(second.at(-1).role, 'user');
  assert.match(second.at(-1).content, /n/); // names the failing field
  assert.deepEqual(h.costs.map((e) => e.idempotency_key), ['openrouter:gen-j1', 'openrouter:gen-j2']);
});

test('json gives up after the one retry', async () => {
  const h = harness([() => ok('not json', 'g1'), () => ok('{"n":"x"}', 'g2')]);
  await assert.rejects(h.llm.json({ models: ['m/a'], messages: [{ role: 'user', content: 'x' }], schema: S, maxTokens: 50, cost: TAG }));
  assert.equal(h.calls.length, 2);
  assert.equal(h.costs.length, 2);
});

test('embed batches by 64 and returns unit vectors of length 1024 in input order', async () => {
  const vec = (k: number) => Array.from({ length: 1024 }, (_, i) => (i === k % 1024 ? 3 : 0)); // length 3 before scaling
  const reply = (start: number, n: number, id: string) => () => jsonRes({ id, model: 'baai/bge-m3', data: Array.from({ length: n }, (_, i) => ({ object: 'embedding', index: i, embedding: vec(start + i) })).reverse(), usage: { prompt_tokens: n, total_tokens: n, cost: 0.00001 } });
  const h = harness([reply(0, 64, 'emb-1'), reply(64, 64, 'emb-2'), reply(128, 2, 'emb-3')]);
  const out = await h.llm.embed(Array.from({ length: 130 }, (_, i) => `t${i}`), { ...TAG, purpose: 'query_embed' });
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.calls.map((c) => c.body.input.length), [64, 64, 2]);
  assert.equal(h.calls[0]!.url, 'https://openrouter.ai/api/v1/embeddings');
  assert.equal(h.calls[0]!.body.model, 'baai/bge-m3');
  assert.equal(out.length, 130);
  for (const [i, v] of out.entries()) {
    assert.equal(v.length, 1024);
    assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-5);
    assert.equal(v[i % 1024], 1); // the vector for text i is the one the server sent for index i
  }
  assert.deepEqual(h.costs.map((e) => [e.idempotency_key, e.service, e.purpose]), [['openrouter:emb-1', 'embedding', 'query_embed'], ['openrouter:emb-2', 'embedding', 'query_embed'], ['openrouter:emb-3', 'embedding', 'query_embed']]);
});

test('embed rejects a vector of the wrong size instead of storing it', async () => {
  const h = harness([() => jsonRes({ id: 'e', data: [{ object: 'embedding', index: 0, embedding: [1, 2, 3] }], usage: { prompt_tokens: 1, total_tokens: 1 } })]);
  await assert.rejects(h.llm.embed(['a'], TAG), /1024/);
});

test('generationCost reads an earlier request; not known yet is null', async () => {
  const h = harness([() => jsonRes({ data: { id: 'gen-1', total_cost: 0.000456 } }), () => jsonRes({ error: { message: 'not found' } }, 404)]);
  assert.equal(await h.llm.generationCost('gen-1'), 456);
  assert.equal(await h.llm.generationCost('gen-2'), null);
  assert.match(h.calls[0]!.url, /\/generation\?id=gen-1$/);
});
