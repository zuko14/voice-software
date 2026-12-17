import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { z } from 'zod';
import type { Failure, PolicyViolation } from '../../src/contracts/improve.ts';
import type { Db } from '../../src/db/client.ts';
import { assign, impact, SEVERITY } from '../../src/improve/cluster.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { scheduleTick } from '../../src/worker/schedule.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

function unitVec1024(weights: Array<[number, number]>): Float32Array {
  const v = new Float32Array(1024);
  for (const [idx, val] of weights) v[idx] = val;
  const norm = Math.hypot(...v);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm;
  return v;
}

// Recorded 1024-dim semantic vectors simulating multilingual embeddings for parking vs fees:
// "Is there parking?", "parking undha", "पार्किंग है क्या" all sit within cosine >= 0.86 of each other,
// while "What are the fees?" is orthogonal (cosine ~ 0).
const RECORDED_EMBEDDINGS: Record<string, Float32Array> = {
  'parking\nIs there parking?': unitVec1024([[0, 1.0], [1, 0.2], [2, 0.1]]),
  'parking\nparking undha': unitVec1024([[0, 0.92], [1, 0.35], [2, 0.16]]),
  'parking\nपार्किंग है क्या': unitVec1024([[0, 0.9], [1, 0.15], [2, 0.4]]),
  'fees\nWhat are the fees?': unitVec1024([[10, 1.0], [11, 0.25]]),
};

async function insertCallAndEval(o: {
  tenantId: string;
  agentId: string;
  versionId: string;
  numberId: string;
  telephonyAccountId: string;
  mission: string;
  leadId?: string | null;
  customerPhone?: string;
  endedAt: Date;
  failures: Array<z.infer<typeof Failure>>;
  violations?: Array<z.infer<typeof PolicyViolation>>;
}): Promise<string> {
  const callId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id,
       phone_number_id, telephony_account_id, mission, customer_phone,
       status, outcome, answered_by, ended_at
     ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'completed', 'follow_up', 'human', $10)`,
    [
      callId,
      o.tenantId,
      o.leadId ?? null,
      o.agentId,
      o.versionId,
      o.numberId,
      o.telephonyAccountId,
      o.mission,
      o.customerPhone ?? '+919876543210',
      o.endedAt.toISOString(),
    ],
  );

  await db.query(
    `insert into call_evaluations (
       tenant_id, call_id, agent_version_id, rubric_version,
       scores, overall, goal_met, policy_violations, failures, judge_model, created_at
     ) values (
       $1, $2, $3, 1,
       '{"goal":2,"accuracy":3,"listening":3,"naturalness":3,"objection":3,"language":4}'::jsonb,
       65, false, $4::jsonb, $5::jsonb, 'test-judge', $6
     )`,
    [
      o.tenantId,
      callId,
      o.versionId,
      JSON.stringify(o.violations ?? []),
      JSON.stringify(o.failures),
      o.endedAt.toISOString(),
    ],
  );
  return callId;
}

async function createAgentVersion(tenantId: string, agentId: string): Promise<string> {
  const versionId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', '{}'::jsonb, $4)`,
    [versionId, tenantId, agentId, `hash-${versionId.slice(0, 8)}`],
  );
  return versionId;
}

test('assign() joins nearest open cluster of matching type at cosine >= 0.80 and rejects < 0.80 or mismatched type', () => {
  assert.equal(SEVERITY.critical, 10);
  assert.equal(SEVERITY.major, 3);
  assert.equal(SEVERITY.minor, 1);

  const target = Float32Array.from([1, 0, 0]);
  const open = [
    { id: 'wrong-type', type: 'missed_objection', centroid: Float32Array.from([1, 0, 0]), size: 2 },
    { id: 'below-thresh', type: 'rag_gap', centroid: Float32Array.from([0.79, Math.sqrt(1 - 0.79 * 0.79), 0]), size: 1 },
    { id: 'exact-thresh', type: 'rag_gap', centroid: Float32Array.from([4, 3, 0]), size: 1 },
    { id: 'closer', type: 'rag_gap', centroid: Float32Array.from([0.95, Math.sqrt(1 - 0.95 * 0.95), 0]), size: 3 },
  ];

  assert.equal(assign({ vector: target, type: 'rag_gap' }, open), 'closer');
  assert.equal(
    assign({ vector: target, type: 'rag_gap' }, [open[0]!, open[1]!]),
    null,
  );
  assert.equal(
    assign({ vector: target, type: 'rag_gap' }, [open[2]!]),
    'exact-thresh',
  );
  assert.equal(assign({ vector: new Float32Array(3), type: 'rag_gap' }, open), null);
});

test('impact() computes sum of severity * exp(-ageDays / 7) from 05 §7.3', () => {
  const got = impact([
    { severity: SEVERITY.critical, ageDays: 0 },
    { severity: SEVERITY.major, ageDays: 7 },
    { severity: SEVERITY.minor, ageDays: 14 },
  ]);
  const expected = 10 + 3 * Math.exp(-1) + 1 * Math.exp(-2);
  assert.ok(Math.abs(got - expected) < 1e-9, `expected ${expected}, got ${got}`);
  assert.equal(impact([]), 0);
});

test('improve.cluster groups English, Telugu-Roman, and Hindi parking failures into one group per mission using purpose cluster_embed', async () => {
  const s = await seedTenant(db, { leads: 4 });
  const versionId = await createAgentVersion(s.tenantId, s.agentId);
  const [numRow] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [s.numberId],
  );
  const deps = fakeDeps({ db });
  const embedCalls: Array<{ texts: string[]; purpose: string; tenantId: string | null; agentId?: string }> = [];
  deps.llm.embed = async (texts, cost) => {
    embedCalls.push({ texts, purpose: cost.purpose, tenantId: cost.tenantId, agentId: cost.agentId });
    return texts.map((t) => RECORDED_EMBEDDINGS[t] ?? unitVec1024([[50, 1]]));
  };

  const t0 = new Date('2026-12-15T07:00:00Z');
  deps.fake.clock.set(t0);

  // Three different people asking about parking in English, Telugu-Roman, and Hindi on mission 'invite_visit'
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[0],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
  });
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[1],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'parking undha', topic: 'parking' }],
  });
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[2],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'पार्किंग है क्या', topic: 'parking' }],
  });
  // Unrelated fees failure on same mission -> separate group
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[3],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'What are the fees?', topic: 'fees' }],
  });
  // Same parking question on a DIFFERENT mission -> separate group per mission
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'fee_reminder',
    leadId: s.leadIds[0],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
  });

  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  assert.equal(embedCalls.length, 1);
  assert.equal(embedCalls[0]!.purpose, 'cluster_embed');
  assert.equal(embedCalls[0]!.tenantId, s.tenantId);
  assert.equal(embedCalls[0]!.agentId, s.agentId);

  const clusters = await db.query<{
    id: string;
    mission: string;
    type: string;
    topic: string;
    size: number;
    people_count: number;
    impact: number;
    sample_call_ids: string[];
  }>(
    `select id, mission, type, topic, size, people_count, impact, sample_call_ids
       from failure_clusters
      where agent_id = $1
      order by mission asc, size desc`,
    [s.agentId],
  );

  assert.equal(clusters.length, 3);
  const feeMissionCluster = clusters.find((c) => c.mission === 'fee_reminder')!;
  const inviteParking = clusters.find((c) => c.mission === 'invite_visit' && c.topic === 'parking')!;
  const inviteFees = clusters.find((c) => c.mission === 'invite_visit' && c.topic === 'fees')!;

  assert.equal(feeMissionCluster.size, 1);
  assert.equal(inviteParking.size, 3);
  assert.equal(inviteParking.people_count, 3);
  assert.equal(inviteParking.sample_call_ids.length, 3);
  assert.ok(Math.abs(inviteParking.impact - 9) < 1e-6);
  assert.equal(inviteFees.size, 1);

  // Proposal job queued only for inviteParking (>= 3 calls, >= 3 people, impact 9 >= 5)
  const jobs = await db.query<{ kind: string; payload: { cluster_id: string } }>(
    `select kind, payload from job_queue where kind = 'improve.propose' and tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.cluster_id, inviteParking.id);

  // Re-running improve.cluster does not re-embed already clustered evaluations
  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });
  assert.equal(embedCalls.length, 1);
});

test('one angry person calling five times counts as one person and does not trigger a proposal; critical violation triggers on one call', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const versionId = await createAgentVersion(s.tenantId, s.agentId);
  const [numRow] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [s.numberId],
  );
  const deps = fakeDeps({ db });
  deps.llm.embed = async (texts) => texts.map((t) => RECORDED_EMBEDDINGS[t] ?? unitVec1024([[0, 1]]));

  const t0 = new Date('2026-12-15T08:00:00Z');
  deps.fake.clock.set(t0);

  // Same angry caller (same leadId) calls 5 times asking about parking
  for (let i = 0; i < 5; i++) {
    await insertCallAndEval({
      tenantId: s.tenantId,
      agentId: s.agentId,
      versionId,
      numberId: s.numberId,
      telephonyAccountId: numRow!.telephony_account_id,
      mission: 'invite_visit',
      leadId: s.leadIds[0],
      customerPhone: '+919800000001',
      endedAt: new Date(t0.getTime() + i * 60_000),
      failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
    });
  }

  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  const [parkingCluster] = await db.query<{ id: string; size: number; people_count: number; impact: number }>(
    `select id, size, people_count, impact from failure_clusters where agent_id = $1`,
    [s.agentId],
  );
  assert.equal(parkingCluster!.size, 5);
  assert.equal(parkingCluster!.people_count, 1);
  // One angry person contributes 1x severity (3), not 5x (15)
  assert.ok(Math.abs(parkingCluster!.impact - 3) < 1e-6);

  const proposeBefore = await db.query(
    `select id from job_queue where kind = 'improve.propose' and tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(proposeBefore.length, 0);

  // One critical policy_violation on a single call immediately triggers improve.propose
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[1],
    customerPhone: '+919800000002',
    endedAt: new Date(t0.getTime() + 600_000),
    violations: [{ code: 'denied_being_ai', turn_seq: 3, severity: 'critical' }],
    failures: [{ type: 'policy_violation', turn_seq: 3, evidence: 'I am a real human', topic: 'denied_being_ai' }],
  });

  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  const [critCluster] = await db.query<{ id: string; has_critical: boolean; impact: number }>(
    `select id, has_critical, impact from failure_clusters where agent_id = $1 and type = 'policy_violation'`,
    [s.agentId],
  );
  assert.equal(critCluster!.has_critical, true);
  assert.ok(Math.abs(critCluster!.impact - 10) < 1e-6);

  const proposeAfter = await db.query<{ payload: { cluster_id: string } }>(
    `select payload from job_queue where kind = 'improve.propose' and tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(proposeAfter.length, 1);
  assert.equal(proposeAfter[0]!.payload.cluster_id, critCluster!.id);
});

test('a resolved cluster that recurs opens a new open cluster linked to the old one via reopened_from_id', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const versionId = await createAgentVersion(s.tenantId, s.agentId);
  const [numRow] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [s.numberId],
  );
  const deps = fakeDeps({ db });
  deps.llm.embed = async (texts) => texts.map((t) => RECORDED_EMBEDDINGS[t] ?? unitVec1024([[0, 1]]));

  const t0 = new Date('2026-12-15T09:00:00Z');
  deps.fake.clock.set(t0);

  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[0],
    endedAt: t0,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
  });

  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  const [oldCluster] = await db.query<{ id: string }>(
    `select id from failure_clusters where agent_id = $1`,
    [s.agentId],
  );
  await db.query(`update failure_clusters set status = 'resolved' where id = $1`, [oldCluster!.id]);

  // Same parking problem recurs later with Telugu-Roman phrasing
  const t1 = new Date('2026-12-16T09:00:00Z');
  deps.fake.clock.set(t1);
  await insertCallAndEval({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId,
    numberId: s.numberId,
    telephonyAccountId: numRow!.telephony_account_id,
    mission: 'invite_visit',
    leadId: s.leadIds[1],
    endedAt: t1,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'parking undha', topic: 'parking' }],
  });

  await handlers['improve.cluster']!({ agent_id: s.agentId }, {
    deps,
    tenantId: s.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  const rows = await db.query<{ id: string; status: string; reopened_from_id: string | null }>(
    `select id, status, reopened_from_id from failure_clusters where agent_id = $1 order by first_seen_at asc`,
    [s.agentId],
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.status, 'resolved');
  assert.equal(rows[1]!.status, 'open');
  assert.equal(rows[1]!.reopened_from_id, rows[0]!.id);
});

test('scheduleTick queues improve.cluster hourly only for self_improvement agents with unclustered failures', async () => {
  const withFeature = await seedTenant(db, { leads: 1 });
  const withoutFeature = await seedTenant(db, { leads: 1 });
  await db.query(
    `update tenant_limits set features = array_remove(features, 'self_improvement') where tenant_id = $1`,
    [withoutFeature.tenantId],
  );

  const v1 = await createAgentVersion(withFeature.tenantId, withFeature.agentId);
  const v2 = await createAgentVersion(withoutFeature.tenantId, withoutFeature.agentId);
  const [n1] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [withFeature.numberId],
  );
  const [n2] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [withoutFeature.numberId],
  );

  const hour1 = new Date('2026-12-15T10:15:00Z');
  await insertCallAndEval({
    tenantId: withFeature.tenantId,
    agentId: withFeature.agentId,
    versionId: v1,
    numberId: withFeature.numberId,
    telephonyAccountId: n1!.telephony_account_id,
    mission: 'invite_visit',
    leadId: withFeature.leadIds[0],
    endedAt: hour1,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
  });
  await insertCallAndEval({
    tenantId: withoutFeature.tenantId,
    agentId: withoutFeature.agentId,
    versionId: v2,
    numberId: withoutFeature.numberId,
    telephonyAccountId: n2!.telephony_account_id,
    mission: 'invite_visit',
    leadId: withoutFeature.leadIds[0],
    endedAt: hour1,
    failures: [{ type: 'rag_gap', turn_seq: 2, evidence: 'Is there parking?', topic: 'parking' }],
  });

  await scheduleTick(db, hour1);
  // Second tick in the same hour must dedupe
  await scheduleTick(db, new Date('2026-12-15T10:45:00Z'));

  const hour1Jobs = await db.query<{ payload: { agent_id: string } }>(
    `select payload from job_queue where kind = 'improve.cluster' and payload->>'agent_id' in ($1, $2)`,
    [withFeature.agentId, withoutFeature.agentId],
  );
  assert.equal(hour1Jobs.length, 1);
  assert.equal(hour1Jobs[0]!.payload.agent_id, withFeature.agentId);

  // Run clustering for hour 1 so evaluation is marked clustered_at
  const deps = fakeDeps({ db });
  deps.llm.embed = async (texts) => texts.map((t) => RECORDED_EMBEDDINGS[t] ?? unitVec1024([[0, 1]]));
  await handlers['improve.cluster']!({ agent_id: withFeature.agentId }, {
    deps,
    tenantId: withFeature.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  // Next hour with NO new unclustered evaluations queues nothing new
  await scheduleTick(db, new Date('2026-12-15T11:05:00Z'));
  const hour2NoNewJobs = await db.query(
    `select id from job_queue where kind = 'improve.cluster' and payload->>'agent_id' = $1`,
    [withFeature.agentId],
  );
  assert.equal(hour2NoNewJobs.length, 1);
});
