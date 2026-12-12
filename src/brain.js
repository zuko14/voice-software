import { z } from 'zod';
import { MODEL_LINES, SYSTEM_PROMPT } from './script.js';

const str = z.string().nullable();
export const FIELD_KEYS = ['location', 'child_age', 'interest', 'preferred_slot', 'visit_time', 'callback_time', 'team_question'];

const TurnSchema = z.object({
  parts: z.array(z.union([z.object({ line: z.enum(MODEL_LINES) }), z.object({ text: z.string() })])),
  fields: z.object({
    location: str, child_age: str, interest: z.enum(['dance', 'gymnastics', 'both']).nullable(),
    preferred_slot: str, visit_time: str, callback_time: str, team_question: str,
  }),
  outcome: z.enum(['visit_booked', 'callback', 'not_interested', 'dnc']).nullable(),
  end_call: z.boolean(),
});

const FEE_ASK = /\b(fee|fees|cost|costs|price|prices|pricing|charge|charges|how much|amount|rupees|money|pay|payment)\b/i;
const MONEY_TALK = /rupee|₹|\brs\.?\s*\d|\b\d[\d,]{2,}\b/i;
const UNAPPROVED = /discount|concession|offer|free (trial|class|demo)|scholarship|waive/i;

// Hard guards on top of the prompt: the model can never speak fees unasked, quote money itself, or promise offers.
export function sanitizeTurn(turn, userText) {
  const feesAsked = FEE_ASK.test(userText);
  const parts = [];
  for (const p of turn.parts) {
    if (p.line) {
      if (!MODEL_LINES.includes(p.line)) continue;
      if (p.line === 'fees' && !feesAsked) continue;
      parts.push({ line: p.line });
    } else if (typeof p.text === 'string' && p.text.trim()) {
      const text = p.text.trim();
      if (UNAPPROVED.test(text)) parts.push({ line: 'team_callback' });
      else if (MONEY_TALK.test(text)) { if (feesAsked) parts.push({ line: 'fees' }); }
      else parts.push({ text });
    }
  }
  const deduped = parts.filter((p, i) => !p.line || parts.findIndex((q) => q.line === p.line) === i);
  if (!deduped.length) deduped.push({ text: 'Sorry, could you please say that again?' });
  return { ...turn, parts: deduped, end_call: Boolean(turn.end_call) };
}

export const partsToText = (parts, lines) => parts.map((p) => (p.line ? lines[p.line] : p.text)).join(' ');

// OpenRouter: primary model + same-price fallback from a different vendor, so one provider outage can't kill a call.
const MODELS = (process.env.LLM_MODELS || 'anthropic/claude-haiku-5.5,openai/gpt-6-luna').split(',').map((m) => m.trim()).filter(Boolean);
const { $schema, ...TURN_JSON_SCHEMA } = z.toJSONSchema(TurnSchema, { target: 'draft-7' });

export function buildRequest(messages) {
  return {
    models: MODELS,
    messages: [
      // cache_control is used by Anthropic; OpenAI caches the same prefix automatically.
      { role: 'system', content: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] },
      ...messages,
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'ira_turn', strict: true, schema: TURN_JSON_SCHEMA } },
    reasoning: { effort: 'none' }, // latency: a phone turn can't wait for reasoning
    max_tokens: 1024,
    provider: { sort: 'latency', require_parameters: true },
  };
}

async function callOpenRouter(body, signal) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'X-Title': 'IRA voice demo' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.error) throw Object.assign(new Error(`openrouter ${res.status}: ${json?.error?.message ?? 'bad response'}`), { retry: res.status >= 500 || res.status === 429 });
  return json;
}

export function parseTurn(json) {
  const content = json?.choices?.[0]?.message?.content;
  let data; try { data = JSON.parse(content); } catch { throw new Error(`llm: non-JSON output (${json?.choices?.[0]?.finish_reason})`); }
  const r = TurnSchema.safeParse(data);
  if (!r.success) throw new Error(`llm: output failed schema: ${r.error.issues[0]?.message}`);
  return r.data;
}

// history: [{role, content}] alternating, starting with the call-context user message.
export async function nextTurn({ history, userText, fields, signal }) {
  const userMessage = { role: 'user', content: `Parent: "${userText}"\nKnown so far: ${JSON.stringify(fields)}` };
  const body = buildRequest([...history, userMessage]);
  let json;
  try { json = await callOpenRouter(body, signal); } catch (e) {
    if (signal?.aborted || !(e.retry || e.name === 'TypeError')) throw e; // one retry on 5xx/429/network only
    json = await callOpenRouter(body, signal);
  }
  const u = json.usage ?? {};
  const usage = { input_tokens: u.prompt_tokens ?? 0, output_tokens: u.completion_tokens ?? 0, model: json.model, cost: u.cost };
  return { turn: sanitizeTurn(parseTurn(json), userText), usage, userMessage };
}
