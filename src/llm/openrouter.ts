import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CostEventIn } from '../contracts/billing.ts';
import type { CostSink, CostTag, Llm, Msg, Usage } from '../lib/deps.ts';
import type { Env } from '../lib/env.ts';
import { AppError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { Breaker } from './breaker.ts';

export type { Llm, Msg, Usage };

const BASE = 'https://openrouter.ai/api/v1';
const EMBED_BATCH = 64;
const EMBED_DIMS = 1024;
const JSON_TIMEOUT_MS = 8000; // from the prototype

type WireUsage = { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; cost?: number };
type Chunk = { id?: string; model?: string; error?: { message?: string }; usage?: WireUsage; choices?: Array<{ delta?: { content?: string } }> };

function toWire(m: Msg) {
  if (typeof m.content === 'string' && !m.cache) return { role: m.role, content: m.content };
  const parts: Array<Record<string, unknown>> = typeof m.content === 'string' ? [{ type: 'text', text: m.content }]
    : m.content.map((p) => (p.type === 'text' ? { ...p } : { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.base64}` } }));
  const at = parts.findLastIndex((p) => p.type === 'text');
  if (m.cache && at >= 0) parts[at] = { ...parts[at], cache_control: { type: 'ephemeral' } }; // Anthropic needs it; OpenAI caches the same prefix by itself
  return { role: m.role, content: parts };
}

function chatBody(o: { models: string[]; messages: Msg[]; maxTokens: number; batch?: boolean }, schema: object, stream: boolean) {
  return {
    models: o.models,
    messages: o.messages.map(toWire),
    response_format: { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } },
    reasoning: { effort: 'none' }, // a phone turn cannot wait for reasoning
    max_tokens: o.maxTokens,
    provider: { sort: o.batch ? 'price' : 'latency', require_parameters: true },
    ...(stream ? { stream: true } : {}),
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createLlm(env: Env, costs: CostSink, fetchFn: typeof fetch = fetch): Llm {
  const breaker = new Breaker('openrouter');
  const headers = { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'X-Title': 'voice platform' };
  const warned = new Set<string>();

  // One POST with one retry (5xx, 429, network). A caller's own abort is not a provider failure.
  async function post(path: string, body: unknown, o: { signal?: AbortSignal; timeoutMs?: number }): Promise<Response> {
    if (!breaker.allow()) throw new AppError('provider_error', 'llm unavailable: breaker open');
    const signals = [o.signal, o.timeoutMs ? AbortSignal.timeout(o.timeoutMs) : undefined].filter((s): s is AbortSignal => !!s);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    for (let attempt = 0; ; attempt++) {
      let retry: boolean;
      try {
        const res = await fetchFn(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal });
        if (res.ok) return res;
        await res.body?.cancel().catch(() => {}); // the error text is never passed on: it can carry account details
        if (res.status === 402) log.error({ status: 402 }, 'provider_no_money');
        if (res.status === 402 || res.status === 429 || res.status >= 500) breaker.fail();
        if (res.status !== 429 && res.status < 500) throw new AppError('provider_error', `openrouter ${res.status}`);
        retry = true;
        if (res.status === 429 && attempt > 0) throw new AppError('rate_limited', 'openrouter 429');
        if (attempt > 0) throw new AppError('provider_error', `openrouter ${res.status}`);
      } catch (e) {
        if (e instanceof AppError) throw e;
        if (o.signal?.aborted) throw e;
        breaker.fail();
        if (attempt > 0 || !(e instanceof TypeError)) throw new AppError('provider_error', 'openrouter request failed');
        retry = true;
      }
      if (!retry || breaker.state() !== 'closed') throw new AppError('provider_error', 'llm unavailable: breaker open');
    }
  }

  function costEvent(tag: CostTag, service: 'llm' | 'embedding', id: string | undefined, model: string, u: WireUsage | undefined, why: string): CostEventIn {
    const reported = typeof u?.cost === 'number';
    if (u && !reported && !warned.has(model)) { warned.add(model); log.warn({ model }, 'llm_no_usage_cost'); }
    return {
      idempotency_key: `openrouter:${id ?? `noid-${randomUUID()}`}`,
      tenant_id: tag.tenantId, call_id: tag.callId ?? null, campaign_id: tag.campaignId ?? null, agent_id: tag.agentId ?? null,
      provider: 'openrouter', service, purpose: tag.purpose, model,
      tokens_in: u?.prompt_tokens ?? 0, tokens_cached: u?.prompt_tokens_details?.cached_tokens ?? 0, tokens_out: u?.completion_tokens ?? 0,
      // shortcut: an estimate is 0 dollars with the reason in raw_amount; the owner sees it as unpriced until generationCost fills it in (V-27, P5-10)
      cost_paise: null, usd_micros: reported ? Math.round((u as WireUsage).cost! * 1e6) : 0,
      source: reported ? 'provider_reported' : 'estimated', raw_amount: reported ? null : why,
      occurred_at: new Date().toISOString(),
    };
  }

  const usageOf = (u: WireUsage, model: string, ms: number): Usage =>
    ({ in: u.prompt_tokens ?? 0, cached_in: u.prompt_tokens_details?.cached_tokens ?? 0, out: u.completion_tokens ?? 0, model, ms, usd_micros: typeof u.cost === 'number' ? Math.round(u.cost * 1e6) : null });

  return {
    async *stream(o) {
      const t0 = Date.now();
      const emit = o.onCost ?? ((e: CostEventIn) => costs.add(e));
      let res: Response;
      try { res = await post('/chat/completions', chatBody(o, o.schema, true), { signal: o.signal }); } catch (e) { if (o.signal.aborted) return; throw e; }
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let id: string | undefined;
      let model = o.models[0] ?? '';
      let usage: WireUsage | undefined;
      let settled = false;
      let reported = false;
      const report = () => { if (!reported) { reported = true; breaker.ok(Date.now() - t0); } }; // first byte, or the end if there was none
      try {
        for (let eof = false; !eof;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try { chunk = await reader.read(); } catch (e) { if (o.signal.aborted) break; breaker.fail(); reported = true; throw new AppError('provider_error', `llm stream broke: ${errText(e)}`); }
          eof = chunk.done;
          buf += chunk.done ? '\n' : dec.decode(chunk.value, { stream: true });
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue; // blank lines and ": keep-alive" comments
            const data = line.slice(5).trim();
            if (data === '[DONE]') { eof = true; break; }
            const j = JSON.parse(data) as Chunk;
            id ??= j.id;
            model = j.model ?? model;
            if (j.error) { breaker.fail(); reported = true; throw new AppError('provider_error', 'llm stream error'); }
            if (j.usage) usage = j.usage;
            const text = j.choices?.[0]?.delta?.content;
            if (text) { report(); yield text; }
          }
        }
        if (id && usage) { settled = true; emit(costEvent(o.cost, 'llm', id, model, usage, 'no usage.cost in the reply')); o.onUsage?.(usageOf(usage, model, Date.now() - t0)); }
      } finally {
        // stopped early (abort, consumer left, error): the provider may still bill what it generated
        if (!settled && id) emit(costEvent(o.cost, 'llm', id, model, undefined, 'stopped before the usage event'));
        await reader.cancel().catch(() => {}); // closes the HTTP connection
        report();
      }
    },

    async json(o) {
      const schema = z.toJSONSchema(o.schema, { target: 'draft-7' }) as Record<string, unknown>;
      delete schema.$schema;
      let messages = o.messages;
      for (let attempt = 0; ; attempt++) {
        const t0 = Date.now();
        const res = await post('/chat/completions', chatBody({ ...o, messages }, schema, false), { timeoutMs: o.timeoutMs ?? (o.batch ? 30_000 : JSON_TIMEOUT_MS) });
        const j = (await res.json().catch(() => null)) as (Chunk & { choices?: Array<{ message?: { content?: string } }> }) | null;
        breaker.ok(null); // the time to a whole reply is not a first-byte time
        if (!j || j.error) throw new AppError('provider_error', 'llm bad response');
        const model = j.model ?? o.models[0] ?? '';
        const u = j.usage ?? {};
        costs.add(costEvent(o.cost, 'llm', j.id, model, u, 'no usage.cost in the reply'));
        const usage = usageOf(u, model, Date.now() - t0);
        const content = j.choices?.[0]?.message?.content ?? '';
        let why: string;
        try {
          const r = o.schema.safeParse(JSON.parse(content));
          if (r.success) return { value: r.data, usage };
          why = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
        } catch { why = 'the reply was not valid JSON'; }
        if (attempt > 0) throw new AppError('provider_error', 'llm reply did not match the schema');
        messages = [...o.messages, { role: 'assistant', content }, { role: 'user', content: `Your reply was rejected: ${why}. Reply again with JSON that matches the schema.` }];
      }
    },

    async embed(texts, tag, signal) {
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const res = await post('/embeddings', { model: env.EMBED_MODEL, input: batch }, { signal, timeoutMs: 10_000 });
        breaker.ok(null);
        const j = (await res.json()) as { id?: string; model?: string; data?: Array<{ index: number; embedding: number[] }>; usage?: WireUsage };
        const data = [...(j.data ?? [])].sort((a, b) => a.index - b.index);
        if (data.length !== batch.length) throw new AppError('provider_error', 'embedding count does not match');
        for (const d of data) {
          const norm = Math.hypot(...d.embedding);
          if (d.embedding.length !== EMBED_DIMS || !norm) throw new AppError('provider_error', `embedding is not ${EMBED_DIMS} numbers`);
          out.push(Float32Array.from(d.embedding, (x) => x / norm));
        }
        costs.add(costEvent(tag, 'embedding', j.id, j.model ?? env.EMBED_MODEL, j.usage, 'no usage.cost in the reply'));
      }
      return out;
    },

    // shortcut: reads `data.total_cost`, which is how OpenRouter names it as far as known; V-27 stays open until a real response confirms it.
    async generationCost(id) {
      const res = await fetchFn(`${BASE}/generation?id=${encodeURIComponent(id)}`, { headers, signal: AbortSignal.timeout(5000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new AppError('provider_error', `openrouter ${res.status}`);
      const c = ((await res.json()) as { data?: { total_cost?: number } }).data?.total_cost;
      return typeof c === 'number' ? Math.round(c * 1e6) : null;
    },
  };
}
