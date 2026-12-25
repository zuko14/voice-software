import { createCostSink } from '../billing/cost.ts';
import { connect } from '../db/client.ts';
import type { Deps } from '../lib/deps.ts';
import { loadEnv } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import { createSupabase } from '../lib/supabase.ts';
import { createLlm } from '../llm/openrouter.ts';
import { createPlivo } from '../telephony/plivo.ts';
import { pollCommands } from './commands.ts';
import { buildVoiceServer, checkPublicReachable } from './server.ts';

const HEARTBEAT_MS = 5000;
const REPLAY_MS = 60_000;
const DRAIN_TIMEOUT_MS = 270_000;

/** Running calls finish first (up to 270 s). Heartbeats and supervisor commands go on until then: without a heartbeat the reaper hangs up on live callers after 30 s. */
export async function shutdown(o: {
  srv: { drain(ms: number): Promise<void>; close(): Promise<void> };
  heartbeat: ReturnType<typeof setInterval>;
  commands: AbortController;
  poller: Promise<void>;
  costs: { stop(): Promise<unknown> };
  db: { close(): Promise<unknown> };
}): Promise<void> {
  await o.srv.drain(DRAIN_TIMEOUT_MS);
  clearInterval(o.heartbeat);
  o.commands.abort();
  await o.poller;
  await o.srv.close();
  await o.costs.stop();
  await o.db.close();
}

async function main(): Promise<void> {
  // One call's forgotten promise must not end the other calls of this process.
  process.on('unhandledRejection', (e) => log.error({ err: String(e) }, 'voice_unhandled_rejection'));
  const env = loadEnv();
  log.level = env.LOG_LEVEL;
  const db = connect(env.DATABASE_URL, { max: 10 });
  const costs = createCostSink(db);
  const { storage, realtime, auth } = createSupabase(env);
  const llm = createLlm(env, costs);

  const deps: Deps = {
    env,
    db,
    llm,
    storage,
    realtime,
    auth,
    telephony: null as never,
    costs,
    now: () => new Date(),
  };
  deps.telephony = createPlivo(deps);

  const srv = buildVoiceServer(deps);
  await srv.listen(env.PORT, '0.0.0.0');
  log.info({ port: env.PORT, workerId: srv.workerId }, 'voice started');

  void checkPublicReachable(env, srv.bootId).then((ok) => {
    if (!ok) log.warn({ publicVoiceUrl: env.PUBLIC_VOICE_URL }, 'public_voice_url_unreachable');
  });

  const hb = () => srv.heartbeat().catch((e) => log.warn({ err: String(e) }, 'voice_heartbeat_failed'));
  void hb();
  const hbTimer = setInterval(hb, HEARTBEAT_MS);
  hbTimer.unref();

  const replay = () => srv.replay().catch((e) => log.warn({ err: String(e) }, 'kept_replay_failed'));
  void replay();
  setInterval(replay, REPLAY_MS).unref();

  const cmdAc = new AbortController();
  const cmdPoller = pollCommands(deps, srv.workerId, srv.registry, cmdAc.signal);

  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      if (stopping) return;
      stopping = true;
      log.info({ signal: sig, active: srv.registry.size }, 'voice_draining');
      void shutdown({ srv, heartbeat: hbTimer, commands: cmdAc, poller: cmdPoller, costs, db })
        .catch((e) => log.error({ err: String(e) }, 'voice_shutdown_failed'))
        .finally(() => process.exit(0));
    });
  }
}

if (import.meta.main) {
  main().catch((e) => {
    log.fatal({ err: String(e) }, 'voice crashed');
    process.exitCode = 1;
  });
}
