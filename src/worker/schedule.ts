import { enqueue } from '../db/queue.ts';
import type { Db } from '../db/client.ts';
import type { JobKind, PayloadOf } from '../contracts/jobs.ts';
import type { Deps } from '../lib/deps.ts';
import { syncAlerts } from './health.ts';

const NIGHT_OFFSET_MS = 3.5 * 3_600_000; // a "night" starts at 20:30 UTC, which is 02:00 in India

/** Adds every recurring job that is due, once per period, however many schedulers run. */
export async function scheduleTick(db: Db, now: Date, deps?: Deps): Promise<void> {
  const iso = now.toISOString();
  const minute = iso.slice(0, 16);
  const hour = iso.slice(0, 13);
  const night = new Date(now.getTime() + NIGHT_OFFSET_MS).toISOString().slice(0, 10);
  const month = iso.slice(0, 7);

  await db.tx(async (tx) => {
    // One scheduler at a time: a job that has already finished no longer blocks its dedupe key, so the "was it added?" check must not race.
    await tx.query('select pg_advisory_xact_lock(7301)');
    const once = async <K extends JobKind>(kind: K, payload: PayloadOf<K>, period: string) => {
      const dedupe = `${kind}@${period}`;
      const seen = await tx.query('select 1 from job_queue where kind = $1 and dedupe_key = $2 limit 1', [kind, dedupe]);
      if (!seen.length) await enqueue(tx, kind, payload, { dedupe, runAt: now });
    };
    await once('calls.reap', {}, minute);
    await once('automations.tick', {}, minute);
    await once('credits.cycle', {}, hour);
    await once('costs.reconcile', {}, hour);
    await once('numbers.health', {}, night);
    await once('retention.sweep', {}, night);
    await once('money.audit', {}, night);
    await once('costs.monthly', { month: `${month}-01` }, month);

    const clusterAgents = await tx.query<{ agent_id: string }>(
      `select distinct c.agent_id
         from public.call_evaluations ce
         join public.calls c on c.tenant_id = ce.tenant_id and c.id = ce.call_id
         join public.tenant_limits tl on tl.tenant_id = ce.tenant_id
        where ce.clustered_at is null
          and jsonb_array_length(ce.failures) > 0
          and 'self_improvement' = any(tl.features)`,
    );
    for (const { agent_id } of clusterAgents) {
      await once('improve.cluster', { agent_id }, `${agent_id}@${hour}`);
    }

    const activeExperiments = await tx.query<{ id: string }>(
      `select e.id
         from public.experiments e
         join public.tenant_limits tl on tl.tenant_id = e.tenant_id
        where 'self_improvement' = any(tl.features)
          and (
            e.status = 'running'
            or (e.status = 'promoted' and e.ended_at is null and e.decision->>'mode' = 'watch')
          )`,
    );
    for (const { id } of activeExperiments) {
      await once('improve.experiment_tick', { experiment_id: id }, `${id}@${minute}`);
    }
  });

  if (deps) await syncAlerts(deps, now);
}
