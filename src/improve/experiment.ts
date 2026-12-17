import { AgentSpec } from '../contracts/agent-spec.ts';
import { ProposalPatch } from '../contracts/improve.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { decide, probBetter } from './bandit.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WATCH_DAYS_MS = 7 * 86_400_000;
const WATCH_MAX_CONVERSATIONS = 200;
const BASELINE_DAYS_MS = 30 * 86_400_000;
const CHECKPOINT_STEP = 25;
const MIN_CHECKPOINT_N = 50;
const MIN_DNC_CASES = 5;

const HUMAN_CONV_FILTER = `
  c.status in ('completed', 'failed', 'busy', 'no_answer', 'canceled')
  and coalesce(c.answered_by, 'unknown') not in ('machine', 'ivr', 'screening')
  and (
    c.answered_by = 'human'
    or exists (
      select 1 from public.call_turns ct
       where ct.tenant_id = c.tenant_id and ct.call_id = c.id and ct.role = 'customer'
    )
  )
`;

type ExpRow = {
  id: string;
  tenant_id: string;
  agent_id: string;
  proposal_id: string | null;
  control_version_id: string;
  candidate_version_id: string;
  status: 'running' | 'promoted' | 'rolled_back' | 'stopped';
  candidate_share: string;
  decision: Record<string, unknown> | null;
  started_at: Date;
  ended_at: Date | null;
  features: string[] | null;
  agent_name: string;
  live_version_id: string | null;
  agent_status: string;
};

type ArmStats = {
  n: number;
  wins: number;
  dnc: number;
  content_p95: number;
};

export type TickResult = {
  action: 'continue' | 'promote' | 'rollback' | 'stopped' | 'kept' | 'noop';
  why: string;
};

async function winOutcomesForVersion(tx: Db, tenantId: string, versionId: string): Promise<string[]> {
  const [row] = await tx.query<{ spec: unknown }>(
    `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
    [tenantId, versionId],
  );
  const parsed = row ? AgentSpec.safeParse(row.spec) : null;
  if (!parsed?.success) return [];
  return parsed.data.outcomes.filter((o) => o.win).map((o) => o.key);
}

async function winOutcomesForAgent(tx: Db, tenantId: string, agentId: string): Promise<string[]> {
  const rows = await tx.query<{ spec: unknown }>(
    `select spec from public.agent_versions where tenant_id = $1 and agent_id = $2`,
    [tenantId, agentId],
  );
  const keys = new Set<string>();
  for (const r of rows) {
    const parsed = AgentSpec.safeParse(r.spec);
    if (parsed.success) {
      for (const o of parsed.data.outcomes) {
        if (o.win) keys.add(o.key);
      }
    }
  }
  return [...keys];
}

async function canaryArmStats(
  tx: Db,
  o: { tenantId: string; experimentId: string; arm: 'control' | 'candidate'; winOutcomes: string[] },
): Promise<ArmStats> {
  const [row] = await tx.query<{ n: number; wins: number; dnc: number; content_p95: number | null }>(
    `select
       count(*)::int as n,
       count(*) filter (where c.outcome = any($4::text[]))::int as wins,
       count(*) filter (where c.outcome = 'dnc')::int as dnc,
       percentile_cont(0.95) within group (
         order by coalesce((c.metrics->>'content_p95')::float8, (c.metrics->>'content_p50')::float8)
       ) filter (
         where jsonb_typeof(c.metrics->'content_p95') = 'number'
            or jsonb_typeof(c.metrics->'content_p50') = 'number'
       ) as content_p95
     from public.calls c
    where c.tenant_id = $1
      and c.experiment_id = $2
      and c.arm = $3
      and ${HUMAN_CONV_FILTER}`,
    [o.tenantId, o.experimentId, o.arm, o.winOutcomes],
  );
  return {
    n: row?.n ?? 0,
    wins: row?.wins ?? 0,
    dnc: row?.dnc ?? 0,
    content_p95: row?.content_p95 ? Math.round(row.content_p95) : 0,
  };
}

async function windowStats(
  tx: Db,
  o: {
    tenantId: string;
    agentId: string;
    versionId: string | null;
    from: Date;
    to: Date;
    inclusiveTo: boolean;
    winOutcomes: string[];
  },
): Promise<ArmStats> {
  const toCmp = o.inclusiveTo ? '<=' : '<';
  const versionClause = o.versionId ? 'and c.agent_version_id = $5' : '';
  const params: unknown[] = [o.tenantId, o.agentId, o.from, o.to];
  if (o.versionId) params.push(o.versionId);
  const winParam = `$${params.length + 1}`;
  params.push(o.winOutcomes);

  const [row] = await tx.query<{ n: number; wins: number; dnc: number }>(
    `select
       count(*)::int as n,
       count(*) filter (where c.outcome = any(${winParam}::text[]))::int as wins,
       count(*) filter (where c.outcome = 'dnc')::int as dnc
     from public.calls c
    where c.tenant_id = $1
      and c.agent_id = $2
      and c.created_at >= $3
      and c.created_at ${toCmp} $4
      ${versionClause}
      and ${HUMAN_CONV_FILTER}`,
    params,
  );
  return {
    n: row?.n ?? 0,
    wins: row?.wins ?? 0,
    dnc: row?.dnc ?? 0,
    content_p95: 0,
  };
}

async function rollbackToBase(
  tx: Db,
  deps: Deps,
  exp: ExpRow,
  now: Date,
  o: {
    patchKind: string | null;
    why: string;
    decisionExtra: Record<string, unknown>;
    controlStats: { n: number; wins: number };
    candidateStats: { n: number; wins: number };
  },
): Promise<void> {
  let didFaqUndo = false;
  if (o.patchKind === 'faq_variant' && exp.proposal_id) {
    const [propRow] = await tx.query<{ patch: unknown }>(
      `select patch from public.improvement_proposals where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.proposal_id],
    );
    const parsed = propRow ? ProposalPatch.safeParse(propRow.patch) : null;
    if (parsed?.success && parsed.data.kind === 'faq_variant') {
      await tx.query(
        `update public.knowledge_chunks
            set variants = array(select v from unnest(variants) v where not (v = any($3::text[])))
          where tenant_id = $1 and id = $2`,
        [exp.tenant_id, parsed.data.chunk_id, parsed.data.add_variants],
      );
      await tx.query(
        `update public.agents
            set knowledge_revision = knowledge_revision + 1, updated_at = $3
          where tenant_id = $1 and id = $2`,
        [exp.tenant_id, exp.agent_id, now],
      );
      didFaqUndo = true;
    }
  }

  if (!didFaqUndo && exp.candidate_version_id !== exp.control_version_id) {
    await tx.query(
      `update public.agent_versions
          set status = 'rolled_back'
        where tenant_id = $1 and id = $2 and status = 'published'`,
      [exp.tenant_id, exp.candidate_version_id],
    );
    await tx.query(
      `update public.agent_versions
          set status = 'published'
        where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.control_version_id],
    );
    await tx.query(
      `update public.agents
          set live_version_id = $3, status = 'live', updated_at = $4
        where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.agent_id, exp.control_version_id, now],
    );
    await enqueue(
      tx,
      'agent.prewarm',
      { agent_version_id: exp.control_version_id },
      { tenantId: exp.tenant_id, dedupe: `prewarm:${exp.control_version_id}` },
    );
  }

  await tx.query(
    `update public.experiments
        set status = 'rolled_back',
            ended_at = $3,
            control_n = $4,
            control_wins = $5,
            candidate_n = $6,
            candidate_wins = $7,
            decision = $8::jsonb
      where tenant_id = $1 and id = $2`,
    [
      exp.tenant_id,
      exp.id,
      now,
      o.controlStats.n,
      o.controlStats.wins,
      o.candidateStats.n,
      o.candidateStats.wins,
      JSON.stringify({
        ...o.decisionExtra,
        watching: false,
        action: 'rollback',
        why: o.why,
        message: o.why,
      }),
    ],
  );

  if (exp.proposal_id) {
    await tx.query(
      `update public.improvement_proposals
          set status = 'rolled_back', decided_at = $3
        where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.proposal_id, now],
    );
  }

  await tx.query(
    `insert into public.audit_log(tenant_id, actor_kind, action, target, detail)
     values($1, 'engine', 'agent.auto_rollback', $2, $3::jsonb)`,
    [
      exp.tenant_id,
      exp.proposal_id ? `improvement_proposals:${exp.proposal_id}` : `experiments:${exp.id}`,
      JSON.stringify({
        experiment_id: exp.id,
        proposal_id: exp.proposal_id,
        agent_id: exp.agent_id,
        reason: o.why,
        message: o.why,
      }),
    ],
  );

  log.warn(
    { tenantId: exp.tenant_id, agentId: exp.agent_id, experimentId: exp.id, why: o.why },
    'experiment auto-rolled back',
  );
  void notifyOwner(deps, {
    key: `experiment.rollback:${exp.id}`,
    severity: 'warn',
    text: `Auto-rollback for ${exp.agent_name}: ${o.why}`,
  });
}

async function stopManual(tx: Db, exp: ExpRow, now: Date, why: string): Promise<TickResult> {
  await tx.query(
    `update public.experiments
        set status = 'stopped',
            ended_at = $3,
            decision = coalesce(decision, '{}'::jsonb) || $4::jsonb
      where tenant_id = $1 and id = $2`,
    [
      exp.tenant_id,
      exp.id,
      now,
      JSON.stringify({ watching: false, action: 'stopped', why }),
    ],
  );
  if (exp.status === 'running') {
    if (exp.candidate_version_id !== exp.live_version_id) {
      await tx.query(
        `update public.agent_versions
            set status = 'rolled_back'
          where tenant_id = $1 and id = $2 and status = 'published'`,
        [exp.tenant_id, exp.candidate_version_id],
      );
    }
    if (exp.proposal_id) {
      await tx.query(
        `update public.improvement_proposals
            set status = 'rolled_back', decided_at = $3
          where tenant_id = $1 and id = $2 and status = 'canary'`,
        [exp.tenant_id, exp.proposal_id, now],
      );
    }
  }
  await tx.query(
    `insert into public.audit_log(tenant_id, actor_kind, action, target, detail)
     values($1, 'engine', 'agent.experiment_stopped', $2, $3::jsonb)`,
    [
      exp.tenant_id,
      exp.proposal_id ? `improvement_proposals:${exp.proposal_id}` : `experiments:${exp.id}`,
      JSON.stringify({ experiment_id: exp.id, agent_id: exp.agent_id, reason: why }),
    ],
  );
  return { action: 'stopped', why };
}

async function tickCanary(tx: Db, deps: Deps, exp: ExpRow, now: Date): Promise<TickResult> {
  if (exp.agent_status === 'archived' || exp.live_version_id !== exp.control_version_id) {
    return stopManual(tx, exp, now, 'Stopped because the agent was changed manually.');
  }

  const [ctrlWins, candWins] = await Promise.all([
    winOutcomesForVersion(tx, exp.tenant_id, exp.control_version_id),
    winOutcomesForVersion(tx, exp.tenant_id, exp.candidate_version_id),
  ]);

  const [control, candidate] = await Promise.all([
    canaryArmStats(tx, { tenantId: exp.tenant_id, experimentId: exp.id, arm: 'control', winOutcomes: ctrlWins }),
    canaryArmStats(tx, { tenantId: exp.tenant_id, experimentId: exp.id, arm: 'candidate', winOutcomes: candWins }),
  ]);

  const [critRow] = await tx.query<{ n: number }>(
    `select count(*)::int as n
       from public.call_evaluations ce
       join public.calls c on c.tenant_id = ce.tenant_id and c.id = ce.call_id
      where ce.tenant_id = $1
        and c.experiment_id = $2
        and c.arm = 'candidate'
        and exists (
          select 1 from jsonb_array_elements(ce.policy_violations) pv
           where pv->>'severity' = 'critical'
        )`,
    [exp.tenant_id, exp.id],
  );
  const criticalViolations = critRow?.n ?? 0;

  const contentP95 = { control: control.content_p95, candidate: candidate.content_p95 };
  const prevDecision = exp.decision && typeof exp.decision === 'object' ? exp.decision : {};
  const lastCheckedN = typeof prevDecision.last_checked_n === 'number' ? prevDecision.last_checked_n : 0;

  // Immediate safety/latency checks run at any time; Bayesian stopping checks run every 25 candidate calls from 50.
  const safetyCheck = decide({
    control: { n: 0, wins: 0 },
    candidate: { n: 0, wins: 0 },
    criticalViolations,
    contentP95,
  });

  const reachedCheckpoint =
    candidate.n >= MIN_CHECKPOINT_N &&
    Math.floor(candidate.n / CHECKPOINT_STEP) > Math.floor(lastCheckedN / CHECKPOINT_STEP);

  let d = decide({ control, candidate, criticalViolations, contentP95 });
  if (safetyCheck.action === 'rollback') {
    d = safetyCheck;
  } else if (!reachedCheckpoint && d.action !== 'continue') {
    const share = candidate.n < 50 ? 0.1 : candidate.n < 150 ? 0.25 : 0.5;
    const fraction = share === 0.1 ? '1 in 10' : share === 0.25 ? '1 in 4' : 'half of';
    d = { action: 'continue', share, why: `Trying the new version with ${fraction} callers.` };
  }

  if (d.action === 'rollback') {
    await rollbackToBase(tx, deps, exp, now, {
      patchKind: null,
      why: d.why,
      decisionExtra: { mode: 'canary', critical_violations: criticalViolations, content_p95: contentP95 },
      controlStats: control,
      candidateStats: candidate,
    });
    return { action: 'rollback', why: d.why };
  }

  if (d.action === 'promote') {
    await tx.query(
      `update public.agent_versions
          set status = 'published', published_at = coalesce(published_at, $3)
        where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.candidate_version_id, now],
    );
    await tx.query(
      `update public.agents
          set live_version_id = $3, status = 'live', updated_at = $4
        where tenant_id = $1 and id = $2`,
      [exp.tenant_id, exp.agent_id, exp.candidate_version_id, now],
    );
    await enqueue(
      tx,
      'agent.prewarm',
      { agent_version_id: exp.candidate_version_id },
      { tenantId: exp.tenant_id, dedupe: `prewarm:${exp.candidate_version_id}` },
    );

    await tx.query(
      `update public.experiments
          set status = 'promoted',
              ended_at = $3,
              control_n = $4,
              control_wins = $5,
              candidate_n = $6,
              candidate_wins = $7,
              decision = $8::jsonb
        where tenant_id = $1 and id = $2`,
      [
        exp.tenant_id,
        exp.id,
        now,
        control.n,
        control.wins,
        candidate.n,
        candidate.wins,
        JSON.stringify({ mode: 'canary', action: 'promote', why: d.why, message: d.why }),
      ],
    );

    if (exp.proposal_id) {
      const [prop] = await tx.query<{ cluster_id: string | null }>(
        `update public.improvement_proposals
            set status = 'promoted', decided_at = $3
          where tenant_id = $1 and id = $2
          returning cluster_id`,
        [exp.tenant_id, exp.proposal_id, now],
      );
      if (prop?.cluster_id) {
        await tx.query(
          `update public.failure_clusters set status = 'resolved' where tenant_id = $1 and id = $2`,
          [exp.tenant_id, prop.cluster_id],
        );
      }
    }

    await tx.query(
      `insert into public.audit_log(tenant_id, actor_kind, action, target, detail)
       values($1, 'engine', 'agent.experiment_promote', $2, $3::jsonb)`,
      [
        exp.tenant_id,
        exp.proposal_id ? `improvement_proposals:${exp.proposal_id}` : `experiments:${exp.id}`,
        JSON.stringify({
          experiment_id: exp.id,
          proposal_id: exp.proposal_id,
          candidate_version_id: exp.candidate_version_id,
          reason: d.why,
        }),
      ],
    );

    return { action: 'promote', why: d.why };
  }

  const nextCheckedN = reachedCheckpoint
    ? Math.floor(candidate.n / CHECKPOINT_STEP) * CHECKPOINT_STEP
    : lastCheckedN;

  await tx.query(
    `update public.experiments
        set candidate_share = $3,
            control_n = $4,
            control_wins = $5,
            candidate_n = $6,
            candidate_wins = $7,
            decision = $8::jsonb
      where tenant_id = $1 and id = $2`,
    [
      exp.tenant_id,
      exp.id,
      d.share,
      control.n,
      control.wins,
      candidate.n,
      candidate.wins,
      JSON.stringify({
        mode: 'canary',
        action: 'continue',
        why: d.why,
        last_checked_n: nextCheckedN,
      }),
    ],
  );

  return { action: 'continue', why: d.why };
}

async function tickWatch(tx: Db, deps: Deps, exp: ExpRow, now: Date): Promise<TickResult> {
  const decisionObj = exp.decision && typeof exp.decision === 'object' ? exp.decision : {};
  const patchKind = typeof decisionObj.patch_kind === 'string' ? decisionObj.patch_kind : null;
  const expectedLive = patchKind === 'faq_variant' ? exp.control_version_id : exp.candidate_version_id;

  if (exp.agent_status === 'archived' || exp.live_version_id !== expectedLive) {
    return stopManual(tx, exp, now, 'Watch stopped because the agent was changed manually.');
  }

  const baselineStart = new Date(exp.started_at.getTime() - BASELINE_DAYS_MS);
  const [oldWinOutcomes, newWinOutcomes] = await Promise.all([
    winOutcomesForAgent(tx, exp.tenant_id, exp.agent_id),
    winOutcomesForVersion(tx, exp.tenant_id, expectedLive),
  ]);

  const [oldStats, newStats] = await Promise.all([
    windowStats(tx, {
      tenantId: exp.tenant_id,
      agentId: exp.agent_id,
      versionId: null,
      from: baselineStart,
      to: exp.started_at,
      inclusiveTo: false,
      winOutcomes: oldWinOutcomes,
    }),
    windowStats(tx, {
      tenantId: exp.tenant_id,
      agentId: exp.agent_id,
      versionId: patchKind === 'faq_variant' ? null : exp.candidate_version_id,
      from: exp.started_at,
      to: now,
      inclusiveTo: true,
      winOutcomes: newWinOutcomes,
    }),
  ]);

  const [critRow] = await tx.query<{ n: number }>(
    `select count(*)::int as n
       from public.call_evaluations ce
       join public.calls c on c.tenant_id = ce.tenant_id and c.id = ce.call_id
      where ce.tenant_id = $1
        and c.agent_id = $2
        and c.created_at >= $3
        and c.created_at <= $4
        ${patchKind === 'faq_variant' ? '' : 'and c.agent_version_id = $5'}
        and exists (
          select 1 from jsonb_array_elements(ce.policy_violations) pv
           where pv->>'severity' = 'critical'
        )`,
    patchKind === 'faq_variant'
      ? [exp.tenant_id, exp.agent_id, exp.started_at, now]
      : [exp.tenant_id, exp.agent_id, exp.started_at, now, exp.candidate_version_id],
  );
  const criticalViolations = critRow?.n ?? 0;

  let rollbackWhy: string | null = null;
  if (criticalViolations >= 1) {
    rollbackWhy = 'A call broke a safety rule during the watch, so we put the old version back.';
  } else if (oldStats.n > 0 && newStats.n > 0 && probBetter(newStats, oldStats) >= 0.975) {
    rollbackWhy = 'Success rate dropped compared to the last 30 days, so we put the old version back.';
  } else if (
    newStats.n > 0 &&
    newStats.dnc >= MIN_DNC_CASES &&
    (oldStats.n === 0 || newStats.dnc * oldStats.n > 2 * oldStats.dnc * newStats.n)
  ) {
    rollbackWhy = 'More callers asked not to be called again, so we put the old version back.';
  }

  if (rollbackWhy) {
    await rollbackToBase(tx, deps, exp, now, {
      patchKind,
      why: rollbackWhy,
      decisionExtra: {
        mode: 'watch',
        patch_kind: patchKind,
        critical_violations: criticalViolations,
        dnc: { old: oldStats.dnc, old_n: oldStats.n, new: newStats.dnc, new_n: newStats.n },
      },
      controlStats: oldStats,
      candidateStats: newStats,
    });
    return { action: 'rollback', why: rollbackWhy };
  }

  const watchDone =
    now.getTime() - exp.started_at.getTime() >= WATCH_DAYS_MS ||
    newStats.n >= WATCH_MAX_CONVERSATIONS;

  if (watchDone) {
    const why = 'The new version passed the 7-day watch and stays live.';
    await tx.query(
      `update public.experiments
          set ended_at = $3,
              control_n = $4,
              control_wins = $5,
              candidate_n = $6,
              candidate_wins = $7,
              decision = $8::jsonb
        where tenant_id = $1 and id = $2`,
      [
        exp.tenant_id,
        exp.id,
        now,
        oldStats.n,
        oldStats.wins,
        newStats.n,
        newStats.wins,
        JSON.stringify({
          ...decisionObj,
          mode: 'watch',
          watching: false,
          action: 'kept',
          why,
        }),
      ],
    );
    return { action: 'kept', why };
  }

  const why = `Watching the new version (${newStats.n} of ${WATCH_MAX_CONVERSATIONS} conversations).`;
  await tx.query(
    `update public.experiments
        set control_n = $3,
            control_wins = $4,
            candidate_n = $5,
            candidate_wins = $6,
            decision = $7::jsonb
      where tenant_id = $1 and id = $2`,
    [
      exp.tenant_id,
      exp.id,
      oldStats.n,
      oldStats.wins,
      newStats.n,
      newStats.wins,
      JSON.stringify({
        ...decisionObj,
        mode: 'watch',
        watching: true,
        why,
      }),
    ],
  );
  return { action: 'continue', why };
}

/**
 * Job `improve.experiment_tick` (05 §7.6): updates traffic share, promotes, or auto-rolls back
 * a running canary experiment or an active 7-day post-rollout watch.
 */
export async function tickExperiment(deps: Deps, experimentId: string): Promise<TickResult> {
  if (!UUID_RE.test(experimentId)) return { action: 'noop', why: 'Invalid experiment id.' };

  const now = deps.now();
  return deps.db.tx(async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`experiment:${experimentId}`]);

    const [exp] = await tx.query<ExpRow>(
      `select e.id, e.tenant_id, e.agent_id, e.proposal_id,
              e.control_version_id, e.candidate_version_id,
              e.status, e.candidate_share::text as candidate_share,
              e.decision, e.started_at, e.ended_at,
              tl.features, a.name as agent_name, a.live_version_id, a.status as agent_status
         from public.experiments e
         join public.agents a on a.tenant_id = e.tenant_id and a.id = e.agent_id
         left join public.tenant_limits tl on tl.tenant_id = e.tenant_id
        where e.id = $1
        for update of e, a`,
      [experimentId],
    );

    if (!exp) return { action: 'noop', why: 'Experiment not found.' };
    if (!(exp.features ?? []).includes('self_improvement')) {
      return { action: 'noop', why: 'Self-improvement feature is disabled.' };
    }

    if (exp.status === 'running') {
      return tickCanary(tx, deps, exp, now);
    }

    const isWatch =
      exp.status === 'promoted' &&
      exp.ended_at === null &&
      exp.decision !== null &&
      typeof exp.decision === 'object' &&
      exp.decision.mode === 'watch';

    if (isWatch) {
      return tickWatch(tx, deps, exp, now);
    }

    return { action: 'noop', why: 'Experiment is already finished.' };
  });
}
