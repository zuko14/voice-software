import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { Analytics } from '../../src/contracts/api.ts';
import type { Db } from '../../src/db/client.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function seedAnalyticsTenant() {
  const s = await seedTenant(db, { leads: 8 });
  const [viewer] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`vw-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(
    `insert into memberships (tenant_id, user_id, role) values ($1, $2, 'viewer')`,
    [s.tenantId, viewer!.id],
  );

  // Set realistic AgentSpec with 2 missions, win/loss outcomes, and 2 objections
  const spec = {
    spec_version: 1,
    persona: { name: 'Ira', role: 'Assistant', style: 'Warm' },
    business: { name: 'Pace Academy', summary: 'Dance academy' },
    languages: ['en-IN'],
    voices: {
      'en-IN': {
        stt: { provider: 'deepgram', model: 'flux-general-en' },
        tts: { provider: 'deepgram', model: 'aura-2', voice: 'aura-2-asteria-en', pace: 1 },
      },
    },
    fields: [{ key: 'visit_time', label: 'Visit time', type: 'datetime', required: true, confirm: true }],
    missions: [
      {
        id: 'invite_visit',
        label: 'Invite to visit',
        direction: 'outbound',
        purpose: 'promotional',
        objective: 'Book a visit',
        opening: 'opening',
        flow: [{ id: 'ask', goal: 'Invite', when: [], collects: [], say: [], tools: [], answer_kind: 'free', max_asks: 2 }],
        outcomes: ['visit_booked', 'info_given'],
        default_inbound: false,
      },
      {
        id: 'fee_reminder',
        label: 'Fee reminder',
        direction: 'outbound',
        purpose: 'service',
        objective: 'Remind fee',
        opening: 'opening',
        flow: [{ id: 'rem', goal: 'Remind', when: [], collects: [], say: [], tools: [], answer_kind: 'free', max_asks: 2 }],
        outcomes: ['promise_made', 'info_given'],
        default_inbound: false,
      },
    ],
    lines: {
      opening: { text: { 'en-IN': 'Hello' }, who: 'engine' },
      fees: { text: { 'en-IN': 'Fee is three thousand' }, who: 'model' },
      callback_ask: { text: { 'en-IN': 'When can we call back?' }, who: 'model' },
    },
    objections: [
      { id: 'fees', triggers: ['fee', 'fees', 'cost', 'expensive'], guidance: 'Share fees', line: 'fees' },
      { id: 'busy', triggers: ['busy', 'call later'], guidance: 'Ask callback', line: 'callback_ask' },
    ],
    outcomes: [
      { key: 'visit_booked', label: 'Visit booked', win: true, needs: [] },
      { key: 'promise_made', label: 'Promised payment', win: true, needs: [] },
      { key: 'info_given', label: 'Info given', win: false, needs: [] },
    ],
    policies: {
      disclose_ai_in_opening: true,
      record_calls: true,
      forbidden_phrases: [],
      max_call_sec: 300,
      silence_ms: 8000,
      leave_machine_message: false,
    },
    transfer: { enabled: false, to: null, when: [] },
  };
  const [ver2] = await db.query<{ id: string }>(
    `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, 2, 'published', $3::jsonb, 'h2') returning id`,
    [s.tenantId, s.agentId, JSON.stringify(spec)],
  );
  await db.query(`update agents set live_version_id = $2 where id = $1`, [s.agentId, ver2!.id]);
  s.agentVersionId = ver2!.id;

  const [campA] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, agent_version_id, phone_number_id, status)
     values ($1, 'Camp A', 'invite_visit', 'promotional', $2, $3, $4, 'running') returning id`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId],
  );
  const [campB] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, agent_version_id, phone_number_id, status)
     values ($1, 'Camp B', 'fee_reminder', 'service', $2, $3, $4, 'running') returning id`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId],
  );

  const [chunkTimings] = await db.query<{ id: string }>(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, question, content, approved_at)
     values ($1, $2, 'verified', 'timings', 'Class timings?', 'Classes are 4 PM to 8 PM.', now()) returning id`,
    [s.tenantId, s.agentId],
  );
  const [chunkAge] = await db.query<{ id: string }>(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, question, content, approved_at)
     values ($1, $2, 'verified', 'age_limit', 'Age?', 'Ages 3 to 15.', now()) returning id`,
    [s.tenantId, s.agentId],
  );

  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-10T10:00:00Z'));

  return {
    ...s,
    viewerId: viewer!.id,
    campAId: campA!.id,
    campBId: campB!.id,
    chunkTimingsId: chunkTimings!.id,
    chunkAgeId: chunkAge!.id,
    deps,
  };
}

test('GET /api/v1/analytics matches hand-counted fixture, local IST days, definitions, objections, top_questions, and hides money', async () => {
  const t = await seedAnalyticsTenant();
  const other = await seedTenant(db, { leads: 1 });

  // Tenant default timezone is Asia/Kolkata (UTC+05:30).
  // Call 1: 2026-11-30T18:30:00Z -> 2026-12-01 00:00:00 IST (day 2026-12-01, hour 0)
  // Human answered, talked (customer turn), fee objection, win = visit_booked, 90s, 3 credits, answered timings question, eval 90
  const [c1] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, intent, interest_score, duration_sec, credits_used,
       metrics, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000001', 'completed', 'human', '2026-11-30T18:30:05Z', 'visit_booked', 'book_visit', 85, 90, 3,
       '{"first_audio_p50":400,"first_audio_p95":700,"content_p50":500,"content_p95":800}'::jsonb,
       '2026-11-30T18:30:00Z'
     ) returning id`,
    [t.tenantId, t.campAId, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, chunk_ids, started_ms) values
     ($1, $2, 1, 'customer', 'How much are the fees and what are the timings?', '{}', 1000),
     ($1, $2, 2, 'agent', 'Classes are 4 PM to 8 PM and fees are three thousand.', $3::uuid[], 2000)`,
    [t.tenantId, c1!.id, [t.chunkTimingsId]],
  );
  await db.query(
    `insert into call_evaluations (tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, judge_model)
     values ($1, $2, $3, 1, '{"goal":4,"accuracy":4,"listening":4,"naturalness":4,"objection":4,"language":4}'::jsonb, 90, true, 'test')`,
    [t.tenantId, c1!.id, t.agentVersionId],
  );

  // Call 2: 2026-12-01T18:29:59Z -> 2026-12-01 23:59:59 IST (day 2026-12-01, hour 23)
  // Human answered, talked, fee objection ("cost"), NOT won (info_given), interest 70 (>=60 -> interested), 60s, 2 credits
  // Unanswered question 'parking' (via evaluation rag_gap) + answered 'timings'
  const [c2] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, intent, interest_score, duration_sec, credits_used,
       metrics, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000002', 'completed', 'human', '2026-12-01T18:29:59Z', 'info_given', 'ask_info', 70, 60, 2,
       '{"first_audio_p50":600,"first_audio_p95":900,"content_p50":700,"content_p95":1000}'::jsonb,
       '2026-12-01T18:29:59Z'
     ) returning id`,
    [t.tenantId, t.campAId, t.leadIds[1], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, chunk_ids, started_ms) values
     ($1, $2, 1, 'customer', 'The cost is high and is there parking?', '{}', 1000),
     ($1, $2, 2, 'agent', 'Let me check on timings.', $3::uuid[], 2000)`,
    [t.tenantId, c2!.id, [t.chunkTimingsId]],
  );
  await db.query(
    `insert into call_evaluations (tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, failures, judge_model)
     values ($1, $2, $3, 1, '{"goal":3,"accuracy":3,"listening":4,"naturalness":3,"objection":3,"language":4}'::jsonb, 70, false,
       '[{"type":"rag_gap","turn_seq":2,"evidence":"is there parking?","topic":"parking"},{"type":"missed_objection","turn_seq":1,"evidence":"too far","topic":"too_far"}]'::jsonb, 'test')`,
    [t.tenantId, c2!.id, t.agentVersionId],
  );

  // Call 3: 2026-12-01T18:30:00Z -> 2026-12-02 00:00:00 IST (day 2026-12-02, hour 0)
  // Camp B (fee_reminder), human answered, talked, 'objection' intent (not in spec -> 'other'), won! (promise_made, win: true), 30s, 1 credit
  const [c3] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, intent, interest_score, duration_sec, credits_used,
       fields, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'fee_reminder', '+919800000003', 'completed', 'human', '2026-12-01T18:30:05Z', 'promise_made', 'objection', 80, 30, 1,
       '{"team_question":"parking"}'::jsonb,
       '2026-12-01T18:30:00Z'
     ) returning id`,
    [t.tenantId, t.campBId, t.leadIds[2], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, chunk_ids, started_ms) values
     ($1, $2, 1, 'customer', 'The branch is too far, I will pay online tomorrow.', '{}', 1000),
     ($1, $2, 2, 'agent', 'Great, noted.', $3::uuid[], 2000)`,
    [t.tenantId, c3!.id, [t.chunkAgeId]],
  );

  // Call 4: 2026-12-02T04:30:00Z -> 2026-12-02 10:00:00 IST (day 2026-12-02, hour 10)
  // Answered by MACHINE (answered_at set, answered_by='machine'), 0 customer turns -> NOT connected, NOT conversation, NOT win
  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000004', 'completed', 'machine', '2026-12-02T04:30:02Z', 'machine', 15, 1,
       '2026-12-02T04:30:00Z'
     )`,
    [t.tenantId, t.campAId, t.leadIds[3], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // Call 5: 2026-12-02T04:45:00Z -> 2026-12-02 10:15:00 IST (day 2026-12-02, hour 10)
  // Human answered, 0 customer turns -> connected = YES, conversation = NO
  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000005', 'completed', 'human', '2026-12-02T04:45:03Z', 'no_response', 5, 1,
       '2026-12-02T04:45:00Z'
     )`,
    [t.tenantId, t.campAId, t.leadIds[4], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // Call 6: 2026-12-02T04:50:00Z -> 2026-12-02 10:20:00 IST (day 2026-12-02, hour 10)
  // Unanswered (no_answer) -> dial only
  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000006', 'no_answer', 'unknown', 'no_response', 0, 0,
       '2026-12-02T04:50:00Z'
     )`,
    [t.tenantId, t.campAId, t.leadIds[5], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // Out-of-range call on 2026-11-30 IST (2026-11-30T18:29:59Z -> 2026-11-30 23:59:59 IST) must be excluded from 2026-12-01..2026-12-02
  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', '+919800000007', 'completed', 'human', '2026-11-30T18:29:59Z', 'visit_booked', 60, 2,
       '2026-11-30T18:29:59Z'
     )`,
    [t.tenantId, t.campAId, t.leadIds[6], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // Other tenant's call in range must NEVER appear
  await db.query(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6,
       'invite_visit', '+919899999999', 'completed', 'human', '2026-12-01T10:00:00Z', 'visit_booked', 120, 4,
       '2026-12-01T10:00:00Z'
     )`,
    [other.tenantId, other.leadIds[0], other.agentId, other.agentVersionId, other.numberId, other.accountId],
  );

  const app = buildServer(t.deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${t.deps.fake.signIn(uid)}`, 'x-tenant-id': t.tenantId });

  const res = await app.inject({
    method: 'GET',
    url: '/api/v1/analytics?from=2026-12-01&to=2026-12-02',
    headers: h(t.viewerId),
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.doesNotMatch(res.body, /paise|rupee|₹|inr|usd|cost|margin|token/i, 'never expose money or tokens');

  const body = Analytics.parse(res.json());
  // Totals:
  // dials = 6 (c1..c6)
  // connected (human) = 4 (c1, c2, c3, c5)
  // conversations (customer turns >= 1) = 3 (c1, c2, c3)
  // wins = 2 (c1 visit_booked, c3 promise_made)
  // duration_sec = 90 + 60 + 30 + 15 + 5 + 0 = 200s -> 3.33 min
  // credits = 3 + 2 + 1 + 1 + 1 + 0 = 8 -> credits_per_win = 8 / 2 = 4
  assert.deepEqual(body.totals, {
    dials: 6,
    connected: 4,
    conversations: 3,
    wins: 2,
    minutes: 3.33,
    credits: 8,
    credits_per_win: 4,
  });

  // Funnel: dials=6, reached=4, talked=3, interested=3 (c1:85, c2:70, c3:80), won=2
  const funnelMap = Object.fromEntries(body.funnel.map((x) => [x.step, x.count]));
  assert.equal(funnelMap.dials, 6);
  assert.equal(funnelMap.reached, 4);
  assert.equal(funnelMap.talked, 3);
  assert.equal(funnelMap.interested, 3);
  assert.equal(funnelMap.won, 2);

  // by_day in IST:
  // 2026-12-01: c1 (win), c2 (connected) -> dials 2, connected 2, wins 1
  // 2026-12-02: c3 (win), c4 (machine), c5 (human), c6 (no_answer) -> dials 4, connected 2, wins 1
  assert.deepEqual(body.by_day, [
    { day: '2026-12-01', dials: 2, connected: 2, wins: 1 },
    { day: '2026-12-02', dials: 4, connected: 2, wins: 1 },
  ]);

  // by_hour in IST:
  // hour 0: c1 (18:30Z -> 00:00 IST) + c3 (18:30Z -> 00:00 IST) -> dials 2, connected 2 -> rate 1
  // hour 10: c4 (machine), c5 (human), c6 (no_answer) -> dials 3, connected 1 -> rate 0.3333
  // hour 23: c2 (18:29:59Z -> 23:59:59 IST) -> dials 1, connected 1 -> rate 1
  assert.deepEqual(body.by_hour, [
    { hour: 0, dials: 2, connect_rate: 1 },
    { hour: 10, dials: 3, connect_rate: 0.3333 },
    { hour: 23, dials: 1, connect_rate: 1 },
  ]);

  // by_mission compares jobs of the agent
  assert.deepEqual(body.by_mission, [
    {
      agent_id: t.agentId,
      mission: 'invite_visit',
      label: 'Invite to visit',
      conversations: 2,
      wins: 1,
      credits_per_win: 7, // (3 + 2 + 1 + 1 + 0) = 7 credits across invite_visit / 1 win
    },
    {
      agent_id: t.agentId,
      mission: 'fee_reminder',
      label: 'Fee reminder',
      conversations: 1,
      wins: 1,
      credits_per_win: 1,
    },
  ]);

  // objections: 'fees' (c1 won, c2 lost -> count 2, won_after 1), 'other' (c2 missed_objection lost, c3 objection intent won -> count 2, won_after 1)
  const objMap = Object.fromEntries(body.objections.map((o) => [o.id, o]));
  assert.deepEqual(objMap.fees, { id: 'fees', count: 2, won_after: 1 });
  assert.deepEqual(objMap.other, { id: 'other', count: 2, won_after: 1 });

  // top_questions: timings (c1, c2 answered=true, count=2), parking (c2 rag_gap, c3 team_question -> answered=false, count=2), age_limit (c3 answered=true, count=1)
  const qTimings = body.top_questions.find((q) => q.topic === 'timings' && q.answered === true);
  const qParking = body.top_questions.find((q) => q.topic === 'parking' && q.answered === false);
  assert.equal(qTimings?.count, 2);
  assert.equal(qParking?.count, 2);

  // latency & quality_avg (c1: 400/700, 500/800; c2: 600/900, 700/1000)
  assert.equal(body.latency.first_audio_p50, 500);
  assert.equal(body.latency.first_audio_p95, 890);
  assert.equal(body.latency.content_p50, 600);
  assert.equal(body.latency.content_p95, 990);
  assert.equal(body.quality_avg, 80);

  // Filter by campaign_id=campA and day=2026-12-02 (0 wins -> credits_per_win: null)
  const zeroWinRes = await app.inject({
    method: 'GET',
    url: `/api/v1/analytics?from=2026-12-02&to=2026-12-02&campaign_id=${t.campAId}`,
    headers: h(t.viewerId),
  });
  assert.equal(zeroWinRes.statusCode, 200);
  const zeroWin = Analytics.parse(zeroWinRes.json());
  assert.equal(zeroWin.totals.dials, 3);
  assert.equal(zeroWin.totals.wins, 0);
  assert.equal(zeroWin.totals.credits, 2);
  assert.equal(zeroWin.totals.credits_per_win, null);

  // Filter by agent_id narrows to just that agent
  const [agent2] = await db.query<{ id: string }>(`insert into agents (tenant_id, name) values ($1, 'Mira') returning id`, [t.tenantId]);
  const [verA2] = await db.query<{ id: string }>(
    `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash)
     select tenant_id, $2, 1, 'published', spec, 'ha2' from agent_versions where id = $1 returning id`,
    [t.agentVersionId, agent2!.id],
  );
  await db.query(
    `insert into calls (
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, duration_sec, credits_used, created_at
     ) values (
       $1, 'inbound', $2, $3, $4, $5, $6,
       'invite_visit', '+919800000099', 'completed', 'human', '2026-12-01T10:00:00Z', 'visit_booked', 60, 2, '2026-12-01T10:00:00Z'
     )`,
    [t.tenantId, t.leadIds[7], agent2!.id, verA2!.id, t.numberId, t.accountId],
  );
  const byAgent = Analytics.parse(
    (await app.inject({ method: 'GET', url: `/api/v1/analytics?from=2026-12-01&to=2026-12-02&agent_id=${agent2!.id}`, headers: h(t.viewerId) })).json(),
  );
  assert.equal(byAgent.totals.dials, 1);
  assert.equal(byAgent.totals.wins, 1);
  assert.equal(byAgent.totals.credits, 2);

  // Validation: from > to -> 422
  const badRange = await app.inject({
    method: 'GET',
    url: '/api/v1/analytics?from=2026-12-05&to=2026-12-01',
    headers: h(t.viewerId),
  });
  assert.equal(badRange.statusCode, 422);

  // Unauthenticated -> 401
  const unauth = await app.inject({
    method: 'GET',
    url: '/api/v1/analytics?from=2026-12-01&to=2026-12-02',
  });
  assert.equal(unauth.statusCode, 401);
});

test('100,000 calls over 90 days runs in under 500 ms', async () => {
  const t = await seedAnalyticsTenant();

  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, answered_by, answered_at, outcome, intent, interest_score, duration_sec, credits_used,
       metrics, created_at
     )
     select $1, 'outbound',
            case when g % 2 = 0 then $2::uuid else $3::uuid end,
            $4, $5, $6, $7, $8,
            case when g % 2 = 0 then 'invite_visit' else 'fee_reminder' end,
            '+9197' || lpad((10000000 + g)::text, 8, '0'),
            case when g % 5 = 0 then 'no_answer' else 'completed' end,
            case when g % 5 = 0 then 'unknown' when g % 7 = 0 then 'machine' else 'human' end,
            case when g % 5 = 0 then null::timestamptz else '2026-09-15T00:00:00Z'::timestamptz + (g * interval '77 seconds') end,
            case when g % 10 = 0 then 'visit_booked' when g % 5 = 0 then 'no_response' else 'info_given' end,
            case when g % 10 = 0 then 'book_visit' else 'ask_info' end,
            case when g % 3 = 0 then 75 else 30 end,
            case when g % 5 = 0 then 0 else 45 end,
            case when g % 5 = 0 then 0 else 2 end,
            case when g % 5 = 0 then '{}'::jsonb else '{"first_audio_p50":420,"first_audio_p95":710,"content_p50":530,"content_p95":890}'::jsonb end,
            '2026-09-15T00:00:00Z'::timestamptz + (g * interval '77 seconds')
     from generate_series(1, 100000) as g`,
    [t.tenantId, t.campAId, t.campBId, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  // Add 20,000 customer turns + agent turns across connected calls
  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, chunk_ids, started_ms)
     select $1, id, 1, 'customer',
            case when right(id::text, 1) in ('0','1') then 'What are the fees?' else 'Okay thanks' end,
            '{}', 1000
     from calls
     where tenant_id = $1 and answered_by = 'human'
     limit 20000`,
    [t.tenantId],
  );

  await db.query(`analyze public.calls`);
  await db.query(`analyze public.call_turns`);

  const app = buildServer(t.deps, { checkReplies: true });
  const headers = { authorization: `Bearer ${t.deps.fake.signIn(t.viewerId)}`, 'x-tenant-id': t.tenantId };

  // Warm up connection / JIT
  const warm = await app.inject({ method: 'GET', url: '/api/v1/analytics?from=2026-09-15&to=2026-12-13', headers });
  assert.equal(warm.statusCode, 200, warm.body);

  const t0 = performance.now();
  const res = await app.inject({
    method: 'GET',
    url: '/api/v1/analytics?from=2026-09-15&to=2026-12-13',
    headers,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.statusCode, 200, res.body);
  const parsed = Analytics.parse(res.json());
  assert.equal(parsed.totals.dials, 100000);
  assert.ok(parsed.by_day.length >= 89);
  assert.ok(elapsedMs < 500, `Expected 100,000 calls over 90 days in under 500 ms, got ${elapsedMs.toFixed(1)} ms`);
});
