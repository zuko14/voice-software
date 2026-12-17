import { hostname } from 'node:os';
import { createCostSink } from '../billing/cost.ts';
import { connect } from '../db/client.ts';
import { runJobs } from '../db/queue.ts';
import { runDispatcher } from '../dialer/dispatcher.ts';
import { type Deps } from '../lib/deps.ts';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { createSupabase } from '../lib/supabase.ts';
import { createLlm } from '../llm/openrouter.ts';
import { createPlivo } from '../telephony/plivo.ts';
import { handlers } from './handlers.ts';
import { scheduleTick } from './schedule.ts';

async function main(): Promise<void> {
  const env = loadEnv();
  log.level = env.LOG_LEVEL;
  const db = connect(env.DATABASE_URL, { max: 5 });
  const costs = createCostSink(db);
  const { storage, realtime, auth } = createSupabase(env);
  const llm = createLlm(env, costs);
  const deps: Deps = {
    env, db, now: () => new Date(),
    llm, storage, realtime, auth, telephony: null as never, costs,
  };
  deps.telephony = createPlivo(deps);

  const stop = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => { log.info({ signal: s }, 'stopping'); stop.abort(); });

  const tick = () => scheduleTick(db, deps.now(), deps).catch((e) => log.error({ err: String(e) }, 'schedule tick failed'));
  void tick();
  const timer = setInterval(tick, 60_000);

  const workerId = `${hostname()}-${process.pid}`;
  log.info({ workerId }, 'worker started');
  try {
    await Promise.all([
      runJobs(deps, handlers, { workerId, concurrency: 5, signal: stop.signal }),
      runDispatcher(deps, stop.signal),
    ]);
  } finally {
    clearInterval(timer);
    await costs.stop(); // the last costs are written before the database closes
    await db.close();
  }
}

if (import.meta.main) main().catch((e) => { log.fatal({ err: String(e) }, 'worker crashed'); process.exitCode = 1; });
