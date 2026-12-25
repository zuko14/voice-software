import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { validateSpec } from '../../agents/validate.ts';
import { specHash } from '../../agents/versions.ts';
import { encodeCursor, readCursor } from '../../billing/credits.ts';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import { ProposalDecision, ProposalPage } from '../../contracts/api.ts';
import type { Lang } from '../../contracts/common.ts';
import { Id, Ok, PageQuery } from '../../contracts/common.ts';
import { Failure, ProposalPatch } from '../../contracts/improve.ts';
import { enqueue } from '../../db/queue.ts';
import { applyPatch } from '../../improve/apply.ts';
import { assertNoConflict } from '../../knowledge/ingest.ts';
import { AppError } from '../../lib/errors.ts';
import { maskIn } from '../../lib/log.ts';
import { route } from '../route.ts';

type ProposalDb = {
  id: string;
  agent_id: string;
  cluster_id: string | null;
  kind: string;
  title: string;
  rationale: string;
  patch: unknown;
  base_version_id: string;
  candidate_version_id: string | null;
  status: string;
  needs_fact: boolean;
  created_at: Date;
  cluster_type: string | null;
  sample_call_ids: string[] | null;
};

type RegRunDb = {
  id: string;
  proposal_id: string;
  status: string;
  results: unknown;
  verdict: unknown;
  started_at: Date;
  finished_at: Date | null;
};

type ExpDb = {
  id: string;
  proposal_id: string;
  status: string;
  candidate_share: string;
  control_n: number;
  control_wins: number;
  candidate_n: number;
  candidate_wins: number;
  decision: unknown;
  started_at: Date;
  ended_at: Date | null;
};

const CANARY_MIN_CONVERSATIONS_PER_DAY = 100;
const APPROVABLE_REJECT_STATUSES = new Set(['draft', 'testing', 'test_failed', 'awaiting_approval']);

function summarizeRegression(r: RegRunDb | undefined): unknown | null {
  if (!r) return null;
  const arr = Array.isArray(r.results) ? (r.results as Array<{ golden_id?: string; passed?: boolean }>) : [];
  return {
    id: r.id,
    status: r.status,
    verdict: r.verdict ?? null,
    summary: {
      total_runs: arr.length,
      passed_runs: arr.filter((x) => x.passed).length,
      goldens: new Set(arr.map((x) => x.golden_id).filter(Boolean)).size,
    },
    started_at: r.started_at.toISOString(),
    finished_at: r.finished_at?.toISOString() ?? null,
  };
}

function summarizeExperiment(e: ExpDb | undefined): unknown | null {
  if (!e) return null;
  return {
    id: e.id,
    status: e.status,
    candidate_share: Number(e.candidate_share),
    control_n: e.control_n,
    control_wins: e.control_wins,
    candidate_n: e.candidate_n,
    candidate_wins: e.candidate_wins,
    decision: e.decision ?? null,
    started_at: e.started_at.toISOString(),
    ended_at: e.ended_at?.toISOString() ?? null,
  };
}

export function proposalRoutes(app: FastifyInstance): void {
  const byId = z.object({ id: Id });

  route(app, {
    method: 'GET',
    url: '/api/v1/proposals',
    auth: 'admin',
    query: PageQuery,
    reply: ProposalPage,
    handler: async (c) => {
      const offset = c.query.cursor ? readCursor(c.query.cursor) : 0;
      const rows = await c.db.query<ProposalDb>(
        `select p.id, p.agent_id, p.cluster_id, p.kind, p.title, p.rationale, p.patch,
                p.base_version_id, p.candidate_version_id, p.status, p.needs_fact, p.created_at,
                fc.type as cluster_type, fc.sample_call_ids
           from public.improvement_proposals p
           left join public.failure_clusters fc on fc.tenant_id = p.tenant_id and fc.id = p.cluster_id
          where p.tenant_id = $1
          order by case when p.status in ('awaiting_approval', 'canary') then 0 else 1 end,
                   coalesce(fc.impact, 0) desc,
                   p.created_at desc,
                   p.id desc
          limit $2 offset $3`,
        [c.tenantId, c.query.limit + 1, offset],
      );

      const hasNext = rows.length > c.query.limit;
      const slice = rows.slice(0, c.query.limit);
      const propIds = slice.map((r) => r.id);
      const callIds = [...new Set(slice.flatMap((r) => (r.sample_call_ids ?? []).slice(0, 5)))];

      const regMap = new Map<string, RegRunDb>();
      const expMap = new Map<string, ExpDb>();
      if (propIds.length > 0) {
        const regs = await c.db.query<RegRunDb>(
          `select distinct on (proposal_id)
                  id, proposal_id, status, results, verdict, started_at, finished_at
             from public.regression_runs
            where tenant_id = $1 and proposal_id = any($2::uuid[])
            order by proposal_id, started_at desc`,
          [c.tenantId, propIds],
        );
        for (const r of regs) regMap.set(r.proposal_id, r);

        const exps = await c.db.query<ExpDb>(
          `select distinct on (proposal_id)
                  id, proposal_id, status, candidate_share::text as candidate_share,
                  control_n, control_wins, candidate_n, candidate_wins, decision, started_at, ended_at
             from public.experiments
            where tenant_id = $1 and proposal_id = any($2::uuid[])
            order by proposal_id, started_at desc`,
          [c.tenantId, propIds],
        );
        for (const e of exps) expMap.set(e.proposal_id, e);
      }

      const evalByCall = new Map<string, z.infer<typeof Failure>[]>();
      if (callIds.length > 0) {
        const evals = await c.db.query<{ call_id: string; failures: unknown }>(
          `select call_id, failures
             from public.call_evaluations
            where tenant_id = $1 and call_id = any($2::uuid[])`,
          [c.tenantId, callIds],
        );
        for (const ev of evals) {
          const parsed = z.array(Failure).safeParse(ev.failures);
          if (parsed.success) evalByCall.set(ev.call_id, parsed.data);
        }
      }

      const items = slice.map((r) => {
        const patch = ProposalPatch.parse(r.patch);
        const evidence: Array<{ call_id: string; turn_seq: number; text: string }> = [];
        for (const cid of (r.sample_call_ids ?? []).slice(0, 5)) {
          const failures = evalByCall.get(cid) ?? [];
          for (const f of failures) {
            if (r.cluster_type && f.type !== r.cluster_type) continue;
            if (!f.evidence.trim()) continue;
            evidence.push({ call_id: cid, turn_seq: f.turn_seq, text: maskIn(f.evidence) });
            if (evidence.length >= 5) break;
          }
          if (evidence.length >= 5) break;
        }
        return {
          id: r.id,
          agent_id: r.agent_id,
          kind: r.kind,
          title: r.title,
          rationale: r.rationale,
          patch,
          status: r.status,
          needs_fact: r.needs_fact,
          evidence,
          regression: summarizeRegression(regMap.get(r.id)),
          experiment: summarizeExperiment(expMap.get(r.id)),
          created_at: r.created_at.toISOString(),
        };
      });

      return {
        items,
        next_cursor: hasNext ? encodeCursor([offset + c.query.limit]) : null,
      };
    },
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/proposals/:id/decision',
    auth: 'admin',
    feature: 'self_improvement',
    slow: true,
    params: byId,
    body: ProposalDecision,
    reply: Ok,
    handler: async (c) => {
      const outcome = await c.deps.db.tx(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`proposal_decision:${c.params.id}`]);

        const [proposal] = await tx.query<{
          id: string;
          agent_id: string;
          cluster_id: string | null;
          kind: string;
          patch: unknown;
          base_version_id: string;
          candidate_version_id: string | null;
          status: string;
          needs_fact: boolean;
        }>(
          `select id, agent_id, cluster_id, kind, patch, base_version_id, candidate_version_id, status, needs_fact
             from public.improvement_proposals
            where tenant_id = $1 and id = $2
            for update`,
          [c.tenantId, c.params.id],
        );
        if (!proposal) throw new AppError('not_found', 'Not found');

        const [agent] = await tx.query<{ id: string; live_version_id: string | null; status: string }>(
          `select id, live_version_id, status
             from public.agents
            where tenant_id = $1 and id = $2
            for update`,
          [c.tenantId, proposal.agent_id],
        );
        if (!agent) throw new AppError('not_found', 'Not found');

        const patch = ProposalPatch.parse(proposal.patch);
        const decision = c.body;

        if (decision.action === 'answer_fact') {
          if (proposal.status !== 'awaiting_approval' || (!proposal.needs_fact && patch.kind !== 'ask_admin_fact')) {
            throw new AppError('conflict', 'This suggestion is no longer waiting for an answer');
          }
          const topic = patch.kind === 'ask_admin_fact' ? patch.topic : 'general';
          const question = patch.kind === 'ask_admin_fact' ? patch.question : '';
          const triggers =
            decision.class === 'conditional' && decision.triggers.length === 0
              ? [topic]
              : decision.triggers;

          if (decision.class !== 'forbidden') {
            await assertNoConflict(tx, c.tenantId, proposal.agent_id, { topic, content: decision.answer });
          }

          const [chunk] = await tx.query<{ id: string }>(
            `insert into public.knowledge_chunks(
               tenant_id, agent_id, class, topic, question, content, triggers, approved_by, approved_at
             ) values($1,$2,$3,$4,$5,$6,$7::text[],$8,now())
             returning id`,
            [c.tenantId, proposal.agent_id, decision.class, topic, question, decision.answer, triggers, c.userId],
          );

          await enqueue(tx, 'knowledge.enrich', { chunk_ids: [chunk!.id] }, { tenantId: c.tenantId });
          await tx.query(
            `update public.agents set knowledge_revision = knowledge_revision + 1, updated_at = now() where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.agent_id],
          );
          await tx.query(
            `update public.improvement_proposals
                set status = 'promoted', needs_fact = false, decided_by = $3, decided_at = now()
              where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.id, c.userId],
          );
          if (proposal.cluster_id) {
            await tx.query(
              `update public.failure_clusters set status = 'resolved' where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.cluster_id],
            );
          }
          await tx.query(
            `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
             values($1, $2, 'user', 'proposal.answer_fact', $3, $4::jsonb)`,
            [
              c.tenantId,
              c.userId,
              `improvement_proposals:${proposal.id}`,
              JSON.stringify({ chunk_id: chunk!.id, class: decision.class, topic }),
            ],
          );
          return { retestConflict: false };
        }

        if (decision.action === 'approve') {
          if (proposal.status !== 'awaiting_approval' || proposal.needs_fact) {
            throw new AppError('conflict', 'Only a tested suggestion waiting for approval can be approved');
          }

          // Only approve if the live version is still the base; otherwise re-test against current live
          if (agent.live_version_id !== proposal.base_version_id) {
            if (!agent.live_version_id) {
              await tx.query(
                `update public.improvement_proposals set status = 'test_failed' where tenant_id = $1 and id = $2`,
                [c.tenantId, proposal.id],
              );
              return { retestConflict: true, reason: 'This agent has no live version.' };
            }

            const [liveVer] = await tx.query<{ id: string; spec: unknown }>(
              `select id, spec from public.agent_versions where tenant_id = $1 and id = $2`,
              [c.tenantId, agent.live_version_id],
            );
            const [limits] = await tx.query<{ languages: Lang[]; max_call_seconds: number }>(
              `select languages, max_call_seconds from public.tenant_limits where tenant_id = $1`,
              [c.tenantId],
            );
            const liveSpec = liveVer ? AgentSpec.safeParse(liveVer.spec) : null;
            let nextCandidateId: string | null = null;
            let retestOk = false;

            if (liveSpec?.success) {
              try {
                const applied = applyPatch(liveSpec.data, patch);
                if ('chunk' in applied) {
                  retestOk = true;
                } else if ('spec' in applied) {
                  const problems = validateSpec(applied.spec, {
                    languages: limits?.languages ?? liveSpec.data.languages,
                    max_call_seconds: limits?.max_call_seconds ?? liveSpec.data.policies.max_call_sec,
                  });
                  if (problems.length === 0) {
                    const [ver] = await tx.query<{ id: string }>(
                      `insert into public.agent_versions(
                         tenant_id, agent_id, version, status, spec, spec_hash, source, parent_version_id
                       )
                       select $1, $2, coalesce(max(version), 0) + 1, 'candidate', $3::jsonb, $4, 'engine', $5
                         from public.agent_versions
                        where tenant_id = $1 and agent_id = $2
                       returning id`,
                      [c.tenantId, proposal.agent_id, JSON.stringify(applied.spec), specHash(applied.spec), agent.live_version_id],
                    );
                    nextCandidateId = ver!.id;
                    retestOk = true;
                  }
                }
              } catch {
                retestOk = false;
              }
            }

            if (retestOk) {
              await tx.query(
                `update public.improvement_proposals
                    set base_version_id = $3, candidate_version_id = $4, status = 'testing'
                  where tenant_id = $1 and id = $2`,
                [c.tenantId, proposal.id, agent.live_version_id, nextCandidateId],
              );
              await enqueue(
                tx,
                'improve.regress',
                { proposal_id: proposal.id },
                { tenantId: c.tenantId, dedupe: `improve.regress:${proposal.id}:rebase:${agent.live_version_id}` },
              );
              await tx.query(
                `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
                 values($1, $2, 'user', 'proposal.retest', $3, $4::jsonb)`,
                [
                  c.tenantId,
                  c.userId,
                  `improvement_proposals:${proposal.id}`,
                  JSON.stringify({ old_base_version_id: proposal.base_version_id, new_base_version_id: agent.live_version_id }),
                ],
              );
              return {
                retestConflict: true,
                reason: 'The live agent changed since this suggestion was tested. We are testing it again against the live version.',
              };
            }

            await tx.query(
              `update public.improvement_proposals set status = 'test_failed' where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.id],
            );
            return {
              retestConflict: true,
              reason: 'The live agent changed and this suggestion no longer applies cleanly.',
            };
          }

          const [runningExp] = await tx.query<{ id: string }>(
            `select id from public.experiments where tenant_id = $1 and agent_id = $2 and status = 'running' limit 1`,
            [c.tenantId, proposal.agent_id],
          );
          if (runningExp) {
            throw new AppError('conflict', 'A canary test is already running on this agent. Stop it or let it finish first');
          }

          const [regRun] = await tx.query<{ id: string; verdict: unknown }>(
            `select id, verdict
               from public.regression_runs
              where tenant_id = $1 and proposal_id = $2 and status = 'passed'
              order by started_at desc
              limit 1`,
            [c.tenantId, proposal.id],
          );
          if (!regRun) {
            throw new AppError('conflict', 'This suggestion does not have a passing test run');
          }

          if (decision.rollout === 'canary') {
            const now = c.deps.now();
            const dayAgo = new Date(now.getTime() - 86_400_000);
            const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
            const [vol] = await tx.query<{ c24: number; c7d: number }>(
              `select
                 count(*) filter (where c.created_at >= $3)::int as c24,
                 count(*) filter (where c.created_at >= $4)::int as c7d
               from public.calls c
              where c.tenant_id = $1
                and c.agent_id = $2
                and c.created_at >= $4
                and coalesce(c.answered_by, 'unknown') not in ('machine', 'ivr', 'screening')
                and (c.answered_by = 'human' or exists (
                  select 1 from public.call_turns ct
                   where ct.tenant_id = c.tenant_id and ct.call_id = c.id and ct.role = 'customer'
                ))`,
              [c.tenantId, proposal.agent_id, dayAgo, weekAgo],
            );
            const convPerDay = Math.max(vol?.c24 ?? 0, (vol?.c7d ?? 0) / 7);
            if (convPerDay < CANARY_MIN_CONVERSATIONS_PER_DAY) {
              throw new AppError(
                'validation_failed',
                `Canary rollout needs at least ${CANARY_MIN_CONVERSATIONS_PER_DAY} conversations a day`,
              );
            }
            if (!proposal.candidate_version_id) {
              throw new AppError('validation_failed', 'Use full rollout for FAQ phrasing updates');
            }

            await tx.query(
              `update public.agent_versions
                  set status = 'published', published_at = now(), published_by = $3
                where tenant_id = $1 and id = $2 and status = 'candidate'`,
              [c.tenantId, proposal.candidate_version_id, c.userId],
            );
            const [exp] = await tx.query<{ id: string }>(
              `insert into public.experiments(
                 tenant_id, agent_id, proposal_id, control_version_id, candidate_version_id, status, candidate_share, started_at
               ) values($1,$2,$3,$4,$5,'running',0.10,$6)
               returning id`,
              [c.tenantId, proposal.agent_id, proposal.id, proposal.base_version_id, proposal.candidate_version_id, now],
            );
            await tx.query(
              `update public.improvement_proposals
                  set status = 'canary', decided_by = $3, decided_at = now()
                where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.id, c.userId],
            );
            await enqueue(
              tx,
              'agent.prewarm',
              { agent_version_id: proposal.candidate_version_id },
              { tenantId: c.tenantId, dedupe: `prewarm:${proposal.candidate_version_id}` },
            );
            await tx.query(
              `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
               values($1, $2, 'user', 'proposal.approve', $3, $4::jsonb)`,
              [
                c.tenantId,
                c.userId,
                `improvement_proposals:${proposal.id}`,
                JSON.stringify({
                  rollout: 'canary',
                  experiment_id: exp!.id,
                  regression_run_id: regRun.id,
                  verdict: regRun.verdict,
                  base_version_id: proposal.base_version_id,
                  candidate_version_id: proposal.candidate_version_id,
                }),
              ],
            );
            return { retestConflict: false };
          }

          // Full rollout
          if (patch.kind === 'faq_variant') {
            await tx.query(
              `update public.knowledge_chunks
                  set variants = array(select distinct unnest(variants || $3::text[]))
                where tenant_id = $1 and id = $2`,
              [c.tenantId, patch.chunk_id, patch.add_variants],
            );
            await tx.query(
              `update public.agents set knowledge_revision = knowledge_revision + 1, updated_at = now() where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.agent_id],
            );
          } else if (proposal.candidate_version_id) {
            await tx.query(
              `update public.agent_versions
                  set status = 'published', published_at = now(), published_by = $3
                where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.candidate_version_id, c.userId],
            );
            await tx.query(
              `update public.agents
                  set live_version_id = $3, status = 'live', updated_at = now()
                where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.agent_id, proposal.candidate_version_id],
            );
            await enqueue(
              tx,
              'agent.prewarm',
              { agent_version_id: proposal.candidate_version_id },
              { tenantId: c.tenantId, dedupe: `prewarm:${proposal.candidate_version_id}` },
            );
          }

          const now = c.deps.now();
          const watchUntil = new Date(now.getTime() + 7 * 86_400_000).toISOString();
          await tx.query(
            `insert into public.experiments(
               tenant_id, agent_id, proposal_id, control_version_id, candidate_version_id,
               status, candidate_share, decision, started_at
             ) values($1,$2,$3,$4,$5,'promoted',0,$6::jsonb,$7)`,
            [
              c.tenantId,
              proposal.agent_id,
              proposal.id,
              proposal.base_version_id,
              proposal.candidate_version_id ?? proposal.base_version_id,
              JSON.stringify({
                mode: 'watch',
                watching: true,
                patch_kind: patch.kind,
                watch_until: watchUntil,
                why: 'Watching the new version for 7 days or 200 conversations.',
              }),
              now,
            ],
          );

          await tx.query(
            `update public.improvement_proposals
                set status = 'promoted', decided_by = $3, decided_at = now()
              where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.id, c.userId],
          );
          if (proposal.cluster_id) {
            await tx.query(
              `update public.failure_clusters set status = 'resolved' where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.cluster_id],
            );
          }
          await tx.query(
            `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
             values($1, $2, 'user', 'proposal.approve', $3, $4::jsonb)`,
            [
              c.tenantId,
              c.userId,
              `improvement_proposals:${proposal.id}`,
              JSON.stringify({
                rollout: 'full',
                regression_run_id: regRun.id,
                verdict: regRun.verdict,
                base_version_id: proposal.base_version_id,
                candidate_version_id: proposal.candidate_version_id,
              }),
            ],
          );
          return { retestConflict: false };
        }

        if (decision.action === 'reject') {
          if (!APPROVABLE_REJECT_STATUSES.has(proposal.status)) {
            throw new AppError('conflict', 'This suggestion has already been decided');
          }
          await tx.query(
            `update public.improvement_proposals
                set status = 'rejected', decided_by = $3, decided_at = now()
              where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.id, c.userId],
          );
          if (proposal.cluster_id) {
            await tx.query(
              `update public.failure_clusters set status = 'dismissed' where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.cluster_id],
            );
          }
          await tx.query(
            `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
             values($1, $2, 'user', 'proposal.reject', $3, $4::jsonb)`,
            [c.tenantId, c.userId, `improvement_proposals:${proposal.id}`, JSON.stringify({ reason: decision.reason })],
          );
          return { retestConflict: false };
        }

        // rollback
        if (proposal.status !== 'canary' && proposal.status !== 'promoted') {
          throw new AppError('conflict', 'Only an approved change can be undone');
        }
        if (proposal.status === 'canary') {
          if (proposal.candidate_version_id && proposal.candidate_version_id !== agent.live_version_id) {
            await tx.query(
              `update public.agent_versions set status = 'rolled_back' where tenant_id = $1 and id = $2 and status = 'published'`,
              [c.tenantId, proposal.candidate_version_id],
            );
          }
          await tx.query(
            `update public.experiments
                set status = 'rolled_back', ended_at = now(), decision = $3::jsonb
              where tenant_id = $1 and proposal_id = $2 and status = 'running'`,
            [
              c.tenantId,
              proposal.id,
              JSON.stringify({ watching: false, action: 'rollback', why: decision.reason, reason: decision.reason, by: c.userId }),
            ],
          );
        } else if (patch.kind === 'ask_admin_fact') {
          const [ansAudit] = await tx.query<{ chunk_id: string | null }>(
            `select detail->>'chunk_id' as chunk_id
               from public.audit_log
              where tenant_id = $1 and action = 'proposal.answer_fact' and target = $2
              order by id desc
              limit 1`,
            [c.tenantId, `improvement_proposals:${proposal.id}`],
          );
          if (ansAudit?.chunk_id) {
            await tx.query(
              `update public.knowledge_chunks set approved_at = null, approved_by = null where tenant_id = $1 and id = $2`,
              [c.tenantId, ansAudit.chunk_id],
            );
            await tx.query(
              `update public.agents set knowledge_revision = knowledge_revision + 1, updated_at = now() where tenant_id = $1 and id = $2`,
              [c.tenantId, proposal.agent_id],
            );
          }
        } else if (patch.kind === 'faq_variant') {
          await tx.query(
            `update public.knowledge_chunks
                set variants = array(select v from unnest(variants) v where not (v = any($3::text[])))
              where tenant_id = $1 and id = $2`,
            [c.tenantId, patch.chunk_id, patch.add_variants],
          );
          await tx.query(
            `update public.agents set knowledge_revision = knowledge_revision + 1, updated_at = now() where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.agent_id],
          );
        } else if (proposal.candidate_version_id) {
          if (agent.live_version_id !== proposal.candidate_version_id) {
            throw new AppError('conflict', 'A newer version of this agent is live, so undoing this change would remove that version too. Restore the version you want from the agent page.');
          }
          await tx.query(
            `update public.agent_versions set status = 'rolled_back' where tenant_id = $1 and id = $2 and status = 'published'`,
            [c.tenantId, proposal.candidate_version_id],
          );
          await tx.query(
            `update public.agent_versions set status = 'published' where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.base_version_id],
          );
          await tx.query(
            `update public.agents set live_version_id = $3, updated_at = now() where tenant_id = $1 and id = $2`,
            [c.tenantId, proposal.agent_id, proposal.base_version_id],
          );
          await enqueue(
            tx,
            'agent.prewarm',
            { agent_version_id: proposal.base_version_id },
            { tenantId: c.tenantId, dedupe: `prewarm:${proposal.base_version_id}` },
          );
        }

        if (proposal.status === 'promoted') {
          await tx.query(
            `update public.experiments
                set status = 'rolled_back',
                    ended_at = coalesce(ended_at, now()),
                    decision = coalesce(decision, '{}'::jsonb) || $3::jsonb
              where tenant_id = $1 and proposal_id = $2 and ended_at is null`,
            [c.tenantId, proposal.id, JSON.stringify({ watching: false, action: 'rollback', reason: decision.reason, by: c.userId })],
          );
        }

        await tx.query(
          `update public.improvement_proposals
              set status = 'rolled_back', decided_by = $3, decided_at = now()
            where tenant_id = $1 and id = $2`,
          [c.tenantId, proposal.id, c.userId],
        );
        await tx.query(
          `insert into public.audit_log(tenant_id, actor_user_id, actor_kind, action, target, detail)
           values($1, $2, 'user', 'proposal.rollback', $3, $4::jsonb)`,
          [
            c.tenantId,
            c.userId,
            `improvement_proposals:${proposal.id}`,
            JSON.stringify({
              reason: decision.reason,
              base_version_id: proposal.base_version_id,
              candidate_version_id: proposal.candidate_version_id,
            }),
          ],
        );
        return { retestConflict: false };
      });

      if (outcome.retestConflict) {
        throw new AppError('conflict', outcome.reason ?? 'The live agent changed since this suggestion was tested.');
      }
      return { ok: true as const };
    },
  });
}
