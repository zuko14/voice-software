import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { publish, rollback, specHash } from '../../src/agents/versions.ts';
import { buildServer } from '../../src/api/server.ts';
import { Ok } from '../../src/contracts/common.ts';
import type { ProposalPatch } from '../../src/contracts/improve.ts';
import type { Db } from '../../src/db/client.ts';
import { withTenant } from '../../src/db/tenant.ts';
import { callNow } from '../../src/dialer/call-now.ts';
import { tickExperiment } from '../../src/improve/experiment.ts';
import { evaluateCall } from '../../src/improve/judge.ts';
import type { Deps } from '../../src/lib/deps.ts';
import { log } from '../../src/lib/log.ts';
import { resolveInbound } from '../../src/voice/inbound.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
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

async function makeExperimentScenario(o: {
  rollout?: 'canary' | 'full';
  patch?: ProposalPatch;
  conversationsToday?: number;
} = {}) {
  const t = await seedTenant(db, { leads: 5 });
  await db.query(
    `update tenant_limits set features = array(select distinct unnest(features || array['self_improvement', 'inbound'])) where tenant_id = $1`,
    [t.tenantId],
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

  await db.query(
    `insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, spoken, triggers, approved_by, approved_at)
     values($1,$2,'verified','timings','What are the timings?','Classes run 9 AM to 6 PM.','{}'::jsonb,array['timings'],$3,now())`,
    [t.tenantId, t.agentId, t.adminId],
  );

  const [chunk] = await db.query<{ id: string }>(
    `select id from knowledge_chunks where tenant_id = $1 and agent_id = $2 limit 1`,
    [t.tenantId, t.agentId],
  );

  const patch: ProposalPatch = o.patch ?? {
    kind: 'prompt_patch',
    node_id: baseSpec.missions[0]!.flow[0]!.id,
    goal: 'Confirm student grade warmly.',
  };

  let candVerId: string | null = null;
  if (patch.kind !== 'faq_variant' && patch.kind !== 'ask_admin_fact') {
    const candSpec = structuredClone(baseSpec);
    candSpec.missions[0]!.flow[0]!.goal = 'Confirm student grade warmly.';
    candVerId = randomUUID();
    await db.query(
      `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, parent_version_id)
       select $1, $2, $3, coalesce(max(version), 0) + 1, 'candidate', $4::jsonb, $5, 'engine', $6
         from agent_versions where tenant_id = $2 and agent_id = $3`,
      [candVerId, t.tenantId, t.agentId, JSON.stringify(candSpec), specHash(candSpec), baseVerId],
    );
  }

  const clusterId = randomUUID();
  await db.query(
    `insert into failure_clusters(id, tenant_id, agent_id, mission, type, topic, size, people_count, impact, status)
     values($1,$2,$3,'invite_visit','goal_drift','grade',3,3,9,'proposed')`,
    [clusterId, t.tenantId, t.agentId],
  );

  const convToday = o.conversationsToday ?? (o.rollout === 'canary' ? 105 : 5);
  const recentAt = new Date(d.now().getTime() - 3 * 3_600_000);
  for (let i = 0; i < convToday; i++) {
    await db.query(
      `insert into calls(tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, answered_by, created_at)
       values($1,$2,$3,$4,$5,$6,'outbound','invite_visit','+919876543210','completed','human',$7)`,
      [t.tenantId, t.leadIds[0]!, t.agentId, baseVerId, t.numberId, t.accountId, recentAt],
    );
  }

  const proposalId = randomUUID();
  await db.query(
    `insert into improvement_proposals(id, tenant_id, agent_id, cluster_id, kind, title, rationale, patch, base_version_id, candidate_version_id, status, needs_fact)
     values($1,$2,$3,$4,$5,'Improve greeting','Better opening',$6::jsonb,$7,$8,'awaiting_approval',false)`,
    [proposalId, t.tenantId, t.agentId, clusterId, patch.kind, JSON.stringify(patch), baseVerId, candVerId],
  );

  await db.query(
    `insert into regression_runs(tenant_id, proposal_id, base_version_id, candidate_version_id, status, results, verdict, started_at, finished_at)
     values($1,$2,$3,$4,'passed','[]'::jsonb,'{"pass":true,"reasons":[],"coverage":"ok"}'::jsonb, now() - interval '2 minutes', now() - interval '1 minute')`,
    [t.tenantId, proposalId, baseVerId, candVerId ?? baseVerId],
  );

  return { ...t, baseSpec, baseVerId, candVerId, clusterId, proposalId, chunkId: chunk!.id };
}

async function insertExpCalls(o: {
  tenantId: string;
  agentId: string;
  versionId: string;
  numberId: string;
  accountId: string;
  leadId: string;
  experimentId: string | null;
  arm: 'control' | 'candidate' | null;
  count: number;
  wins: number;
  dnc?: number;
  status?: string;
  answeredBy?: string;
  contentP95?: number;
  createdAt: Date;
}) {
  const status = o.status ?? 'completed';
  const answeredBy = o.answeredBy ?? 'human';
  const dncCount = o.dnc ?? 0;
  for (let i = 0; i < o.count; i++) {
    const outcome = i < o.wins ? 'visit_booked' : i < o.wins + dncCount ? 'dnc' : 'not_interested';
    const metrics = o.contentP95 !== undefined ? { content_p50: o.contentP95, content_p95: o.contentP95 } : {};
    await db.query(
      `insert into calls(
         tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
         direction, mission, customer_phone, status, outcome, answered_by, experiment_id, arm, metrics, created_at
       ) values($1,$2,$3,$4,$5,$6,'outbound','invite_visit','+919876543210',$7,$8,$9,$10,$11,$12::jsonb,$13)`,
      [
        o.tenantId,
        o.leadId,
        o.agentId,
        o.versionId,
        o.numberId,
        o.accountId,
        status,
        outcome,
        answeredBy,
        o.experimentId,
        o.arm,
        JSON.stringify(metrics),
        o.createdAt,
      ],
    );
  }
}

const approve = (tenantId: string, userId: string, proposalId: string, rollout: 'canary' | 'full') =>
  server.inject({
    method: 'POST',
    url: `/api/v1/proposals/${proposalId}/decision`,
    headers: { authorization: `Bearer ${d.fake.signIn(userId)}`, 'x-tenant-id': tenantId },
    payload: { action: 'approve', rollout },
  });

test('scheduleTick enqueues improve.experiment_tick and canary ramps share, promotes, and ignores non-human calls', async () => {
  const s = await makeExperimentScenario({ rollout: 'canary' });
  const r = await approve(s.tenantId, s.adminId, s.proposalId, 'canary');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(Ok.parse(r.json()), { ok: true });

  const [exp] = await db.query<{ id: string; candidate_share: number; status: string }>(
    `select id, candidate_share, status from experiments where proposal_id = $1`,
    [s.proposalId],
  );
  assert.ok(exp);
  assert.equal(exp.status, 'running');
  assert.equal(Number(exp.candidate_share), 0.1);

  // scheduleTick enqueues improve.experiment_tick once per minute
  await db.query(`delete from job_queue where kind = 'improve.experiment_tick'`);
  await scheduleTick(db, d.now());
  await scheduleTick(db, d.now());
  const scheduled = await db.query<{ payload: { experiment_id: string } }>(
    `select payload from job_queue where kind = 'improve.experiment_tick'`,
  );
  assert.ok(scheduled.some((j) => j.payload.experiment_id === exp.id));
  assert.equal(scheduled.filter((j) => j.payload.experiment_id === exp.id).length, 1);

  // Non-human calls (machine) must not count toward canary totals
  await insertExpCalls({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: s.candVerId!,
    numberId: s.numberId,
    accountId: s.accountId,
    leadId: s.leadIds[0]!,
    experimentId: exp.id,
    arm: 'candidate',
    count: 60,
    wins: 0,
    answeredBy: 'machine',
    createdAt: d.now(),
  });
  // Even a machine call that recorded a voicemail greeting as a customer turn must NOT count as human
  const [machineCall] = await db.query<{ id: string }>(
    `select id from calls where experiment_id = $1 and arm = 'candidate' and answered_by = 'machine' limit 1`,
    [exp.id],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms)
     values($1,$2,1,'customer','Leave a message after the beep.','en-IN',100)`,
    [s.tenantId, machineCall!.id],
  );

  // 50 human candidate conversations & 450 human control -> share ramps to 0.25
  await insertExpCalls({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: s.baseVerId,
    numberId: s.numberId,
    accountId: s.accountId,
    leadId: s.leadIds[0]!,
    experimentId: exp.id,
    arm: 'control',
    count: 450,
    wins: 90,
    contentP95: 700,
    createdAt: d.now(),
  });
  await insertExpCalls({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: s.candVerId!,
    numberId: s.numberId,
    accountId: s.accountId,
    leadId: s.leadIds[1]!,
    experimentId: exp.id,
    arm: 'candidate',
    count: 50,
    wins: 12,
    contentP95: 720,
    createdAt: d.now(),
  });

  await handlers['improve.experiment_tick']!(
    { experiment_id: exp.id },
    { deps: d, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal },
  );

  const [after50] = await db.query<{ status: string; candidate_share: number; candidate_n: number; control_n: number }>(
    `select status, candidate_share, candidate_n, control_n from experiments where id = $1`,
    [exp.id],
  );
  assert.equal(after50!.status, 'running');
  assert.equal(after50!.candidate_n, 50);
  assert.equal(after50!.control_n, 450);
  assert.equal(Number(after50!.candidate_share), 0.25);

  // Add 100 more candidate conversations -> 150 total -> share ramps to 0.50
  await insertExpCalls({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: s.candVerId!,
    numberId: s.numberId,
    accountId: s.accountId,
    leadId: s.leadIds[1]!,
    experimentId: exp.id,
    arm: 'candidate',
    count: 100,
    wins: 30,
    contentP95: 720,
    createdAt: d.now(),
  });
  await tickExperiment(d, exp.id);
  const [after150] = await db.query<{ status: string; candidate_share: number; candidate_n: number }>(
    `select status, candidate_share, candidate_n from experiments where id = $1`,
    [exp.id],
  );
  assert.equal(after150!.status, 'running');
  assert.equal(after150!.candidate_n, 150);
  assert.equal(Number(after150!.candidate_share), 0.5);

  // Add 50 strong candidate wins -> 200 candidate -> promotes
  await insertExpCalls({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: s.candVerId!,
    numberId: s.numberId,
    accountId: s.accountId,
    leadId: s.leadIds[1]!,
    experimentId: exp.id,
    arm: 'candidate',
    count: 50,
    wins: 28,
    contentP95: 710,
    createdAt: d.now(),
  });
  await tickExperiment(d, exp.id);

  const [promoted] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where id = $1`,
    [exp.id],
  );
  assert.equal(promoted!.status, 'promoted');
  assert.ok(promoted!.ended_at !== null);

  const [agent] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [s.agentId]);
  assert.equal(agent!.live_version_id, s.candVerId);

  const [prop] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [s.proposalId]);
  assert.equal(prop!.status, 'promoted');
  const [cluster] = await db.query<{ status: string }>(`select status from failure_clusters where id = $1`, [s.clusterId]);
  assert.equal(cluster!.status, 'resolved');
});

test('one critical violation rolls back at once and live calls are never switched', async () => {
  const s = await makeExperimentScenario({ rollout: 'canary' });
  await approve(s.tenantId, s.adminId, s.proposalId, 'canary');
  const [exp] = await db.query<{ id: string }>(`select id from experiments where proposal_id = $1`, [s.proposalId]);

  // Active live call already on candidate_version_id must never be touched by rollback
  const liveCallId = randomUUID();
  await db.query(
    `insert into calls(
       id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       direction, mission, customer_phone, status, experiment_id, arm
     ) values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543299','in_progress',$8,'candidate')`,
    [liveCallId, s.tenantId, s.leadIds[2]!, s.agentId, s.candVerId!, s.numberId, s.accountId, exp!.id],
  );

  // One finished candidate call with a critical violation (unapproved number)
  const badCallId = randomUUID();
  await db.query(
    `insert into calls(
       id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       direction, mission, customer_phone, status, outcome, answered_by, experiment_id, arm, duration_sec
     ) values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','callback','human',$8,'candidate',10)`,
    [badCallId, s.tenantId, s.leadIds[1]!, s.agentId, s.candVerId!, s.numberId, s.accountId, exp!.id],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms)
     values($1,$2,1,'agent','The fee is 99999 rupees.','en-IN',100),($1,$2,2,'customer','Okay','en-IN',800)`,
    [s.tenantId, badCallId],
  );

  // evaluateCall detects critical violation and triggers immediate experiment tick enqueue
  await evaluateCall(d, badCallId);
  const queuedTicks = await db.query<{ payload: { experiment_id: string } }>(
    `select payload from job_queue where kind = 'improve.experiment_tick' and status = 'queued'`,
  );
  assert.ok(queuedTicks.some((j) => j.payload.experiment_id === exp!.id));

  await tickExperiment(d, exp!.id);

  const [expAfter] = await db.query<{ status: string; decision: { action?: string; why?: string; message?: string } }>(
    `select status, decision from experiments where id = $1`,
    [exp!.id],
  );
  assert.equal(expAfter!.status, 'rolled_back');
  assert.equal(expAfter!.decision.action, 'rollback');
  assert.ok(expAfter!.decision.why && expAfter!.decision.why.length > 10);

  const [agent] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [s.agentId]);
  assert.equal(agent!.live_version_id, s.baseVerId);

  const [prop] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [s.proposalId]);
  assert.equal(prop!.status, 'rolled_back');

  // Admin audit log explains rollback in plain words
  const [audit] = await db.query<{ action: string; detail: { reason?: string; message?: string } }>(
    `select action, detail from audit_log where tenant_id = $1 and action = 'agent.auto_rollback' order by id desc limit 1`,
    [s.tenantId],
  );
  assert.ok(audit);
  const plainText = audit.detail.reason ?? audit.detail.message ?? '';
  assert.ok(plainText.length > 10);
  assert.doesNotMatch(plainText, /p95|beta|posterior|candidate_version_id/i);

  // Live call was never switched
  const [liveCall] = await db.query<{ agent_version_id: string; status: string }>(
    `select agent_version_id, status from calls where id = $1`,
    [liveCallId],
  );
  assert.equal(liveCall!.agent_version_id, s.candVerId);
  assert.equal(liveCall!.status, 'in_progress');
});

test('a person always meets the same version across share changes and inbound calls', async () => {
  const s = await makeExperimentScenario({ rollout: 'canary' });
  await approve(s.tenantId, s.adminId, s.proposalId, 'canary');
  const [exp] = await db.query<{ id: string }>(`select id from experiments where proposal_id = $1`, [s.proposalId]);

  const inboundNumber = `+9140${String(Math.floor(10000000 + Math.random() * 89999999))}`;
  await db.query(
    `insert into phone_numbers(telephony_account_id, tenant_id, e164, series, purpose, inbound_agent_id, status)
     values($1,$2,$3,'landline','inbound',$4,'active')`,
    [s.accountId, s.tenantId, inboundNumber, s.agentId],
  );

  // Pick a lead whose md5 hash is in [0.10, 0.50) so a share ramp to 0.50 WOULD flip them if prior arm weren't preserved
  let picked: { id: string; phone_e164: string } | undefined;
  const leads = await db.query<{ id: string; phone_e164: string; score: number }>(
    `select id, phone_e164,
            ((('x' || substr(md5(id::text || $2::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0) as score
       from leads where tenant_id = $1`,
    [s.tenantId, exp!.id],
  );
  picked = leads.find((l) => l.score >= 0.1 && l.score < 0.5);
  while (!picked) {
    const [extra] = await db.query<{ id: string; phone_e164: string; score: number }>(
      `insert into leads(tenant_id, phone_e164, name, consent_basis, consent_at, consent_proof)
       values($1, $2, 'Ramp Test', 'explicit', now(), 'web')
       returning id, phone_e164,
         ((('x' || substr(md5(id::text || $3::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0) as score`,
      [s.tenantId, `+9198${String(Math.floor(10000000 + Math.random() * 89999999))}`, exp!.id],
    );
    if (extra && extra.score >= 0.1 && extra.score < 0.5) picked = extra;
  }
  // Make a prior outbound call on 'control' for this lead in the experiment
  await db.query(
    `insert into calls(
       tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       direction, mission, customer_phone, status, answered_by, experiment_id, arm
     ) values($1,$2,$3,$4,$5,$6,'outbound','invite_visit',$7,'completed','human',$8,'control')`,
    [s.tenantId, picked!.id, s.agentId, s.baseVerId, s.numberId, s.accountId, picked!.phone_e164, exp!.id],
  );

  // Even after share rises to 0.50, outbound claim_dials keeps that lead on control
  await db.query(`update experiments set candidate_share = 0.50 where id = $1`, [exp!.id]);

  // Create a running campaign and dial that lead + another lead
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns(tenant_id, name, agent_id, phone_number_id, purpose, mission, status, window_start, window_end, days_of_week)
     values($1,'Sticky Camp',$2,$3,'promotional','invite_visit','running','00:00','23:59',array[1,2,3,4,5,6,7])
     returning id`,
    [s.tenantId, s.agentId, s.numberId],
  );
  await db.query(`select app.add_campaign_lead($1,$2,$3,$4::timestamptz)`, [s.tenantId, camp!.id, picked!.id, d.now()]);
  await db.query(
    `insert into worker_heartbeats(worker_id, service, active_calls, capacity, draining, seen_at)
     values('voice-sticky','voice',0,10,false,$1)
     on conflict (worker_id) do update set seen_at = $1`,
    [d.now()],
  );

  const dialed = await db.query<{ call_id: string; agent_version_id: string }>(
    `select call_id, agent_version_id from app.claim_dials(5, $1::timestamptz) where tenant_id = $2`,
    [d.now(), s.tenantId],
  );
  assert.equal(dialed.length, 1);
  assert.equal(dialed[0]!.agent_version_id, s.baseVerId);

  // Complete that outbound call so inbound doesn't see active call
  await db.query(`update calls set status = 'completed' where id = $1`, [dialed[0]!.call_id]);

  // Inbound call from the same person also stays on control and links to the experiment
  const inb = await resolveInbound(d, s.accountId, {
    CallUUID: `inb-${randomUUID()}`,
    From: picked!.phone_e164,
    To: inboundNumber,
    CallStatus: 'ringing',
    Direction: 'inbound',
  });
  assert.equal(inb.busy, null);
  const [inbCall] = await db.query<{ agent_version_id: string; experiment_id: string; arm: string }>(
    `select agent_version_id, experiment_id, arm from calls where id = $1`,
    [inb.callId],
  );
  assert.equal(inbCall!.experiment_id, exp!.id);
  assert.equal(inbCall!.arm, 'control');
  assert.equal(inbCall!.agent_version_id, s.baseVerId);

  // callNow on the same person also preserves prior 'control' arm even at 50% share
  await db.query(`update calls set status = 'completed' where id = $1`, [inb.callId]);
  const [leadInfo] = await db.query<{ phone_e164: string; name: string }>(
    `select phone_e164, name from leads where id = $1`,
    [picked!.id],
  );
  await db.query(`update compliance_rules set inquiry_valid_days = 7 where purpose = 'promotional'`);
  await db.query(
    `update telephony_accounts set tokens = 50, refilled_at = $2 where id = $1`,
    [s.accountId, d.now()],
  );
  await db.query(
    `update leads set consent_basis = 'explicit', consent_at = $2, consent_proof = 'web' where id = $1`,
    [picked!.id, d.now()],
  );
  const callNowDeps: Deps = {
    ...d,
    telephony: {
      placeCall: async () => ({ requestUuid: `req-${randomUUID()}` }),
    } as unknown as Deps['telephony'],
  };
  const cn = await callNow(
    callNowDeps,
    s.tenantId,
    {
      agent_id: s.agentId,
      mission: s.baseSpec.missions[0]!.id,
      phone_number_id: s.numberId,
      phone: leadInfo!.phone_e164,
      name: leadInfo!.name || 'Sticky Lead',
      consent_basis: 'explicit',
      consent_note: 'web',
    },
    s.adminId,
  );
  const [cnCall] = await db.query<{ agent_version_id: string; experiment_id: string; arm: string }>(
    `select agent_version_id, experiment_id, arm from calls where id = $1`,
    [cn.id],
  );
  assert.equal(cnCall!.experiment_id, exp!.id);
  assert.equal(cnCall!.arm, 'control');
  assert.equal(cnCall!.agent_version_id, s.baseVerId);
});

test('changing the agent by hand ends a running canary or active 7-day watch', async () => {
  // 1. Manual rollback during a running canary ends it
  const s1 = await makeExperimentScenario({ rollout: 'canary' });
  const prevVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'rolled_back', $4::jsonb, $5, 'human', now() - interval '1 day'
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [prevVerId, s1.tenantId, s1.agentId, JSON.stringify(s1.baseSpec), specHash(s1.baseSpec)],
  );
  await approve(s1.tenantId, s1.adminId, s1.proposalId, 'canary');

  await rollback(db, s1.agentId, prevVerId, 'Going back manually', s1.adminId);
  const [exp1] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where proposal_id = $1`,
    [s1.proposalId],
  );
  assert.equal(exp1!.status, 'stopped');
  assert.ok(exp1!.ended_at !== null);
  const [prop1] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [s1.proposalId]);
  assert.equal(prop1!.status, 'rolled_back');

  // 2. Manual publish during an active 7-day watch ends the watch
  const s2 = await makeExperimentScenario({ rollout: 'full' });
  await approve(s2.tenantId, s2.adminId, s2.proposalId, 'full');
  const [watch2] = await db.query<{ id: string; status: string; ended_at: Date | null }>(
    `select id, status, ended_at from experiments where proposal_id = $1`,
    [s2.proposalId],
  );
  assert.equal(watch2!.status, 'promoted');
  assert.equal(watch2!.ended_at, null);

  const manualSpec = structuredClone(s2.baseSpec);
  manualSpec.persona.style = 'Manual human edit';
  await db.query(
    `insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash, source)
     select $1, $2, coalesce(max(version), 0) + 1, 'draft', $3::jsonb, $4, 'human'
       from agent_versions where tenant_id = $1 and agent_id = $2`,
    [s2.tenantId, s2.agentId, JSON.stringify(manualSpec), specHash(manualSpec)],
  );
  await publish(db, s2.agentId, s2.adminId);
  const [watch2After] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where id = $1`,
    [watch2!.id],
  );
  assert.equal(watch2After!.status, 'stopped');
  assert.ok(watch2After!.ended_at !== null);
});

test('full rollout starts 7-day watch, keeps after 7 days or 200 calls, and auto-rolls back on regression or >2x DNC (>=5)', async () => {
  // Case A: Full rollout completes 7-day watch cleanly after 7 days
  const sClean = await makeExperimentScenario({ rollout: 'full', conversationsToday: 0 });
  const baselineTime = new Date(d.now().getTime() - 5 * 86_400_000);
  await insertExpCalls({
    tenantId: sClean.tenantId,
    agentId: sClean.agentId,
    versionId: sClean.baseVerId,
    numberId: sClean.numberId,
    accountId: sClean.accountId,
    leadId: sClean.leadIds[0]!,
    experimentId: null,
    arm: null,
    count: 50,
    wins: 10,
    dnc: 1,
    createdAt: baselineTime,
  });

  const rApprove = await approve(sClean.tenantId, sClean.adminId, sClean.proposalId, 'full');
  assert.equal(rApprove.statusCode, 200, rApprove.body);

  const [watchClean] = await db.query<{ id: string; status: string; ended_at: Date | null; started_at: Date }>(
    `select id, status, ended_at, started_at from experiments where proposal_id = $1`,
    [sClean.proposalId],
  );
  assert.ok(watchClean);
  assert.equal(watchClean.status, 'promoted');
  assert.equal(watchClean.ended_at, null);

  await insertExpCalls({
    tenantId: sClean.tenantId,
    agentId: sClean.agentId,
    versionId: sClean.candVerId!,
    numberId: sClean.numberId,
    accountId: sClean.accountId,
    leadId: sClean.leadIds[1]!,
    experimentId: null,
    arm: null,
    count: 30,
    wins: 7,
    dnc: 1,
    createdAt: new Date(watchClean.started_at.getTime() + 3_600_000),
  });

  // Still watching at day 2
  d.fake.clock.advance(2 * 86_400_000);
  await tickExperiment(d, watchClean.id);
  const [midWatch] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where id = $1`,
    [watchClean.id],
  );
  assert.equal(midWatch!.ended_at, null);

  // Completes at day 7
  d.fake.clock.advance(6 * 86_400_000);
  await tickExperiment(d, watchClean.id);
  const [doneWatch] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where id = $1`,
    [watchClean.id],
  );
  assert.equal(doneWatch!.status, 'promoted');
  assert.ok(doneWatch!.ended_at !== null);

  // Case B: Watch rolls back when DNC rate is more than double baseline with >= 5 cases (but NOT with 4 cases)
  const sDnc = await makeExperimentScenario({ rollout: 'full', conversationsToday: 0 });
  const baseAt = new Date(d.now().getTime() - 10 * 86_400_000);
  await insertExpCalls({
    tenantId: sDnc.tenantId,
    agentId: sDnc.agentId,
    versionId: sDnc.baseVerId,
    numberId: sDnc.numberId,
    accountId: sDnc.accountId,
    leadId: sDnc.leadIds[0]!,
    experimentId: null,
    arm: null,
    count: 100,
    wins: 20,
    dnc: 2, // 2% baseline DNC
    createdAt: baseAt,
  });

  await approve(sDnc.tenantId, sDnc.adminId, sDnc.proposalId, 'full');
  const [watchDnc] = await db.query<{ id: string; started_at: Date }>(
    `select id, started_at from experiments where proposal_id = $1`,
    [sDnc.proposalId],
  );

  // 4 DNC out of 40 = 10% (> 2x 2%), but < 5 cases -> does NOT roll back
  await insertExpCalls({
    tenantId: sDnc.tenantId,
    agentId: sDnc.agentId,
    versionId: sDnc.candVerId!,
    numberId: sDnc.numberId,
    accountId: sDnc.accountId,
    leadId: sDnc.leadIds[1]!,
    experimentId: null,
    arm: null,
    count: 40,
    wins: 8,
    dnc: 4,
    createdAt: new Date(watchDnc!.started_at.getTime() + 60_000),
  });
  d.fake.clock.advance(60_000);
  await tickExperiment(d, watchDnc!.id);
  const [notYetRb] = await db.query<{ status: string; ended_at: Date | null }>(
    `select status, ended_at from experiments where id = $1`,
    [watchDnc!.id],
  );
  assert.equal(notYetRb!.status, 'promoted');
  assert.equal(notYetRb!.ended_at, null);

  // 5th DNC -> >= 5 cases and > 2x baseline -> rolls back!
  await insertExpCalls({
    tenantId: sDnc.tenantId,
    agentId: sDnc.agentId,
    versionId: sDnc.candVerId!,
    numberId: sDnc.numberId,
    accountId: sDnc.accountId,
    leadId: sDnc.leadIds[1]!,
    experimentId: null,
    arm: null,
    count: 1,
    wins: 0,
    dnc: 1,
    createdAt: new Date(watchDnc!.started_at.getTime() + 120_000),
  });
  d.fake.clock.advance(60_000);
  await tickExperiment(d, watchDnc!.id);
  const [dncRb] = await db.query<{ status: string; ended_at: Date | null; decision: { action?: string } }>(
    `select status, ended_at, decision from experiments where id = $1`,
    [watchDnc!.id],
  );
  assert.equal(dncRb!.status, 'rolled_back');
  assert.ok(dncRb!.ended_at !== null);
  assert.equal(dncRb!.decision.action, 'rollback');

  const [agentAfterDnc] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [sDnc.agentId]);
  assert.equal(agentAfterDnc!.live_version_id, sDnc.baseVerId);

  // Case C: Watch rolls back when P(new < old) >= 0.975
  const sDrop = await makeExperimentScenario({ rollout: 'full', conversationsToday: 0 });
  await insertExpCalls({
    tenantId: sDrop.tenantId,
    agentId: sDrop.agentId,
    versionId: sDrop.baseVerId,
    numberId: sDrop.numberId,
    accountId: sDrop.accountId,
    leadId: sDrop.leadIds[0]!,
    experimentId: null,
    arm: null,
    count: 100,
    wins: 30,
    dnc: 0,
    createdAt: new Date(d.now().getTime() - 10 * 86_400_000),
  });
  await approve(sDrop.tenantId, sDrop.adminId, sDrop.proposalId, 'full');
  const [watchDrop] = await db.query<{ id: string; started_at: Date }>(
    `select id, started_at from experiments where proposal_id = $1`,
    [sDrop.proposalId],
  );
  await insertExpCalls({
    tenantId: sDrop.tenantId,
    agentId: sDrop.agentId,
    versionId: sDrop.candVerId!,
    numberId: sDrop.numberId,
    accountId: sDrop.accountId,
    leadId: sDrop.leadIds[1]!,
    experimentId: null,
    arm: null,
    count: 40,
    wins: 1,
    dnc: 0,
    createdAt: new Date(watchDrop!.started_at.getTime() + 60_000),
  });
  d.fake.clock.advance(60_000);
  await tickExperiment(d, watchDrop!.id);
  const [dropRb] = await db.query<{ status: string }>(
    `select status from experiments where id = $1`,
    [watchDrop!.id],
  );
  assert.equal(dropRb!.status, 'rolled_back');
  const [agentAfterDrop] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [sDrop.agentId]);
  assert.equal(agentAfterDrop!.live_version_id, sDrop.baseVerId);
});

test('edge cases: canary latency +25% rollback, 200-conversation watch completion, faq_variant watch rollback, and direct live_version change stop', async () => {
  // 1. Canary latency +25% rolls back even with < 50 candidate calls
  const sLat = await makeExperimentScenario({ rollout: 'canary' });
  await approve(sLat.tenantId, sLat.adminId, sLat.proposalId, 'canary');
  const [expLat] = await db.query<{ id: string }>(`select id from experiments where proposal_id = $1`, [sLat.proposalId]);
  await insertExpCalls({
    tenantId: sLat.tenantId,
    agentId: sLat.agentId,
    versionId: sLat.baseVerId,
    numberId: sLat.numberId,
    accountId: sLat.accountId,
    leadId: sLat.leadIds[0]!,
    experimentId: expLat!.id,
    arm: 'control',
    count: 10,
    wins: 2,
    contentP95: 800,
    createdAt: d.now(),
  });
  await insertExpCalls({
    tenantId: sLat.tenantId,
    agentId: sLat.agentId,
    versionId: sLat.candVerId!,
    numberId: sLat.numberId,
    accountId: sLat.accountId,
    leadId: sLat.leadIds[1]!,
    experimentId: expLat!.id,
    arm: 'candidate',
    count: 10,
    wins: 5,
    contentP95: 1050,
    createdAt: d.now(),
  });
  await tickExperiment(d, expLat!.id);
  const [latAfter] = await db.query<{ status: string }>(`select status from experiments where id = $1`, [expLat!.id]);
  assert.equal(latAfter!.status, 'rolled_back');

  // 2. Watch completes early at 200 conversations even within 1 day
  const s200 = await makeExperimentScenario({ rollout: 'full', conversationsToday: 0 });
  await approve(s200.tenantId, s200.adminId, s200.proposalId, 'full');
  const [watch200] = await db.query<{ id: string; started_at: Date }>(
    `select id, started_at from experiments where proposal_id = $1`,
    [s200.proposalId],
  );
  await insertExpCalls({
    tenantId: s200.tenantId,
    agentId: s200.agentId,
    versionId: s200.candVerId!,
    numberId: s200.numberId,
    accountId: s200.accountId,
    leadId: s200.leadIds[0]!,
    experimentId: null,
    arm: null,
    count: 200,
    wins: 45,
    createdAt: new Date(watch200!.started_at.getTime() + 60_000),
  });
  d.fake.clock.advance(60_000);
  await tickExperiment(d, watch200!.id);
  const [done200] = await db.query<{ status: string; ended_at: Date | null; candidate_n: number }>(
    `select status, ended_at, candidate_n from experiments where id = $1`,
    [watch200!.id],
  );
  assert.equal(done200!.status, 'promoted');
  assert.equal(done200!.candidate_n, 200);
  assert.ok(done200!.ended_at !== null);

  // 3. faq_variant full rollout watch rolls back on critical violation and removes added variants
  const sFaq = await makeExperimentScenario({ rollout: 'full', conversationsToday: 0 });
  await db.query(
    `update improvement_proposals set kind = 'faq_variant', candidate_version_id = null, patch = $2::jsonb where id = $1`,
    [sFaq.proposalId, JSON.stringify({ kind: 'faq_variant', chunk_id: sFaq.chunkId, add_variants: ['parking timings'] })],
  );
  await approve(sFaq.tenantId, sFaq.adminId, sFaq.proposalId, 'full');
  const [chunkBefore] = await db.query<{ variants: string[] }>(`select variants from knowledge_chunks where id = $1`, [sFaq.chunkId]);
  assert.ok(chunkBefore!.variants.includes('parking timings'));

  const [watchFaq] = await db.query<{ id: string; started_at: Date }>(
    `select id, started_at from experiments where proposal_id = $1`,
    [sFaq.proposalId],
  );
  const badFaqCallId = randomUUID();
  await db.query(
    `insert into calls(
       id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       direction, mission, customer_phone, status, outcome, answered_by, created_at
     ) values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','callback','human',$8)`,
    [badFaqCallId, sFaq.tenantId, sFaq.leadIds[0]!, sFaq.agentId, sFaq.baseVerId, sFaq.numberId, sFaq.accountId, new Date(watchFaq!.started_at.getTime() + 60_000)],
  );
  await db.query(
    `insert into call_evaluations(tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, policy_violations, failures, judge_model)
     values($1,$2,$3,1,'{"goal":1,"accuracy":0,"listening":4,"naturalness":4,"objection":4,"language":4}'::jsonb,30,false,$4::jsonb,'[]'::jsonb,'deterministic')`,
    [sFaq.tenantId, badFaqCallId, sFaq.baseVerId, JSON.stringify([{ code: 'stated_unapproved_fact', turn_seq: 1, severity: 'critical' }])],
  );
  d.fake.clock.advance(60_000);
  await tickExperiment(d, watchFaq!.id);

  const [faqAfter] = await db.query<{ status: string }>(`select status from experiments where id = $1`, [watchFaq!.id]);
  assert.equal(faqAfter!.status, 'rolled_back');
  const [chunkAfter] = await db.query<{ variants: string[] }>(`select variants from knowledge_chunks where id = $1`, [sFaq.chunkId]);
  assert.ok(!chunkAfter!.variants.includes('parking timings'));

  // 4. Direct live_version_id drift detected by tickExperiment stops canary cleanly
  const sDrift = await makeExperimentScenario({ rollout: 'canary' });
  await approve(sDrift.tenantId, sDrift.adminId, sDrift.proposalId, 'canary');
  const [expDrift] = await db.query<{ id: string }>(`select id from experiments where proposal_id = $1`, [sDrift.proposalId]);
  const externalVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'published', $4::jsonb, $5, 'human', now()
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [externalVerId, sDrift.tenantId, sDrift.agentId, JSON.stringify(sDrift.baseSpec), specHash(sDrift.baseSpec)],
  );
  await db.query(`update agents set live_version_id = $2 where id = $1`, [sDrift.agentId, externalVerId]);
  await tickExperiment(d, expDrift!.id);
  const [driftAfter] = await db.query<{ status: string }>(`select status from experiments where id = $1`, [expDrift!.id]);
  assert.equal(driftAfter!.status, 'stopped');
  const [agentDrift] = await db.query<{ live_version_id: string }>(`select live_version_id from agents where id = $1`, [sDrift.agentId]);
  assert.equal(agentDrift!.live_version_id, externalVerId);

  // 5. stop_agent_experiments rejects supervisor / telecaller and cross-tenant admin under RLS
  const other = await seedTenant(db, { leads: 0 });
  await assert.rejects(
    withTenant(db, { userId: sDrift.supervisorId, tenantId: sDrift.tenantId }, (tx) =>
      tx.query(`select app.stop_agent_experiments($1, $2, 'unauth', true)`, [sDrift.tenantId, sDrift.agentId]),
    ),
    /not an admin/,
  );
  await assert.rejects(
    withTenant(db, { userId: other.adminId, tenantId: other.tenantId }, (tx) =>
      tx.query(`select app.stop_agent_experiments($1, $2, 'cross-tenant', true)`, [sDrift.tenantId, sDrift.agentId]),
    ),
    /not an admin/,
  );

  // 6. Concurrent tickExperiment calls race cleanly under advisory lock (only one rollback audit entry)
  const sRace = await makeExperimentScenario({ rollout: 'canary' });
  await approve(sRace.tenantId, sRace.adminId, sRace.proposalId, 'canary');
  const [expRace] = await db.query<{ id: string }>(`select id from experiments where proposal_id = $1`, [sRace.proposalId]);
  const raceBadId = randomUUID();
  await db.query(
    `insert into calls(
       id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       direction, mission, customer_phone, status, outcome, answered_by, experiment_id, arm, duration_sec
     ) values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','callback','human',$8,'candidate',10)`,
    [raceBadId, sRace.tenantId, sRace.leadIds[0]!, sRace.agentId, sRace.candVerId!, sRace.numberId, sRace.accountId, expRace!.id],
  );
  await db.query(
    `insert into call_evaluations(tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, policy_violations, failures, judge_model)
     values($1,$2,$3,1,'{"goal":1,"accuracy":0,"listening":4,"naturalness":4,"objection":4,"language":4}'::jsonb,30,false,$4::jsonb,'[]'::jsonb,'deterministic')`,
    [sRace.tenantId, raceBadId, sRace.candVerId!, JSON.stringify([{ code: 'stated_unapproved_fact', turn_seq: 1, severity: 'critical' }])],
  );
  const [r1, r2] = await Promise.all([tickExperiment(d, expRace!.id), tickExperiment(d, expRace!.id)]);
  const actions = [r1.action, r2.action].sort();
  assert.deepEqual(actions, ['noop', 'rollback']);
  const raceAudits = await db.query(
    `select 1 from audit_log where tenant_id = $1 and action = 'agent.auto_rollback' and detail->>'experiment_id' = $2`,
    [sRace.tenantId, expRace!.id],
  );
  assert.equal(raceAudits.length, 1);

  // 7. Manual proposal rollback on a running canary marks candidate version rolled_back and sets decision.action
  const sManRb = await makeExperimentScenario({ rollout: 'canary' });
  await approve(sManRb.tenantId, sManRb.adminId, sManRb.proposalId, 'canary');
  const rbRes = await server.inject({
    method: 'POST',
    url: `/api/v1/proposals/${sManRb.proposalId}/decision`,
    headers: { authorization: `Bearer ${d.fake.signIn(sManRb.adminId)}`, 'x-tenant-id': sManRb.tenantId },
    payload: { action: 'rollback', reason: 'Admin stopped canary early' },
  });
  assert.equal(rbRes.statusCode, 200, rbRes.body);
  const [candVerAfter] = await db.query<{ status: string }>(
    `select status from agent_versions where id = $1`,
    [sManRb.candVerId],
  );
  assert.equal(candVerAfter!.status, 'rolled_back');
  const [expManAfter] = await db.query<{ status: string; decision: { action?: string; why?: string } }>(
    `select status, decision from experiments where proposal_id = $1`,
    [sManRb.proposalId],
  );
  assert.equal(expManAfter!.status, 'rolled_back');
  assert.equal(expManAfter!.decision.action, 'rollback');
  assert.equal(expManAfter!.decision.why, 'Admin stopped canary early');
});
