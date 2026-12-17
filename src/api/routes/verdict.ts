import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EvaluationVerdict } from '../../contracts/api.ts';
import { Id, Ok } from '../../contracts/common.ts';
import {
  JUDGE_AGREEMENT_MIN_SAMPLE,
  JUDGE_AGREEMENT_THRESHOLD,
  judgeHealth,
} from '../../improve/judge.ts';
import { notifyOwner } from '../../lib/alerts.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

// call_evaluations is read-only to `authenticated` under RLS (04 §1), so verdicts write via c.deps.db.tx after supervisor check.
export function verdictRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/calls/:id/verdict',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    body: EvaluationVerdict,
    reply: Ok,
    handler: async (c) => {
      const note = c.body.note.trim() ? c.body.note.trim() : null;
      let judgeModel = 'deterministic';

      await c.deps.db.tx(async (tx) => {
        const [existing] = await tx.query<{ id: string; human_verdict: string | null; judge_model: string }>(
          `select id, human_verdict, judge_model
             from public.call_evaluations
            where tenant_id = $1 and call_id = $2
            for update`,
          [c.tenantId, c.params.id],
        );
        if (!existing) throw new AppError('not_found', 'Not found');
        judgeModel = existing.judge_model;

        await tx.query(
          `update public.call_evaluations
              set human_verdict = $3,
                  human_note = $4
            where tenant_id = $1 and call_id = $2`,
          [c.tenantId, c.params.id, c.body.verdict, note],
        );

        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'call.evaluation.verdict', $3, $4::jsonb)`,
          [
            c.tenantId,
            c.userId,
            `calls:${c.params.id}`,
            JSON.stringify({
              old_verdict: existing.human_verdict,
              verdict: c.body.verdict,
              note,
            }),
          ],
        );
      });

      if (judgeModel !== 'deterministic') {
        const health = await judgeHealth(c.deps.db);
        if (
          health.n >= JUDGE_AGREEMENT_MIN_SAMPLE &&
          health.agreement !== null &&
          health.agreement < JUDGE_AGREEMENT_THRESHOLD
        ) {
          await notifyOwner(c.deps, {
            key: 'judge.agreement_low',
            severity: 'warn',
            text: `LLM judge agreement dropped to ${Math.round(health.agreement * 100)}% over the last ${health.n} human verdicts; judge-only proposals are paused.`,
          });
        }
      }

      return { ok: true as const };
    },
  });
}
