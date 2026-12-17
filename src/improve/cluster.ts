import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Failure, PolicyViolation } from '../contracts/improve.ts';
import { enqueue } from '../db/queue.ts';
import type { Deps } from '../lib/deps.ts';

export const CLUSTER_SIMILARITY_THRESHOLD = 0.8;
export const PROPOSAL_MIN_CALLS = 3;
export const PROPOSAL_MIN_PEOPLE = 3;
export const PROPOSAL_MIN_IMPACT = 5;
const MAX_SAMPLE_CALLS = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SEVERITY = {
  critical: 10,
  major: 3,
  minor: 1,
} as const;

type FailureItem = z.infer<typeof Failure>;
type ViolationItem = z.infer<typeof PolicyViolation>;

const MAJOR_TYPES = new Set<FailureItem['type']>([
  'rag_gap',
  'missed_objection',
  'premature_hangup',
  'tool_error',
  'goal_drift',
  'language_mismatch',
]);

/** Cosine similarity between two vectors; returns 0 if lengths differ or either vector is zero. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na * nb);
  return denom > 0 ? dot / denom : 0;
}

/** Joins the nearest open cluster of matching failure type when cosine >= 0.80 (05 §7.3). */
export function assign(
  failure: { vector: Float32Array; type: string },
  open: Array<{ id: string; type: string; centroid: Float32Array; size: number }>,
): string | null {
  let bestId: string | null = null;
  let bestScore = -1;
  for (const c of open) {
    if (c.type !== failure.type) continue;
    const score = cosine(failure.vector, c.centroid);
    if (score >= CLUSTER_SIMILARITY_THRESHOLD && score > bestScore) {
      bestScore = score;
      bestId = c.id;
    }
  }
  return bestId;
}

/** Time-decayed impact score Σ severity × exp(−age_days / 7) from 05 §7.3. */
export function impact(items: Array<{ severity: number; ageDays: number }>): number {
  let sum = 0;
  for (const item of items) {
    sum += item.severity * Math.exp(-Math.max(0, item.ageDays) / 7);
  }
  return sum;
}

/** Running mean update for a cluster centroid. */
export function runningMeanCentroid(
  centroid: Float32Array,
  size: number,
  vector: Float32Array,
): Float32Array {
  if (size <= 0 || centroid.length !== vector.length) return Float32Array.from(vector);
  const out = new Float32Array(vector.length);
  const nextSize = size + 1;
  for (let i = 0; i < vector.length; i++) {
    out[i] = (centroid[i]! * size + vector[i]!) / nextSize;
  }
  return out;
}

/** Maps a failure and its call's policy violations to 05 §7.3 severity (10/3/1). */
export function severityOf(
  type: FailureItem['type'],
  violations: ViolationItem[],
  turnSeq: number,
): 1 | 3 | 10 {
  if (type === 'policy_violation') {
    const match =
      violations.find((v) => v.turn_seq === turnSeq || (v.turn_seq === null && turnSeq === 0)) ??
      violations.find((v) => v.severity === 'critical') ??
      violations[0];
    return match?.severity === 'major' ? SEVERITY.major : SEVERITY.critical;
  }
  return MAJOR_TYPES.has(type) ? SEVERITY.major : SEVERITY.minor;
}

function parseVector(raw: unknown): Float32Array | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Float32Array) return raw;
  if (Array.isArray(raw)) return Float32Array.from(raw as number[]);
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw) as number[];
    return Float32Array.from(parsed);
  }
  return null;
}

function toPgVector(v: Float32Array): string {
  return `[${Array.from(v).join(',')}]`;
}

type EvalRow = {
  eval_id: string;
  call_id: string;
  policy_violations: unknown;
  failures: unknown;
  created_at: Date | string;
  mission: string;
  lead_id: string | null;
  customer_phone: string;
  ended_at: Date | string | null;
};

type ClusterRow = {
  id: string;
  mission: string;
  type: string;
  topic: string;
  centroid: unknown;
  size: number;
  people_count: number;
  has_critical: boolean;
  reopened_from_id: string | null;
  sample_call_ids: string[];
  status: 'open' | 'proposed' | 'resolved' | 'dismissed';
  first_seen_at: Date | string;
  last_seen_at: Date | string;
};

type ClusterItem = {
  call_id: string;
  person_key: string;
  severity: 1 | 3 | 10;
  occurred_at: Date;
  isNew: boolean;
};

type MemCluster = {
  id: string;
  mission: string;
  type: FailureItem['type'];
  topic: string;
  centroid: Float32Array;
  size: number;
  has_critical: boolean;
  reopened_from_id: string | null;
  sample_call_ids: string[];
  status: 'open' | 'proposed' | 'resolved' | 'dismissed';
  first_seen_at: Date;
  last_seen_at: Date;
  items: ClusterItem[];
  isNew: boolean;
  dirty: boolean;
};

const toDate = (d: Date | string): Date => (d instanceof Date ? d : new Date(d));

function personKeyFor(e: Pick<EvalRow, 'call_id' | 'lead_id' | 'customer_phone'>): string {
  if (e.lead_id) return `lead:${e.lead_id}`;
  if (e.customer_phone && e.customer_phone !== 'anonymous') return `phone:${e.customer_phone}`;
  return `call:${e.call_id}`;
}

function computeClusterStats(items: ClusterItem[], nowMs: number): {
  callsCount: number;
  peopleCount: number;
  impactScore: number;
} {
  const uniqueCalls = new Set<string>();
  const bestPerPerson = new Map<string, number>();
  for (const it of items) {
    uniqueCalls.add(it.call_id);
    const ageDays = (nowMs - it.occurred_at.getTime()) / 86_400_000;
    const score = impact([{ severity: it.severity, ageDays }]);
    const prev = bestPerPerson.get(it.person_key) ?? 0;
    if (score > prev) bestPerPerson.set(it.person_key, score);
  }
  let impactScore = 0;
  for (const v of bestPerPerson.values()) impactScore += v;
  return {
    callsCount: uniqueCalls.size,
    peopleCount: bestPerPerson.size,
    impactScore,
  };
}

/**
 * Job `improve.cluster` (05 §7.3): embeds unclustered failure evaluations (`cluster_embed`)
 * per mission and failure type, merges into open clusters at cosine >= 0.80 or opens a new
 * cluster (linking to any matching resolved cluster), and queues `improve.propose` when ready.
 */
export async function clusterAgent(
  deps: Deps,
  agentId: string,
): Promise<{ processed: number; clustersUpdated: number; clustersCreated: number; proposalsQueued: number }> {
  if (!UUID_RE.test(agentId)) {
    return { processed: 0, clustersUpdated: 0, clustersCreated: 0, proposalsQueued: 0 };
  }

  const [agent] = await deps.db.query<{ tenant_id: string; features: string[] | null }>(
    `select a.tenant_id, tl.features
       from public.agents a
       left join public.tenant_limits tl on tl.tenant_id = a.tenant_id
      where a.id = $1`,
    [agentId],
  );
  if (!agent || !(agent.features ?? []).includes('self_improvement')) {
    return { processed: 0, clustersUpdated: 0, clustersCreated: 0, proposalsQueued: 0 };
  }

  const evals = await deps.db.query<EvalRow>(
    `select ce.id as eval_id, ce.call_id, ce.policy_violations, ce.failures, ce.created_at,
            c.mission, c.lead_id, c.customer_phone, c.ended_at
       from public.call_evaluations ce
       join public.calls c on c.tenant_id = ce.tenant_id and c.id = ce.call_id
      where ce.tenant_id = $1
        and c.agent_id = $2
        and ce.clustered_at is null
      order by ce.created_at asc, ce.id asc`,
    [agent.tenant_id, agentId],
  );
  if (evals.length === 0) {
    return { processed: 0, clustersUpdated: 0, clustersCreated: 0, proposalsQueued: 0 };
  }

  type PendingFailure = {
    evalRow: EvalRow;
    failure: FailureItem;
    severity: 1 | 3 | 10;
    occurredAt: Date;
    personKey: string;
    embedText: string;
  };
  const pending: PendingFailure[] = [];

  for (const row of evals) {
    const parsedFailures = z.array(Failure).safeParse(row.failures);
    const parsedViolations = z.array(PolicyViolation).safeParse(row.policy_violations);
    if (!parsedFailures.success || parsedFailures.data.length === 0) continue;
    const violations = parsedViolations.success ? parsedViolations.data : [];
    const occurredAt = toDate(row.ended_at ?? row.created_at);
    const personKey = personKeyFor(row);
    for (const f of parsedFailures.data) {
      pending.push({
        evalRow: row,
        failure: f,
        severity: severityOf(f.type, violations, f.turn_seq),
        occurredAt,
        personKey,
        embedText: `${f.topic}\n${f.evidence}`.trim(),
      });
    }
  }

  const vectors = pending.length
    ? await deps.llm.embed(
        pending.map((p) => p.embedText),
        { purpose: 'cluster_embed', tenantId: agent.tenant_id, agentId },
      )
    : [];

  const now = deps.now();
  const nowMs = now.getTime();
  let clustersUpdated = 0;
  let clustersCreated = 0;
  let proposalsQueued = 0;

  await deps.db.tx(async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`improve.cluster:${agentId}`]);

    const stillOpen = await tx.query<{ id: string }>(
      `select ce.id
         from public.call_evaluations ce
         join public.calls c on c.tenant_id = ce.tenant_id and c.id = ce.call_id
        where ce.tenant_id = $1
          and c.agent_id = $2
          and ce.id = any($3::uuid[])
          and ce.clustered_at is null`,
      [agent.tenant_id, agentId, evals.map((e) => e.eval_id)],
    );
    const unclusteredIds = new Set(stillOpen.map((r) => r.id));
    if (unclusteredIds.size === 0) return;

    const clusterRows = await tx.query<ClusterRow>(
      `select id, mission, type, topic, centroid, size, people_count, has_critical,
              reopened_from_id, sample_call_ids, status, first_seen_at, last_seen_at
         from public.failure_clusters
        where tenant_id = $1
          and agent_id = $2
          and status in ('open', 'resolved')
        order by first_seen_at asc`,
      [agent.tenant_id, agentId],
    );

    const openIds = clusterRows.filter((r) => r.status === 'open').map((r) => r.id);
    const itemRows = openIds.length
      ? await tx.query<{
          cluster_id: string;
          call_id: string;
          person_key: string;
          severity: 1 | 3 | 10;
          occurred_at: Date | string;
        }>(
          `select cluster_id, call_id, person_key, severity, occurred_at
             from public.failure_cluster_items
            where tenant_id = $1
              and cluster_id = any($2::uuid[])`,
          [agent.tenant_id, openIds],
        )
      : [];

    const itemsByCluster = new Map<string, ClusterItem[]>();
    for (const r of itemRows) {
      const list = itemsByCluster.get(r.cluster_id) ?? [];
      list.push({
        call_id: r.call_id,
        person_key: r.person_key,
        severity: r.severity,
        occurred_at: toDate(r.occurred_at),
        isNew: false,
      });
      itemsByCluster.set(r.cluster_id, list);
    }

    const openClusters: MemCluster[] = [];
    const resolvedClusters: MemCluster[] = [];
    for (const r of clusterRows) {
      const centroid = parseVector(r.centroid);
      if (!centroid) continue;
      const mc: MemCluster = {
        id: r.id,
        mission: r.mission,
        type: r.type as FailureItem['type'],
        topic: r.topic,
        centroid,
        size: r.size,
        has_critical: r.has_critical,
        reopened_from_id: r.reopened_from_id,
        sample_call_ids: [...(r.sample_call_ids ?? [])],
        status: r.status,
        first_seen_at: toDate(r.first_seen_at),
        last_seen_at: toDate(r.last_seen_at),
        items: itemsByCluster.get(r.id) ?? [],
        isNew: false,
        dirty: false,
      };
      if (r.status === 'open') openClusters.push(mc);
      else if (r.status === 'resolved') resolvedClusters.push(mc);
    }

    for (let i = 0; i < pending.length; i++) {
      const p = pending[i]!;
      if (!unclusteredIds.has(p.evalRow.eval_id)) continue;
      const vec = vectors[i];
      if (!vec) continue;

      const missionOpen = openClusters.filter((c) => c.mission === p.evalRow.mission);
      const matchedId = assign({ vector: vec, type: p.failure.type }, missionOpen);

      if (matchedId) {
        const target = missionOpen.find((c) => c.id === matchedId)!;
        target.centroid = runningMeanCentroid(target.centroid, target.size, vec);
        target.size += 1;
        target.has_critical = target.has_critical || p.severity === SEVERITY.critical;
        if (!target.sample_call_ids.includes(p.evalRow.call_id) && target.sample_call_ids.length < MAX_SAMPLE_CALLS) {
          target.sample_call_ids.push(p.evalRow.call_id);
        }
        if (p.occurredAt.getTime() > target.last_seen_at.getTime()) target.last_seen_at = p.occurredAt;
        if (p.occurredAt.getTime() < target.first_seen_at.getTime()) target.first_seen_at = p.occurredAt;
        target.items.push({
          call_id: p.evalRow.call_id,
          person_key: p.personKey,
          severity: p.severity,
          occurred_at: p.occurredAt,
          isNew: true,
        });
        target.dirty = true;
      } else {
        const missionResolved = resolvedClusters.filter((c) => c.mission === p.evalRow.mission);
        const reopenedFromId = assign({ vector: vec, type: p.failure.type }, missionResolved);
        const created: MemCluster = {
          id: randomUUID(),
          mission: p.evalRow.mission,
          type: p.failure.type,
          topic: p.failure.topic || p.failure.type,
          centroid: Float32Array.from(vec),
          size: 1,
          has_critical: p.severity === SEVERITY.critical,
          reopened_from_id: reopenedFromId,
          sample_call_ids: [p.evalRow.call_id],
          status: 'open',
          first_seen_at: p.occurredAt,
          last_seen_at: p.occurredAt,
          items: [
            {
              call_id: p.evalRow.call_id,
              person_key: p.personKey,
              severity: p.severity,
              occurred_at: p.occurredAt,
              isNew: true,
            },
          ],
          isNew: true,
          dirty: true,
        };
        openClusters.push(created);
      }
    }

    for (const c of openClusters) {
      if (!c.dirty) continue;
      const stats = computeClusterStats(c.items, nowMs);
      if (c.isNew) {
        clustersCreated++;
        await tx.query(
          `insert into public.failure_clusters (
             id, tenant_id, agent_id, mission, type, topic, centroid,
             size, people_count, has_critical, reopened_from_id,
             impact, sample_call_ids, status, first_seen_at, last_seen_at
           ) values (
             $1, $2, $3, $4, $5, $6, $7::vector,
             $8, $9, $10, $11,
             $12, $13::uuid[], 'open', $14, $15
           )`,
          [
            c.id,
            agent.tenant_id,
            agentId,
            c.mission,
            c.type,
            c.topic,
            toPgVector(c.centroid),
            c.size,
            stats.peopleCount,
            c.has_critical,
            c.reopened_from_id,
            stats.impactScore,
            c.sample_call_ids,
            c.first_seen_at.toISOString(),
            c.last_seen_at.toISOString(),
          ],
        );
      } else {
        clustersUpdated++;
        await tx.query(
          `update public.failure_clusters
              set centroid = $3::vector,
                  size = $4,
                  people_count = $5,
                  has_critical = $6,
                  impact = $7,
                  sample_call_ids = $8::uuid[],
                  first_seen_at = $9,
                  last_seen_at = $10
            where tenant_id = $1
              and id = $2`,
          [
            agent.tenant_id,
            c.id,
            toPgVector(c.centroid),
            c.size,
            stats.peopleCount,
            c.has_critical,
            stats.impactScore,
            c.sample_call_ids,
            c.first_seen_at.toISOString(),
            c.last_seen_at.toISOString(),
          ],
        );
      }

      for (const it of c.items) {
        if (!it.isNew) continue;
        await tx.query(
          `insert into public.failure_cluster_items (
             tenant_id, cluster_id, call_id, person_key, severity, occurred_at
           ) values ($1, $2, $3, $4, $5, $6)`,
          [agent.tenant_id, c.id, it.call_id, it.person_key, it.severity, it.occurred_at.toISOString()],
        );
      }

      const readyForProposal =
        c.has_critical ||
        (stats.callsCount >= PROPOSAL_MIN_CALLS &&
          stats.peopleCount >= PROPOSAL_MIN_PEOPLE &&
          stats.impactScore >= PROPOSAL_MIN_IMPACT);

      if (readyForProposal) {
        const existingProposal = await tx.query<{ id: string }>(
          `select id from public.improvement_proposals where tenant_id = $1 and cluster_id = $2 limit 1`,
          [agent.tenant_id, c.id],
        );
        if (existingProposal.length === 0) {
          const dedupe = `improve.propose:${c.id}`;
          const existingJob = await tx.query<{ id: number }>(
            `select id from public.job_queue where kind = 'improve.propose' and dedupe_key = $1 limit 1`,
            [dedupe],
          );
          if (existingJob.length === 0) {
            await enqueue(tx, 'improve.propose', { cluster_id: c.id }, { tenantId: agent.tenant_id, dedupe });
            proposalsQueued++;
          }
        }
      }
    }

    await tx.query(
      `update public.call_evaluations
          set clustered_at = $3
        where tenant_id = $1
          and id = any($2::uuid[])
          and clustered_at is null`,
      [agent.tenant_id, [...unclusteredIds], now.toISOString()],
    );
  });

  return {
    processed: evals.length,
    clustersUpdated,
    clustersCreated,
    proposalsQueued,
  };
}
