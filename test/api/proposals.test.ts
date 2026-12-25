import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { specHash } from '../../src/agents/versions.ts';
import { buildServer } from '../../src/api/server.ts';
import { ProposalPage } from '../../src/contracts/api.ts';
import { ApiError, Ok } from '../../src/contracts/common.ts';
import type { ProposalPatch } from '../../src/contracts/improve.ts';
import type { Db } from '../../src/db/client.ts';
import { log } from '../../src/lib/log.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';

let db: Db;
let d: ReturnType<typeof fakeDeps>;
let server: ReturnType<typeof buildServer>;

before(async () => {
  db = await makeDb();
  d = fakeDeps({ db });
  server = buildServer(d, { checkReplies: true });
});

const edu = getTemplate('education')!;

async function makeProposalScenario(o: {
  status?: string;
  patch?: ProposalPatch;
  needsFact?: boolean;
  conversationsToday?: number;
  withPassedRun?: boolean;
  selfImprovement?: boolean;
} = {}) {
  const t = await seedTenant(db, { leads: 1 });
  if (o.selfImprovement === false) {
    await db.query(`update tenant_limits set features = array_remove(features, 'self_improvement') where tenant_id = $1`, [t.tenantId]);
  } else {
    await db.query(
      `update tenant_limits set features = array(select distinct unnest(features || array['self_improvement'])) where tenant_id = $1`,
      [t.tenantId],
    );
  }

  // Add a second admin and a viewer for RBAC & concurrency tests
  const [u2] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`admin2-${randomUUID().slice(0, 8)}@example.test`],
  );
  const admin2Id = u2!.id;
  await db.query(
    `insert into user_profiles(user_id, full_name, must_change_password) values($1, 'Second Admin', false)`,
    [admin2Id],
  );
  await db.query(
    `insert into memberships(tenant_id, user_id, role) values($1, $2, 'admin')`,
    [t.tenantId, admin2Id],
  );
  const [uv] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`viewer-${randomUUID().slice(0, 8)}@example.test`],
  );
  const viewerId = uv!.id;
  await db.query(
    `insert into memberships(tenant_id, user_id, role) values($1, $2, 'viewer')`,
    [t.tenantId, viewerId],
  );

  const baseSpec = structuredClone(edu.spec);
  const baseVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'published', $4::jsonb, $5, 'template', now()
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [baseVerId, t.tenantId, t.agentId, JSON.stringify(baseSpec), specHash(baseSpec)],
  );
  await db.query(`update agents set live_version_id = $2, status = 'live' where id = $1`, [t.agentId, baseVerId]);

  const patch: ProposalPatch = o.patch ?? {
    kind: 'prompt_patch',
    node_id: baseSpec.missions[0]!.flow[0]!.id,
    goal: 'Greet warmly and confirm child interest first.',
  };

  let candVerId: string | null = null;
  if (patch.kind !== 'ask_admin_fact' && patch.kind !== 'faq_variant') {
    const candSpec = structuredClone(baseSpec);
    candSpec.missions[0]!.flow[0]!.goal = 'Greet warmly and confirm child interest first.';
    candVerId = randomUUID();
    await db.query(
      `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, parent_version_id)
       select $1, $2, $3, coalesce(max(version), 0) + 1, 'candidate', $4::jsonb, $5, 'engine', $6
         from agent_versions where tenant_id = $2 and agent_id = $3`,
      [candVerId, t.tenantId, t.agentId, JSON.stringify(candSpec), specHash(candSpec), baseVerId],
    );
  }

  const callId = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, outcome, language, answered_by)
     values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','callback','en-IN','human')`,
    [callId, t.tenantId, t.leadIds[0]!, t.agentId, baseVerId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms)
     values($1,$2,1,'customer','Do you have parking?','en-IN',1000)`,
    [t.tenantId, callId],
  );
  await db.query(
    `insert into call_evaluations(tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, policy_violations, failures, judge_model)
     values($1,$2,$3,1,'{"goal":2,"accuracy":3,"listening":3,"naturalness":3,"objection":3,"language":4}'::jsonb,65,false,'[]'::jsonb,$4::jsonb,'test')`,
    [
      t.tenantId,
      callId,
      baseVerId,
      JSON.stringify([{ type: 'goal_drift', turn_seq: 1, evidence: 'Do you have parking?', topic: 'parking' }]),
    ],
  );

  const clusterId = randomUUID();
  await db.query(
    `insert into failure_clusters(id, tenant_id, agent_id, mission, type, topic, size, people_count, impact, sample_call_ids, status)
     values($1,$2,$3,'invite_visit','goal_drift','parking',3,3,9,$4::uuid[],'proposed')`,
    [clusterId, t.tenantId, t.agentId, [callId]],
  );

  const convCount = o.conversationsToday ?? 0;
  const callTs = new Date(d.now().getTime() - 2 * 3_600_000);
  for (let i = 0; i < convCount; i++) {
    await db.query(
      `insert into calls(tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, answered_by, created_at)
       values($1,$2,$3,$4,$5,$6,'outbound','invite_visit','+919876543211','completed','human',$7)`,
      [t.tenantId, t.leadIds[0]!, t.agentId, baseVerId, t.numberId, t.accountId, callTs],
    );
  }

  const proposalId = randomUUID();
  await db.query(
    `insert into improvement_proposals(id, tenant_id, agent_id, cluster_id, kind, title, rationale, patch, base_version_id, candidate_version_id, status, needs_fact)
     values($1,$2,$3,$4,$5,'Improve greeting','Hold greeting before location',$6::jsonb,$7,$8,$9,$10)`,
    [
      proposalId,
      t.tenantId,
      t.agentId,
      clusterId,
      patch.kind,
      JSON.stringify(patch),
      baseVerId,
      candVerId,
      o.status ?? 'awaiting_approval',
      o.needsFact ?? patch.kind === 'ask_admin_fact',
    ],
  );

  let regressionRunId: string | null = null;
  if (o.withPassedRun !== false && patch.kind !== 'ask_admin_fact') {
    regressionRunId = randomUUID();
    await db.query(
      `insert into regression_runs(id, tenant_id, proposal_id, base_version_id, candidate_version_id, status, results, verdict, started_at, finished_at)
       values($1,$2,$3,$4,$5,'passed','[]'::jsonb,'{"pass":true,"reasons":[],"coverage":"ok"}'::jsonb, now() - interval '2 minutes', now() - interval '1 minute')`,
      [regressionRunId, t.tenantId, proposalId, baseVerId, candVerId ?? baseVerId],
    );
  }

  return { ...t, admin2Id, viewerId, baseVerId, candVerId, clusterId, callId, proposalId, regressionRunId, baseSpec };
}

const req = (
  tenantId: string,
  userId: string,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
) =>
  server.inject({
    method,
    url,
    headers: { authorization: `Bearer ${d.fake.signIn(userId)}`, 'x-tenant-id': tenantId },
    ...(body !== undefined ? { payload: body as object } : {}),
  });

test('GET /proposals enforces admin role, tenant isolation, evidence, and pagination', async () => {
  const s = await makeProposalScenario();
  const other = await makeProposalScenario();

  assert.equal((await req(s.tenantId, s.supervisorId, 'GET', '/api/v1/proposals')).statusCode, 403);
  assert.equal((await req(s.tenantId, s.viewerId, 'GET', '/api/v1/proposals')).statusCode, 403);

  const res = await req(s.tenantId, s.adminId, 'GET', '/api/v1/proposals?limit=10');
  assert.equal(res.statusCode, 200, res.body);
  const page = ProposalPage.parse(res.json());
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]!.id, s.proposalId);
  assert.ok(page.items[0]!.evidence.length >= 1);
  assert.ok(page.items[0]!.regression !== null);

  // Tenant isolation
  const otherRes = await req(other.tenantId, other.adminId, 'GET', '/api/v1/proposals');
  const otherPage = ProposalPage.parse(otherRes.json());
  assert.ok(!otherPage.items.some((p) => p.id === s.proposalId));
  assert.equal(
    (await req(other.tenantId, other.adminId, 'POST', `/api/v1/proposals/${s.proposalId}/decision`, { action: 'reject', reason: 'Nope' })).statusCode,
    404,
  );
});

test('only awaiting_approval can be approved, only by admin, and only if live version is still base (else re-tested)', async () => {
  const draft = await makeProposalScenario({ status: 'draft' });
  assert.equal(
    (await req(draft.tenantId, draft.supervisorId, 'POST', `/api/v1/proposals/${draft.proposalId}/decision`, { action: 'approve', rollout: 'full' })).statusCode,
    403,
  );
  const rDraft = await req(draft.tenantId, draft.adminId, 'POST', `/api/v1/proposals/${draft.proposalId}/decision`, { action: 'approve', rollout: 'full' });
  assert.equal(rDraft.statusCode, 409);

  // Move live_version_id away from base_version_id
  const moved = await makeProposalScenario({ status: 'awaiting_approval' });
  const newerSpec = structuredClone(moved.baseSpec);
  newerSpec.persona.style = 'Warm and concise';
  const newerVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'published', $4::jsonb, $5, 'human', now()
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [newerVerId, moved.tenantId, moved.agentId, JSON.stringify(newerSpec), specHash(newerSpec)],
  );
  await db.query(`update agents set live_version_id = $2 where id = $1`, [moved.agentId, newerVerId]);

  const rMoved = await req(moved.tenantId, moved.adminId, 'POST', `/api/v1/proposals/${moved.proposalId}/decision`, { action: 'approve', rollout: 'full' });
  assert.equal(rMoved.statusCode, 409);
  assert.equal(ApiError.parse(rMoved.json()).error.code, 'conflict');

  const [prop] = await db.query<{ status: string; base_version_id: string; candidate_version_id: string }>(
    `select status, base_version_id, candidate_version_id from improvement_proposals where id = $1`,
    [moved.proposalId],
  );
  assert.equal(prop!.status, 'testing');
  assert.equal(prop!.base_version_id, newerVerId);
  assert.notEqual(prop!.candidate_version_id, moved.candVerId);

  const jobs = await db.query<{ kind: string; payload: { proposal_id: string } }>(
    `select kind, payload from job_queue where tenant_id = $1 and kind = 'improve.regress' and status = 'queued'`,
    [moved.tenantId],
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.proposal_id, moved.proposalId);
});

test('answer_fact creates an approved fact with the admin as approver and closes the cluster', async () => {
  const s = await makeProposalScenario({
    patch: { kind: 'ask_admin_fact', question: '14 callers asked about parking. What should IRA say?', topic: 'parking', asked_count: 14 },
    status: 'awaiting_approval',
    needsFact: true,
  });

  const res = await req(s.tenantId, s.adminId, 'POST', `/api/v1/proposals/${s.proposalId}/decision`, {
    action: 'answer_fact',
    answer: 'Free covered parking is available right in front of the academy.',
    class: 'verified',
    triggers: ['parking'],
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(Ok.parse(res.json()), { ok: true });

  const [chunk] = await db.query<{ topic: string; content: string; class: string; approved_by: string; approved_at: Date | null }>(
    `select topic, content, class, approved_by, approved_at from knowledge_chunks where tenant_id = $1 and agent_id = $2 and topic = 'parking'`,
    [s.tenantId, s.agentId],
  );
  assert.ok(chunk);
  assert.equal(chunk.approved_by, s.adminId);
  assert.ok(chunk.approved_at !== null);
  assert.equal(chunk.class, 'verified');

  const [cluster] = await db.query<{ status: string }>(`select status from failure_clusters where id = $1`, [s.clusterId]);
  assert.equal(cluster!.status, 'resolved');

  const [prop] = await db.query<{ status: string; needs_fact: boolean; decided_by: string }>(
    `select status, needs_fact, decided_by from improvement_proposals where id = $1`,
    [s.proposalId],
  );
  assert.equal(prop!.status, 'promoted');
  assert.equal(prop!.needs_fact, false);
  assert.equal(prop!.decided_by, s.adminId);
});

test('canary is offered only with >= 100 conversations a day; full rollout works below 100 and audits test result', async () => {
  const lowVol = await makeProposalScenario({ conversationsToday: 98 }); // 98 + 1 cluster call = 99 < 100
  const rCanaryLow = await req(lowVol.tenantId, lowVol.adminId, 'POST', `/api/v1/proposals/${lowVol.proposalId}/decision`, {
    action: 'approve',
    rollout: 'canary',
  });
  assert.equal(rCanaryLow.statusCode, 422);

  const rFullLow = await req(lowVol.tenantId, lowVol.adminId, 'POST', `/api/v1/proposals/${lowVol.proposalId}/decision`, {
    action: 'approve',
    rollout: 'full',
  });
  assert.equal(rFullLow.statusCode, 200, rFullLow.body);
  const [agentAfterFull] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [lowVol.agentId]);
  assert.equal(agentAfterFull!.live_version_id, lowVol.candVerId);

  const [auditFull] = await db.query<{ action: string; actor_user_id: string; detail: { regression_run_id: string; verdict: { pass: boolean } } }>(
    `select action, actor_user_id, detail from audit_log where tenant_id = $1 and action = 'proposal.approve'`,
    [lowVol.tenantId],
  );
  assert.ok(auditFull);
  assert.equal(auditFull.actor_user_id, lowVol.adminId);
  assert.equal(auditFull.detail.regression_run_id, lowVol.regressionRunId);
  assert.equal(auditFull.detail.verdict.pass, true);

  // >= 100 conversations a day allows canary (99 + 1 cluster call = 100)
  const highVol = await makeProposalScenario({ conversationsToday: 99 });
  const rCanaryHigh = await req(highVol.tenantId, highVol.adminId, 'POST', `/api/v1/proposals/${highVol.proposalId}/decision`, {
    action: 'approve',
    rollout: 'canary',
  });
  assert.equal(rCanaryHigh.statusCode, 200, rCanaryHigh.body);

  const [exp] = await db.query<{ status: string; candidate_share: string; control_version_id: string; candidate_version_id: string }>(
    `select status, candidate_share::text as candidate_share, control_version_id, candidate_version_id from experiments where proposal_id = $1`,
    [highVol.proposalId],
  );
  assert.ok(exp);
  assert.equal(exp.status, 'running');
  assert.equal(Number(exp.candidate_share), 0.1);
  assert.equal(exp.control_version_id, highVol.baseVerId);
  assert.equal(exp.candidate_version_id, highVol.candVerId);
});

test('two admins clicking concurrently yield exactly one decision', async () => {
  const s = await makeProposalScenario({ conversationsToday: 120 });
  const [r1, r2] = await Promise.all([
    req(s.tenantId, s.adminId, 'POST', `/api/v1/proposals/${s.proposalId}/decision`, { action: 'approve', rollout: 'canary' }),
    req(s.tenantId, s.admin2Id, 'POST', `/api/v1/proposals/${s.proposalId}/decision`, { action: 'approve', rollout: 'canary' }),
  ]);

  const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const exps = await db.query(`select id from experiments where proposal_id = $1`, [s.proposalId]);
  assert.equal(exps.length, 1);

  const audits = await db.query(`select id from audit_log where tenant_id = $1 and action = 'proposal.approve'`, [s.tenantId]);
  assert.equal(audits.length, 1);
});

test('reject dismisses cluster and rollback restores base version or stops canary', async () => {
  const rej = await makeProposalScenario();
  const rRej = await req(rej.tenantId, rej.adminId, 'POST', `/api/v1/proposals/${rej.proposalId}/decision`, {
    action: 'reject',
    reason: 'Too wordy for callers',
  });
  assert.equal(rRej.statusCode, 200);
  const [rejProp] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [rej.proposalId]);
  const [rejClu] = await db.query<{ status: string }>(`select status from failure_clusters where id = $1`, [rej.clusterId]);
  assert.equal(rejProp!.status, 'rejected');
  assert.equal(rejClu!.status, 'dismissed');

  // Rollback after full promotion
  const prom = await makeProposalScenario();
  await req(prom.tenantId, prom.adminId, 'POST', `/api/v1/proposals/${prom.proposalId}/decision`, { action: 'approve', rollout: 'full' });
  const rRb = await req(prom.tenantId, prom.adminId, 'POST', `/api/v1/proposals/${prom.proposalId}/decision`, {
    action: 'rollback',
    reason: 'Undo change',
  });
  assert.equal(rRb.statusCode, 200);
  const [agentAfterRb] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [prom.agentId]);
  assert.equal(agentAfterRb!.live_version_id, prom.baseVerId);
  const [promProp] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [prom.proposalId]);
  assert.equal(promProp!.status, 'rolled_back');
});

test('undoing an old change is refused when a newer version is live, so nobody loses the newer version', async () => {
  const p = await makeProposalScenario();
  await req(p.tenantId, p.adminId, 'POST', `/api/v1/proposals/${p.proposalId}/decision`, { action: 'approve', rollout: 'full' });
  const [v] = await db.query<{ id: string }>(
    `insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash, source)
     select tenant_id, agent_id, max(version) + 1, 'published', (array_agg(spec))[1], 'h-newer', 'human' from agent_versions where agent_id = $1 group by 1, 2 returning id`, [p.agentId]);
  await db.query(`update agents set live_version_id = $2 where id = $1`, [p.agentId, v!.id]);
  const r = await req(p.tenantId, p.adminId, 'POST', `/api/v1/proposals/${p.proposalId}/decision`, { action: 'rollback', reason: 'Undo change' });
  assert.equal(r.statusCode, 409);
  assert.equal((await db.query<{ v: string }>(`select live_version_id as v from agents where id = $1`, [p.agentId]))[0]!.v, v!.id);
});
