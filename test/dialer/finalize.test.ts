import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { CallCompletedData, WebhookEnvelope } from '../../src/contracts/events.ts';
import type { Db } from '../../src/db/client.ts';
import { billCall } from '../../src/dialer/billing.ts';
import { CallSummary, finalizeCall, unsure } from '../../src/dialer/finalize.ts';
import { handleCallEnded } from '../../src/dialer/retry.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function setupAgent(s: Awaited<ReturnType<typeof seedTenant>>) {
  const tpl = getTemplate('education')!;
  const spec: AgentSpec = structuredClone(tpl.spec);
  spec.fields = [
    { key: 'child_name', label: 'Child name', type: 'text', required: true, confirm: false },
    { key: 'visit_date', label: 'Visit date', type: 'date', required: true, confirm: true },
    { key: 'alt_phone', label: 'Alternate phone', type: 'phone', required: false, confirm: true },
    { key: 'notes', label: 'Optional notes', type: 'text', required: false, confirm: false },
  ];
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4, 'h-fin')`,
    [verId, s.tenantId, s.agentId, JSON.stringify(spec)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  return { spec, verId };
}

test('CallSummary schema and unsure() check required/confirm fields without overwriting live values', () => {
  const parsed = CallSummary.parse({
    intent: 'visit_booking',
    interest_score: 85,
    sentiment: 'positive',
    summary: 'Parent wants a dance class trial. Prefers Saturday.',
    next_action: 'Confirm visit slot',
    reread: { visit_date: '2026-12-20', alt_phone: null },
  });
  assert.equal(parsed.interest_score, 85);

  const tpl = getTemplate('education')!;
  const spec: AgentSpec = structuredClone(tpl.spec);
  spec.fields = [
    { key: 'child_name', label: 'Child name', type: 'text', required: true, confirm: false },
    { key: 'visit_date', label: 'Visit date', type: 'date', required: true, confirm: true },
    { key: 'alt_phone', label: 'Alt phone', type: 'phone', required: false, confirm: true },
    { key: 'notes', label: 'Optional notes', type: 'text', required: false, confirm: false },
  ];

  // "the 20th" heard live as "2026-12-12", reread gives "2026-12-20" -> marks visit_date
  assert.deepEqual(
    unsure(
      spec,
      { child_name: 'Anu', visit_date: '2026-12-12', alt_phone: '+919876543210', notes: 'ignored' },
      { child_name: 'Anu', visit_date: '2026-12-20', alt_phone: '9876543210', notes: 'different' },
      'My child Anu can visit on the 20th, call 98765 43210',
    ),
    ['visit_date'],
  );

  // Spoken digits + matching values -> empty
  assert.deepEqual(
    unsure(
      spec,
      { child_name: 'Anu', visit_date: '2026-12-20', alt_phone: '+919876543210' },
      { child_name: 'Anu', visit_date: '2026-12-20', alt_phone: '+919876543210' },
      'Anu on the 20th, nine eight seven six five four three two one zero',
    ),
    [],
  );

  // Noted live but missing from customerWords or reread null -> unsure
  assert.deepEqual(
    unsure(
      spec,
      { child_name: 'Anu', alt_phone: '+919876543210' },
      { child_name: 'Anu', alt_phone: '+919876543210' },
      'Yes please send details',
    ),
    ['child_name', 'alt_phone'],
  );

  // Equivalent datetime formats agree without false positives; differing hours flag unsure
  spec.fields.push({ key: 'visit_at', label: 'Visit time', type: 'datetime', required: false, confirm: true });
  assert.deepEqual(
    unsure(
      spec,
      { visit_at: '2026-12-20T17:00' },
      { visit_at: '2026-12-20 17:00:00' },
      'Visit on 20th at 5 pm',
    ),
    [],
  );
  assert.deepEqual(
    unsure(
      spec,
      { visit_at: '2026-12-20T17:00' },
      { visit_at: '2026-12-20T18:00' },
      'Visit on 20th at 6 pm',
    ),
    ['visit_at'],
  );
});

test('finalizeCall calls LLM with purpose call_finalize, hides live values, creates check_result & hot_lead tasks, and updates lead stage', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const { verId } = await setupAgent(s);
  const callId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, fields, duration_sec, answered_at, ended_at
     ) values (
       $1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919876543210', 'completed', 'callback',
       '{"visit_date":"2026-12-12","child_name":"Anu"}'::jsonb, 48, '2026-12-10T07:00:00Z', '2026-12-10T07:00:48Z'
     )`,
    [callId, s.tenantId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, started_ms) values
     ($1, $2, 1, 'agent', 'Would you like to book a trial class?', 0),
     ($1, $2, 2, 'customer', 'Yes my daughter Anu is very excited, we want to come on the 20th.', 3000)`,
    [s.tenantId, callId],
  );

  const deps = fakeDeps({ db, now: () => new Date('2026-12-10T07:02:00Z') });
  deps.fake.llm.replies.push({
    intent: 'interested_trial',
    interest_score: 90,
    sentiment: 'positive',
    summary: 'Parent is enthusiastic about trial class for Anu. Wants to visit on the 20th. Asked about Saturday timing.',
    next_action: 'Confirm date and send slot',
    reread: { child_name: 'Anu', visit_date: '2026-12-20', alt_phone: null },
  });

  await handlers['calls.finalize']!(
    { call_id: callId },
    { deps, tenantId: s.tenantId, attempt: 1, signal: new AbortController().signal },
  );

  // LLM received call_finalize purpose and NEVER saw live value "2026-12-12"
  assert.equal(deps.fake.llm.calls.length, 1);
  const llmReq = deps.fake.llm.calls[0] as { cost: { purpose: string }; messages: Array<{ content: string }> };
  assert.equal(llmReq.cost.purpose, 'call_finalize');
  const promptText = llmReq.messages.map((m) => m.content).join('\n');
  assert.ok(!promptText.includes('2026-12-12'), 'second reading must never see live field values');

  // Live fields untouched; summary capped to 2 sentences; visit_date in unsure_fields
  const [cRow] = await db.query<{
    fields: Record<string, string>;
    unsure_fields: string[];
    summary: string;
    interest_score: number;
  }>(`select fields, unsure_fields, summary, interest_score from calls where id = $1`, [callId]);
  assert.equal(cRow!.fields.visit_date, '2026-12-12');
  assert.deepEqual(cRow!.unsure_fields, ['visit_date']);
  assert.equal(cRow!.interest_score, 90);
  const sentenceCount = cRow!.summary.split(/[.!?]+/).filter((x) => x.trim().length > 0).length;
  assert.ok(sentenceCount <= 2, `summary must have at most 2 sentences, got: ${cRow!.summary}`);

  // Follow-ups: hot_lead (score >= 80, not booked) + check_result (date disagreed)
  const taskRows = await db.query<{ kind: string; urgent: boolean }>(
    `select kind, urgent from tasks where call_id = $1 order by kind`,
    [callId],
  );
  assert.deepEqual(
    taskRows.map((t) => [t.kind, t.urgent]),
    [
      ['check_result', false], // 2026-12-12 != 2026-12-10 -> not today
      ['hot_lead', true],
    ],
  );

  const [lead] = await db.query<{ stage: string }>(`select stage from leads where id = $1`, [s.leadIds[0]]);
  assert.equal(lead!.stage, 'interested');
});

test('finalizeCall skips LLM under 5s or without customer words; LLM failure retries without blocking billCall; creates question/complaint/ticket', async () => {
  const s = await seedTenant(db, { leads: 2 });
  const { verId } = await setupAgent(s);

  // 1. Short call (< 5 s) with no customer words -> fixed summary, 0 LLM calls
  const shortId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, duration_sec, answered_at, ended_at
     ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919876543211', 'completed', 3, '2026-12-14T07:00:00Z', '2026-12-14T07:00:03Z')`,
    [shortId, s.tenantId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId],
  );
  const depsNoLlm = fakeDeps({ db, now: () => new Date('2026-12-14T07:01:00Z') });
  await finalizeCall(depsNoLlm, shortId);
  assert.equal(depsNoLlm.fake.llm.calls.length, 0);
  const [shortRow] = await db.query<{ summary: string | null }>(`select summary from calls where id = $1`, [shortId]);
  assert.ok(shortRow!.summary && shortRow!.summary.length > 0);

  // 2. Call with team_callback + complaint + custom_action_failed; LLM fails first -> billCall still charges; retry succeeds and creates tasks
  const failId = randomUUID();
  const failUuid = `cu-fail-${failId.slice(0, 8)}`;
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, provider_call_uuid, status, outcome, duration_sec, answered_at, ended_at, metrics
     ) values (
       $1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919876543212', $8, 'completed', 'complaint',
       40, '2026-12-14T07:00:00Z', '2026-12-14T07:00:40Z', '{"custom_action_failed":true}'::jsonb
     )`,
    [failId, s.tenantId, s.leadIds[1], s.agentId, verId, s.numberId, s.accountId, failUuid],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, parts, started_ms) values
     ($1, $2, 1, 'customer', 'Your service broke and I want to know the hostel refund rule!', null, 1000),
     ($1, $2, 2, 'agent', 'Our team will get back to you.', '[{"line":"team_callback"}]'::jsonb, 4000)`,
    [s.tenantId, failId],
  );

  // LLM reply queue is empty -> json() throws (simulating LLM outage)
  const depsOutage = fakeDeps({
    db,
    now: () => new Date('2026-12-14T07:02:00Z'),
    telephony: {
      placeCall: async () => ({ requestUuid: 'r' }),
      hangUp: async () => {},
      transfer: async () => {},
      record: async () => ({ call_uuid: failUuid, bill_duration: 40, total_amount: '0.5000' }),
    },
  });
  await assert.rejects(finalizeCall(depsOutage, failId), /no scripted LLM reply/i);

  // Call is still charged independently via billCall
  const billed = await billCall(depsOutage, failId, 1);
  assert.equal(billed.credits, 2); // 40s -> 2 pulses

  // Retry finalizeCall once LLM recovers
  depsOutage.fake.llm.replies.push({
    intent: 'complaint',
    interest_score: 20,
    sentiment: 'negative',
    summary: 'Customer raised a complaint and asked about hostel refund rules.',
    next_action: 'Supervisor follow-up',
    reread: {},
  });
  await finalizeCall(depsOutage, failId);

  const kinds = (
    await db.query<{ kind: string }>(`select kind from tasks where call_id = $1 order by kind`, [failId])
  ).map((t) => t.kind);
  assert.deepEqual(kinds, ['complaint', 'question', 'ticket']);

  // handleCallEnded enqueues calls.finalize idempotently
  await handleCallEnded(depsOutage, failId);
  await handleCallEnded(depsOutage, failId);
  const queued = await db.query<{ kind: string }>(
    `select kind from job_queue where kind = 'calls.finalize' and dedupe_key = $1`,
    [failId],
  );
  assert.equal(queued.length, 1);
});

test('finalizeCall detects team_callback from agent turn text (null parts), request_human -> hot_lead, today reread check_result, and CallCompletedData webhook', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const { spec, verId } = await setupAgent(s);

  await db.query(`update tenant_limits set features = array_append(features, 'webhooks') where tenant_id = $1`, [s.tenantId]);
  const [sec] = await db.query<{ id: string }>(`insert into secrets(tenant_id, kind, ciphertext) values($1, 'webhook_signing', 'enc') returning id`, [s.tenantId]);
  await db.query(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled) values($1, 'https://crm.example.test/calls', array['call.completed', 'lead.updated'], $2, true)`,
    [s.tenantId, sec!.id],
  );

  // Live misheard today's date (2026-12-14) as 2026-12-20; agent spoke team_callback line text with parts = NULL (as voice/server.ts writes)
  const callId = randomUUID();
  await db.query(
    `insert into calls (
       id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, fields, duration_sec, answered_at, ended_at
     ) values (
       $1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', '+919876543219', 'completed', 'callback',
       '{"visit_date":"2026-12-20","child_name":"Anu"}'::jsonb, 35, '2026-12-14T06:00:00Z', '2026-12-14T06:00:35Z'
     )`,
    [callId, s.tenantId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId],
  );
  const teamCallbackLine = spec.lines.team_callback!.text['en-IN']!;
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, parts, started_ms) values
     ($1, $2, 1, 'customer', 'My child Anu wants to visit today, and can I speak to a person about transport?', null, 500),
     ($1, $2, 2, 'agent', $3, null, 2000)`,
    [s.tenantId, callId, teamCallbackLine],
  );

  const deps = fakeDeps({ db, now: () => new Date('2026-12-14T07:00:00Z') });
  deps.fake.llm.replies.push({
    intent: 'request_human',
    interest_score: 65,
    sentiment: 'neutral',
    summary: 'Caller asked about transport and to speak with a person today.',
    next_action: 'Connect with telecaller',
    reread: { child_name: 'Anu', visit_date: '2026-12-14', alt_phone: null },
  });

  await finalizeCall(deps, callId);
  // Second run is a no-op (only 1 webhook delivery)
  await finalizeCall(deps, callId);

  const tasks = await db.query<{ kind: string; urgent: boolean }>(
    `select kind, urgent from tasks where call_id = $1 order by kind`,
    [callId],
  );
  assert.deepEqual(
    tasks.map((t) => [t.kind, t.urgent]),
    [
      ['check_result', true], // reread is today (2026-12-14), even though live was 2026-12-20!
      ['hot_lead', true],     // intent=request_human and not transferred
      ['question', false],    // team_callback detected from turn text with parts=null
    ],
  );

  const deliveries = await db.query<{ payload: unknown }>(`select payload from webhook_deliveries where tenant_id = $1 order by event`, [s.tenantId]);
  assert.equal(deliveries.length, 2); // call.completed + lead.updated (new -> interested), once each despite two runs
  const leadEnv = WebhookEnvelope.parse(deliveries[1]!.payload);
  assert.equal(leadEnv.type, 'lead.updated');
  assert.deepEqual(leadEnv.data, { lead_id: s.leadIds[0], stage: 'interested', previous_stage: 'new', call_id: callId });
  const env = WebhookEnvelope.parse(deliveries[0]!.payload);
  assert.equal(env.type, 'call.completed');
  const data = CallCompletedData.parse(env.data);
  assert.equal(data.call_id, callId);
  assert.equal(data.intent, 'request_human');
});

test('an error after the summary is saved undoes it, so the next try still makes the tasks and tells the CRM', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const { verId } = await setupAgent(s);
  const id = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, duration_sec, answered_at, ended_at)
     values ($1, $2, 'inbound', $3, $4, $5, $6, $7, 'invite_visit', '+919811110000', 'completed', 'request_human', 2, now(), now())`,
    [id, s.tenantId, s.leadIds[0], s.agentId, verId, s.numberId, s.accountId]);
  let broken = true;
  const wrap = (d: Db): Db => ({
    query: (async (q: string, p?: unknown[]) => { if (broken && /into public\.tasks/.test(q)) throw new Error('connection lost'); return d.query(q, p); }) as Db['query'],
    tx: (fn) => d.tx((x) => fn(wrap(x))),
  });
  const deps = fakeDeps({ db: wrap(db) });
  await assert.rejects(finalizeCall(deps, id), /connection lost/);
  broken = false;
  await finalizeCall(deps, id);
  const tasks = await db.query<{ kind: string }>(`select kind from tasks where call_id = $1`, [id]);
  assert.deepEqual(tasks.map((t) => t.kind), ['hot_lead']);
});
