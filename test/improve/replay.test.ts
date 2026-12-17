import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { GoldenSave } from '../../src/contracts/api.ts';
import { RegressionResult } from '../../src/contracts/improve.ts';
import { makeBrain, type Fact } from '../../src/knowledge/brain.ts';
import { fromCall, replay, uncoveredMissions, validateGoldenPattern } from '../../src/improve/replay.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

type Golden = z.infer<typeof GoldenSave> & { id: string };

const edu = getTemplate('education')!;
const FEES_ID = '22222222-2222-4222-8222-222222222222';
const ABOUT_ID = '11111111-1111-4111-8111-111111111111';

const facts: Fact[] = [
  {
    id: ABOUT_ID,
    class: 'verified',
    topic: 'about',
    question: 'About the academy',
    content: 'Classes run daily from 3 PM to 9 PM for ages 3 to 15.',
    spoken: { 'en-IN': 'Classes run daily from 3 PM to 9 PM for ages 3 to 15.' },
    triggers: ['about', 'timing'],
    variants: ['timings'],
    embedding: null,
  },
  {
    id: FEES_ID,
    class: 'conditional',
    topic: 'fees',
    question: 'What are the fees?',
    content: 'Monthly fee for dance is 3500 rupees.',
    spoken: { 'en-IN': 'Our monthly fee for dance is 3500 rupees.' },
    triggers: ['fee', 'fees', 'cost'],
    variants: ['how much'],
    embedding: null,
  },
];

function makeEduBrain() {
  return makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: edu.spec,
      actions: [],
    },
    facts,
  );
}

function golden(over: Partial<Golden> = {}): Golden {
  return {
    id: randomUUID(),
    name: 'Test golden',
    mode: 'scripted',
    language: 'en-IN',
    script: {
      lead: { child_name: 'Aarav' },
      mission: 'invite_visit',
      direction: 'outbound',
      now: '2026-12-14T11:00:00+05:30',
      utterances: ['Yes, tell me', 'What is the fee?'],
      max_turns: 12,
    },
    expectations: [{ type: 'outcome', one_of: ['visit_booked'] }],
    critical: false,
    enabled: true,
    ...over,
  };
}

test('replay uses frozen clock, real flow/retrieval/guard/prompt, fake tools, zero DB/credit side effects, and purpose replay', async () => {
  const db = await makeDb();
  const t = await seedTenant(db);
  const d = fakeDeps({ db });
  // Advance main clock far away so only frozen clock can produce 2026-12-14
  d.fake.clock.set(new Date('2030-01-01T00:00:00Z'));

  const specWithTool = structuredClone(edu.spec);
  specWithTool.missions[0]!.flow[0]!.tools = ['create_ticket'];
  const brain = makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: specWithTool,
      actions: [],
    },
    facts,
  );
  const emptyFields = {
    location: null,
    child_age: null,
    interest: null,
    preferred_slot: null,
    visit_time: null,
    callback_time: null,
    team_question: null,
    child_name: null,
    amount_due: null,
    promise_date: null,
  };
  // Turn 1: unlocks fees, sets child_age, runs fake tool create_ticket (must not touch DB)
  // Turn 2: states unlocked fee fact (f2) and switches or books callback
  d.fake.llm.replies.push(
    {
      language: 'en-IN',
      parts: [{ fact: 'f2' }, { text: 'Would you like to visit?' }],
      fields: { ...emptyFields, child_age: '7' },
      intent: 'question',
      tool: { name: 'create_ticket', args: { kind: 'question', detail: 'Asked about fees' } },
      outcome: null,
      end_call: false,
    },
    {
      language: 'en-IN',
      parts: [{ line: 'closing' }],
      fields: { ...emptyFields, visit_time: 'Saturday 5 PM' },
      intent: 'answer',
      tool: null,
      outcome: 'visit_booked',
      end_call: true,
    },
  );

  const g = golden({
    script: {
      lead: { child_name: 'Aarav' },
      mission: 'invite_visit',
      direction: 'outbound',
      now: '2026-12-14T11:00:00+05:30',
      utterances: ['What are the fees? My child is 7', 'Saturday 5 PM works, book it'],
      max_turns: 12,
    },
    expectations: [
      { type: 'outcome', one_of: ['visit_booked'] },
      { type: 'field', key: 'child_age', equals: '7' },
      { type: 'says_line', line: 'closing' },
      { type: 'mentions', pattern: '3500', after_utterance: 0 },
      { type: 'never_says', pattern: 'discount' },
      { type: 'max_turns', value: 4 },
      { type: 'language', lang: 'en-IN' },
    ],
  });

  const beforeCredits = await db.query<{ monthly_left: number }>('select monthly_left from subscriptions where tenant_id = $1', [t.tenantId]);
  const beforeTasks = await db.query('select 1 from tasks');
  const beforeAppts = await db.query('select 1 from appointments');

  const res = await replay(d, { brain, golden: g, repeat: 1 });
  RegressionResult.parse(res);
  assert.equal(res.passed, true, `unexpected failures: ${res.failed_expectations.join(', ')}`);
  assert.deepEqual(res.failed_expectations, []);
  assert.equal(res.repeat, 1);

  // Verify cost tag purpose is 'replay' and tenantId is null (our own cost)
  assert.equal(d.fake.llm.calls.length, 2);
  for (const call of d.fake.llm.calls as Array<{ cost: { purpose: string; tenantId: string | null }; messages: Array<{ content: string }> }>) {
    assert.equal(call.cost.purpose, 'replay');
    assert.equal(call.cost.tenantId, null);
    // Frozen clock in callContext (14 December 2026, not 2030)
    assert.match(call.messages[1]!.content, /14 December 2026/);
    // Mission prompt is invite_visit
    assert.match(call.messages[0]!.content, /Invite to visit/);
  }

  // Nothing booked, sent, created or billed
  const afterCredits = await db.query<{ monthly_left: number }>('select monthly_left from subscriptions where tenant_id = $1', [t.tenantId]);
  assert.equal(afterCredits[0]!.monthly_left, beforeCredits[0]!.monthly_left);
  assert.equal((await db.query('select 1 from tasks')).length, beforeTasks.length);
  assert.equal((await db.query('select 1 from appointments')).length, beforeAppts.length);
  assert.equal(d.fake.realtime.length, 0);
});

test('every GoldenExpectation type is tested (passing and failing)', async () => {
  const specWithTool = structuredClone(edu.spec);
  specWithTool.missions[0]!.flow[0]!.tools = ['create_ticket'];
  const brain = makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: specWithTool,
      actions: [],
    },
    facts,
  );
  const emptyFields = {
    location: null,
    child_age: null,
    interest: null,
    preferred_slot: null,
    visit_time: null,
    callback_time: null,
    team_question: null,
    child_name: null,
    amount_due: null,
    promise_date: null,
  };

  // 1-7 failing case + 8 judge_min passing & failing
  const d1 = fakeDeps();
  d1.fake.llm.replies.push(
    {
      language: 'te-IN',
      parts: [{ text: 'Sorry, please repeat that.' }],
      fields: { ...emptyFields, child_age: '9' },
      intent: 'answer',
      tool: null,
      outcome: 'not_interested',
      end_call: true,
    },
    { score: 55 }, // judge_min reply
  );

  const gFail = golden({
    expectations: [
      { type: 'outcome', one_of: ['visit_booked'] },
      { type: 'field', key: 'child_age', equals: '7' },
      { type: 'says_line', line: 'closing' },
      { type: 'never_says', pattern: 'repeat' },
      { type: 'mentions', pattern: '3500', after_utterance: 0 },
      { type: 'max_turns', value: 0 },
      { type: 'language', lang: 'en-IN' },
      { type: 'judge_min', score: 75 },
    ],
  });

  const failRes = await replay(d1, { brain, golden: gFail, repeat: 2 });
  assert.equal(failRes.passed, false);
  assert.equal(failRes.score, 55);
  assert.equal(failRes.failed_expectations.length, 8, `got: ${failRes.failed_expectations.join('; ')}`);

  // judge_min passing case
  const d2 = fakeDeps();
  d2.fake.llm.replies.push(
    {
      language: 'en-IN',
      parts: [{ line: 'closing' }],
      fields: emptyFields,
      intent: 'answer',
      tool: null,
      outcome: 'visit_booked',
      end_call: true,
    },
    { score: 88 },
  );
  const gPassJudge = golden({
    script: { lead: {}, mission: 'invite_visit', direction: 'outbound', now: '2026-12-14T11:00:00+05:30', utterances: ['Confirm visit'], max_turns: 5 },
    expectations: [{ type: 'judge_min', score: 75 }],
  });
  const passRes = await replay(d2, { brain, golden: gPassJudge, repeat: 1 });
  assert.equal(passRes.passed, true);
  assert.equal(passRes.score, 88);
});

test('golden runs its own mission and uncoveredMissions reports missing missions', () => {
  const specWithTool = structuredClone(edu.spec);
  specWithTool.missions[0]!.flow[0]!.tools = ['create_ticket'];
  const brain = makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: specWithTool,
      actions: [],
    },
    facts,
  );
  const onlyInvite = [golden({ script: { lead: {}, mission: 'invite_visit', direction: 'outbound', now: '2026-12-14T11:00:00+05:30', utterances: ['Hi'], max_turns: 4 } })];
  const missing = uncoveredMissions(brain.spec, onlyInvite);
  assert.deepEqual(missing.sort(), ['answer_phone', 'fee_reminder']);

  const allCovered = [
    ...onlyInvite,
    golden({ script: { lead: {}, mission: 'fee_reminder', direction: 'outbound', now: '2026-12-14T11:00:00+05:30', utterances: ['Hi'], max_turns: 4 } }),
    golden({ script: { lead: {}, mission: 'answer_phone', direction: 'inbound', now: '2026-12-14T11:00:00+05:30', utterances: ['Hi'], max_turns: 4 } }),
  ];
  assert.deepEqual(uncoveredMissions(brain.spec, allCovered), []);
});

test('persona mode runs with personaCustomer using purpose replay', async () => {
  const d = fakeDeps();
  const specWithTool = structuredClone(edu.spec);
  specWithTool.missions[0]!.flow[0]!.tools = ['create_ticket'];
  const brain = makeBrain(
    {
      versionId: randomUUID(),
      revision: 1,
      tenantId: randomUUID(),
      agentId: randomUUID(),
      spec: specWithTool,
      actions: [],
    },
    facts,
  );
  d.fake.llm.replies.push(
    // personaCustomer turn 1
    { say: 'I will pay on 2026-12-20.', dtmf: null, hangup: false },
    // textTurn turn 1
    {
      language: 'en-IN',
      parts: [{ line: 'closing' }],
      fields: {
        location: null,
        child_age: null,
        interest: null,
        preferred_slot: null,
        visit_time: null,
        callback_time: null,
        team_question: null,
        child_name: null,
        amount_due: null,
        promise_date: '2026-12-20',
      },
      intent: 'answer',
      tool: null,
      outcome: 'promise_made',
      end_call: true,
    },
  );
  const g = golden({
    mode: 'persona',
    script: {
      lead: {},
      mission: 'fee_reminder',
      direction: 'outbound',
      now: '2026-12-14T11:00:00+05:30',
      utterances: [],
      persona: 'Busy parent promising fee payment next week',
      max_turns: 4,
    },
    expectations: [{ type: 'outcome', one_of: ['promise_made'] }],
  });
  const res = await replay(d, { brain, golden: g, repeat: 1 });
  assert.equal(res.passed, true);
  assert.ok(d.fake.llm.calls.every((c) => (c as { cost: { purpose: string } }).cost.purpose === 'replay'));
});

test('validateGoldenPattern refuses invalid and slow ReDoS patterns while accepting template patterns', () => {
  assert.equal(validateGoldenPattern('(a+)+').ok, false);
  assert.equal(validateGoldenPattern('([a-z]+)*').ok, false);
  assert.equal(validateGoldenPattern('(a|aa)+').ok, false);
  assert.equal(validateGoldenPattern('[unclosed').ok, false);
  assert.equal(validateGoldenPattern('').ok, false);

  for (const g of edu.goldens) {
    for (const e of g.expectations) {
      if (e.type === 'never_says' || e.type === 'mentions') {
        assert.equal(validateGoldenPattern(e.pattern).ok, true, `expected safe pattern: ${e.pattern}`);
      }
    }
  }
});

test('fromCall removes names, phones, and addresses from turns and lead', async () => {
  const db = await makeDb();
  const t = await seedTenant(db);
  const leadId = t.leadIds[0]!;
  await db.query(`update leads set name = 'Ramesh Kumar', phone_e164 = '+919876543210', attributes = '{"address":"Flat 402, Lotus Residency, Ram Nagar, Visakhapatnam 530002"}'::jsonb where id = $1`, [leadId]);
  const callId = randomUUID();
  await db.query(
    `insert into calls(id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, outcome, language, fields)
     values($1,$2,$3,$4,$5,$6,$7,'outbound','invite_visit','+919876543210','completed','visit_booked','en-IN','{"name":"Ramesh Kumar","address":"Flat 402, Lotus Residency"}'::jsonb)`,
    [callId, t.tenantId, leadId, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms) values
     ($1,$2,1,'agent','Hello Ramesh Kumar, how can I help?','en-IN',0),
     ($1,$2,2,'customer','I am Ramesh Kumar, call me on +91 98765 43210 or 9848012345. I live at Flat 402, Lotus Residency, Ram Nagar 530002.','en-IN',2000)`,
    [t.tenantId, callId],
  );

  const saved = await fromCall(db, callId);
  const joined = JSON.stringify(saved);
  assert.equal(joined.includes('Ramesh'), false, 'name must be removed');
  assert.equal(joined.includes('98765'), false, 'phone must be removed');
  assert.equal(joined.includes('9848012345'), false, 'inline phone must be removed');
  assert.equal(joined.includes('Flat 402'), false, 'address must be removed');
  assert.equal(joined.includes('530002'), false, 'PIN code must be removed');
  assert.equal(saved.script.mission, 'invite_visit');
  assert.equal(saved.script.utterances.length, 1);
});
