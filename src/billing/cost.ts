import { CostEvent, type CostEventIn } from '../contracts/billing.ts';
import type { Db } from '../db/client.ts';
import type { CostSink, CostTag } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { localParts } from '../lib/time.ts';

// ---------- what a provider charges: the owner's rate card (04 §3.8 provider_rates) ----------
export type RateItem = { provider: string; service: string; item: string; unit: string };
type Rate = { from: string; paise: number | null; usd: number | null };

// Quantities are in the natural unit of the event (seconds, characters, tokens, messages, months); this turns them into the rate's unit.
const PER: Record<string, number> = { minute: 60, second: 1, '1k_chars': 1000, month: 1, message: 1, '1m_tokens_in': 1e6, '1m_tokens_cached': 1e6, '1m_tokens_out': 1e6 };
const RELOAD_MS = 10 * 60_000;

export class RateCard {
  #db: Db;
  #now: () => Date;
  #rates = new Map<string, Rate[]>(); // newest effective_from first
  #loadedAt = 0;
  #loading = false;

  constructor(db: Db, now: () => Date = () => new Date()) { this.#db = db; this.#now = now; }

  async load(): Promise<void> {
    const rows = await this.#db.query<{ provider: string; service: string; item: string; unit: string; price_paise: number | null; price_usd_micros: number | null; effective_from: string }>(
      'select provider, service, item, unit, price_paise, price_usd_micros, effective_from::text as effective_from from provider_rates order by effective_from desc');
    this.#rates.clear();
    for (const r of rows) {
      const k = key(r);
      this.#rates.set(k, [...(this.#rates.get(k) ?? []), { from: r.effective_from, paise: r.price_paise, usd: r.price_usd_micros }]);
    }
    this.#loadedAt = this.#now().getTime();
  }

  // Never waits: an old card answers while a new one loads in the background.
  price(r: RateItem, at: Date, quantity: number): { cost_paise: number } | { usd_micros: number } | null {
    if (!this.#loading && this.#now().getTime() - this.#loadedAt > RELOAD_MS) {
      this.#loading = true;
      this.#loadedAt = this.#now().getTime(); // a failed reload is tried again after the next 10 minutes
      this.load().catch((e) => log.warn({ err: String(e) }, 'rate card reload failed')).finally(() => { this.#loading = false; });
    }
    const day = localParts(at, 'Asia/Kolkata').date; // a price starting tomorrow is not used today
    const rate = this.#rates.get(key(r))?.find((x) => x.from <= day);
    const n = quantity / (PER[r.unit] ?? NaN);
    if (!rate || !Number.isFinite(n)) return null;
    return rate.usd !== null ? { usd_micros: Math.round(rate.usd * n) } : { cost_paise: Math.round((rate.paise ?? 0) * n * 1e4) / 1e4 };
  }
}
const key = (r: RateItem) => `${r.provider}|${r.service}|${r.item}|${r.unit}`;

// shortcut: no rate means 0 paise and `estimated`, with the reason in raw_amount; the owner sees it as a missing price, never a guess.
export function costEvent(tag: CostTag, e: { key: string; provider: CostEventIn['provider']; service: CostEventIn['service']; model: string; quantity: number; at: Date; card: RateCard; rate: RateItem }): CostEventIn {
  const p = e.card.price(e.rate, e.at, e.quantity);
  return {
    idempotency_key: e.key, tenant_id: tag.tenantId, call_id: tag.callId ?? null, campaign_id: tag.campaignId ?? null, agent_id: tag.agentId ?? null,
    provider: e.provider, service: e.service, purpose: tag.purpose, model: e.model, quantity: e.quantity,
    cost_paise: p === null ? 0 : 'cost_paise' in p ? p.cost_paise : null,
    usd_micros: p !== null && 'usd_micros' in p ? p.usd_micros : null,
    source: p === null ? 'estimated' : 'computed',
    raw_amount: p === null ? `no price for ${e.rate.provider} / ${e.rate.item}` : null,
    occurred_at: e.at.toISOString(),
  };
}

// ---------- the in-memory queue in front of app.record_costs (05 §8.3) ----------
// `now` is accepted for the shape fixed by the task; nothing here needs a clock because every event carries its own time.
export function createCostSink(db: Db, o: { now?(): Date; everyMs?: number; batch?: number; max?: number } = {}): CostSink & { stop(): Promise<void> } {
  const { everyMs = 5000, batch = 100, max = 10_000 } = o;
  let waiting: CostEvent[] = [];
  let dropped = 0;
  let running: Promise<void> | null = null;

  const cap = () => { if (waiting.length > max) { dropped += waiting.length - max; waiting = waiting.slice(-max); } };

  // Writes batch by batch; on an error the batch goes back to the front and the next tick tries again. Never throws.
  async function drain(): Promise<void> {
    while (waiting.length) {
      const chunk = waiting.splice(0, batch);
      try {
        await db.query('select app.record_costs($1::jsonb)', [JSON.stringify(chunk)]);
      } catch (e) {
        waiting.unshift(...chunk);
        cap();
        log.warn({ err: String(e), waiting: waiting.length }, 'cost write failed, will retry');
        break;
      }
    }
    if (dropped) { log.error({ dropped }, 'cost events dropped: queue is full and the database is away'); dropped = 0; }
  }

  async function flush(): Promise<void> {
    while (running) await running; // the write in flight may not hold what was added since
    running = drain().finally(() => { running = null; });
    await running;
  }

  const timer = setInterval(() => void flush(), everyMs);
  timer.unref();

  return {
    add(e) {
      const r = CostEvent.safeParse(e);
      if (!r.success) { log.warn({ key: String((e as { idempotency_key?: unknown } | null)?.idempotency_key), issues: r.error.issues.map((i) => i.message) }, 'cost event rejected'); return; }
      waiting.push(r.data);
      cap();
      if (waiting.length === batch && !running) void flush(); // reaching the batch size starts a write; during an outage the timer retries
    },
    flush,
    async stop() {
      clearInterval(timer);
      await flush();
      if (waiting.length) log.error({ lost: waiting.length }, 'cost events lost at shutdown: database is away');
    },
  };
}
