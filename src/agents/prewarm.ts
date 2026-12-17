import type { RateCard } from '../billing/cost.ts';
import { AgentSpec, type LocalText } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';
import { verbalize } from '../knowledge/verbalize.ts';
import type { CostTag, Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { localParts } from '../lib/time.ts';
import { createDeepgramTts } from '../voice/tts/deepgram.ts';
import { createSarvamTts } from '../voice/tts/sarvam.ts';
import { buildTtsCostEvent, cacheKey, slowPace, ttsRoutesFor, TtsHttpError } from '../voice/tts/types.ts';

const PLACEHOLDER = /\{[a-z][a-z0-9_]*\}/;
const CONCURRENCY = 4;
const BUCKET = 'tts-cache';
const DEFAULT_RETRY_MS = 1000;
const MAX_RETRIES = 6;

type Item = { text: string; lang: Lang; provider: 'sarvam' | 'deepgram'; model: string; voice: string; pace: number; key: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function prewarmAgent(
  deps: Deps,
  tenantId: string,
  agentVersionId: string,
  o: { fetchFn?: typeof fetch; card?: RateCard; retryDelayMs?: number; signal?: AbortSignal } = {},
): Promise<{ synthesized: number; skipped: number }> {
  const [ver] = await deps.db.query<{ agent_id: string; spec: unknown }>(
    'select agent_id, spec from agent_versions where tenant_id = $1 and id = $2',
    [tenantId, agentVersionId],
  );
  if (!ver) throw new AppError('not_found', 'Not found');

  const spec = AgentSpec.parse(ver.spec);
  const facts = await deps.db.query<{ spoken: LocalText }>(
    `select spoken from knowledge_chunks where tenant_id = $1 and agent_id = $2 and approved_at is not null and class <> 'forbidden'`,
    [tenantId, ver.agent_id],
  );

  const items = new Map<string, Item>();
  for (const lang of spec.languages) {
    const primary = ttsRoutesFor(spec, lang, 1)[0]!;
    const paces = [...new Set([primary.pace, slowPace(primary.pace)])];

    const add = (raw: string | undefined) => {
      if (!raw || !raw.trim() || PLACEHOLDER.test(raw)) return;
      const text = verbalize(raw, lang, spec);
      for (const pace of paces) {
        const key = cacheKey({ text, lang, model: primary.model, voice: primary.voice, pace });
        if (!items.has(key)) items.set(key, { text, lang, provider: primary.provider, model: primary.model, voice: primary.voice, pace, key });
      }
    };

    for (const def of Object.values(spec.lines)) add(def.text[lang]);
    for (const f of facts) add(f.spoken?.[lang]);
  }

  const queue = [...items.values()];
  const day = localParts(deps.now(), 'Asia/Kolkata').date;
  const tag: CostTag = { purpose: 'tts_prewarm', tenantId, agentId: ver.agent_id };
  const baseRetryMs = o.retryDelayMs ?? DEFAULT_RETRY_MS;

  let synthesized = 0;
  let skipped = 0;
  let throttleUntil = 0;
  let backoffMs = baseRetryMs;

  const synthItem = async (item: Item): Promise<void> => {
    const existing = await deps.storage.get(BUCKET, item.key);
    if (existing && existing.length > 0) {
      skipped++;
      return;
    }

    for (let attempt = 0; ; attempt++) {
      if (o.signal?.aborted) return;
      const wait = throttleUntil - Date.now();
      if (wait > 0) await sleep(wait);

      const ac = new AbortController();
      const signal = o.signal ? AbortSignal.any([o.signal, ac.signal]) : ac.signal;
      let accepted = false;
      const tts = item.provider === 'deepgram'
        ? createDeepgramTts(deps.env.DEEPGRAM_API_KEY, { fetchFn: o.fetchFn, onAccepted: () => { accepted = true; } })
        : createSarvamTts(deps.env.SARVAM_API_KEY, { fetchFn: o.fetchFn, onAccepted: () => { accepted = true; } });

      try {
        const chunks: Buffer[] = [];
        for await (const buf of tts({ text: item.text, lang: item.lang, model: item.model, voice: item.voice, pace: item.pace, signal })) {
          chunks.push(buf);
        }
        if (signal.aborted) return;
        const full = Buffer.concat(chunks);
        if (full.length > 0) {
          await deps.storage.put(BUCKET, item.key, full, 'audio/pcm');
        }
        if (accepted) {
          deps.costs.add(buildTtsCostEvent(tag, {
            key: `tts:prewarm:${item.key}:${day}`,
            provider: item.provider,
            model: item.model,
            chars: item.text.length,
            at: deps.now(),
            card: o.card,
          }));
        }
        synthesized++;
        backoffMs = baseRetryMs;
        return;
      } catch (err) {
        if (err instanceof TtsHttpError && err.status === 429 && attempt < MAX_RETRIES) {
          throttleUntil = Math.max(throttleUntil, Date.now() + backoffMs);
          backoffMs = Math.min(backoffMs * 2, baseRetryMs * 32);
          continue;
        }
        throw err;
      }
    }
  };

  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0 && !o.signal?.aborted) {
      const next = queue.shift();
      if (!next) break;
      await synthItem(next);
    }
  });
  await Promise.all(workers);
  return { synthesized, skipped };
}
