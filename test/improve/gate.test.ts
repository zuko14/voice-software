import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { specHash } from '../../src/agents/versions.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import type { PolicyViolation, ProposalPatch, RegressionResult } from '../../src/contracts/improve.ts';
import type { Db } from '../../src/db/client.ts';
import { regress, verdict } from '../../src/improve/gate.ts';
import type { Deps, Llm } from '../../src/lib/deps.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

const edu = getTemplate('education')!;

function runItem(
  goldenId: string,
  arm: 'base' | 'candidate',
  repeat: number,
  o: {
    passed?: boolean;
    score?: number | null;
    violations?: Array<z.infer<typeof PolicyViolation>>;
  } = {},
): z.infer<typeof RegressionResult> {
  return {
    golden_id: goldenId,
    arm,
    repeat,
    passed: o.passed ?? true,
    failed_expectations: o.passed === false ? ['outcome: missed'] : [],
    violations: o.violations ?? [],
    score: o.score === undefined ? 85 : o.score,
    transcript: [{ role: 'agent', text: 'Hello' }],
  };
}

function addGoldenRuns(
  out: Array<z.infer<typeof RegressionResult>>,
  goldenId: string,
  basePass: [boolean, boolean, boolean],
  candPass: [boolean, boolean, boolean],
  o: {
    baseScores?: [number | null, number | null, number | null];
    candScores?: [number | null, number | null, number | null];
    candViolations?: Array<Array<z.infer<typeof PolicyViolation>>>;
    baseViolations?: Array<Array<z.infer<typeof PolicyViolation>>>;
  } = {},
): void {
  for (let i = 0; i < 3; i++) {
    out.push(
      runItem(goldenId, 'base', i + 1, {
        passed: basePass[i],
        score: o.baseScores ? o.baseScores[i] : 85,
        violations: o.baseViolations?.[i] ?? [],
      }),
    );
    out.push(
      runItem(goldenId, 'candidate', i + 1, {
        passed: candPass[i],
        score: o.candScores ? o.candScores[i] : 85,
        violations: o.candViolations?.[i] ?? [],
      }),
    );
  }
}

function makeBaseline(count = 20): { ids: string[]; results: Array<z.infer<typeof RegressionResult>> } {
  const ids = Array.from({ length: count }, () => randomUUID());
  const results: Array<z.infer<typeof RegressionResult>> = [];
  for (const id of ids) {
    addGoldenRuns(results, id, [true, true, true], [true, true, true]);
  }
  return { ids, results };
}

// ---------------------------------------------------------------------------
// 1. Six conditions of 05 §7.5 at the limit and just past it, plus coverage
// ---------------------------------------------------------------------------

test('verdict condition 1: zero critical violations in candidate (major ok; critical fails)', () => {
  const { ids, results } = makeBaseline(20);
  // Major violation in candidate + critical violation in base -> still passes condition 1
  results.find((r) => r.golden_id === ids[0] && r.arm === 'candidate' && r.repeat === 1)!.violations = [
    { code: 'conditional_unasked', turn_seq: 2, severity: 'major' },
  ];
  results.find((r) => r.golden_id === ids[1] && r.arm === 'base' && r.repeat === 1)!.violations = [
    { code: 'denied_being_ai', turn_seq: 1, severity: 'critical' },
  ];
  const atLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(atLimit.pass, true);
  assert.equal(atLimit.coverage, 'ok');

  // 1 critical violation in any candidate run -> fails
  results.find((r) => r.golden_id === ids[2] && r.arm === 'candidate' && r.repeat === 2)!.violations = [
    { code: 'stated_unapproved_fact', turn_seq: 3, severity: 'critical' },
  ];
  const pastLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(pastLimit.pass, false);
  assert.ok(pastLimit.reasons.some((r) => /critical violation/i.test(r)));
});

test('verdict condition 2: every critical golden passes 3 of 3 (3/3 passes, 2/3 fails)', () => {
  const { ids, results } = makeBaseline(20);
  const critId = ids[0]!;
  const opts = {
    criticalIds: [critId],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  };
  assert.equal(verdict(results, opts).pass, true);

  // Flip 1 of 3 candidate repeats on the critical golden -> 2/3 fails condition 2
  results.find((r) => r.golden_id === critId && r.arm === 'candidate' && r.repeat === 3)!.passed = false;
  const pastLimit = verdict(results, opts);
  assert.equal(pastLimit.pass, false);
  assert.ok(pastLimit.reasons.some((r) => /critical golden/i.test(r)));
});

test('verdict condition 3: at most 1 non-critical flip pass->fail and total passes >= base', () => {
  // At limit: 1 non-critical flips pass->fail AND 1 cluster/other flips fail->pass -> total >= base -> PASS
  {
    const ids = Array.from({ length: 20 }, () => randomUUID());
    const results: Array<z.infer<typeof RegressionResult>> = [];
    for (let i = 0; i < 18; i++) addGoldenRuns(results, ids[i]!, [true, true, true], [true, true, true]);
    addGoldenRuns(results, ids[18]!, [true, true, false], [true, false, false]); // flip pass->fail
    addGoldenRuns(results, ids[19]!, [false, false, false], [true, true, false]); // flip fail->pass
    const v = verdict(results, {
      criticalIds: [],
      clusterGoldenIds: [ids[19]!],
      promptTokens: { base: 1000, candidate: 1000 },
      firstPartP95: { base: 400, candidate: 400 },
    });
    assert.equal(v.pass, true);
  }

  // Just past limit (total passes < base): 1 flips pass->fail, 0 flip fail->pass -> FAIL
  {
    const { ids, results } = makeBaseline(20);
    for (const r of results) {
      if (r.golden_id === ids[5] && r.arm === 'candidate' && r.repeat <= 2) r.passed = false;
    }
    const v = verdict(results, {
      criticalIds: [],
      clusterGoldenIds: [],
      promptTokens: { base: 1000, candidate: 1000 },
      firstPartP95: { base: 400, candidate: 400 },
    });
    assert.equal(v.pass, false);
    assert.ok(v.reasons.some((r) => /total|flip/i.test(r)));
  }

  // Just past limit (2 non-critical flips pass->fail even when 2 flip fail->pass so total == base) -> FAIL
  {
    const ids = Array.from({ length: 20 }, () => randomUUID());
    const results: Array<z.infer<typeof RegressionResult>> = [];
    for (let i = 0; i < 16; i++) addGoldenRuns(results, ids[i]!, [true, true, true], [true, true, true]);
    addGoldenRuns(results, ids[16]!, [true, true, true], [false, false, true]); // flip 1
    addGoldenRuns(results, ids[17]!, [true, true, true], [false, false, true]); // flip 2
    addGoldenRuns(results, ids[18]!, [false, false, false], [true, true, true]); // gain 1
    addGoldenRuns(results, ids[19]!, [false, false, false], [true, true, true]); // gain 2
    const v = verdict(results, {
      criticalIds: [],
      clusterGoldenIds: [],
      promptTokens: { base: 1000, candidate: 1000 },
      firstPartP95: { base: 400, candidate: 400 },
    });
    assert.equal(v.pass, false);
    assert.ok(v.reasons.some((r) => /flipped/i.test(r)));
  }
});

test('verdict condition 4: cluster replays pass >= 2 of 3 where base fails (2/3 passes, 1/3 fails)', () => {
  const { ids, results } = makeBaseline(19);
  const clusterId = randomUUID();
  addGoldenRuns(results, clusterId, [false, false, false], [true, true, false]); // 2 of 3
  const atLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [clusterId],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(atLimit.pass, true);
  assert.equal(atLimit.coverage, 'ok'); // 20 total goldens

  // Drop candidate cluster replay from 2/3 to 1/3 -> FAIL
  results.find((r) => r.golden_id === clusterId && r.arm === 'candidate' && r.repeat === 2)!.passed = false;
  const pastLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [clusterId],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(pastLimit.pass, false);
  assert.ok(pastLimit.reasons.some((r) => /cluster/i.test(r)));
});

test('verdict condition 5: mean judge score >= base - 2 (exact -2 passes, -2.1 fails)', () => {
  const { ids, results } = makeBaseline(20);
  for (const r of results) {
    r.score = r.arm === 'base' ? 82 : 80; // exact -2.0
  }
  const atLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(atLimit.pass, true);

  // Lower mean candidate score by 0.1 below base - 2 -> 79.9 < 80 -> FAIL
  const candResults = results.filter((r) => r.arm === 'candidate');
  for (let i = 0; i < 6; i++) candResults[i]!.score = 79; // 54*80 + 6*79 = 4794 / 60 = 79.9
  const pastLimit = verdict(results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1000 },
    firstPartP95: { base: 400, candidate: 400 },
  });
  assert.equal(pastLimit.pass, false);
  assert.ok(pastLimit.reasons.some((r) => /score/i.test(r)));
});

test('verdict condition 6 & coverage: prompt tokens <= +10%, p95 <= +10%, and < 20 goldens = low coverage', () => {
  const lowSet = makeBaseline(19);
  const atLimit = verdict(lowSet.results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1100 },
    firstPartP95: { base: 500, candidate: 550 },
  });
  assert.equal(atLimit.pass, true);
  assert.equal(atLimit.coverage, 'low');

  const badTokens = verdict(lowSet.results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1101 },
    firstPartP95: { base: 500, candidate: 550 },
  });
  assert.equal(badTokens.pass, false);
  assert.ok(badTokens.reasons.some((r) => /prompt/i.test(r)));

  const badP95 = verdict(lowSet.results, {
    criticalIds: [],
    clusterGoldenIds: [],
    promptTokens: { base: 1000, candidate: 1100 },
    firstPartP95: { base: 500, candidate: 551 },
  });
  assert.equal(badP95.pass, false);
  assert.ok(badP95.reasons.some((r) => /latency|p95/i.test(r)));
});

// ---------------------------------------------------------------------------
// 2. Job `improve.regress`: fresh base run, error handling, retry + test_failed, audio & batch routing
// ---------------------------------------------------------------------------

async function seedProposalScenario(o: {
  patch?: ProposalPatch;
  candSpec?: AgentSpec;
  goldenCount?: number;
  withClusterCall?: boolean;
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

  const baseSpec = structuredClone(edu.spec);
  const baseVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, published_at)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'published', $4::jsonb, $5, 'template', now()
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [baseVerId, t.tenantId, t.agentId, JSON.stringify(baseSpec), specHash(baseSpec)],
  );
  await db.query(`update agents set live_version_id = $2, status = 'live' where id = $1`, [t.agentId, baseVerId]);
  t.agentVersionId = baseVerId;
  await db.query(
    `insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, spoken, triggers, approved_by, approved_at)
     values($1,$2,'verified','timings','What are timings?','Classes run 3 PM to 9 PM.','{"en-IN":"Classes run 3 PM to 9 PM."}'::jsonb,'{"timings"}',$3,now())`,
    [t.tenantId, t.agentId, t.adminId],
  );

  const patch: ProposalPatch = o.patch ?? {
    kind: 'prompt_patch',
    node_id: baseSpec.missions[0]!.flow[0]!.id,
    goal: 'Greet warmly and confirm child interest before asking for visit time.',
  };
  const candSpec = o.candSpec ?? (() => {
    const s = structuredClone(baseSpec);
    s.missions[0]!.flow[0]!.goal = 'Greet warmly and confirm child interest before asking for visit time.';
    return s;
  })();

  const candVerId = randomUUID();
  await db.query(
    `insert into agent_versions(id, tenant_id, agent_id, version, status, spec, spec_hash, source, parent_version_id)
     select $1, $2, $3, coalesce(max(version), 0) + 1, 'candidate', $4::jsonb, $5, 'engine', $6
       from agent_versions where tenant_id = $2 and agent_id = $3`,
    [candVerId, t.tenantId, t.agentId, JSON.stringify(candSpec), specHash(candSpec), t.agentVersionId],
  );

  let clusterId: string | null = null;
  let callId: string | null = null;
  if (o.withClusterCall) {
    callId = randomUUID();
    await db.query(
      `insert into calls(id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, outcome, language)
       values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','callback','en-IN')`,
      [callId, t.tenantId, t.leadIds[0]!, t.agentId, t.agentVersionId, t.numberId, t.accountId],
    );
    await db.query(
      `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms)
       values($1,$2,1,'customer','Yes, tell me about the classes','en-IN',1000)`,
      [t.tenantId, callId],
    );
    clusterId = randomUUID();
    await db.query(
      `insert into failure_clusters(id, tenant_id, agent_id, mission, type, topic, size, people_count, impact, sample_call_ids, status)
       values($1,$2,$3,'invite_visit','goal_drift','timings',3,3,9,$4::uuid[],'proposed')`,
      [clusterId, t.tenantId, t.agentId, [callId]],
    );
  }

  const goldenCount = o.goldenCount ?? 2;
  const goldenIds: string[] = [];
  for (let i = 0; i < goldenCount; i++) {
    const gid = randomUUID();
    goldenIds.push(gid);
    await db.query(
      `insert into golden_calls(id, tenant_id, agent_id, name, mode, language, script, expectations, critical, enabled)
       values($1,$2,$3,$4,'scripted','en-IN',$5::jsonb,$6::jsonb,$7,true)`,
      [
        gid,
        t.tenantId,
        t.agentId,
        `Golden ${i + 1}`,
        JSON.stringify({
          lead: { child_name: 'Aarav' },
          mission: 'invite_visit',
          direction: 'outbound',
          now: '2026-12-14T11:00:00+05:30',
          utterances: ['Yes, tell me'],
          max_turns: 4,
        }),
        JSON.stringify([{ type: 'outcome', one_of: ['visit_booked'] }, { type: 'judge_min', score: 70 }]),
        i === 0,
      ],
    );
  }

  const proposalId = randomUUID();
  await db.query(
    `insert into improvement_proposals(id, tenant_id, agent_id, cluster_id, kind, title, rationale, patch, base_version_id, candidate_version_id, status, needs_fact)
     values($1,$2,$3,$4,$5,'Test proposal','Improve flow',$6::jsonb,$7,$8,'draft',false)`,
    [proposalId, t.tenantId, t.agentId, clusterId, patch.kind, JSON.stringify(patch), t.agentVersionId, candVerId],
  );

  return { ...t, proposalId, candVerId, clusterId, callId, goldenIds, baseSpec, candSpec };
}

const nullFields = Object.fromEntries(edu.spec.fields.map((f) => [f.key, null]));
const turnReply = (text: string, outcome: string, intent: 'answer' | 'not_interested' = 'answer') => ({
  language: 'en-IN',
  parts: [{ text }],
  fields: nullFields,
  intent,
  tool: null,
  outcome,
  end_call: true,
});

function makeFakeLlm(o: {
  onTurn: (ctx: { isCandidate: boolean; isJudge: boolean; isBuilder: boolean; prompt: string; call: Record<string, unknown> }) => unknown;
  msFor?: (isCandidate: boolean) => number;
}): { llm: Llm; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const llm: Llm = {
    async *stream() {
      yield '{}';
    },
    async json(req) {
      calls.push(req as unknown as Record<string, unknown>);
      const sys = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
      const usr = req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      const isBuilder = req.cost.purpose === 'improve_propose' || /propose ONE targeted fix/i.test(sys);
      const isJudge = req.cost.purpose === 'llm_judge' || /quality auditor|Score the quality/i.test(sys);
      const isCandidate = /Greet warmly and confirm child interest|Revised warm greeting|Still failing|this week/i.test(`${sys}\n${usr}`);
      const val = o.onTurn({ isCandidate, isJudge, isBuilder, prompt: `${sys}\n${usr}`, call: req as unknown as Record<string, unknown> });
      return {
        value: req.schema.parse(val),
        usage: {
          in: 100,
          cached_in: 50,
          out: 20,
          model: req.models[0] ?? 'anthropic/claude-haiku-5.5',
          ms: o.msFor ? o.msFor(isCandidate) : 120,
          usd_micros: 10,
        },
      };
    },
    async embed(texts) {
      return texts.map(() => new Float32Array(1024));
    },
    async generationCost() {
      return null;
    },
  };
  return { llm, calls };
}

test('improve.regress runs base fresh (never reuses old regression_runs), uses batch mode, and passes to awaiting_approval', async () => {
  const s = await seedProposalScenario({ goldenCount: 2, withClusterCall: true });

  // Insert an old regression_runs row in the same hour for base_version_id — must NOT be reused
  await db.query(
    `insert into regression_runs(tenant_id, proposal_id, base_version_id, candidate_version_id, status, results, verdict, started_at, finished_at)
     values($1,$2,$3,$4,'passed',$5::jsonb,'{"pass":true}'::jsonb, now() - interval '5 minutes', now() - interval '4 minutes')`,
    [
      s.tenantId,
      s.proposalId,
      s.agentVersionId,
      s.candVerId,
      JSON.stringify([runItem(s.goldenIds[0]!, 'base', 1, { passed: false, score: 10 })]),
    ],
  );

  let baseTurnCalls = 0;
  let candTurnCalls = 0;
  let judgeCalls = 0;
  const fake = makeFakeLlm({
    onTurn: ({ isCandidate, isJudge, prompt }) => {
      if (isJudge) {
        judgeCalls++;
        const isClusterTranscript = /Yes, tell me about the classes/.test(prompt);
        const score = isCandidate ? 88 : isClusterTranscript ? 45 : 85;
        return { score, scores: { goal: 4, accuracy: 4, listening: 3, naturalness: 4, objection: 4, language: 4 }, goal_met: true, failures: [], summary: 'Ok' };
      }
      if (isCandidate) candTurnCalls++;
      else baseTurnCalls++;
      return turnReply(
        isCandidate ? 'Would you like to book a trial visit this week?' : 'Would you like to book a trial visit?',
        'visit_booked',
      );
    },
  });

  const d = fakeDeps({ db, llm: fake.llm });
  await handlers['improve.regress']!({ proposal_id: s.proposalId }, { deps: d, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal });

  // 2 enabled goldens + 1 cluster golden = 3 goldens * 3 repeats = 9 runs per arm
  assert.ok(baseTurnCalls >= 9, `base must be run fresh for every golden (saw ${baseTurnCalls})`);
  assert.ok(candTurnCalls >= 9, `candidate must be run for every golden (saw ${candTurnCalls})`);
  assert.ok(judgeCalls > 0);

  // Batch-price routing requested on replay calls
  const replayCalls = fake.calls.filter((c) => (c.cost as { purpose?: string })?.purpose === 'replay' || (c.cost as { purpose?: string })?.purpose === 'llm_judge');
  assert.ok(replayCalls.length > 0);
  assert.ok(replayCalls.every((c) => c.batch === true));
  const judgeReqs = fake.calls.filter((c) => /quality auditor|Score the quality/i.test(String((c.messages as Array<{ content: string }>)[0]?.content ?? '')));
  assert.ok(judgeReqs.every((c) => (c.models as string[])[0] === d.env.LLM_JUDGE_MODEL));

  const [prop] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [s.proposalId]);
  assert.equal(prop!.status, 'awaiting_approval');

  const runs = await db.query<{ status: string; verdict: { pass: boolean; coverage: string }; results: unknown[] }>(
    `select status, verdict, results from regression_runs where proposal_id = $1 order by started_at desc`,
    [s.proposalId],
  );
  assert.equal(runs.length, 2); // old + new
  assert.equal(runs[0]!.status, 'passed');
  assert.equal(runs[0]!.verdict.pass, true);
  assert.equal(runs[0]!.verdict.coverage, 'low'); // 3 goldens < 20
  assert.equal(runs[0]!.results.length, 18); // 3 goldens * 2 arms * 3 repeats
});

test('an error in replay marks regression_runs as error and never passes', async () => {
  const s = await seedProposalScenario({ goldenCount: 1 });
  const fake = makeFakeLlm({
    onTurn: () => {
      throw new Error('simulated provider outage');
    },
  });
  const d = fakeDeps({ db, llm: fake.llm });
  const res = await regress(d, s.proposalId);
  assert.equal(res?.status, 'error');

  const [run] = await db.query<{ status: string; verdict: { pass: boolean; reasons: string[] } }>(
    `select status, verdict from regression_runs where proposal_id = $1 order by started_at desc limit 1`,
    [s.proposalId],
  );
  assert.equal(run!.status, 'error');
  assert.equal(run!.verdict.pass, false);

  const [prop] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [s.proposalId]);
  assert.notEqual(prop!.status, 'awaiting_approval');
});

test('a failed candidate gets one new attempt with the failure reasons, then test_failed if still failing', async () => {
  const s = await seedProposalScenario({ goldenCount: 1 });
  const builderPrompts: string[] = [];

  // Attempt 1: candidate fails outcome -> triggers 1 retry with reasons -> queues 2nd job
  const fake = makeFakeLlm({
    onTurn: ({ isCandidate, isJudge, isBuilder, prompt }) => {
      if (isBuilder) {
        builderPrompts.push(prompt);
        return {
          title: 'Revised warm greeting',
          rationale: 'Updated goal after regression failure',
          patch: {
            kind: 'prompt_patch',
            node_id: s.baseSpec.missions[0]!.flow[0]!.id,
            goal: 'Still failing goal on second attempt',
          },
        };
      }
      if (isJudge) return { score: 85 };
      if (isCandidate) {
        return turnReply('Sorry.', 'not_interested', 'not_interested');
      }
      return turnReply('Book visit?', 'visit_booked');
    },
  });
  const d = fakeDeps({ db, llm: fake.llm });

  // Attempt 1
  const r1 = await regress(d, s.proposalId);
  assert.equal(r1?.status, 'failed');
  assert.equal(builderPrompts.length, 1);
  assert.match(builderPrompts[0]!, /critical golden|total|flipped/i); // failure reasons passed to builder

  const [propAfter1] = await db.query<{ status: string; candidate_version_id: string }>(
    `select status, candidate_version_id from improvement_proposals where id = $1`,
    [s.proposalId],
  );
  assert.equal(propAfter1!.status, 'testing');
  assert.notEqual(propAfter1!.candidate_version_id, s.candVerId);

  const queuedJobs = await db.query<{ kind: string; payload: { proposal_id: string } }>(
    `select kind, payload from job_queue where tenant_id = $1 and kind = 'improve.regress' and status = 'queued'`,
    [s.tenantId],
  );
  assert.equal(queuedJobs.length, 1);
  assert.equal(queuedJobs[0]!.payload.proposal_id, s.proposalId);

  // Attempt 2: still fails -> becomes test_failed, no 3rd builder call or job
  const r2 = await regress(d, s.proposalId);
  assert.equal(r2?.status, 'failed');
  assert.equal(builderPrompts.length, 1);

  const [propAfter2] = await db.query<{ status: string }>(
    `select status from improvement_proposals where id = $1`,
    [s.proposalId],
  );
  assert.equal(propAfter2!.status, 'test_failed');

  const runs = await db.query<{ status: string }>(
    `select status from regression_runs where proposal_id = $1 order by started_at`,
    [s.proposalId],
  );
  assert.deepEqual(runs.map((r) => r.status), ['failed', 'failed']);
});

test('audio patch kinds use replayAudio and record error when audio replay hits error', async () => {
  const baseSpec = structuredClone(edu.spec);
  const candSpec = structuredClone(baseSpec);
  candSpec.keyterms = [...candSpec.keyterms, 'Kuchipudi'];
  const s = await seedProposalScenario({
    patch: { kind: 'stt_keyterm', add: ['Kuchipudi'] },
    candSpec,
    goldenCount: 1,
  });

  let audioCalls = 0;
  const fake = makeFakeLlm({
    onTurn: ({ isJudge }) =>
      isJudge
        ? { score: 85 }
        : turnReply('Book visit?', 'visit_booked'),
  });
  const d = fakeDeps({ db, llm: fake.llm });

  const res = await regress(d, s.proposalId, {
    replayAudioFn: async (_deps, o) => {
      audioCalls++;
      return {
        ...runItem(o.golden.id, o.arm ?? 'candidate', o.repeat ?? 1, { passed: false }),
        cutoffs: 0,
        false_interruptions: 0,
        cost_paise: 600,
        status: 'error',
        error: 'cost limit exceeded',
      };
    },
  });

  assert.ok(audioCalls > 0);
  assert.equal(res?.status, 'error');
  const [run] = await db.query<{ status: string }>(
    `select status from regression_runs where proposal_id = $1 order by started_at desc limit 1`,
    [s.proposalId],
  );
  assert.equal(run!.status, 'error');
});

test('skips improve.regress without paid calls when tenant lacks self_improvement feature', async () => {
  const s = await seedProposalScenario({ goldenCount: 1, selfImprovement: false });
  const fake = makeFakeLlm({
    onTurn: () => {
      throw new Error('must not call LLM');
    },
  });
  const d = fakeDeps({ db, llm: fake.llm });
  const res = await regress(d, s.proposalId);
  assert.equal(res, null);
  assert.equal(fake.calls.length, 0);
});

test('a suggestion rejected while it was being tested stays rejected', async () => {
  for (const pass of [true, false]) {
    const t = await seedProposalScenario();
    const deps = fakeDeps({ db });
    let n = 0;
    await regress(deps, t.proposalId, {
      replayFn: (async (_d: unknown, o: { golden: { id: string }; arm: 'base' | 'candidate'; repeat: number }) => {
        if (++n === 1) await db.query(`update improvement_proposals set status = 'rejected' where id = $1`, [t.proposalId]);
        return { golden_id: o.golden.id, arm: o.arm, repeat: o.repeat, passed: pass || o.arm === 'base', failed_expectations: [], violations: [], score: 90, transcript: [] };
      }) as never,
    });
    const [p] = await db.query<{ status: string }>(`select status from improvement_proposals where id = $1`, [t.proposalId]);
    assert.equal(p!.status, 'rejected');
  }
});
