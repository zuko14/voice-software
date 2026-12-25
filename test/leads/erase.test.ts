import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { creditHistory } from '../../src/billing/credits.ts';
import type { Db } from '../../src/db/client.ts';
import { eraseLead } from '../../src/leads/erase.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

async function addMember(tenantId: string, role: 'supervisor' | 'telecaller' | 'viewer'): Promise<string> {
  const [u] = await db.query<{ id: string }>(
    `insert into auth.users(email) values($1) returning id`,
    [`${role}-${randomUUID().slice(0, 8)}@erase.test`],
  );
  await db.query(`insert into public.memberships(tenant_id, user_id, role) values($1, $2, $3)`, [tenantId, u!.id, role]);
  return u!.id;
}

test('DELETE /leads/:id + lead.erase removes all PII across every text column and bucket, keeps DNC & ledgers, spares other leads/tenants', async () => {
  const tA = await seedTenant(db, { leads: 0 });
  const tB = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  const app = buildServer(deps, { checkReplies: true });

  const supId = tA.supervisorId;
  const tcId = await addMember(tA.tenantId, 'telecaller');
  const vwId = await addMember(tA.tenantId, 'viewer');

  const adminToken = deps.fake.signIn(tA.adminId);
  const supToken = deps.fake.signIn(supId);
  const tcToken = deps.fake.signIn(tcId);
  const vwToken = deps.fake.signIn(vwId);
  const otherToken = deps.fake.signIn(tB.adminId);

  const phone = '+919876501234';
  const national = '9876501234';
  const fullName = 'Ananya Krishnamurthy';
  const childName = 'Siddharth';
  const email = 'ananya.k@example.test';
  const address = '42 Jubilee Hills';
  const secretPhrase = 'unique_secret_phrase_74';

  // Photo batch containing two people: Ananya (to be erased) and Vikram (must remain intact)
  const photoBatchId = randomUUID();
  const photoPath = `${tA.tenantId}/register-ananya-${randomUUID().slice(0, 6)}.jpg`;
  const rejectedCsvPath = `${tA.tenantId}/rejected-${photoBatchId}.csv`;
  await deps.storage.put('lead-uploads', photoPath, Buffer.from(`fake-jpg:${fullName}:${national}`), 'image/jpeg');
  await deps.storage.put('lead-uploads', rejectedCsvPath, Buffer.from(`Phone,Name,Reason\n${national},${fullName},bad\n`), 'text/csv');

  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, consent_basis, consent_note, status, counts)
     values ($1, $2, 'photo', 'Register Dec', $3::text[], 'explicit', 'Walk-in card', 'ready', '{"found":2,"accepted":2}'::jsonb)`,
    [photoBatchId, tA.tenantId, [photoPath]],
  );

  const [leadA] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, language, attributes, batch_id, consent_basis, consent_at, consent_proof, stage, assigned_to)
     values ($1, $2, $3, 'hi-IN', $4::jsonb, $5, 'explicit', $6, $7, 'interested', $8)
     returning id`,
    [
      tA.tenantId,
      phone,
      fullName,
      JSON.stringify({ child: childName, email, address }),
      photoBatchId,
      deps.now().toISOString(),
      `Signed card #991 by ${fullName}`,
      tcId,
    ],
  );
  const leadAId = leadA!.id;

  const [otherLeadA] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, batch_id, consent_basis, stage)
     values ($1, '+919876509999', 'Vikram Rao', '{"city":"Pune"}'::jsonb, $2, 'explicit', 'new')
     returning id`,
    [tA.tenantId, photoBatchId],
  );
  const [leadB] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, stage)
     values ($1, '+919876508888', 'Kavya Nair', '{"city":"Kochi"}'::jsonb, 'explicit', 'new')
     returning id`,
    [tB.tenantId],
  );

  // OCR extraction row for Ananya and Vikram
  await db.query(
    `insert into public.ocr_extractions (tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, phone_e164, name, attributes, digit_confidence, confidence, bbox, status, lead_id, audit_digits)
     values ($1, $2, $3, 0, $4, $5, $6, $7, $8::jsonb, '{0.99}', 0.99, '{"x":0.1,"y":0.2,"w":0.8,"h":0.1}'::jsonb, 'accepted', $9, $5),
            ($1, $2, $3, 1, 'Vikram Rao 9876509999', '9876509999', '+919876509999', 'Vikram Rao', '{}'::jsonb, '{0.99}', 0.99, '{"x":0.1,"y":0.3,"w":0.8,"h":0.1}'::jsonb, 'accepted', $10, null)`,
    [
      tA.tenantId,
      photoBatchId,
      photoPath,
      `${fullName} ${national} ${address}`,
      national,
      phone,
      fullName,
      JSON.stringify({ child: childName, email }),
      leadAId,
      otherLeadA!.id,
    ],
  );

  // Campaign + campaign_lead
  const [camp] = await db.query<{ id: string }>(
    `insert into public.campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, 'Dec Campaign', 'fees', 'promotional', $2, $3, 'running')
     returning id`,
    [tA.tenantId, tA.agentId, tA.numberId],
  );
  const [cl] = await db.query<{ id: string }>(
    `insert into public.campaign_leads (tenant_id, campaign_id, lead_id, state, context, outcome)
     values ($1, $2, $3, 'callback_wait', $4::jsonb, 'callback_requested')
     returning id`,
    [tA.tenantId, camp!.id, leadAId, JSON.stringify({ note: `Call ${fullName} for ${childName}` })],
  );

  // Call + recording + turns + evaluation + cluster item + credit_ledger + provider_cost_events
  const callId = randomUUID();
  const recPath = `${tA.tenantId}/${callId}.wav`;
  await deps.storage.put('recordings', recPath, Buffer.from(`RIFF-FAKE-AUDIO-${fullName}-${national}`), 'audio/wav');

  await db.query(
    `insert into public.calls (id, tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, ended_by, answered_by, language, fields, unsure_fields, intent, interest_score, sentiment, summary, next_action, transfer_reason, recording_path, error, duration_sec, billed_sec, credits_used, credits_settled_at)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, $8, $9, 'fees', $10, 'completed', 'callback_requested', 'customer', 'human', 'hi-IN', $11::jsonb, '{child}', $12, 85, 'positive', $13, $14, $15, $16, $17, 65, 90, 3, now())`,
    [
      callId,
      tA.tenantId,
      camp!.id,
      cl!.id,
      leadAId,
      tA.agentId,
      tA.agentVersionId,
      tA.numberId,
      tA.accountId,
      phone,
      JSON.stringify({ child_name: childName, callback_phone: national, email }),
      `enquiry_from_${fullName}`,
      `Spoke with ${fullName} (${phone}) regarding ${childName} at ${address}.`,
      `Call ${fullName} back on ${national}`,
      `${fullName} asked about fees`,
      recPath,
      `transient error for ${phone}`,
    ],
  );

  // Unrelated call for tenant B (must stay untouched)
  const callBId = randomUUID();
  const recBPath = `${tB.tenantId}/${callBId}.wav`;
  await deps.storage.put('recordings', recBPath, Buffer.from('RIFF-TENANT-B'), 'audio/wav');
  await db.query(
    `insert into public.calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, summary, recording_path)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'fees', '+919876508888', 'completed', 'Spoke with Kavya Nair', $8)`,
    [callBId, tB.tenantId, leadB!.id, tB.agentId, tB.agentVersionId, tB.numberId, tB.accountId, recBPath],
  );

  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, parts, stt_confidence, started_ms)
     values ($1, $2, 1, 'agent', $3, $4::jsonb, null, 0),
            ($1, $2, 2, 'customer', $5, null, 0.94, 1500),
            ($1, $2, 3, 'supervisor', $6, null, null, 3000)`,
    [
      tA.tenantId,
      callId,
      `Hello ${fullName}, calling about ${childName} on ${national}`,
      JSON.stringify([{ text: `Hello ${fullName}, calling about ${childName}` }]),
      `Yes I am ${fullName}, ${secretPhrase} at ${address}, call ${phone}`,
      `Whisper: offer discount to ${fullName} (${email})`,
    ],
  );

  await db.query(
    `insert into public.call_evaluations (tenant_id, call_id, agent_version_id, rubric_version, scores, overall, goal_met, policy_violations, failures, judge_model, human_verdict, human_note)
     values ($1, $2, $3, 1, '{"goal":4}'::jsonb, 80, true, $4::jsonb, $5::jsonb, 'fake-judge', 'agree', $6)`,
    [
      tA.tenantId,
      callId,
      tA.agentVersionId,
      JSON.stringify([{ code: 'none', turn_seq: 2, severity: 'minor', detail: `${fullName} ${national}` }]),
      JSON.stringify([{ type: 'rag_gap', turn_seq: 2, evidence: `${secretPhrase} at ${address}`, topic: 'address' }]),
      `${fullName} asked about ${address}`,
    ],
  );

  const [cluster] = await db.query<{ id: string }>(
    `insert into public.failure_clusters (tenant_id, agent_id, mission, type, topic, size, impact)
     values ($1, $2, 'fees', 'rag_gap', 'address', 1, 3)
     returning id`,
    [tA.tenantId, tA.agentId],
  );
  await db.query(
    `insert into public.failure_cluster_items (tenant_id, cluster_id, call_id, person_key, severity, occurred_at)
     values ($1, $2, $3, $4, 3, now())`,
    [tA.tenantId, cluster!.id, callId, `phone:${phone}`],
  );

  // Chats + messages + tasks + appointments + outbound messages + webhook_deliveries
  const [chat] = await db.query<{ id: string }>(
    `insert into public.chats (tenant_id, lead_id, agent_id, mission, state, status)
     values ($1, $2, $3, 'fees', $4::jsonb, 'agent')
     returning id`,
    [tA.tenantId, leadAId, tA.agentId, JSON.stringify({ fields: { name: fullName, child: childName } })],
  );
  await db.query(
    `insert into public.chat_messages (tenant_id, chat_id, role, text)
     values ($1, $2, 'customer', $3), ($1, $2, 'agent', $4)`,
    [tA.tenantId, chat!.id, `WhatsApp from ${fullName} (${phone}): ${secretPhrase}`, `Hi ${fullName}, noted ${childName}`],
  );

  await db.query(
    `insert into public.tasks (tenant_id, kind, title, detail, lead_id, call_id, status)
     values ($1, 'callback', $2, $3, $4, $5, 'open')`,
    [tA.tenantId, `Call ${fullName} back`, `Child ${childName} at ${phone} (${address})`, leadAId, callId],
  );

  const [cal] = await db.query<{ id: string }>(
    `insert into public.calendars (tenant_id, name) values ($1, 'Main') returning id`,
    [tA.tenantId],
  );
  await db.query(
    `insert into public.appointments (tenant_id, calendar_id, lead_id, call_id, starts_at, status, details)
     values ($1, $2, $3, $4, now() + interval '1 day', 'confirmed', $5::jsonb)`,
    [tA.tenantId, cal!.id, leadAId, callId, JSON.stringify({ parent: fullName, phone, child: childName })],
  );

  await db.query(
    `insert into public.messages (tenant_id, call_id, lead_id, channel, to_e164, variables, status, error, idempotency_key)
     values ($1, $2, $3, 'whatsapp', $4, $5::jsonb, 'failed', $6, $7)`,
    [tA.tenantId, callId, leadAId, phone, JSON.stringify([fullName, childName, address]), `Undeliverable to ${phone}`, `msg:${callId}`],
  );

  const [ep] = await db.query<{ id: string }>(
    `insert into public.secrets (tenant_id, kind, ciphertext, hint) values ($1, 'webhook_signing', 'cipher', '1234') returning id`,
    [tA.tenantId],
  );
  const [wh] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id) values ($1, 'https://crm.example.test/hook', '{call.completed}', $2) returning id`,
    [tA.tenantId, ep!.id],
  );
  await db.query(
    `insert into public.webhook_deliveries (tenant_id, endpoint_id, event, payload, status, response_body)
     values ($1, $2, 'call.completed', $3::jsonb, 'delivered', $4)`,
    [
      tA.tenantId,
      wh!.id,
      JSON.stringify({
        id: randomUUID(),
        type: 'call.completed',
        data: { call_id: callId, phone, lead: { id: leadAId, name: fullName }, summary: `${fullName} ${secretPhrase}` },
      }),
      `saved ${fullName}`,
    ],
  );

  // Ledgers referencing callId (must survive erasure!)
  await db.query(
    `select app.consume_credits($1, 'call', 3, $2, true, $3, $4, 'fees', $5)`,
    [tA.tenantId, `call:${callId}`, tA.agentId, camp!.id, callId],
  );
  await db.query(
    `select app.record_costs($1::jsonb)`,
    [
      JSON.stringify([
        {
          idempotency_key: `plivo:${callId}`,
          tenant_id: tA.tenantId,
          call_id: callId,
          campaign_id: camp!.id,
          agent_id: tA.agentId,
          provider: 'plivo',
          service: 'telephony',
          purpose: 'call',
          model: 'voice_in_out',
          tokens_in: 0,
          tokens_cached: 0,
          tokens_out: 0,
          cost_paise: 76,
          usd_micros: null,
          source: 'provider_reported',
          raw_amount: '0.76',
          occurred_at: deps.now().toISOString(),
        },
      ]),
    ],
  );

  // RBAC checks on DELETE /api/v1/leads/:id
  for (const [label, tok, expected] of [
    ['viewer', vwToken, 403],
    ['telecaller', tcToken, 403],
    ['supervisor', supToken, 403],
    ['other_tenant', otherToken, 404],
  ] as const) {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/leads/${leadAId}`,
      headers: { authorization: `Bearer ${tok}`, 'x-tenant-id': tA.tenantId },
    });
    assert.equal(res.statusCode, expected, `${label} expected ${expected}, got ${res.statusCode}`);
  }

  // Admin requests erasure
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/v1/leads/${leadAId}`,
    headers: { authorization: `Bearer ${adminToken}`, 'x-tenant-id': tA.tenantId },
  });
  assert.equal(delRes.statusCode, 200);
  assert.deepEqual(delRes.json(), { ok: true });

  // Second DELETE returns 404
  const delAgain = await app.inject({
    method: 'DELETE',
    url: `/api/v1/leads/${leadAId}`,
    headers: { authorization: `Bearer ${adminToken}`, 'x-tenant-id': tA.tenantId },
  });
  assert.equal(delAgain.statusCode, 404);

  // Audit log must have lead.erase with no PII
  const auditRows = await db.query<{ action: string; detail: unknown }>(
    `select action, detail from public.audit_log where tenant_id = $1 and target = $2`,
    [tA.tenantId, `leads:${leadAId}`],
  );
  assert.ok(auditRows.some((r) => r.action === 'lead.erase'));
  assert.ok(!JSON.stringify(auditRows).includes(fullName));
  assert.ok(!JSON.stringify(auditRows).includes(national));

  // Verify lead.erase job was enqueued and execute it
  const jobs = await db.query<{ kind: string; payload: { tenant_id: string; lead_id: string } }>(
    `select kind, payload from public.job_queue where kind = 'lead.erase' and tenant_id = $1`,
    [tA.tenantId],
  );
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0]!.payload, { tenant_id: tA.tenantId, lead_id: leadAId });

  assert.ok(handlers['lead.erase'], 'handlers["lead.erase"] must be registered');
  await handlers['lead.erase'](jobs[0]!.payload, {
    deps,
    tenantId: tA.tenantId,
    attempt: 1,
    signal: new AbortController().signal,
  });

  // Search EVERY text/json/array column in EVERY public table (except dnc_registry for phone)
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string }>(
    `select table_name, column_name, data_type
       from information_schema.columns
      where table_schema = 'public'
        and data_type in ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`,
  );
  const needles = [fullName, 'Ananya', 'Krishnamurthy', phone, national, childName, email, address, secretPhrase];
  for (const col of cols) {
    const table = `"public"."${col.table_name}"`;
    const expr = col.data_type === 'ARRAY' ? `array_to_string("${col.column_name}", ' ')` : `"${col.column_name}"::text`;
    const rows = await db.query<{ val: string }>(`select ${expr} as val from ${table} where "${col.column_name}" is not null`);
    for (const r of rows) {
      for (const needle of needles) {
        if (col.table_name === 'dnc_registry' && (needle === phone || needle === national)) continue;
        assert.ok(
          !r.val.toLowerCase().includes(needle.toLowerCase()),
          `PII leak in ${col.table_name}.${col.column_name}: found "${needle}" in "${r.val}"`,
        );
      }
    }
  }

  // Verify storage buckets have no recording, source photo, or rejected CSV
  assert.equal(await deps.storage.get('recordings', recPath), null);
  assert.equal(await deps.storage.get('lead-uploads', photoPath), null);
  assert.equal(await deps.storage.get('lead-uploads', rejectedCsvPath), null);

  // Verify DNC kept the phone and dial_block_reason blocks it
  const dnc = await db.query<{ phone_e164: string }>(
    `select phone_e164 from public.dnc_registry where tenant_id = $1 and phone_e164 = $2`,
    [tA.tenantId, phone],
  );
  assert.equal(dnc.length, 1);

  // Verify customer turn replaced with [erased], chats deleted, tasks cleared
  const turns = await db.query<{ role: string; text: string }>(
    `select role, text from public.call_turns where tenant_id = $1 and call_id = $2 order by seq`,
    [tA.tenantId, callId],
  );
  assert.equal(turns.find((t) => t.role === 'customer')?.text, '[erased]');

  const chatsLeft = await db.query(`select 1 from public.chats where tenant_id = $1 and lead_id = $2`, [tA.tenantId, leadAId]);
  assert.equal(chatsLeft.length, 0);

  const tasksLeft = await db.query<{ title: string; detail: string; status: string }>(
    `select title, detail, status from public.tasks where tenant_id = $1 and lead_id = $2`,
    [tA.tenantId, leadAId],
  );
  assert.equal(tasksLeft[0]!.title, '[erased]');
  assert.equal(tasksLeft[0]!.detail, '');
  assert.equal(tasksLeft[0]!.status, 'dismissed');

  // Verify ledgers kept call_id and creditHistory works without leaking the erased name
  const [ledger] = await db.query<{ call_id: string; credits: number }>(
    `select call_id, credits from public.credit_ledger where tenant_id = $1 and call_id = $2`,
    [tA.tenantId, callId],
  );
  assert.equal(ledger?.call_id, callId);
  assert.equal(ledger?.credits, -3);
  const [costRow] = await db.query<{ call_id: string }>(
    `select call_id from public.provider_cost_events where tenant_id = $1 and call_id = $2`,
    [tA.tenantId, callId],
  );
  assert.equal(costRow?.call_id, callId);
  const hist = await creditHistory(db, tA.tenantId, { limit: 10 }, { names: true });
  const callHist = hist.items.find((i) => i.call_id === callId);
  assert.ok(callHist && !callHist.what.includes('Ananya'));

  // Verify other lead in tenant A and tenant B's lead/recording remain intact
  const [vikram] = await db.query<{ name: string; deleted_at: Date | null }>(
    `select name, deleted_at from public.leads where tenant_id = $1 and id = $2`,
    [tA.tenantId, otherLeadA!.id],
  );
  assert.equal(vikram?.name, 'Vikram Rao');
  assert.equal(vikram?.deleted_at, null);
  assert.ok(await deps.storage.get('recordings', recBPath));
});

test('eraseLead is tenant-scoped, idempotent, and handles missing leads cleanly', async () => {
  const tA = await seedTenant(db, { leads: 1 });
  const tB = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });

  const [leadA] = await db.query<{ id: string; phone_e164: string; name: string }>(
    `select id, phone_e164, name from public.leads where tenant_id = $1 limit 1`,
    [tA.tenantId],
  );

  // Wrong tenant must not erase tA's lead
  await eraseLead(deps, tB.tenantId, leadA!.id);
  const [stillThere] = await db.query<{ deleted_at: Date | null; name: string }>(
    `select deleted_at, name from public.leads where id = $1`,
    [leadA!.id],
  );
  assert.equal(stillThere?.deleted_at, null);
  assert.equal(stillThere?.name, leadA!.name);

  // Erase twice: idempotent, DNC only gets the real phone (never the +999 placeholder)
  await eraseLead(deps, tA.tenantId, leadA!.id);
  await eraseLead(deps, tA.tenantId, leadA!.id);

  const dncRows = await db.query<{ phone_e164: string }>(
    `select phone_e164 from public.dnc_registry where tenant_id = $1`,
    [tA.tenantId],
  );
  assert.deepEqual(dncRows.map((r) => r.phone_e164), [leadA!.phone_e164]);

  // Unknown lead is a clean no-op
  await eraseLead(deps, tA.tenantId, randomUUID());
});

test('eraseLead scrubs OCR audit rows (null lead_id/phone_e164), call_commands, audit_log, transfer_summary, formatted phones, name tokens, and blocks post-erasure finalize/message', async () => {
  const { finalizeCall } = await import('../../src/dialer/finalize.ts');
  const { sendMessageJob } = await import('../../src/omni/messages.ts');
  const tA = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });

  const phone = '+919876504321';
  const national = '9876504321';
  const fullName = 'Meenakshi Sundaram';

  // Lead created via batch 1 (manual)
  const [lead] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, stage)
     values ($1, $2, $3, $4::jsonb, 'explicit', 'interested')
     returning id`,
    [tA.tenantId, phone, fullName, JSON.stringify({ contact: { addr: '18 Banjara Hills' }, pref: 'yes' })],
  );
  const leadId = lead!.id;

  // Separate second photo batch where lead appears ONLY as an unlinked hidden OCR audit row (lead_id null, phone_e164 null)
  const auditBatchId = randomUUID();
  const auditPhotoPath = `${tA.tenantId}/audit-photo-${randomUUID().slice(0, 6)}.jpg`;
  await deps.storage.put('lead-uploads', auditPhotoPath, Buffer.from('jpg-audit'), 'image/jpeg');
  await db.query(
    `insert into public.lead_batches (id, tenant_id, source, label, storage_paths, consent_basis, status)
     values ($1, $2, 'photo', 'Second Batch', $3::text[], 'explicit', 'needs_review')`,
    [auditBatchId, tA.tenantId, [auditPhotoPath]],
  );
  await db.query(
    `insert into public.ocr_extractions (tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, phone_e164, name, attributes, digit_confidence, confidence, status, lead_id, is_audit, audit_digits)
     values ($1, $2, $3, 0, $4, $5, null, $6, '{"child":"Karthik"}'::jsonb, '{0.99}', 0.99, 'needs_review', null, true, $5)`,
    [tA.tenantId, auditBatchId, auditPhotoPath, `${fullName} ${national}`, national, fullName],
  );

  // Two calls: one finalized with whisper/fix/transfer_summary, one unfinalized (summary null)
  const call1 = randomUUID();
  const call2 = randomUUID();
  await db.query(
    `insert into public.calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, summary, metrics, duration_sec)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'fees', $8, 'completed', 'Done', $9::jsonb, 45),
            ($10, $2, 'outbound', $3, $4, $5, $6, $7, 'fees', $8, 'completed', null, '{}'::jsonb, 45)`,
    [
      call1,
      tA.tenantId,
      leadId,
      tA.agentId,
      tA.agentVersionId,
      tA.numberId,
      tA.accountId,
      phone,
      JSON.stringify({ turns: 2, transfer_summary: `Transfer ${fullName} (${phone}) for Karthik` }),
      call2,
    ],
  );

  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, started_ms)
     values ($1, $2, 1, 'agent', $3, 0),
            ($1, $4, 1, 'customer', $5, 0)`,
    [
      tA.tenantId,
      call1,
      `Good morning, yes I can help Meenakshi. Confirm 98765 04321 and 9876-504-321 at 18 Banjara Hills.`,
      call2,
      `Hello this is ${fullName}`,
    ],
  );

  await db.query(
    `insert into public.call_commands (tenant_id, call_id, command, args, issued_by, handled_at, result)
     values ($1, $2, 'whisper', $3::jsonb, $4, now(), 'ok')`,
    [tA.tenantId, call1, JSON.stringify({ text: `Offer discount to ${fullName} (${national})` }), tA.adminId],
  );

  await db.query(
    `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
     values ($1, $2, 'user', 'call.fields.fix', $3, $4::jsonb),
            ($1, $2, 'user', 'call.command.whisper', $3, $5::jsonb),
            ($1, $2, 'user', 'call.allowed', $3, $6::jsonb)`,
    [
      tA.tenantId,
      tA.adminId,
      `calls:${call1}`,
      JSON.stringify({ old: { name: fullName }, new: { name: fullName, child: 'Karthik' } }),
      JSON.stringify({ command_id: '1', command: 'whisper', text: `Whisper for ${fullName} ${national}` }),
      JSON.stringify({ purpose: 'promotional', consent_basis: 'explicit', consent_note: `Card signed by ${fullName}`, lead_id: leadId }),
    ],
  );

  // Queued message + pending webhook delivery
  const [tpl] = await db.query<{ id: string }>(
    `insert into public.message_templates (tenant_id, channel, name, body, variables)
     values ($1, 'whatsapp', 'reminder', 'Hi {{1}}', '{name}') returning id`,
    [tA.tenantId],
  );
  const [msgRow] = await db.query<{ id: string }>(
    `insert into public.messages (tenant_id, template_id, call_id, lead_id, channel, to_e164, variables, status, idempotency_key)
     values ($1, $2, $3, $4, 'whatsapp', $5, $6::jsonb, 'queued', $7) returning id`,
    [tA.tenantId, tpl!.id, call1, leadId, phone, JSON.stringify([fullName]), `queued:${call1}`],
  );
  const [ep] = await db.query<{ id: string }>(
    `insert into public.secrets (tenant_id, kind, ciphertext, hint) values ($1, 'webhook_signing', 'c', '1234') returning id`,
    [tA.tenantId],
  );
  const [wh] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id) values ($1, 'https://crm.example.test/h2', '{call.completed}', $2) returning id`,
    [tA.tenantId, ep!.id],
  );
  const [deliv] = await db.query<{ id: string }>(
    `insert into public.webhook_deliveries (tenant_id, endpoint_id, event, payload, status)
     values ($1, $2, 'call.completed', $3::jsonb, 'pending') returning id`,
    [tA.tenantId, wh!.id, JSON.stringify({ id: randomUUID(), type: 'call.completed', data: { lead_id: leadId, customer_phone: phone, name: fullName } })],
  );

  await eraseLead(deps, tA.tenantId, leadId);

  // Source photo from second (audit) batch must be deleted
  assert.equal(await deps.storage.get('lead-uploads', auditPhotoPath), null);

  // Full DB scan for every PII needle
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string }>(
    `select table_name, column_name, data_type
       from information_schema.columns
      where table_schema = 'public'
        and data_type in ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`,
  );
  const needles = [fullName, 'Meenakshi', 'Sundaram', 'Karthik', phone, national, '98765 04321', '9876-504-321', '18 Banjara Hills'];
  for (const col of cols) {
    const expr = col.data_type === 'ARRAY' ? `array_to_string("${col.column_name}", ' ')` : `"${col.column_name}"::text`;
    const rows = await db.query<{ val: string }>(`select ${expr} as val from "public"."${col.table_name}" where "${col.column_name}" is not null`);
    for (const r of rows) {
      for (const needle of needles) {
        if (col.table_name === 'dnc_registry' && (needle === phone || needle === national)) continue;
        assert.ok(
          !r.val.toLowerCase().includes(needle.toLowerCase()),
          `PII leak in ${col.table_name}.${col.column_name}: found "${needle}" in "${r.val}"`,
        );
      }
    }
  }

  // Normal non-PII words like "Good morning, yes I can help" in agent turn must not be corrupted
  const [agentTurn] = await db.query<{ text: string }>(
    `select text from public.call_turns where call_id = $1 and role = 'agent'`,
    [call1],
  );
  assert.ok(agentTurn?.text.startsWith('Good morning, yes I can help '), `unexpected corruption: ${agentTurn?.text}`);

  // Audit rows preserved (only scrubbed)
  const auditsLeft = await db.query<{ action: string }>(
    `select action from public.audit_log where tenant_id = $1 and target = $2`,
    [tA.tenantId, `calls:${call1}`],
  );
  assert.equal(auditsLeft.length, 3);

  // Queued message & pending webhook canceled; sendMessageJob & finalizeCall are safe no-ops
  const [msgAfter] = await db.query<{ status: string }>(`select status from public.messages where id = $1`, [msgRow!.id]);
  assert.equal(msgAfter?.status, 'failed');
  await sendMessageJob(deps, tA.tenantId, msgRow!.id);

  const [delivAfter] = await db.query<{ status: string }>(`select status from public.webhook_deliveries where id = $1`, [deliv!.id]);
  assert.equal(delivAfter?.status, 'failed');

  await finalizeCall(deps, call2);
  assert.equal(deps.fake.llm.calls.length, 0);
  const [call2After] = await db.query<{ summary: string | null }>(`select summary from public.calls where id = $1`, [call2]);
  assert.equal(call2After?.summary, null);
});

test('eraseLead cancels active outbound calls without colliding on calls_one_active_per_phone, scrubs OCR notes/duplicate_of tokens, and blocks post-delete message/webhook/evaluate', async () => {
  const { sendMessageJob } = await import('../../src/omni/messages.ts');
  const { deliverWebhook } = await import('../../src/omni/webhooks.ts');
  const { evaluateCall } = await import('../../src/improve/judge.ts');

  const t = await seedTenant(db, { leads: 0 });
  const deps = fakeDeps({ db });
  await db.query(
    `update public.tenant_limits set features = array_append(features, 'self_improvement')
      where tenant_id = $1 and not ('self_improvement' = any(features))`,
    [t.tenantId],
  );
  await db.query(
    `update public.tenant_limits set features = array_append(features, 'webhooks')
      where tenant_id = $1 and not ('webhooks' = any(features))`,
    [t.tenantId],
  );

  // Two leads in the same tenant, both currently on active outbound calls
  const [l1] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, stage)
     values ($1, '+919876507001', 'Rohan Deshmukh', '{"notes":"Father Suresh at Indiranagar"}'::jsonb, 'explicit', 'new')
     returning id`,
    [t.tenantId],
  );
  const [l2] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, attributes, consent_basis, stage)
     values ($1, '+919876507002', 'Priya Iyer', '{}'::jsonb, 'explicit', 'new')
     returning id`,
    [t.tenantId],
  );

  const activeCall1 = randomUUID();
  const activeCall2 = randomUUID();
  await db.query(
    `insert into public.calls (id, tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
     values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'fees', '+919876507001', 'in_progress'),
            ($8, $2, 'outbound', $9, $4, $5, $6, $7, 'fees', '+919876507002', 'dialing')`,
    [activeCall1, t.tenantId, l1!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId, activeCall2, l2!.id],
  );
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, started_ms)
     values ($1, $2, 1, 'agent', 'Hello, speaking with Suresh regarding Indiranagar branch.', 0),
            ($1, $2, 2, 'customer', 'Yes this is Rohan.', 1200)`,
    [t.tenantId, activeCall1],
  );

  // Erasing both active-call leads must NOT crash on calls_one_active_per_phone
  await eraseLead(deps, t.tenantId, l1!.id);
  await eraseLead(deps, t.tenantId, l2!.id);

  const activeAfter = await db.query<{ id: string; status: string; customer_phone: string }>(
    `select id, status, customer_phone from public.calls where id = any($1::uuid[]) order by id`,
    [[activeCall1, activeCall2]],
  );
  for (const c of activeAfter) {
    assert.equal(c.status, 'canceled');
    assert.equal(c.customer_phone, 'anonymous');
  }

  // OCR notes tokens ("Suresh", "Indiranagar") must be scrubbed from agent turns
  const [agentTurn] = await db.query<{ text: string }>(
    `select text from public.call_turns where call_id = $1 and role = 'agent'`,
    [activeCall1],
  );
  assert.ok(!agentTurn!.text.includes('Suresh'), `leaked Suresh in: ${agentTurn!.text}`);
  assert.ok(!agentTurn!.text.includes('Indiranagar'), `leaked Indiranagar in: ${agentTurn!.text}`);

  // A queued message for a soft-deleted lead (before lead.erase runs) must NOT send or charge credits
  const [l3] = await db.query<{ id: string }>(
    `insert into public.leads (tenant_id, phone_e164, name, consent_basis, deleted_at)
     values ($1, '+919876507003', 'Deleted Lead', 'explicit', now())
     returning id`,
    [t.tenantId],
  );
  const [tpl] = await db.query<{ id: string }>(
    `insert into public.message_templates (tenant_id, channel, name, body, variables)
     values ($1, 'whatsapp', 'hi', 'Hi {{1}}', '{name}') returning id`,
    [t.tenantId],
  );
  const [msg] = await db.query<{ id: string }>(
    `insert into public.messages (tenant_id, template_id, lead_id, channel, to_e164, variables, status, idempotency_key)
     values ($1, $2, $3, 'whatsapp', '+919876507003', '["Deleted Lead"]'::jsonb, 'queued', $4) returning id`,
    [t.tenantId, tpl!.id, l3!.id, `pre-erase:${l3!.id}`],
  );
  let waFetchCalled = false;
  await sendMessageJob(deps, t.tenantId, msg!.id, {
    fetchFn: async () => {
      waFetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(waFetchCalled, false);
  const [msgState] = await db.query<{ status: string }>(`select status from public.messages where id = $1`, [msg!.id]);
  assert.equal(msgState?.status, 'failed');

  // Erased webhook delivery must NOT send HTTP request when deliverWebhook runs
  const [sec] = await db.query<{ id: string }>(
    `insert into public.secrets (tenant_id, kind, ciphertext, hint) values ($1, 'webhook_signing', $2, '1234') returning id`,
    [t.tenantId, (await import('../../src/lib/crypto.ts')).encrypt('whsec_test', deps.env.ENCRYPTION_KEY)],
  );
  const [wh] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id) values ($1, 'https://crm.example.test/hook', '{call.completed}', $2) returning id`,
    [t.tenantId, sec!.id],
  );
  const delivId = randomUUID();
  await db.query(
    `insert into public.webhook_deliveries (id, tenant_id, endpoint_id, event, payload, status)
     values ($1, $2, $3, 'call.completed', $4::jsonb, 'failed')`,
    [delivId, t.tenantId, wh!.id, JSON.stringify({ id: delivId, type: 'call.completed', created_at: deps.now().toISOString(), tenant_id: t.tenantId, data: { erased: true } })],
  );
  let webhookCalled = false;
  await deliverWebhook(deps, delivId, {
    fetchFn: async () => {
      webhookCalled = true;
      return { status: 200, headers: new Headers(), body: Buffer.from('ok') };
    },
  });
  assert.equal(webhookCalled, false);

  // Post-erasure improve.evaluate must NOT call LLM judge or create an evaluation
  const [evalCall] = await db.query<{ id: string }>(
    `insert into public.calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'fees', 'anonymous', 'completed', 45)
     returning id`,
    [t.tenantId, l1!.id, t.agentId, t.agentVersionId, t.numberId, t.accountId],
  );
  await db.query(
    `insert into public.call_turns (tenant_id, call_id, seq, role, text, started_ms)
     values ($1, $2, 1, 'customer', '[erased]', 0)`,
    [t.tenantId, evalCall!.id],
  );
  await evaluateCall(deps, evalCall!.id);
  assert.equal(deps.fake.llm.calls.length, 0);
  const evalRows = await db.query(`select 1 from public.call_evaluations where call_id = $1`, [evalCall!.id]);
  assert.equal(evalRows.length, 0);
});

test('eraseLead removes test calls made from their real calls, the replays of them, and their name in suggestions', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const leadId = s.leadIds[0]!;
  await db.query(`update leads set name = 'Lakshmi Narasimha' where id = $1`, [leadId]);
  const id = () => randomUUID();
  const [callId, golden, other, cluster, proposal] = [id(), id(), id(), id(), id()];
  await db.query(
    `insert into calls (id, tenant_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, direction, mission, customer_phone, status, ended_at)
     select $1, $2, $3, $4, $5, $6, $7, 'outbound', 'invite_visit', phone_e164, 'completed', now() from leads where id = $3`,
    [callId, s.tenantId, leadId, s.agentId, s.agentVersionId, s.numberId, s.accountId]);
  for (const [g, from] of [[golden, callId], [other, null]])
    await db.query(`insert into golden_calls (id, tenant_id, agent_id, name, source_call_id, language, script, expectations) values ($1, $2, $3, 'G', $4, 'en-IN', '{"utterances":["my son has asthma"]}', '[]')`, [g, s.tenantId, s.agentId, from]);
  await db.query(`insert into failure_clusters (id, tenant_id, agent_id, mission, type, topic) values ($1, $2, $3, 'invite_visit', 'goal_drift', 'Lakshmi asked twice')`, [cluster, s.tenantId, s.agentId]);
  await db.query(`insert into failure_cluster_items (tenant_id, cluster_id, call_id, person_key, severity, occurred_at) values ($1, $2, $3, 'p', 1, now())`, [s.tenantId, cluster, callId]);
  await db.query(
    `insert into improvement_proposals (id, tenant_id, agent_id, cluster_id, kind, title, rationale, patch, base_version_id) values ($1, $2, $3, $4, 'prompt_patch', 'T', 'Lakshmi wanted a time', '{"kind":"prompt_patch","node_id":"n","goal":"Ask Lakshmi"}', $5)`,
    [proposal, s.tenantId, s.agentId, cluster, s.agentVersionId]);
  const result = (g: string) => ({ golden_id: g, arm: 'base', repeat: 1, passed: true, failed_expectations: [], violations: [], score: 90, transcript: [{ role: 'customer', text: 'my son has asthma' }] });
  await db.query(`insert into regression_runs (tenant_id, proposal_id, base_version_id, candidate_version_id, status, results) values ($1, $2, $3, $3, 'passed', $4)`,
    [s.tenantId, proposal, s.agentVersionId, JSON.stringify([result(golden), result(other)])]);

  await eraseLead(fakeDeps({ db }), s.tenantId, leadId);

  assert.deepEqual((await db.query<{ id: string }>(`select id from golden_calls where tenant_id = $1`, [s.tenantId])).map((g) => g.id), [other]);
  const [run] = await db.query<{ results: Array<{ transcript: unknown[]; passed: boolean }> }>(`select results from regression_runs where proposal_id = $1`, [proposal]);
  assert.deepEqual(run!.results.map((r) => [r.transcript.length, r.passed]), [[0, true], [1, true]]);
  const [left] = await db.query<{ t: string }>(`select p.rationale || p.patch::text || c.topic as t from improvement_proposals p join failure_clusters c on c.id = p.cluster_id where p.id = $1`, [proposal]);
  assert.doesNotMatch(left!.t, /Lakshmi/);
});
