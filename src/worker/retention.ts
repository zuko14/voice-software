import type { Deps } from '../lib/deps.ts';

const DEFAULT_BATCH_SIZE = 200;

/**
 * Job `retention.sweep` (04 §5): deletes expired recordings, 30-day-ready `lead-uploads`,
 * 7d done / 30d dead `job_queue` rows, and 24h `idempotency_keys` in resumable batches.
 */
export async function sweep(
  deps: Deps,
  o: { batchSize?: number; signal?: AbortSignal } = {},
): Promise<Record<string, number>> {
  const batchSize = Math.max(1, Math.floor(o.batchSize ?? DEFAULT_BATCH_SIZE));
  const nowIso = deps.now().toISOString();

  const counts: Record<string, number> = {
    recordings: 0,
    lead_uploads: 0,
    job_queue_done: 0,
    job_queue_dead: 0,
    idempotency_keys: 0,
  };

  while (!o.signal?.aborted) {
    const rows = await deps.db.query<{ id: string; recording_path: string }>(
      `select c.id, c.recording_path
         from public.calls c
         join public.tenant_limits tl on tl.tenant_id = c.tenant_id
        where c.recording_path is not null
          and coalesce(c.ended_at, c.created_at) < ($1::timestamptz - make_interval(days => tl.recording_retention_days))
        order by c.created_at asc, c.id asc
        limit $2`,
      [nowIso, batchSize],
    );
    if (rows.length === 0) break;

    await deps.storage.remove('recordings', rows.map((r) => r.recording_path));
    await deps.db.query(
      `update public.calls set recording_path = null where id = any($1::uuid[])`,
      [rows.map((r) => r.id)],
    );
    counts.recordings! += rows.length;
    if (rows.length < batchSize) break;
  }

  while (!o.signal?.aborted) {
    const rows = await deps.db.query<{ id: string; tenant_id: string; source: string; storage_paths: string[] }>(
      `select b.id, b.tenant_id, b.source, b.storage_paths
         from public.lead_batches b
         left join lateral (
           select max(o.reviewed_at) as last_reviewed_at
             from public.ocr_extractions o
            where o.tenant_id = b.tenant_id and o.batch_id = b.id
         ) r on true
        where b.status = 'ready'
          and cardinality(b.storage_paths) > 0
          and coalesce(r.last_reviewed_at, b.created_at) < ($1::timestamptz - interval '30 days')
        order by b.created_at asc, b.id asc
        limit $2`,
      [nowIso, batchSize],
    );
    if (rows.length === 0) break;

    const batchIds = rows.map((r) => r.id);
    const ocrPaths = await deps.db.query<{ image_path: string }>(
      `select distinct image_path
         from public.ocr_extractions
        where batch_id = any($1::uuid[])
          and image_path not like 'erased:%'`,
      [batchIds],
    );

    const toRemove = new Set<string>();
    for (const r of rows) {
      for (const p of r.storage_paths) toRemove.add(p);
      if (r.source === 'csv' || r.source === 'xlsx') {
        toRemove.add(`${r.tenant_id}/rejected-${r.id}.csv`);
      }
    }
    for (const oRow of ocrPaths) toRemove.add(oRow.image_path);

    if (toRemove.size > 0) {
      await deps.storage.remove('lead-uploads', [...toRemove]);
    }
    await deps.db.query(
      `update public.lead_batches set storage_paths = '{}'::text[] where id = any($1::uuid[])`,
      [batchIds],
    );
    counts.lead_uploads! += rows.length;
    if (rows.length < batchSize) break;
  }

  while (!o.signal?.aborted) {
    const rows = await deps.db.query<{ status: 'done' | 'dead' }>(
      `with doomed as (
         select id
           from public.job_queue
          where (status = 'done' and coalesce(finished_at, created_at) < $1::timestamptz - interval '7 days')
             or (status = 'dead' and coalesce(finished_at, created_at) < $1::timestamptz - interval '30 days')
          order by id asc
          limit $2
       )
       delete from public.job_queue j
       using doomed d
       where j.id = d.id
       returning j.status`,
      [nowIso, batchSize],
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      if (r.status === 'done') counts.job_queue_done! += 1;
      else counts.job_queue_dead! += 1;
    }
    if (rows.length < batchSize) break;
  }

  while (!o.signal?.aborted) {
    const rows = await deps.db.query<{ ok: number }>(
      `with doomed as (
         select user_id, route, key
           from public.idempotency_keys
          where created_at < $1::timestamptz - interval '24 hours'
          order by created_at asc
          limit $2
       )
       delete from public.idempotency_keys k
       using doomed d
       where k.user_id = d.user_id and k.route = d.route and k.key = d.key
       returning 1 as ok`,
      [nowIso, batchSize],
    );
    if (rows.length === 0) break;
    counts.idempotency_keys! += rows.length;
    if (rows.length < batchSize) break;
  }

  return counts;
}
