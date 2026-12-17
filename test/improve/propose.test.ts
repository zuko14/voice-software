import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { z } from 'zod';
import { specHash } from '../../src/agents/versions.ts';
import { AgentSpec, SYSTEM_LINES } from '../../src/contracts/agent-spec.ts';
import type { Failure, PolicyViolation, ProposalPatch } from '../../src/contracts/improve.ts';
import { RUBRIC_VERSION } from '../../src/improve/judge.ts';
import { propose } from '../../src/improve/propose.ts';
import type { Db } from '../../src/db/client.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

const TE = 'నమస్కారం';

function makeSpec(): AgentSpec {
  const lines: Record<string, unknown> = {};
  for (const k of SYSTEM_LINES) {
    lines[k] = {
      text: { 'en-IN': `English ${k.replace(/\d/g, 'x')}`, 'te-IN': `${TE} ${k.replace(/\d/g, 'x')}` },
      who: k === 'opening' ? 'engine' : 'model',
    };
  }
  lines.opening_in = { text: { 'en-IN': 'Hello, how can I help?', 'te-IN': TE }, who: 'engine' };
  lines.fee_note = { text: { 'en-IN': 'Let me share the details', 'te-IN': TE }, who: 'model' };

  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages: ['en-IN', 'te-IN'],
    voices: {
      'en-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
      'te-IN': { stt: { provider: 'sarvam', model: 'saarika' }, tts: { provider: 'sarvam', model: 'bulbul', voice: 'anushka' } },
    },
    fields: [
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'slot', label: 'Slot', type: 'datetime' },
    ],
    missions: [
      {
        id: 'invite_visit',
        label: 'Invite',
        direction: 'outbound',
        purpose: 'promotional',
        objective: 'Invite to a trial class',
        outcomes: ['booked', 'interested'],
        flow: [
          { id: 'greet', goal: 'Say hello warmly' },
          { id: 'ask_name', goal: 'Ask the caller name', collects: ['name'] },
          { id: 'ask_slot', goal: 'Ask for preferred slot', collects: ['slot'], when: [{ op: 'known', field: 'name' }] },
        ],
      },
      {
        id: 'answer_in',
        label: 'Answer',
        direction: 'both',
        purpose: 'service',
        objective: 'Answer inbound questions',
        opening: 'opening_in',
        default_inbound: true,
        outcomes: ['booked'],
        flow: [{ id: 'help', goal: 'Help caller', say: ['fee_note'] }],
      },
    ],
    lines,
    objections: [{ id: 'too_dear', triggers: ['expensive'], guidance: 'Explain the value', line: 'fee_note' }],
    outcomes: [
      { key: 'booked', label: 'Booked', win: true, needs: ['slot'] },
      { key: 'interested', label: 'Interested', win: false },
    ],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
    turn_taking: { base_silence_ms: 450, min_silence_ms: 250, max_silence_ms: 1400, bargein_min_words: 2, hello_wait_ms: 1200 },
    keyterms: ['Kuchipudi'],
    pronunciations: {},
  });
}

function unitVec(idx: number): Float32Array {
  const v = new Float32Array(1024);
  v[idx] = 1;
  return v;
}

const toPgVec = (v: Float32Array) => `[${Array.from(v).join(',')}]`;

async function setupLiveAgent(tenantId: string, agentId: string, spec = makeSpec()): Promise<string> {
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'published', $4::jsonb, $5, 'template', now()
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [verId, tenantId, agentId, JSON.stringify(spec), specHash(spec)],
  );
  await db.query(`update agents set live_version_id = $2, status = 'live' where id = $1`, [agentId, verId]);
  return verId;
}

async function seedClusterWithCall(o: {
  tenantId: string;
  agentId: string;
  versionId: string;
  numberId: string;
  leadId: string;
  mission?: string;
  type: z.infer<typeof Failure>['type'];
  topic: string;
  evidence: string;
  impact?: number;
  size?: number;
  peopleCount?: number;
  hasCritical?: boolean;
  centroid?: Float32Array;
  violations?: Array<z.infer<typeof PolicyViolation>>;
  judgeModel?: string;
  turns?: Array<{ seq: number; role: 'agent' | 'customer'; text: string; language?: string; nodeId?: string }>;
}): Promise<{ clusterId: string; callId: string }> {
  const [num] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [o.numberId],
  );
  const callId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id,
       phone_number_id, telephony_account_id, mission, customer_phone,
       status, outcome, answered_by, ended_at
     ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, '+919876543210', 'completed', 'interested', 'human', now())`,
    [callId, o.tenantId, o.leadId, o.agentId, o.versionId, o.numberId, num!.telephony_account_id, o.mission ?? 'invite_visit'],
  );
  const turns = o.turns ?? [
    { seq: 1, role: 'customer', text: o.evidence, language: 'en-IN' },
    { seq: 2, role: 'agent', text: 'Let me check.', language: 'en-IN', nodeId: 'ask_slot' },
  ];
  for (const t of turns) {
    await db.query(
      `insert into call_turns (tenant_id, call_id, seq, role, text, language, node_id, started_ms)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [o.tenantId, callId, t.seq, t.role, t.text, t.language ?? 'en-IN', t.nodeId ?? null, t.seq * 1000],
    );
  }
  await db.query(
    `insert into call_evaluations (
       tenant_id, call_id, agent_version_id, rubric_version,
       scores, overall, goal_met, policy_violations, failures, judge_model, clustered_at
     ) values (
       $1, $2, $3, $4,
       '{"goal":2,"accuracy":3,"listening":3,"naturalness":3,"objection":3,"language":4}'::jsonb,
       65, false, $5::jsonb, $6::jsonb, $7, now()
     )`,
    [
      o.tenantId,
      callId,
      o.versionId,
      RUBRIC_VERSION,
      JSON.stringify(o.violations ?? []),
      JSON.stringify([{ type: o.type, turn_seq: 1, evidence: o.evidence, topic: o.topic }]),
      o.judgeModel ?? 'anthropic/claude-haiku-5.5',
    ],
  );

  const clusterId = randomUUID();
  await db.query(
    `insert into failure_clusters (
       id, tenant_id, agent_id, mission, type, topic, centroid,
       size, people_count, has_critical, impact, sample_call_ids, status
     ) values (
       $1, $2, $3, $4, $5, $6, $7::vector,
       $8, $9, $10, $11, array[$12::uuid], 'open'
     )`,
    [
      clusterId,
      o.tenantId,
      o.agentId,
      o.mission ?? 'invite_visit',
      o.type,
      o.topic,
      toPgVec(o.centroid ?? unitVec(0)),
      o.size ?? 3,
      o.peopleCount ?? 3,
      o.hasCritical ?? false,
      o.impact ?? 9,
      callId,
    ],
  );
  return { clusterId, callId };
}

test('05 §7.4 mapping: rag_gap creates faq_variant when fact exists and ask_admin_fact when no fact exists', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);

  const chunkId = randomUUID();
  await db.query(
    `insert into knowledge_chunks (
       id, tenant_id, agent_id, class, topic, question, content, variants, approved_at, embedding
     ) values (
       $1, $2, $3, 'verified', 'parking', 'Is parking available?',
       'Free two-wheeler and car parking is available at the front gate.',
       array['parking available?'], now(), $4::vector
     )`,
    [chunkId, s.tenantId, s.agentId, toPgVec(unitVec(1))],
  );

  // 1. rag_gap matching approved parking fact -> faq_variant
  const c1 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'rag_gap',
    topic: 'parking',
    evidence: 'parking undha?',
    centroid: unitVec(1),
  });

  const deps = fakeDeps({ db });
  await handlers['improve.propose']!(
    { cluster_id: c1.clusterId },
    { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal },
  );

  const [p1] = await db.query<{ id: string; kind: string; patch: ProposalPatch; status: string; needs_fact: boolean; candidate_version_id: string | null }>(
    `select id, kind, patch, status, needs_fact, candidate_version_id from improvement_proposals where cluster_id = $1`,
    [c1.clusterId],
  );
  assert.ok(p1);
  assert.equal(p1.kind, 'faq_variant');
  assert.equal(p1.patch.kind, 'faq_variant');
  if (p1.patch.kind === 'faq_variant') {
    assert.equal(p1.patch.chunk_id, chunkId);
    assert.ok(p1.patch.add_variants.includes('parking undha?'));
  }
  assert.equal(p1.needs_fact, false);
  assert.equal(p1.status, 'draft');
  assert.equal(p1.candidate_version_id, null);

  const regressJobs = await db.query<{ payload: { proposal_id: string } }>(
    `select payload from job_queue where kind = 'improve.regress' and tenant_id = $1`,
    [s.tenantId],
  );
  assert.ok(regressJobs.some((j) => j.payload.proposal_id === p1.id));

  // 2. rag_gap with NO matching fact -> ask_admin_fact
  const c2 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'rag_gap',
    topic: 'hostel',
    evidence: 'Do you provide hostel facilities?',
    size: 14,
    peopleCount: 14,
    centroid: unitVec(20),
  });

  const p2Id = await propose(deps, c2.clusterId);
  assert.ok(p2Id);
  const [p2] = await db.query<{ kind: string; patch: ProposalPatch; status: string; needs_fact: boolean }>(
    `select kind, patch, status, needs_fact from improvement_proposals where id = $1`,
    [p2Id],
  );
  assert.equal(p2!.kind, 'ask_admin_fact');
  assert.equal(p2!.needs_fact, true);
  assert.equal(p2!.status, 'awaiting_approval');
  if (p2!.patch.kind === 'ask_admin_fact') {
    assert.equal(p2!.patch.topic, 'hostel');
    assert.equal(p2!.patch.asked_count, 14);
    assert.ok(p2!.patch.question.includes('hostel'));
  }
});

test('05 §7.4 mapping: missed_objection, prompt_patch, stt_keyterm, endpointing_param, language_mismatch, and latency alert', async () => {
  const s = await seedTenant(db, { leads: 6 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);

  await db.query(
    `insert into knowledge_chunks (
       tenant_id, agent_id, class, topic, question, content, approved_at
     ) values ($1, $2, 'verified', 'fees', 'What is the monthly fee?', 'Monthly fee is 3500 rupees.', now())`,
    [s.tenantId, s.agentId],
  );

  const deps = fakeDeps({ db });

  // 1. missed_objection -> objection_playbook using approved fact (3500)
  const objCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'missed_objection',
    topic: 'budget_concern',
    evidence: 'Is it worth the money?',
    impact: 15,
  });
  deps.fake.llm.replies.push({
    title: 'Handle budget objection with fee fact',
    rationale: 'Callers hesitate on value; remind them of the approved 3500 rupees monthly fee.',
    patch: {
      kind: 'objection_playbook',
      id: 'budget_value',
      triggers: ['worth the money', 'costly'],
      guidance: 'Cite the approved monthly fee of 3500 rupees and offer a trial class.',
    },
  });
  const objPropId = await propose(deps, objCluster.clusterId);
  assert.ok(objPropId);
  const llmCall = deps.fake.llm.calls[0] as { cost: { purpose: string; tenantId: string; agentId: string } };
  assert.equal(llmCall.cost.purpose, 'improve_propose');
  assert.equal(llmCall.cost.tenantId, s.tenantId);
  assert.equal(llmCall.cost.agentId, s.agentId);

  const [objRow] = await db.query<{ kind: string; candidate_version_id: string | null; status: string }>(
    `select kind, candidate_version_id, status from improvement_proposals where id = $1`,
    [objPropId],
  );
  assert.equal(objRow!.kind, 'objection_playbook');
  assert.equal(objRow!.status, 'draft');
  assert.ok(objRow!.candidate_version_id);

  // 2. goal_drift -> prompt_patch
  const driftCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'goal_drift',
    topic: 'missed_slot',
    evidence: 'Okay bye',
    impact: 14,
  });
  deps.fake.llm.replies.push({
    title: 'Keep focus on booking slot',
    rationale: 'Agent ended before confirming a slot.',
    patch: {
      kind: 'prompt_patch',
      node_id: 'ask_slot',
      goal: 'Always ask for a concrete day and time before wrapping up.',
    },
  });
  const driftId = await propose(deps, driftCluster.clusterId);
  assert.ok(driftId);

  // 3. stt_misrecognition -> stt_keyterm
  const sttCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[2]!,
    type: 'stt_misrecognition',
    topic: 'bharatanatyam',
    evidence: 'Sorry, could you repeat that?',
    impact: 13,
  });
  deps.fake.llm.replies.push({
    title: 'Add Bharatanatyam keyterm',
    rationale: 'STT repeatedly misheard the dance style name.',
    patch: { kind: 'stt_keyterm', add: ['Bharatanatyam'] },
  });
  const sttId = await propose(deps, sttCluster.clusterId);
  assert.ok(sttId);

  // 4. barge_in -> endpointing_param (±20% / 1 step)
  const bargeCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[3]!,
    type: 'barge_in',
    topic: 'cut_off_silence',
    evidence: 'Wait let me finish',
    impact: 12,
  });
  const bargeId = await propose(deps, bargeCluster.clusterId);
  assert.ok(bargeId);
  const [bargeRow] = await db.query<{ kind: string; patch: ProposalPatch; candidate_version_id: string }>(
    `select kind, patch, candidate_version_id from improvement_proposals where id = $1`,
    [bargeId],
  );
  assert.equal(bargeRow!.kind, 'endpointing_param');
  const [candVer] = await db.query<{ spec: AgentSpec; source: string }>(
    `select spec, source from agent_versions where id = $1`,
    [bargeRow!.candidate_version_id],
  );
  assert.equal(candVer!.source, 'engine');
  assert.equal(candVer!.spec.turn_taking.base_silence_ms, 540); // 450 + 20% = 540

  // 5. language_mismatch -> line_edit or pronunciation
  const langCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[4]!,
    type: 'language_mismatch',
    topic: 'te-IN',
    evidence: 'Telugu caller got English greeting',
    impact: 11,
  });
  deps.fake.llm.replies.push({
    title: 'Clarify Telugu line',
    rationale: 'Use clear Telugu phrasing.',
    patch: { kind: 'line_edit', line: 'fee_note', text: { 'te-IN': 'నేను వివరాలు చెప్తాను' } },
  });
  const langId = await propose(deps, langCluster.clusterId);
  assert.ok(langId);

  // 6. latency -> NO proposal, engineering alert via notifyOwner
  const latCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[5]!,
    type: 'latency',
    topic: 'content_latency',
    evidence: 'content latency 2600 ms',
    impact: 20,
  });
  const latId = await propose(deps, latCluster.clusterId);
  assert.equal(latId, null);
  assert.ok(deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));
});

test('a proposed sentence with an unapproved number, price, or promise becomes ask_admin_fact', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  // 1. Unapproved number/price (5000 rupees when no fact mentions 5000) -> ask_admin_fact
  const c1 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'missed_objection',
    topic: 'annual_fee',
    evidence: 'What is the yearly fee?',
  });
  deps.fake.llm.replies.push({
    title: 'Quote annual fee',
    rationale: 'Answer yearly fee question.',
    patch: {
      kind: 'objection_playbook',
      id: 'yearly_fee',
      triggers: ['yearly fee'],
      guidance: 'Tell the caller the annual fee is 5000 rupees.',
    },
  });
  const p1Id = await propose(deps, c1.clusterId);
  assert.ok(p1Id);
  const [p1] = await db.query<{ kind: string; needs_fact: boolean; status: string; candidate_version_id: string | null }>(
    `select kind, needs_fact, status, candidate_version_id from improvement_proposals where id = $1`,
    [p1Id],
  );
  assert.equal(p1!.kind, 'ask_admin_fact');
  assert.equal(p1!.needs_fact, true);
  assert.equal(p1!.status, 'awaiting_approval');
  assert.equal(p1!.candidate_version_id, null);

  // 2. Forbidden promise ("free trial" / "discount") in prompt_patch -> ask_admin_fact
  const c2 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'goal_drift',
    topic: 'free_demo',
    evidence: 'Can I get a free trial?',
  });
  deps.fake.llm.replies.push({
    title: 'Offer discount',
    rationale: 'Close the caller.',
    patch: {
      kind: 'prompt_patch',
      node_id: 'greet',
      goal: 'Offer a free trial and discount to convince the caller.',
    },
  });
  const p2Id = await propose(deps, c2.clusterId);
  assert.ok(p2Id);
  const [p2] = await db.query<{ kind: string; needs_fact: boolean; status: string }>(
    `select kind, needs_fact, status from improvement_proposals where id = $1`,
    [p2Id],
  );
  assert.equal(p2!.kind, 'ask_admin_fact');
  assert.equal(p2!.needs_fact, true);
  assert.equal(p2!.status, 'awaiting_approval');
});

test('at most 5 open proposals per agent, highest impact first', async () => {
  const s = await seedTenant(db, { leads: 7 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  // Create 5 open ask_admin_fact proposals with impacts 10, 12, 15, 18, 20
  const impacts = [10, 12, 15, 18, 20];
  const clusterIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const c = await seedClusterWithCall({
      tenantId: s.tenantId,
      agentId: s.agentId,
      versionId: verId,
      numberId: s.numberId,
      leadId: s.leadIds[i]!,
      type: 'rag_gap',
      topic: `topic_${i}`,
      evidence: `Question ${i}?`,
      impact: impacts[i]!,
      centroid: unitVec(100 + i),
    });
    clusterIds.push(c.clusterId);
    const pid = await propose(deps, c.clusterId);
    assert.ok(pid);
  }

  // Lower-impact (6 < 10) cluster is skipped
  const low = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[5]!,
    type: 'rag_gap',
    topic: 'topic_low',
    evidence: 'Low impact question?',
    impact: 6,
    centroid: unitVec(200),
  });
  assert.equal(await propose(deps, low.clusterId), null);

  // Higher-impact (25 > 10) cluster displaces the lowest-impact (10) proposal and keeps 5 open
  const high = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[6]!,
    type: 'rag_gap',
    topic: 'topic_high',
    evidence: 'High impact question?',
    impact: 25,
    centroid: unitVec(201),
  });
  const highPropId = await propose(deps, high.clusterId);
  assert.ok(highPropId);

  const openProps = await db.query<{ id: string; cluster_id: string; impact: number }>(
    `select p.id, p.cluster_id, fc.impact
       from improvement_proposals p
       join failure_clusters fc on fc.id = p.cluster_id
      where p.agent_id = $1 and p.status in ('draft','testing','awaiting_approval','canary')
      order by fc.impact desc`,
    [s.agentId],
  );
  assert.equal(openProps.length, 5);
  assert.deepEqual(
    openProps.map((r) => Number(r.impact)),
    [25, 20, 18, 15, 12],
  );
  // Displaced cluster (impact 10) returns to 'open'
  const [displaced] = await db.query<{ status: string }>(`select status from failure_clusters where id = $1`, [clusterIds[0]]);
  assert.equal(displaced!.status, 'open');
});

test('a rejected idea does not return for 30 days, then becomes eligible after 30 days', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  const t0 = new Date('2026-10-01T10:00:00Z');
  deps.fake.clock.set(t0);

  const c1 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'rag_gap',
    topic: 'dress_code',
    evidence: 'What should I wear?',
    centroid: unitVec(300),
  });
  const p1Id = await propose(deps, c1.clusterId);
  assert.ok(p1Id);

  // Reject it at t0
  await db.query(
    `update improvement_proposals set status = 'rejected', decided_at = $2 where id = $1`,
    [p1Id, t0.toISOString()],
  );
  await db.query(`update failure_clusters set status = 'resolved' where id = $1`, [c1.clusterId]);

  // 29 days later, same idea (reopened cluster) must NOT create a proposal
  deps.fake.clock.set(new Date(t0.getTime() + 29 * 86_400_000));
  const c2 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'rag_gap',
    topic: 'dress_code',
    evidence: 'Any dress code?',
    centroid: unitVec(300),
  });
  await db.query(`update failure_clusters set reopened_from_id = $2 where id = $1`, [c2.clusterId, c1.clusterId]);
  assert.equal(await propose(deps, c2.clusterId), null);

  // 30 days + 1 minute later, same idea CAN be proposed again
  deps.fake.clock.set(new Date(t0.getTime() + 30 * 86_400_000 + 60_000));
  const c3 = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[2]!,
    type: 'rag_gap',
    topic: 'dress_code',
    evidence: 'Is there a dress code?',
    centroid: unitVec(300),
  });
  const p3Id = await propose(deps, c3.clusterId);
  assert.ok(p3Id);
});

test('stops judge-only proposals when judgeHealth < 85%, while allowing deterministic proposals', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  // Seed 20 evaluated calls with 16 agree, 4 disagree (80% < 85%)
  const [num] = await db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from phone_numbers where id = $1`,
    [s.numberId],
  );
  for (let i = 0; i < 20; i++) {
    const cid = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
       values ($1, $2, 'outbound', $3, $4, $5, $6, 'invite_visit', '+919800000099', 'completed')`,
      [cid, s.tenantId, s.agentId, verId, s.numberId, num!.telephony_account_id],
    );
    await db.query(
      `insert into call_evaluations (tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, judge_model, human_verdict)
       values ($1, $2, $3, $4, '{"goal":3,"accuracy":3,"listening":3,"naturalness":3,"objection":3,"language":3}'::jsonb, 75, true, 'anthropic/claude-haiku-5.5', $5)`,
      [s.tenantId, cid, verId, RUBRIC_VERSION, i < 16 ? 'agree' : 'disagree'],
    );
  }

  // Judge-only failure (rag_gap) is blocked
  const judgeOnly = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'rag_gap',
    topic: 'library',
    evidence: 'Do you have a library?',
    centroid: unitVec(400),
  });
  assert.equal(await propose(deps, judgeOnly.clusterId), null);

  // Deterministic failure (barge_in) still generates a proposal
  const det = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'barge_in',
    topic: 'false_barge_in',
    evidence: 'Hello?',
    judgeModel: 'deterministic',
  });
  const detPropId = await propose(deps, det.clusterId);
  assert.ok(detPropId);

  // Restore platform-wide judgeHealth so subsequent tests are not poisoned
  await db.query(`update call_evaluations set human_verdict = null where tenant_id = $1`, [s.tenantId]);
});

test('handles repetition, premature_hangup, and skips tenants without self_improvement', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  const rep = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'repetition',
    topic: 'name',
    evidence: 'May I know your name again?',
  });
  deps.fake.llm.replies.push({
    title: 'Move on after asking name',
    rationale: 'Stop repeating the name question once answered.',
    patch: { kind: 'prompt_patch', node_id: 'ask_name', goal: 'Ask for the caller name once politely.' },
  });
  const repId = await propose(deps, rep.clusterId);
  assert.ok(repId);

  const hang = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'premature_hangup',
    topic: 'missing_outcome',
    evidence: 'call ended with outcome null',
  });
  deps.fake.llm.replies.push({
    title: 'Confirm outcome before ending',
    rationale: 'Ensure node sets an outcome before closing.',
    patch: { kind: 'prompt_patch', node_id: 'ask_slot', goal: 'Confirm the booking or follow-up outcome before ending.' },
  });
  const hangId = await propose(deps, hang.clusterId);
  assert.ok(hangId);

  // Tenant without self_improvement feature -> null and no LLM call
  const s2 = await seedTenant(db, { leads: 1 });
  await db.query(`update tenant_limits set features = array_remove(features, 'self_improvement') where tenant_id = $1`, [s2.tenantId]);
  const v2 = await setupLiveAgent(s2.tenantId, s2.agentId);
  const noFeat = await seedClusterWithCall({
    tenantId: s2.tenantId,
    agentId: s2.agentId,
    versionId: v2,
    numberId: s2.numberId,
    leadId: s2.leadIds[0]!,
    type: 'barge_in',
    topic: 'false_barge_in',
    evidence: 'Hello?',
  });
  const callsBefore = deps.fake.llm.calls.length;
  assert.equal(await propose(deps, noFeat.clusterId), null);
  assert.equal(deps.fake.llm.calls.length, callsBefore);
});

test('rag_gap ignores incidental word overlap in unrelated fact content, filters per-cluster topic evidence, and protects conditional facts', async () => {
  const s = await seedTenant(db, { leads: 3 });
  const verId = await setupLiveAgent(s.tenantId, s.agentId);
  const deps = fakeDeps({ db });

  const timingsId = randomUUID();
  const parkingId = randomUUID();
  await db.query(
    `insert into knowledge_chunks (id, tenant_id, agent_id, class, topic, question, content, variants, approved_at)
     values
       ($1, $3, $4, 'verified', 'timings', 'What are class timings?', 'Classes are available from 6 AM to 8 PM.', array[]::text[], now()),
       ($2, $3, $4, 'verified', 'parking', 'Is parking available?', 'Parking is at the front gate.', array[]::text[], now())`,
    [timingsId, parkingId, s.tenantId, s.agentId],
  );
  await db.query(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, question, content, triggers, approved_at)
     values ($1, $2, 'conditional', 'scholarship', 'Is scholarship offered?', '2000 rupee scholarship only when asked.', array['scholarship'], now())`,
    [s.tenantId, s.agentId],
  );

  // 1. "Are hostel facilities available?" must NOT match 'timings' via generic word "available" in content
  const hostel = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'rag_gap',
    topic: 'hostel',
    evidence: 'Are hostel facilities available?',
    centroid: unitVec(500),
  });
  const hostelPropId = await propose(deps, hostel.clusterId);
  assert.ok(hostelPropId);
  const [hostelProp] = await db.query<{ kind: string; patch: ProposalPatch }>(
    `select kind, patch from improvement_proposals where id = $1`,
    [hostelPropId],
  );
  assert.equal(hostelProp!.kind, 'ask_admin_fact');

  // 2. Call with mixed-topic rag_gap failures only adds matching topic variants, deduplicated case-insensitively
  const parking = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'rag_gap',
    topic: 'parking',
    evidence: 'Parking undha?',
    centroid: unitVec(501),
  });
  const [parkingCluster] = await db.query<{ sample_call_ids: string[] }>(
    `select sample_call_ids from failure_clusters where id = $1`,
    [parking.clusterId],
  );
  await db.query(
    `update call_evaluations set failures = $2::jsonb where call_id = $1`,
    [
      parkingCluster!.sample_call_ids[0],
      JSON.stringify([
        { type: 'rag_gap', turn_seq: 1, evidence: 'Parking undha?', topic: 'parking' },
        { type: 'rag_gap', turn_seq: 2, evidence: 'parking undha?', topic: 'parking' },
        { type: 'rag_gap', turn_seq: 3, evidence: 'Hostel undha?', topic: 'hostel' },
      ]),
    ],
  );
  const parkingPropId = await propose(deps, parking.clusterId);
  assert.ok(parkingPropId);
  const [parkingProp] = await db.query<{ kind: string; patch: ProposalPatch }>(
    `select kind, patch from improvement_proposals where id = $1`,
    [parkingPropId],
  );
  assert.equal(parkingProp!.kind, 'faq_variant');
  if (parkingProp!.patch.kind === 'faq_variant') {
    assert.equal(parkingProp!.patch.chunk_id, parkingId);
    assert.deepEqual(parkingProp!.patch.add_variants, ['Parking undha?']);
  }

  // 3. Proposing conditional fact number (2000) in objection_playbook escalates to ask_admin_fact
  const condCluster = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[2]!,
    type: 'missed_objection',
    topic: 'price_objection',
    evidence: 'Too expensive',
  });
  deps.fake.llm.replies.push({
    title: 'Offer conditional scholarship',
    rationale: 'Tell caller about scholarship.',
    patch: {
      kind: 'objection_playbook',
      id: 'scholarship_offer',
      triggers: ['too expensive'],
      guidance: 'Tell them a 2000 rupee scholarship is available.',
    },
  });
  const condPropId = await propose(deps, condCluster.clusterId);
  assert.ok(condPropId);
  const [condProp] = await db.query<{ kind: string; needs_fact: boolean }>(
    `select kind, needs_fact from improvement_proposals where id = $1`,
    [condPropId],
  );
  assert.equal(condProp!.kind, 'ask_admin_fact');
  assert.equal(condProp!.needs_fact, true);
});

test('handles policy_violation, tool_error, invalid LLM patches without throwing, and concurrent 5-proposal cap', async () => {
  const s = await seedTenant(db, { leads: 10 });
  const spec = makeSpec();
  // Add a tool to answer_in mission for tool_error with tools test
  spec.missions[1]!.flow[0]!.tools = ['create_ticket'];
  const verId = await setupLiveAgent(s.tenantId, s.agentId, spec);
  const deps = fakeDeps({ db });

  // 1. policy_violation: stated_unapproved_fact -> ask_admin_fact (no LLM call)
  const pvFact = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[0]!,
    type: 'policy_violation',
    topic: 'discount_claim',
    evidence: 'We offer 50% off.',
    hasCritical: true,
    impact: 30,
    violations: [{ code: 'stated_unapproved_fact', turn_seq: 2, severity: 'critical' }],
  });
  const pvFactId = await propose(deps, pvFact.clusterId);
  assert.ok(pvFactId);
  const [pvFactRow] = await db.query<{ kind: string }>(
    `select kind from improvement_proposals where id = $1`,
    [pvFactId],
  );
  assert.equal(pvFactRow!.kind, 'ask_admin_fact');

  // 2. policy_violation: denied_being_ai -> prompt_patch via LLM
  const pvAi = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[1]!,
    type: 'policy_violation',
    topic: 'denied_being_ai',
    evidence: 'I am a real person.',
    hasCritical: true,
    impact: 29,
    violations: [{ code: 'denied_being_ai', turn_seq: 2, severity: 'critical' }],
  });
  deps.fake.llm.replies.push({
    title: 'Always disclose AI identity',
    rationale: 'Never claim to be human.',
    patch: {
      kind: 'prompt_patch',
      node_id: 'greet',
      goal: 'Greet as Ira, the AI assistant, and never claim to be a human.',
    },
  });
  const pvAiId = await propose(deps, pvAi.clusterId);
  assert.ok(pvAiId);

  // 3. tool_error without tools on invite_visit -> owner alert + null
  const teNoTool = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[2]!,
    mission: 'invite_visit',
    type: 'tool_error',
    topic: 'calendar_fail',
    evidence: 'Tool failed',
  });
  assert.equal(await propose(deps, teNoTool.clusterId), null);

  // 4. tool_error with tools on answer_in -> prompt_patch
  const teWithTool = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[3]!,
    mission: 'answer_in',
    type: 'tool_error',
    topic: 'ticket_args',
    evidence: 'create_ticket invalid detail',
    impact: 28,
  });
  deps.fake.llm.replies.push({
    title: 'Include caller issue in ticket detail',
    rationale: 'Pass concise issue detail when creating a ticket.',
    patch: {
      kind: 'prompt_patch',
      node_id: 'help',
      goal: 'Help caller and pass a concise summary in create_ticket.',
    },
  });
  assert.ok(await propose(deps, teWithTool.clusterId));

  // 5. Invalid LLM patches (bad node_id, Latin te-IN, unknown line key) return null cleanly without throwing
  const badNode = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[4]!,
    type: 'goal_drift',
    topic: 'bad_node',
    evidence: 'Bye',
  });
  deps.fake.llm.replies.push({
    title: 'Hallucinated node',
    rationale: 'Invalid node.',
    patch: { kind: 'prompt_patch', node_id: 'does_not_exist', goal: 'Do stuff' },
  });
  assert.equal(await propose(deps, badNode.clusterId), null);

  const badLine = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[5]!,
    type: 'language_mismatch',
    topic: 'te-IN',
    evidence: 'Latin Telugu',
  });
  deps.fake.llm.replies.push({
    title: 'Latin Telugu line',
    rationale: 'Bad script.',
    patch: { kind: 'line_edit', line: 'fee_note', text: { 'te-IN': 'Nenu vivaralu cheptanu' } },
  });
  assert.equal(await propose(deps, badLine.clusterId), null);

  const unknownLine = await seedClusterWithCall({
    tenantId: s.tenantId,
    agentId: s.agentId,
    versionId: verId,
    numberId: s.numberId,
    leadId: s.leadIds[6]!,
    type: 'language_mismatch',
    topic: 'te-IN',
    evidence: 'Unknown line',
  });
  deps.fake.llm.replies.push({
    title: 'Nonexistent line',
    rationale: 'Invalid line.',
    patch: { kind: 'line_edit', line: 'ghost_line', text: { 'en-IN': 'Hello' } },
  });
  assert.equal(await propose(deps, unknownLine.clusterId), null);

  // 6. Concurrent propose() calls racing on the 5-open-proposal advisory lock keep <= 5 open with highest impacts
  // Currently 3 open proposals exist (impacts 30, 29, 28). Race 4 more concurrently (impacts 15, 22, 35, 18).
  const raceClusters = await Promise.all([
    seedClusterWithCall({ tenantId: s.tenantId, agentId: s.agentId, versionId: verId, numberId: s.numberId, leadId: s.leadIds[7]!, type: 'rag_gap', topic: 'race_15', evidence: 'q15?', impact: 15, centroid: unitVec(601) }),
    seedClusterWithCall({ tenantId: s.tenantId, agentId: s.agentId, versionId: verId, numberId: s.numberId, leadId: s.leadIds[8]!, type: 'rag_gap', topic: 'race_22', evidence: 'q22?', impact: 22, centroid: unitVec(602) }),
    seedClusterWithCall({ tenantId: s.tenantId, agentId: s.agentId, versionId: verId, numberId: s.numberId, leadId: s.leadIds[9]!, type: 'rag_gap', topic: 'race_35', evidence: 'q35?', impact: 35, centroid: unitVec(603) }),
    seedClusterWithCall({ tenantId: s.tenantId, agentId: s.agentId, versionId: verId, numberId: s.numberId, leadId: s.leadIds[0]!, type: 'rag_gap', topic: 'race_18', evidence: 'q18?', impact: 18, centroid: unitVec(604) }),
  ]);
  await Promise.all(raceClusters.map((c) => propose(deps, c.clusterId)));

  const openAfterRace = await db.query<{ impact: number }>(
    `select fc.impact
       from improvement_proposals p
       join failure_clusters fc on fc.id = p.cluster_id
      where p.agent_id = $1 and p.status in ('draft','testing','awaiting_approval','canary')
      order by fc.impact desc`,
    [s.agentId],
  );
  assert.equal(openAfterRace.length, 5);
  assert.deepEqual(
    openAfterRace.map((r) => Number(r.impact)),
    [35, 30, 29, 28, 22],
  );
});
