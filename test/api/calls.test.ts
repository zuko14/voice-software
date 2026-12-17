import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { CallDetail, CallPage } from '../../src/contracts/api.ts';
import type { Db } from '../../src/db/client.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function seedCallsTenant() {
  const s = await seedTenant(db, { leads: 2 });
  const [telecaller] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`tc-${randomUUID().slice(0, 8)}@example.test`],
  );
  const [viewer] = await db.query<{ id: string }>(
    `insert into auth.users (email) values ($1) returning id`,
    [`vw-${randomUUID().slice(0, 8)}@example.test`],
  );
  await db.query(
    `insert into memberships (tenant_id, user_id, role) values ($1, $2, 'telecaller'), ($1, $3, 'viewer')`,
    [s.tenantId, telecaller!.id, viewer!.id],
  );
  await db.query(
    `update leads set name = 'Ananya Rao', assigned_to = $2, attributes = '{"city":"Vizag"}'::jsonb where id = $1`,
    [s.leadIds[0], telecaller!.id],
  );
  await db.query(`update leads set name = '=cmd|calc!A0' where id = $1`, [s.leadIds[1]]);

  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-14T10:00:00Z'));

  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, 'Winter Camp', 'invite_visit', 'promotional', $2, $3, 'running') returning id`,
    [s.tenantId, s.agentId, s.numberId],
  );

  const [chunk] = await db.query<{ id: string }>(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, question, content, approved_at)
     values ($1, $2, 'verified', 'timings', 'Timings?', '4 PM to 8 PM', now()) returning id`,
    [s.tenantId, s.agentId],
  );

  return {
    ...s,
    telecallerId: telecaller!.id,
    viewerId: viewer!.id,
    campaignId: camp!.id,
    chunkId: chunk!.id,
    deps,
  };
}

test('GET /calls searches name/phone/summary, masks viewer, scopes telecaller, and hides money/tokens/provider error', async () => {
  const t = await seedCallsTenant();
  const [lead0] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [t.leadIds[0]]);
  const [lead1] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [t.leadIds[1]]);

  const [call0] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, language, fields, unsure_fields, intent, interest_score, summary,
       recording_path, error, metrics, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', $8, 'completed', 'visit_booked', 'te-IN',
       '{"visit_time":"2026-12-12 17:00","child_name":"Anu"}'::jsonb, '{"visit_time"}',
       'book_visit', 90, 'నమస్తే Parent asked about Saturday batch.',
       'recordings/t1/c0.wav', 'Plivo HTTP 502 upstream gateway error usd=0.04',
       '{"turns":4,"first_audio_p50":410,"first_audio_p95":720,"content_p50":320,"content_p95":510,"barge_ins":1,"false_barge_ins":0,"guardrail_hits":0,"agent_talk_ms":12000,"customer_talk_ms":8000,"llm_in":1500,"llm_out":240,"tts_chars":420,"peaks":[0.2,0.8]}'::jsonb,
       45, 2, '2026-12-14T09:00:00Z'
     ) returning id`,
    [t.tenantId, t.campaignId, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId, lead0!.phone_e164],
  );

  const [call1] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, language, summary, duration_sec, credits_used, created_at
     ) values (
       $1, 'inbound', null, $2, $3, $4, $5, $6,
       'answer_phone', $7, 'completed', 'info_given', 'en-IN',
       '=SUM(1,2) +formula summary', 20, 1, '2026-12-14T09:30:00Z'
     ) returning id`,
    [t.tenantId, t.leadIds[1], t.agentId, t.agentVersionId, t.numberId, t.accountId, lead1!.phone_e164],
  );

  await db.query(
    `insert into call_turns (tenant_id, call_id, seq, role, text, language, node_id, chunk_ids, interrupted, guardrail_hits, started_ms)
     values ($1, $2, 1, 'agent', 'Classes run from 4 PM to 8 PM.', 'en-IN', 'intro', $3::uuid[], false, '{}', 1200)`,
    [t.tenantId, call0!.id, [t.chunkId]],
  );
  await db.query(
    `insert into call_evaluations (tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, judge_model)
     values ($1, $2, $3, 1, '{"goal":4,"accuracy":4,"listening":4,"naturalness":4,"objection":4,"language":4}'::jsonb, 92, true, 'openai/gpt-4o')`,
    [t.tenantId, call0!.id, t.agentVersionId],
  );

  let signedSeconds: number | null = null;
  const origSign = t.deps.storage.signDownload;
  t.deps.storage.signDownload = async (b, p, sec) => {
    signedSeconds = sec;
    return origSign(b, p, sec);
  };

  const app = buildServer(t.deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${t.deps.fake.signIn(uid)}`, 'x-tenant-id': t.tenantId });

  // Search by lead name, partial phone, and summary words
  for (const q of ['Ananya', lead0!.phone_e164.slice(-4), 'Saturday batch']) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/calls?q=${encodeURIComponent(q)}`, headers: h(t.supervisorId) });
    assert.equal(res.statusCode, 200, res.body);
    const page = CallPage.parse(res.json());
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.id, call0!.id);
    assert.equal(page.items[0]!.quality, 92);
  }

  // Pagination cursor works cleanly
  const p1 = CallPage.parse((await app.inject({ method: 'GET', url: '/api/v1/calls?limit=1', headers: h(t.supervisorId) })).json());
  assert.equal(p1.items.length, 1);
  assert.equal(p1.items[0]!.id, call1!.id);
  assert.ok(p1.next_cursor);
  const p2 = CallPage.parse(
    (await app.inject({ method: 'GET', url: `/api/v1/calls?limit=1&cursor=${encodeURIComponent(p1.next_cursor!)}`, headers: h(t.supervisorId) })).json(),
  );
  assert.equal(p2.items.length, 1);
  assert.equal(p2.items[0]!.id, call0!.id);
  assert.equal(p2.next_cursor, null);

  // Viewer gets masked phone, no recording_url, and NO recording audit log entry
  const vwList = CallPage.parse((await app.inject({ method: 'GET', url: '/api/v1/calls', headers: h(t.viewerId) })).json());
  assert.equal(vwList.items.length, 2);
  assert.ok(vwList.items.every((c) => c.customer_phone.includes('*')));

  const vwDetail = await app.inject({ method: 'GET', url: `/api/v1/calls/${call0!.id}`, headers: h(t.viewerId) });
  assert.equal(vwDetail.statusCode, 200);
  const vwParsed = CallDetail.parse(vwDetail.json());
  assert.ok(vwParsed.call.customer_phone.includes('*'));
  assert.equal(vwParsed.recording_url, null);
  assert.equal(signedSeconds, null);

  // Telecaller sees ONLY calls of their own leads, and NEVER gets recording_url (06 §2)
  const tcList = CallPage.parse((await app.inject({ method: 'GET', url: '/api/v1/calls', headers: h(t.telecallerId) })).json());
  assert.equal(tcList.items.length, 1);
  assert.equal(tcList.items[0]!.id, call0!.id);
  const tcOwnDetail = await app.inject({ method: 'GET', url: `/api/v1/calls/${call0!.id}`, headers: h(t.telecallerId) });
  assert.equal(tcOwnDetail.statusCode, 200);
  const tcParsed = CallDetail.parse(tcOwnDetail.json());
  assert.equal(tcParsed.recording_url, null);
  assert.equal(signedSeconds, null);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/calls/${call1!.id}`, headers: h(t.telecallerId) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/calls/export', headers: h(t.telecallerId) })).statusCode, 403);
  assert.equal(
    (await app.inject({ method: 'PATCH', url: `/api/v1/calls/${call0!.id}/fields`, headers: h(t.telecallerId), payload: { fields: { visit_time: '2026-12-20 17:00' } } })).statusCode,
    403,
  );

  // Raw internal/provider errors never leak verbatim (e.g. model names, internal codes)
  await db.query(
    `update calls set error = 'Rate limit exceeded for google/gemini-2.5-flash' where id = $1`,
    [call1!.id],
  );
  const leakedCheck = CallDetail.parse(
    (await app.inject({ method: 'GET', url: `/api/v1/calls/${call1!.id}`, headers: h(t.supervisorId) })).json(),
  );
  assert.ok(leakedCheck.error);
  assert.doesNotMatch(leakedCheck.error, /gemini|google|rate limit/i);

  // Supervisor gets 10-min recording link (600 s), audit log entry, credits_used, plain error, and zero money/tokens
  const supDetail = await app.inject({ method: 'GET', url: `/api/v1/calls/${call0!.id}`, headers: h(t.supervisorId) });
  assert.equal(supDetail.statusCode, 200);
  const rawJson = supDetail.body;
  assert.doesNotMatch(rawJson, /Plivo|502|usd|llm_in|llm_out|tts_chars|cost_paise|openai/i);
  const parsedDetail = CallDetail.parse(supDetail.json());
  assert.equal(signedSeconds, 600);
  assert.equal(parsedDetail.recording_url, 'memory://recordings/recordings/t1/c0.wav');
  assert.equal(parsedDetail.credits_used, 2);
  assert.ok(parsedDetail.error && !/Plivo|502|usd/i.test(parsedDetail.error));
  assert.equal(parsedDetail.turns[0]!.facts[0]!.topic, 'timings');

  const recAudit = await db.query<{ action: string }>(
    `select action from audit_log where tenant_id = $1 and target = $2 and action = 'call.recording.access'`,
    [t.tenantId, `calls:${call0!.id}`],
  );
  assert.equal(recAudit.length, 1);
});

test('GET /calls/export streams UTF-8 BOM CSV with Telugu preserved and formula cells prefixed, and PATCH /calls/:id/fields audits old values & updates lead', async () => {
  const t = await seedCallsTenant();
  const [lead1] = await db.query<{ phone_e164: string }>(`select phone_e164 from leads where id = $1`, [t.leadIds[1]]);

  const [call] = await db.query<{ id: string }>(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, language, fields, unsure_fields, summary, duration_sec, credits_used, created_at
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6, $7,
       'invite_visit', $8, 'completed', 'visit_booked', 'te-IN',
       '{"visit_time":"2026-12-12 17:00"}'::jsonb, '{"visit_time","child_name"}',
       '-dangerous summary తెలుగు', 30, 1, '2026-12-14T09:00:00Z'
     ) returning id`,
    [t.tenantId, t.campaignId, t.leadIds[1], t.agentId, t.agentVersionId, t.numberId, t.accountId, lead1!.phone_e164],
  );

  const app = buildServer(t.deps, { checkReplies: true });
  const h = (uid: string) => ({ authorization: `Bearer ${t.deps.fake.signIn(uid)}`, 'x-tenant-id': t.tenantId });

  const csvRes = await app.inject({ method: 'GET', url: '/api/v1/calls/export', headers: h(t.supervisorId) });
  assert.equal(csvRes.statusCode, 200);
  assert.match(String(csvRes.headers['content-type']), /text\/csv/);
  const buf = csvRes.rawPayload;
  // UTF-8 BOM: EF BB BF
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = buf.subarray(3).toString('utf8');
  assert.ok(text.includes('తెలుగు'), 'Telugu script preserved');
  assert.ok(text.includes("'=cmd|calc!A0"), 'leading = prefixed with quote');
  assert.ok(text.includes("'+91"), 'leading + phone prefixed with quote');
  assert.ok(text.includes("'-dangerous summary"), 'leading - prefixed with quote');
  assert.doesNotMatch(text, /paise|usd|llm_in|tokens/i);

  // PATCH /calls/:id/fields corrects field, keeps old value in audit_log, clears doubt, updates lead
  const fixRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/calls/${call!.id}/fields`,
    headers: h(t.supervisorId),
    payload: { fields: { visit_time: '2026-12-20 17:00', name: 'Kavitha' } },
  });
  assert.equal(fixRes.statusCode, 200, fixRes.body);

  const [updatedCall] = await db.query<{ fields: Record<string, string>; unsure_fields: string[] }>(
    `select fields, unsure_fields from calls where id = $1`,
    [call!.id],
  );
  assert.equal(updatedCall?.fields.visit_time, '2026-12-20 17:00');
  assert.deepEqual(updatedCall?.unsure_fields, ['child_name']);

  const [updatedLead] = await db.query<{ name: string; attributes: Record<string, string> }>(
    `select name, attributes from leads where id = $1`,
    [t.leadIds[1]],
  );
  assert.equal(updatedLead?.name, 'Kavitha');
  assert.equal(updatedLead?.attributes.visit_time, '2026-12-20 17:00');

  const [auditRow] = await db.query<{ detail: { old: Record<string, unknown>; new: Record<string, unknown> } }>(
    `select detail from audit_log where tenant_id = $1 and target = $2 and action = 'call.fields.fix' order by id desc limit 1`,
    [t.tenantId, `calls:${call!.id}`],
  );
  assert.equal(auditRow?.detail.old.visit_time, '2026-12-12 17:00');
  assert.equal(auditRow?.detail.new.visit_time, '2026-12-20 17:00');
});

test('100,000 calls: filtered page runs in under 100 ms using index scan', async () => {
  const t = await seedCallsTenant();

  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, language, duration_sec, credits_used, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5, $6, $7,
            'invite_visit', '+9198' || lpad((10000000 + g)::text, 8, '0'),
            case when g % 5 = 0 then 'no_answer' else 'completed' end,
            case when g % 7 = 0 then 'visit_booked' else 'info_given' end,
            'en-IN', 25, 1,
            '2026-12-01T00:00:00Z'::timestamptz + (g * interval '1 second')
     from generate_series(1, 100000) as g`,
    [t.tenantId, t.campaignId, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(`analyze public.calls`);

  const planRows = await db.query<{ 'QUERY PLAN': string }>(
    `explain
     select c.id
     from public.calls c
     where c.tenant_id = $1
       and c.status = 'completed'
       and c.outcome = 'visit_booked'
     order by c.created_at desc, c.id desc
     limit 51`,
    [t.tenantId],
  );
  const planText = planRows.map((r) => r['QUERY PLAN']).join('\n');
  assert.match(planText, /Index/i, `Expected index scan in plan:\n${planText}`);

  const app = buildServer(t.deps, { checkReplies: true });
  const headers = { authorization: `Bearer ${t.deps.fake.signIn(t.supervisorId)}`, 'x-tenant-id': t.tenantId };

  // Warm up connection/cache with one call, then measure filtered page latency
  await app.inject({ method: 'GET', url: '/api/v1/calls?status=completed&outcome=visit_booked&limit=50', headers });

  const t0 = performance.now();
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/calls?status=completed&outcome=visit_booked&from=${encodeURIComponent('2026-12-01T00:00:00Z')}&to=${encodeURIComponent('2026-12-03T00:00:00Z')}&limit=50`,
    headers,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.statusCode, 200);
  const page = CallPage.parse(res.json());
  assert.equal(page.items.length, 50);
  assert.ok(page.next_cursor);
  assert.ok(elapsedMs < 100, `Expected filtered page < 100 ms on 100,000 calls, got ${elapsedMs.toFixed(1)} ms`);
});

test('multi-batch CSV export (>500 rows) and microsecond keyset paging lose zero rows, invalid export cursor returns 422, and empty PATCH on missing call returns 404', async () => {
  const t = await seedCallsTenant();

  // Insert 605 calls spaced 200 microseconds apart so millisecond truncation would skip rows across page/batch boundaries
  await db.query(
    `insert into calls (
       tenant_id, direction, campaign_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, language, duration_sec, credits_used, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5, $6, $7,
            'invite_visit', '+9198' || lpad((20000000 + g)::text, 8, '0'),
            'completed', 'visit_booked', 'en-IN', 25, 1,
            '2026-12-10T10:00:00.000000Z'::timestamptz + (g * interval '200 microseconds')
     from generate_series(1, 605) as g`,
    [t.tenantId, t.campaignId, t.leadIds[0], t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );

  const app = buildServer(t.deps, { checkReplies: true });
  const headers = { authorization: `Bearer ${t.deps.fake.signIn(t.supervisorId)}`, 'x-tenant-id': t.tenantId };

  // Invalid cursor on export returns 422 JSON, not a broken 200 CSV stream
  const badExport = await app.inject({ method: 'GET', url: '/api/v1/calls/export?cursor=invalid', headers });
  assert.equal(badExport.statusCode, 422);

  // Keyset pagination across all 605 rows loses zero rows
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  do {
    const url: string = `/api/v1/calls?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await app.inject({ method: 'GET', url, headers });
    assert.equal(res.statusCode, 200);
    const page = CallPage.parse(res.json());
    for (const item of page.items) seenIds.add(item.id);
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(seenIds.size, 605);

  // Streaming CSV export across >500-row batch boundary includes all 605 data rows + 1 header
  const csvRes = await app.inject({ method: 'GET', url: '/api/v1/calls/export', headers });
  assert.equal(csvRes.statusCode, 200);
  const lines = csvRes.rawPayload.subarray(3).toString('utf8').trimEnd().split('\r\n');
  assert.equal(lines.length, 606);

  // Empty PATCH on missing call returns 404
  const missingPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/calls/${randomUUID()}/fields`,
    headers,
    payload: { fields: {} },
  });
  assert.equal(missingPatch.statusCode, 404);
});
