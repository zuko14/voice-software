import { fileURLToPath } from 'node:url';
import { createCostSink } from '../billing/cost.ts';
import { connect } from '../db/client.ts';
import { notBuilt, type Deps } from '../lib/deps.ts';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { createSupabase } from '../lib/supabase.ts';
import { createLlm } from '../llm/openrouter.ts';
import { createPlivo } from '../telephony/plivo.ts';
import { buildServer } from './server.ts';

async function main(): Promise<void> {
  const env = loadEnv();
  log.level = env.LOG_LEVEL;
  const db = connect(env.DATABASE_URL, { max: 10 });
  const costs = createCostSink(db);
  const deps: Deps = { env, db, now: () => new Date(), ...createSupabase(env), costs, llm: createLlm(env, costs), telephony: notBuilt('telephony') };
  deps.telephony = createPlivo(deps);
  const app = buildServer(deps, { webDist: fileURLToPath(new URL('../../web/dist', import.meta.url)) });

  for (const s of ['SIGTERM', 'SIGINT'] as const) {
    process.once(s, () => {
      log.info({ signal: s }, 'stopping');
      app.close().then(() => costs.stop()).then(() => db.close()).catch((e) => log.error({ err: String(e) }, 'shutdown failed')).finally(() => process.exit());
    });
  }
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  log.info({ port: env.PORT }, 'web started');
}

if (import.meta.main) main().catch((e) => { log.fatal({ err: String(e) }, 'web crashed'); process.exitCode = 1; });
