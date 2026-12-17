import { createHash } from 'node:crypto';
import type { Mission } from '../contracts/agent-spec.ts';
import type { Brain } from '../knowledge/brain.ts';
import type { Deps } from '../lib/deps.ts';
import { systemPrompt } from './prompt.ts';
import { turnSchemaFor } from './turn-schema.ts';

/** Per-item switches for the 05 §2.3 speed features so P2-11 can toggle each and measure. */
export const SPEED = {
  warmStart: true,
  readyAnswers: true,
  hedge: true,
  earlyThinking: true,
};

export type SpeedFlags = typeof SPEED;

const WARM_TTL_MS = 4 * 60_000;
const WARM_TIMEOUT_MS = 5000;
const MAX_WARMED_AT = 500;

const warmedAt = new Map<string, number>();
const inFlight = new Set<string>();

/** Clears the in-process 4-minute prompt-warm cache (used by tests). */
export function clearWarmCache(): void {
  warmedAt.clear();
  inFlight.clear();
}

/**
 * Fires a 1-token prompt-cache warm-up call for (brain, mission) if not warmed in the last 4 minutes.
 * Never awaited and never throws so a warm-up failure cannot affect any caller.
 */
export function warmCall(deps: Deps, brain: Brain, mission: Mission): void {
  if (!SPEED.warmStart) return;
  try {
    const models = deps.env.LLM_TURN_MODELS;
    if (!models || models.length === 0) return;

    const prompt = systemPrompt(brain, mission);
    const hash = createHash('sha256').update(prompt).digest('hex').slice(0, 16);
    const key = `${brain.tenantId}:${brain.versionId}:${brain.revision}:${mission.id}:${hash}`;
    const now = deps.now().getTime();

    if (inFlight.has(key)) return;
    const prev = warmedAt.get(key);
    if (prev !== undefined && now - prev >= 0 && now - prev < WARM_TTL_MS) return;

    inFlight.add(key);
    const schema = turnSchemaFor(brain, mission, mission.flow[0] ?? null).json;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), WARM_TIMEOUT_MS);
    timer.unref?.();

    void (async () => {
      try {
        const stream = deps.llm.stream({
          models: [models[0]!],
          messages: [
            { role: 'system', content: prompt, cache: true },
            { role: 'user', content: 'hi' },
          ],
          schema,
          maxTokens: 1,
          signal: ac.signal,
          cost: { purpose: 'voice_warm', tenantId: brain.tenantId, agentId: brain.agentId },
          onCost: (ev) => {
            deps.costs.add({ ...ev, purpose: 'voice_warm' });
          },
        });
        for await (const _delta of stream) {
          // Drain deltas so the LLM adapter reaches usage/cost emission.
        }
        if (warmedAt.has(key)) warmedAt.delete(key);
        warmedAt.set(key, deps.now().getTime());
        while (warmedAt.size > MAX_WARMED_AT) {
          const oldest = warmedAt.keys().next().value;
          if (oldest === undefined) break;
          warmedAt.delete(oldest);
        }
      } catch {
        // Failed warm-up is non-fatal and leaves the cache unmarked for a later retry.
      } finally {
        clearTimeout(timer);
        inFlight.delete(key);
      }
    })();
  } catch {
    // Never throw synchronously from warmCall.
  }
}
