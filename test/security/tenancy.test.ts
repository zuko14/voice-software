import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import WebSocket from 'ws';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import type { Db } from '../../src/db/client.ts';
import { extractSections } from '../../src/knowledge/extract.ts';
import { prepare } from '../../src/leads/image.ts';
import { readTable } from '../../src/leads/csv.ts';
import { decrypt, encrypt, hmacHex, rotateEncryptionKey, sha256Hex } from '../../src/lib/crypto.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { createSafeFetch } from '../../src/lib/http.ts';
import { createLog, log } from '../../src/lib/log.ts';
import { deliverWebhook } from '../../src/omni/webhooks.ts';
import { loadSecret, plivoLogin } from '../../src/telephony/accounts.ts';
import { plivoSignature } from '../../src/telephony/plivo-signature.ts';
import { signStream, verifyStream } from '../../src/telephony/stream-token.ts';
import { whatsappVerifyToken } from '../../src/api/routes/hooks-whatsapp.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { runAction } from '../../src/voice/tools/run-action.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

function buildMinimalZipWithCentralSize(fileName: string, compressedBody: Buffer, declaredUncompressedSize: number): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt32LE(compressedBody.length, 18);
  localHeader.writeUInt32LE(declaredUncompressedSize >>> 0, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressedBody.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressedBody.length, 20);
  cdHeader.writeUInt32LE(declaredUncompressedSize >>> 0, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, compressedBody, cdHeader, eocd]);
}

let db: Db;
let deps: ReturnType<typeof fakeDeps>;
let webApp: FastifyInstance;
let tA: Awaited<ReturnType<typeof seedTenant>>;
let tB: Awaited<ReturnType<typeof seedTenant>>;
let hdrA: Record<string, string>;
let hdrB: Record<string, string>;

// Seeded Tenant A IDs for cross-tenant testing
let draftAgentId: string;
let docId: string;
let chunkId: string;
let batchId: string;
let ocrRowId: string;
let leadSourceId: string;
let campaignId: string;
let callId: string;
let calendarId: string;
let apptId: string;
let msgTplId: string;
let whEndpointId: string;
let whDeliveryId: string;
let taskId: string;
let automationId: string;
let actionId: string;
let chatId: string;
let proposalId: string;
let goldenId: string;
let creditReqId: string;

before(async () => {
  log.level = 'silent';
  db = await makeDb();
  deps = fakeDeps({ db });
  tA = await seedTenant(db);
  tB = await seedTenant(db);

  const [scale] = await db.query<{ id: string }>(`select id from plans where key = 'scale'`);
  await db.query(`select app.assign_plan($1, $2)`, [tA.tenantId, scale!.id]);
  await db.query(`select app.assign_plan($1, $2)`, [tB.tenantId, scale!.id]);

  const tpl = getTemplate('education')!;
  const spec = structuredClone(tpl.spec);
  for (const t of [tA, tB]) {
    const newVerId = randomUUID();
    await db.query(
      `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4::jsonb, 'h-sec')`,
      [newVerId, t.tenantId, t.agentId, JSON.stringify(spec)],
    );
    await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, t.agentId]);
    await db.query(`delete from agent_versions where id = $1`, [t.agentVersionId]);
    t.agentVersionId = newVerId;
  }

  hdrA = { authorization: `Bearer ${deps.fake.signIn(tA.adminId)}`, 'x-tenant-id': tA.tenantId };
  hdrB = { authorization: `Bearer ${deps.fake.signIn(tB.adminId)}`, 'x-tenant-id': tB.tenantId };

  // Seed all resource types in Tenant A
  draftAgentId = tA.agentId;
  docId = (await db.query<{ id: string }>(
    `insert into knowledge_documents(tenant_id, agent_id, kind, title, status, created_by)
     values($1, $2, 'text', 'Doc A', 'ready', $3) returning id`,
    [tA.tenantId, tA.agentId, tA.adminId],
  ))[0]!.id;
  chunkId = (await db.query<{ id: string }>(
    `insert into knowledge_chunks(tenant_id, agent_id, document_id, class, topic, content, approved_at)
     values($1, $2, $3, 'verified', 'fee', 'Rs 5000', now()) returning id`,
    [tA.tenantId, tA.agentId, docId],
  ))[0]!.id;
  batchId = (await db.query<{ id: string }>(
    `insert into lead_batches(tenant_id, source, label, consent_basis, consent_note, status, created_by)
     values($1, 'manual', 'Batch A', 'explicit', 'ok', 'ready', $2) returning id`,
    [tA.tenantId, tA.adminId],
  ))[0]!.id;
  ocrRowId = (await db.query<{ id: string }>(
    `insert into ocr_extractions(tenant_id, batch_id, image_path, row_index, raw_text, phone_candidate, name, confidence, status)
     values($1, $2, 'p/img.jpg', 0, 'Ravi 9876543210', '9876543210', 'Ravi', 0.7, 'needs_review') returning id`,
    [tA.tenantId, batchId],
  ))[0]!.id;
  leadSourceId = (await db.query<{ id: string }>(
    `insert into lead_sources(tenant_id, kind, label, token_hash)
     values($1, 'generic', 'Src A', $2) returning id`,
    [tA.tenantId, sha256Hex('tok-src-a-' + randomUUID())],
  ))[0]!.id;
  campaignId = (await db.query<{ id: string }>(
    `insert into campaigns(tenant_id, name, purpose, agent_id, mission, phone_number_id, status)
     values($1, 'Camp A', 'promotional', $2, 'enroll', $3, 'paused') returning id`,
    [tA.tenantId, tA.agentId, tA.numberId],
  ))[0]!.id;
  callId = (await db.query<{ id: string }>(
    `insert into calls(tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec)
     values($1, 'outbound', $2, $3, $4, $5, $6, 'enroll', '+919876543210', 'completed', 40) returning id`,
    [tA.tenantId, tA.leadIds[0], tA.agentId, tA.agentVersionId, tA.numberId, tA.accountId],
  ))[0]!.id;
  await db.query(
    `insert into call_evaluations(tenant_id, call_id, agent_version_id, rubric_version, overall, goal_met, scores, judge_model)
     values($1, $2, $3, 1, 85, true, '{"goal":4,"accuracy":4,"listening":3,"naturalness":3,"objection":3,"language":4}'::jsonb, 'deterministic')`,
    [tA.tenantId, callId, tA.agentVersionId],
  );
  calendarId = (await db.query<{ id: string }>(
    `insert into calendars(tenant_id, name, timezone, slot_minutes, weekly_hours)
     values($1, 'Cal A', 'Asia/Kolkata', 30, '{"1":[["09:00","17:00"]]}'::jsonb) returning id`,
    [tA.tenantId],
  ))[0]!.id;
  apptId = (await db.query<{ id: string }>(
    `insert into appointments(tenant_id, calendar_id, lead_id, starts_at, status)
     values($1, $2, $3, '2026-12-20T05:00:00Z', 'confirmed') returning id`,
    [tA.tenantId, calendarId, tA.leadIds[0]],
  ))[0]!.id;
  msgTplId = (await db.query<{ id: string }>(
    `insert into message_templates(tenant_id, channel, name, language, body, variables)
     values($1, 'whatsapp', 'tpl_a', 'en', 'Hello {{1}}', array['name']) returning id`,
    [tA.tenantId],
  ))[0]!.id;
  const whSecId = (await db.query<{ id: string }>(
    `insert into secrets(tenant_id, kind, ciphertext, hint) values($1, 'webhook_signing', $2, '9999') returning id`,
    [tA.tenantId, encrypt('whsec_secret_a_9999', deps.env.ENCRYPTION_KEY)],
  ))[0]!.id;
  whEndpointId = (await db.query<{ id: string }>(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled)
     values($1, 'https://crm-a.example.test/wh', array['call.completed'], $2, true) returning id`,
    [tA.tenantId, whSecId],
  ))[0]!.id;
  whDeliveryId = (await db.query<{ id: string }>(
    `insert into webhook_deliveries(tenant_id, endpoint_id, event, payload, status)
     values($1, $2, 'call.completed', '{}'::jsonb, 'failed') returning id`,
    [tA.tenantId, whEndpointId],
  ))[0]!.id;
  taskId = (await db.query<{ id: string }>(
    `insert into tasks(tenant_id, kind, title, lead_id, status)
     values($1, 'callback', 'Call back A', $2, 'open') returning id`,
    [tA.tenantId, tA.leadIds[0]],
  ))[0]!.id;
  automationId = (await db.query<{ id: string }>(
    `insert into automations(tenant_id, name, trigger, config, campaign_id, enabled)
     values($1, 'Auto A', 'stage_reached', '{"trigger":"stage_reached","stage":"interested","minutes":10}'::jsonb, $2, true) returning id`,
    [tA.tenantId, campaignId],
  ))[0]!.id;
  const actSecId = (await db.query<{ id: string }>(
    `insert into secrets(tenant_id, kind, ciphertext, hint) values($1, 'custom_action', $2, '4444') returning id`,
    [tA.tenantId, encrypt('Bearer action_secret_token_4444', deps.env.ENCRYPTION_KEY)],
  ))[0]!.id;
  actionId = (await db.query<{ id: string }>(
    `insert into custom_actions(tenant_id, key, description, method, url, secret_id, params, reply_map, changes_data, enabled)
     values($1, 'act_a', 'Action A', 'GET', 'https://api-a.example.test/check', $2, '[]'::jsonb, '{"ok":"ok"}'::jsonb, false, true) returning id`,
    [tA.tenantId, actSecId],
  ))[0]!.id;
  chatId = (await db.query<{ id: string }>(
    `insert into chats(tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values($1, $2, $3, 'enroll', 'agent', $4) returning id`,
    [tA.tenantId, tA.leadIds[0], tA.agentId, deps.now()],
  ))[0]!.id;
  proposalId = (await db.query<{ id: string }>(
    `insert into improvement_proposals(tenant_id, agent_id, kind, title, rationale, patch, base_version_id, status, needs_fact)
     values($1, $2, 'ask_admin_fact', 'Prop A', 'Why', '{"kind":"ask_admin_fact","question":"Q?","topic":"t","asked_count":3}'::jsonb, $3, 'awaiting_approval', true) returning id`,
    [tA.tenantId, tA.agentId, tA.agentVersionId],
  ))[0]!.id;
  goldenId = (await db.query<{ id: string }>(
    `insert into golden_calls(tenant_id, agent_id, name, mode, language, script, expectations, critical, enabled)
     values($1, $2, 'Golden A', 'scripted', 'en-IN', '{"lead":{},"mission":"enroll","direction":"outbound","now":"2026-12-15T07:00:00Z","utterances":["hi"],"max_turns":5}'::jsonb, '[{"type":"max_turns","value":5}]'::jsonb, false, true) returning id`,
    [tA.tenantId, tA.agentId],
  ))[0]!.id;
  creditReqId = (await db.query<{ id: string }>(
    `insert into credit_requests(tenant_id, requested_by, credits, note, status)
     values($1, $2, 1000, 'Need more', 'open') returning id`,
    [tA.tenantId, tA.adminId],
  ))[0]!.id;

  webApp = buildServer(deps, { checkReplies: true });
  await webApp.ready();
});

after(async () => {
  await webApp?.close();
});

test('cross-tenant isolation: no ID or storage path of tenant A works in tenant B for any route', async () => {
  const crossTenantCalls: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; body?: Record<string, unknown> }> = [
    { method: 'PATCH', url: `/api/v1/members/${tA.supervisorId}`, body: { role: 'viewer' } },
    { method: 'PATCH', url: `/api/v1/numbers/${tA.numberId}/routing`, body: { inbound_agent_id: null, transfer_to_e164: null } },
    { method: 'DELETE', url: `/api/v1/credits/requests/${creditReqId}` },
    { method: 'GET', url: `/api/v1/agents/${draftAgentId}` },
    { method: 'PATCH', url: `/api/v1/agents/${draftAgentId}`, body: { name: 'Stolen' } },
    { method: 'GET', url: `/api/v1/agents/${draftAgentId}/versions` },
    { method: 'PATCH', url: `/api/v1/agents/${draftAgentId}/draft`, body: { spec: getTemplate('education')!.spec, base_hash: 'h-sec' } },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/draft-help`, body: { kind: 'job', text: 'remind parents about fees' } },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/publish` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/rollback`, body: { version_id: tA.agentVersionId, reason: 'revert test' } },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/preview-turn`, body: { version_id: tA.agentVersionId, mission: 'invite_visit', history: [], utterance: 'hi', language: 'en-IN', fields: {} } },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/web-call`, body: { version_id: tA.agentVersionId, mission: 'invite_visit', language: 'en-IN' } },
    { method: 'GET', url: `/api/v1/agents/${draftAgentId}/documents` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/documents`, body: { kind: 'text', title: 'X', text: 'Hello' } },
    { method: 'DELETE', url: `/api/v1/documents/${docId}` },
    { method: 'GET', url: `/api/v1/agents/${draftAgentId}/chunks` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/chunks`, body: { topic: 't', content: 'c', class: 'verified', triggers: [], approve: false } },
    { method: 'PATCH', url: `/api/v1/chunks/${chunkId}`, body: { topic: 't', content: 'c', class: 'verified', triggers: [], approve: false } },
    { method: 'DELETE', url: `/api/v1/chunks/${chunkId}` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/search`, body: { q: 'fee', language: 'en-IN' } },
    { method: 'GET', url: `/api/v1/lead-batches/${batchId}/rows` },
    { method: 'GET', url: `/api/v1/lead-batches/${batchId}/rejected` },
    { method: 'POST', url: `/api/v1/ocr-rows/${ocrRowId}/decision`, body: { action: 'reject' } },
    { method: 'GET', url: `/api/v1/leads/${tA.leadIds[0]}` },
    { method: 'PATCH', url: `/api/v1/leads/${tA.leadIds[0]}`, body: { name: 'Stolen' } },
    { method: 'PATCH', url: `/api/v1/lead-sources/${leadSourceId}`, body: { label: 'Stolen' } },
    { method: 'GET', url: `/api/v1/campaigns/${campaignId}` },
    { method: 'PATCH', url: `/api/v1/campaigns/${campaignId}`, body: { name: 'C', mission: 'invite_visit', agent_id: tB.agentId, phone_number_id: tB.numberId, max_concurrent: 2, timezone: 'Asia/Kolkata', window_start: '10:00', window_end: '18:00', days_of_week: [1], retry_policy: { max_attempts: 3, no_answer_min: [30], busy_min: [15], failed_min: [10] }, starts_at: null, ends_at: null, audience: {} } },
    { method: 'POST', url: `/api/v1/campaigns/${campaignId}/action`, body: { action: 'cancel' } },
    { method: 'GET', url: `/api/v1/calls/${callId}` },
    { method: 'PATCH', url: `/api/v1/calls/${callId}/fields`, body: { fields: { name: 'X' } } },
    { method: 'GET', url: `/api/v1/calls/${callId}/commands` },
    { method: 'POST', url: `/api/v1/calls/${callId}/commands`, body: { command: 'hangup' } },
    { method: 'POST', url: `/api/v1/calls/${callId}/verdict`, body: { verdict: 'agree', note: '' } },
    { method: 'PATCH', url: `/api/v1/calendars/${calendarId}`, body: { name: 'Cal', timezone: 'Asia/Kolkata', slot_minutes: 30, capacity: 1, weekly_hours: { '1': [['09:00', '17:00']] }, closed_dates: [] } },
    { method: 'GET', url: `/api/v1/calendars/${calendarId}/slots?from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z` },
    { method: 'PATCH', url: `/api/v1/appointments/${apptId}`, body: { status: 'canceled' } },
    { method: 'PATCH', url: `/api/v1/message-templates/${msgTplId}`, body: { channel: 'whatsapp', name: 'x', language: 'en', body: 'hi', variables: [], dlt_template_id: null } },
    { method: 'DELETE', url: `/api/v1/message-templates/${msgTplId}` },
    { method: 'PATCH', url: `/api/v1/webhooks/${whEndpointId}`, body: { url: 'https://crm.example.test/h', events: ['call.completed'], enabled: false } },
    { method: 'GET', url: `/api/v1/webhooks/${whEndpointId}/deliveries` },
    { method: 'POST', url: `/api/v1/webhooks/${whEndpointId}/test` },
    { method: 'POST', url: `/api/v1/webhook-deliveries/${whDeliveryId}/resend` },
    { method: 'PATCH', url: `/api/v1/tasks/${taskId}`, body: { status: 'done' } },
    { method: 'PATCH', url: `/api/v1/automations/${automationId}`, body: { name: 'A', campaign_id: campaignId, enabled: false, config: { trigger: 'stage_reached', stage: 'interested', minutes: 10 } } },
    { method: 'DELETE', url: `/api/v1/automations/${automationId}` },
    { method: 'PATCH', url: `/api/v1/actions/${actionId}`, body: { key: 'a', description: 'desc long enough', method: 'GET', url: 'https://api.example.test/x', auth: null, params: [], reply_map: { ok: 'ok' }, changes_data: false, enabled: false } },
    { method: 'DELETE', url: `/api/v1/actions/${actionId}` },
    { method: 'POST', url: `/api/v1/actions/${actionId}/test`, body: { values: {} } },
    { method: 'GET', url: `/api/v1/chats/${chatId}` },
    { method: 'PATCH', url: `/api/v1/chats/${chatId}`, body: { status: 'closed' } },
    { method: 'POST', url: `/api/v1/chats/${chatId}/messages`, body: { text: 'hijack' } },
    { method: 'POST', url: `/api/v1/proposals/${proposalId}/decision`, body: { action: 'reject', reason: 'cross tenant' } },
    { method: 'GET', url: `/api/v1/agents/${draftAgentId}/golden` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/golden`, body: { name: 'G', mode: 'scripted', language: 'en-IN', script: { lead: {}, mission: 'invite_visit', direction: 'outbound', now: '2026-12-15T07:00:00Z', utterances: ['hi'], max_turns: 5 }, expectations: [{ type: 'max_turns', value: 5 }], critical: false, enabled: true } },
    { method: 'PATCH', url: `/api/v1/golden/${goldenId}`, body: { name: 'G', mode: 'scripted', language: 'en-IN', script: { lead: {}, mission: 'invite_visit', direction: 'outbound', now: '2026-12-15T07:00:00Z', utterances: ['hi'], max_turns: 5 }, expectations: [{ type: 'max_turns', value: 5 }], critical: false, enabled: true } },
    { method: 'DELETE', url: `/api/v1/golden/${goldenId}` },
    { method: 'POST', url: `/api/v1/agents/${draftAgentId}/golden/from-call`, body: { call_id: callId, name: 'G' } },
    // Cross-tenant IDs in body fields
    { method: 'POST', url: '/api/v1/calls', body: { agent_id: tA.agentId, mission: 'invite_visit', phone_number_id: tB.numberId, phone: '+919876543210', consent_basis: 'explicit', consent_note: 'explicit consent' } },
    { method: 'POST', url: '/api/v1/calls', body: { agent_id: tB.agentId, mission: 'invite_visit', phone_number_id: tA.numberId, phone: '+919876543210', consent_basis: 'explicit', consent_note: 'explicit consent' } },
    { method: 'POST', url: '/api/v1/campaigns', body: { name: 'Cross', mission: 'invite_visit', agent_id: tA.agentId, phone_number_id: tB.numberId, max_concurrent: 2, timezone: 'Asia/Kolkata', window_start: '10:00', window_end: '18:00', days_of_week: [1], retry_policy: { max_attempts: 3, no_answer_min: [30], busy_min: [15], failed_min: [10] }, starts_at: null, ends_at: null, audience: {} } },
    { method: 'POST', url: '/api/v1/appointments', body: { calendar_id: calendarId, starts_at: '2026-12-20T06:00:00Z', phone: '+919876543210', name: 'Test' } },
    { method: 'POST', url: '/api/v1/automations', body: { name: 'Cross', campaign_id: campaignId, enabled: true, config: { trigger: 'stage_reached', stage: 'interested', minutes: 10 } } },
    { method: 'POST', url: '/api/v1/lead-sources', body: { kind: 'generic', label: 'Cross', campaign_id: campaignId, field_map: {} } },
    { method: 'POST', url: `/api/v1/agents/${tB.agentId}/golden/from-call`, body: { call_id: callId, name: 'Cross' } },
    { method: 'PATCH', url: `/api/v1/leads/${tB.leadIds[0]}`, body: { assigned_to: tA.supervisorId } },
  ];

  for (const c of crossTenantCalls) {
    const res = await webApp.inject({ method: c.method, url: c.url, headers: hdrB, payload: c.body });
    const body = res.json() as { error?: { message?: string } };
    const isHandlerReject = res.statusCode === 422 && body.error?.message !== 'Some fields are not valid';
    assert.ok(res.statusCode === 404 || res.statusCode === 400 || res.statusCode === 403 || isHandlerReject,
      `Cross-tenant leak on ${c.method} ${c.url} (${JSON.stringify(c.body)}): got ${res.statusCode} ${res.body}`);
  }

  // Storage path belonging to Tenant A cannot be referenced by Tenant B
  const pdfPathA = `${tA.tenantId}/secret-doc.pdf`;
  await deps.storage.put('knowledge', pdfPathA, Buffer.from('%PDF-1.4\nhello'), 'application/pdf');
  const docCross = await webApp.inject({
    method: 'POST',
    url: `/api/v1/agents/${tB.agentId}/documents`,
    headers: hdrB,
    payload: { kind: 'pdf', title: 'Stolen PDF', storage_path: pdfPathA },
  });
  assert.equal(docCross.statusCode, 422);

  const csvPathA = `${tA.tenantId}/secret-leads.csv`;
  await deps.storage.put('lead-uploads', csvPathA, Buffer.from('phone,name\n9876543210,Ravi\n'), 'text/csv');
  const prevCross = await webApp.inject({
    method: 'POST',
    url: '/api/v1/lead-batches/preview',
    headers: hdrB,
    payload: { storage_path: csvPathA },
  });
  assert.equal(prevCross.statusCode, 422);
});

test('secrets never appear in replies, errors, or captured logs', async () => {
  const logLines: string[] = [];
  const cap = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const testLog = createLog(cap);

  const plivoSecret = 'plivo_super_secret_token_999999';
  const waAccessSecret = 'wa_access_secret_token_888888';
  const waAppSecret = 'wa_app_secret_777777';
  const metaSecret = 'meta_app_secret_666666';
  const metaPageToken = 'meta_page_token_555555';
  const actionSecret = 'Bearer custom_action_secret_444444';

  const ownerId = randomUUID();
  await db.query(`insert into auth.users(id, email) values($1, 'sec-owner@example.test')`, [ownerId]);
  await db.query(`insert into platform_admins(user_id, role) values($1, 'owner')`, [ownerId]);
  const ownerHdr = { authorization: `Bearer ${deps.fake.signIn(ownerId, { aal: 'aal2' })}` };

  const accRes = await webApp.inject({
    method: 'POST',
    url: '/api/v1/owner/telephony-accounts',
    headers: ownerHdr,
    payload: { tenant_id: tA.tenantId, label: 'Sec Plivo', auth_id: 'MASEC1234567890', auth_token: plivoSecret, max_concurrent_calls: 10, calls_per_second: 2, series_max: { '140': 10 } },
  });
  assert.equal(accRes.statusCode, 200);

  await webApp.inject({
    method: 'POST',
    url: '/api/v1/integrations',
    headers: hdrA,
    payload: { kind: 'whatsapp_cloud', phone_number_id: '9988776655', access_token: waAccessSecret, app_secret: waAppSecret },
  });
  await webApp.inject({
    method: 'POST',
    url: '/api/v1/lead-sources',
    headers: hdrA,
    payload: { kind: 'meta_lead_ads', label: 'Sec Meta', campaign_id: null, field_map: {}, app_secret: metaSecret, page_access_token: metaPageToken },
  });
  await webApp.inject({
    method: 'POST',
    url: '/api/v1/actions',
    headers: hdrA,
    payload: { key: 'sec_act', description: 'Sec', method: 'GET', url: 'https://crm.example.test/x', auth: { header: 'Authorization', value: actionSecret }, params: [], reply_map: { ok: 'ok' }, changes_data: false, enabled: true },
  });

  // Read back all list/detail routes and scan replies + logs
  const readUrls: Array<{ url: string; headers: Record<string, string> }> = [
    { url: '/api/v1/owner/telephony-accounts', headers: ownerHdr },
    { url: '/api/v1/integrations', headers: hdrA },
    { url: '/api/v1/lead-sources', headers: hdrA },
    { url: '/api/v1/webhooks', headers: hdrA },
    { url: '/api/v1/actions', headers: hdrA },
    { url: '/api/v1/audit', headers: hdrA },
    { url: '/api/v1/owner/audit', headers: ownerHdr },
    { url: '/config.json', headers: {} },
  ];

  testLog.info({ phone: '+919876543210', from: '+919123456789' }, 'audit_check');

  const secretStrings = [
    plivoSecret,
    waAccessSecret,
    waAppSecret,
    metaSecret,
    metaPageToken,
    actionSecret,
    deps.env.ENCRYPTION_KEY,
    deps.env.STREAM_SIGNING_KEY,
    deps.env.SUPABASE_SERVICE_ROLE_KEY,
    deps.env.OPENROUTER_API_KEY,
    deps.env.SARVAM_API_KEY,
    deps.env.DEEPGRAM_API_KEY,
  ];

  for (const r of readUrls) {
    const res = await webApp.inject({ method: 'GET', url: r.url, headers: r.headers });
    assert.equal(res.statusCode, 200);
    for (const s of secretStrings) {
      assert.ok(!res.body.includes(s), `Secret leaked in GET ${r.url}`);
    }
  }

  const allLogs = logLines.join('\n');
  for (const s of secretStrings) assert.ok(!allLogs.includes(s), 'Secret leaked in logs');
  assert.ok(!allLogs.includes('9876543210') && !allLogs.includes('9123456789'), 'Full phone leaked in logs');

  // loadEnv never prints env values on validation failure
  assert.throws(
    () => loadEnv({ SERVICE: 'web', ENCRYPTION_KEY: 'too-short-secret-value-xyz' }),
    (e: Error) => !e.message.includes('too-short-secret-value-xyz'),
  );
});

test('SSRF protection: safeFetch, website import, webhook delivery, and custom action refuse every private/local/metadata URL and redirect', async () => {
  const safeFetch = createSafeFetch({
    resolve: async (host) => {
      if (host === 'rebind.example.test') return ['127.0.0.1'];
      if (host === 'mixed.example.test') return ['93.184.216.34', '10.0.0.1'];
      return ['93.184.216.34'];
    },
  });

  const ssrfUrls = [
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://localhost/admin',
    'http://sub.localhost/',
    'http://rebind.example.test/',
    'http://mixed.example.test/',
    'file:///etc/passwd',
    'ftp://example.com/',
  ];

  for (const url of ssrfUrls) {
    await assert.rejects(() => safeFetch(url), { code: 'validation_failed' }, `safeFetch allowed ${url}`);
    await assert.rejects(
      () => extractSections({ kind: 'url', url }, { fetch: safeFetch }),
      { code: 'unsupported_file' },
      `extractSections allowed ${url}`,
    );
  }

  // Redirect to metadata IP from a public local server is blocked
  const { createServer } = await import('node:http');
  const srv = createServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  const allowLocalPublic = createSafeFetch({
    resolve: async (h) => (h === 'public.example.test' ? ['127.0.0.1'] : ['169.254.169.254']),
    allowIps: ['127.0.0.1'],
  });
  try {
    await assert.rejects(() => allowLocalPublic(`http://public.example.test:${port}/`), { code: 'validation_failed' });
  } finally {
    srv.close();
  }

  // Webhook delivery refuses SSRF endpoint (DNS rebinding to 127.0.0.1)
  const [ssrfEp] = await db.query<{ id: string }>(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled)
     select $1, 'https://rebind.example.test/latest', array['call.completed'], secret_id, true
       from webhook_endpoints where id = $2 returning id`,
    [tA.tenantId, whEndpointId],
  );
  const [ssrfDel] = await db.query<{ id: string }>(
    `insert into webhook_deliveries(tenant_id, endpoint_id, event, payload, status)
     values($1, $2, 'call.completed', '{}'::jsonb, 'pending') returning id`,
    [tA.tenantId, ssrfEp!.id],
  );
  await assert.rejects(() => deliverWebhook(deps, ssrfDel!.id, { fetchFn: safeFetch }));

  // Custom action refuses SSRF URL (DNS rebinding to 127.0.0.1)
  await db.query(
    `insert into custom_actions(tenant_id, key, description, method, url, params, reply_map, changes_data, enabled)
     values($1, 'ssrf_act', 'SSRF test action', 'GET', 'https://rebind.example.test/latest', '[]'::jsonb, '{"ok":"ok"}'::jsonb, false, true)`,
    [tA.tenantId],
  );
  const actRes = await runAction(deps, {
    tenantId: tA.tenantId,
    callId: null,
    callerPhone: null,
    key: 'ssrf_act',
    args: {},
    fields: {},
    fetchFn: safeFetch,
  });
  assert.equal(actRes.ok, false);
});

test('Plivo request with copied signature for another body, address, or account is refused (403)', async () => {
  const voice = buildVoiceServer(deps);
  await voice.app.ready();
  try {
    const tokenA = 'plivo_token_a_1234567890';
    const tokenB = 'plivo_token_b_0987654321';
    const [secB] = await db.query<{ id: string }>(
      `insert into secrets(tenant_id, kind, ciphertext, hint) values($1, 'plivo', $2, '4321') returning id`,
      [tB.tenantId, encrypt(JSON.stringify({ auth_token: tokenB }), deps.env.ENCRYPTION_KEY)],
    );
    const [accB] = await db.query<{ id: string }>(
      `insert into telephony_accounts(tenant_id, label, auth_id, secret_id) values($1, 'B2', 'MAB21234567890', $2) returning id`,
      [tB.tenantId, secB!.id],
    );
    // Update tA's secret to valid encrypted json
    await db.query(
      `update secrets set ciphertext = $2 where id = (select secret_id from telephony_accounts where id = $1)`,
      [tA.accountId, encrypt(JSON.stringify({ auth_token: tokenA }), deps.env.ENCRYPTION_KEY)],
    );

    const path = `/plivo/${tA.accountId}/answer?c=${callId}`;
    const fullUrl = new URL(path, deps.env.PUBLIC_VOICE_URL).href;
    const params = { CallUUID: 'u-sig-1', From: '919876543210', To: '911400000001' };
    const nonce = 'nonce-123';
    const sig = plivoSignature({ token: tokenA, method: 'POST', url: fullUrl, params, nonce });
    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'x-plivo-signature-v3': sig,
      'x-plivo-signature-v3-nonce': nonce,
    };

    // Valid signature on original account + path + body works
    const ok = await voice.app.inject({ method: 'POST', url: path, headers, payload: new URLSearchParams(params).toString() });
    assert.equal(ok.statusCode, 200);

    // Copied signature with changed body -> 403
    const badBody = await voice.app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: new URLSearchParams({ ...params, From: '919999999999' }).toString(),
    });
    assert.equal(badBody.statusCode, 403);

    // Copied signature with changed address/path -> 403
    const badPath = await voice.app.inject({
      method: 'POST',
      url: `/plivo/${tA.accountId}/hangup?c=${callId}`,
      headers,
      payload: new URLSearchParams(params).toString(),
    });
    assert.equal(badPath.statusCode, 403);

    // Copied signature with changed query -> 403
    const badQuery = await voice.app.inject({
      method: 'POST',
      url: `/plivo/${tA.accountId}/answer?c=${randomUUID()}`,
      headers,
      payload: new URLSearchParams(params).toString(),
    });
    assert.equal(badQuery.statusCode, 403);

    // Copied signature with another account -> 403
    const badAcc = await voice.app.inject({
      method: 'POST',
      url: `/plivo/${accB!.id}/answer?c=${callId}`,
      headers,
      payload: new URLSearchParams(params).toString(),
    });
    assert.equal(badAcc.statusCode, 403);
  } finally {
    await voice.close();
  }
});

test('malicious uploads: renamed .exe, SVG with <script>, and decompression bombs are rejected', async () => {
  const exeBytes = Buffer.from('MZ\x90\x00\x03\x00\x00\x00This program cannot be run in DOS mode.');
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><script>alert(1)</script><rect width="100" height="100"/></svg>');

  // 1. Knowledge PDF rejects .exe and SVG and removes them from storage
  for (const [label, buf] of [['exe', exeBytes], ['svg', svgBytes]] as const) {
    const p = `${tA.tenantId}/bad-${label}.pdf`;
    await deps.storage.put('knowledge', p, buf, 'application/pdf');
    const res = await webApp.inject({
      method: 'POST',
      url: `/api/v1/agents/${tA.agentId}/documents`,
      headers: hdrA,
      payload: { kind: 'pdf', title: `Bad ${label}`, storage_path: p },
    });
    assert.equal(res.statusCode, 415, `PDF upload accepted ${label}`);
    assert.equal(await deps.storage.get('knowledge', p), null, `Malicious ${label} was not removed from storage`);
  }

  // 2. Photo upload (POST /lead-batches source='photo') and prepare() reject .exe and SVG
  for (const [label, buf] of [['exe', exeBytes], ['svg', svgBytes]] as const) {
    const p = `${tA.tenantId}/bad-${label}.jpg`;
    await deps.storage.put('lead-uploads', p, buf, 'image/jpeg');
    const res = await webApp.inject({
      method: 'POST',
      url: '/api/v1/lead-batches',
      headers: hdrA,
      payload: { source: 'photo', label: `Bad ${label}`, storage_paths: [p], consent_basis: 'explicit', consent_note: 'test' },
    });
    assert.equal(res.statusCode, 415, `Photo batch accepted ${label}`);
    await assert.rejects(() => prepare(buf), { code: 'unsupported_file' }, `prepare() accepted ${label}`);
  }

  // 3. CSV upload & preview reject renamed .exe, UTF-8 SVG, and UTF-16LE SVG
  const utf16Svg = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svgBytes.toString('utf8'), 'utf16le')]);
  for (const [label, buf] of [['exe', exeBytes], ['svg', svgBytes], ['svg-utf16', utf16Svg]] as const) {
    const p1 = `${tA.tenantId}/bad-prev-${label}.csv`;
    const p2 = `${tA.tenantId}/bad-batch-${label}.csv`;
    await deps.storage.put('lead-uploads', p1, buf, 'text/csv');
    await deps.storage.put('lead-uploads', p2, buf, 'text/csv');
    const prev = await webApp.inject({
      method: 'POST',
      url: '/api/v1/lead-batches/preview',
      headers: hdrA,
      payload: { storage_path: p1 },
    });
    assert.equal(prev.statusCode, 415, `CSV preview accepted ${label}`);
    const batch = await webApp.inject({
      method: 'POST',
      url: '/api/v1/lead-batches',
      headers: hdrA,
      payload: { source: 'csv', label: `Bad ${label}`, storage_paths: [p2], consent_basis: 'explicit', consent_note: 'test' },
    });
    assert.equal(batch.statusCode, 415, `CSV batch accepted ${label}`);
  }

  // 4. Image decompression bomb (> 40M pixels, tiny compressed PNG) rejected by both POST /lead-batches and prepare()
  const bombPng = await sharp({
    create: { width: 7000, height: 7000, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).png({ compressionLevel: 9 }).toBuffer();
  assert.ok(bombPng.length < 200_000);
  await assert.rejects(() => prepare(bombPng), { code: 'unsupported_file' });
  const bombImgPath = `${tA.tenantId}/bomb-img.png`;
  await deps.storage.put('lead-uploads', bombImgPath, bombPng, 'image/png');
  const bombImgBatch = await webApp.inject({
    method: 'POST',
    url: '/api/v1/lead-batches',
    headers: hdrA,
    payload: { source: 'photo', label: 'Bomb img', storage_paths: [bombImgPath], consent_basis: 'explicit', consent_note: 'test' },
  });
  assert.equal(bombImgBatch.statusCode, 415);

  // 5. XLSX ZIP decompression bombs (declared 200 MB OR forged-header lying 100 bytes while inflating 12 MB > 100x) rejected by preview & readTable
  const compressed = deflateRawSync(Buffer.from('<worksheet/>'));
  const xlsxBomb = buildMinimalZipWithCentralSize('xl/worksheets/sheet1.xml', compressed, 200 * 1024 * 1024);
  const bombPath = `${tA.tenantId}/bomb.xlsx`;
  await deps.storage.put('lead-uploads', bombPath, xlsxBomb, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const bombPrev = await webApp.inject({
    method: 'POST',
    url: '/api/v1/lead-batches/preview',
    headers: hdrA,
    payload: { storage_path: bombPath },
  });
  assert.ok(bombPrev.statusCode === 413 || bombPrev.statusCode === 415, `XLSX bomb returned ${bombPrev.statusCode}`);
  await assert.rejects(async () => {
    for await (const _ of readTable(xlsxBomb, 'xlsx')) {
      // should reject before inflating
    }
  });

  const forgedPayload = deflateRawSync(Buffer.alloc(12 * 1024 * 1024, 0x41));
  const forgedBomb = buildMinimalZipWithCentralSize('xl/worksheets/sheet1.xml', forgedPayload, 100);
  const forgedPath = `${tA.tenantId}/forged-bomb.xlsx`;
  await deps.storage.put('lead-uploads', forgedPath, forgedBomb, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const forgedPrev = await webApp.inject({
    method: 'POST',
    url: '/api/v1/lead-batches/preview',
    headers: hdrA,
    payload: { storage_path: forgedPath },
  });
  assert.equal(forgedPrev.statusCode, 413, `Forged-header XLSX bomb returned ${forgedPrev.statusCode}`);
  await assert.rejects(
    async () => {
      for await (const _ of readTable(forgedBomb, 'xlsx')) {
        // should reject via bounded inflate
      }
    },
    { code: 'payload_too_large' },
  );
});

test('replayed stream token (phone and web), webhook, and idempotency key are rejected or deduplicated', async () => {
  // 1. Replayed phone & web stream tokens on WS /media/:token
  const voice = buildVoiceServer(deps, {
    ttsFetch: async () => new Response(Buffer.alloc(320), { status: 200 }),
    openStt: () => ({
      send: () => {},
      close: () => {},
      switchLang: () => {},
    } as never),
  });
  await voice.listen(0, '127.0.0.1');
  const port = (voice.app.server.address() as AddressInfo).port;
  try {
    // Web-call token replay
    const webTokenRes = await webApp.inject({
      method: 'POST',
      url: `/api/v1/agents/${tA.agentId}/web-call`,
      headers: hdrA,
      payload: { version_id: tA.agentVersionId, mission: 'invite_visit', language: 'en-IN' },
    });
    assert.equal(webTokenRes.statusCode, 200);
    const tokenPart = (webTokenRes.json() as { url: string }).url.split('/media/')[1]!;

    const openAndStart = (tok: string) =>
      new Promise<{ closedCode: number | null; gotTurnOrState: boolean }>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/media/${tok}`);
        let gotTurnOrState = false;
        let settled = false;
        const done = (closedCode: number | null) => {
          if (settled) return;
          settled = true;
          resolve({ closedCode, gotTurnOrState });
        };
        ws.on('open', () => {
          ws.send(JSON.stringify({ event: 'start', start: { callId: 'c1', streamId: `s-${randomUUID()}` } }));
        });
        ws.on('message', (d) => {
          const msg = JSON.parse(d.toString()) as { event?: string };
          if (msg.event === 'state' || msg.event === 'turn') {
            gotTurnOrState = true;
            ws.close();
          }
        });
        ws.on('close', (code) => done(code));
        ws.on('error', () => done(1006));
        setTimeout(() => {
          if (!settled) {
            ws.close();
            done(null);
          }
        }, 1500);
      });

    const firstWeb = await openAndStart(tokenPart);
    assert.equal(firstWeb.gotTurnOrState, true, 'First web-call token use must start');
    const replayWeb = await openAndStart(tokenPart);
    assert.equal(replayWeb.gotTurnOrState, false, 'Replayed web-call token must be refused');
    assert.equal(replayWeb.closedCode, 1008);

    // Phone stream token replay (DB stream_id single-use lock)
    const [phoneCall] = await db.query<{ id: string }>(
      `insert into calls(tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status)
       values($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', '+919876543211', 'ringing') returning id`,
      [tA.tenantId, tA.leadIds[0], tA.agentId, tA.agentVersionId, tA.numberId, tA.accountId],
    );
    const phoneTok = signStream(deps.env.STREAM_SIGNING_KEY, phoneCall!.id, deps.now());
    const firstPhone = await openAndStart(phoneTok);
    assert.ok(firstPhone.closedCode !== 1008);
    const [claimedRow] = await db.query<{ stream_id: string | null }>(`select stream_id from calls where id = $1`, [phoneCall!.id]);
    assert.ok(claimedRow?.stream_id, 'First phone stream claimed stream_id');

    const replayPhone = await openAndStart(phoneTok);
    assert.equal(replayPhone.gotTurnOrState, false, 'Replayed phone stream token must be rejected');

    // Malformed percent-encoded /media/%E0%A4%A does not crash the voice server
    const malformed = await openAndStart('%E0%A4%A');
    assert.equal(malformed.gotTurnOrState, false);
  } finally {
    await voice.close();
  }

  // 2. Replayed webhooks: lead hook + WhatsApp hook
  const rawTok = 'replay_lead_tok_1234567890abcdef';
  const [ls] = await db.query<{ id: string }>(
    `insert into lead_sources(tenant_id, kind, label, token_hash, enabled)
     values($1, 'generic', 'Replay Src', $2, true) returning id`,
    [tA.tenantId, sha256Hex(rawTok)],
  );
  const hookBody = { phone: '9876500111', name: 'Replay Person', external_id: 'dup-ext-1' };
  for (let i = 0; i < 3; i++) {
    const r = await webApp.inject({ method: 'POST', url: `/hooks/leads/${rawTok}`, payload: hookBody });
    assert.equal(r.statusCode, 200);
  }
  const [srcCounts] = await db.query<{ counts: { found: number } }>(`select counts from lead_sources where id = $1`, [ls!.id]);
  assert.equal(srcCounts?.counts.found, 1, 'Replayed lead webhook counted once');

  const waPayload = {
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: '9988776655' },
          messages: [{ id: 'wamid.replay.1', from: '919876500222', type: 'text', text: { body: 'Hi' } }],
        },
      }],
    }],
  };
  const waRaw = JSON.stringify(waPayload);
  const waSig = `sha256=${hmacHex('wa_app_secret_777777', waRaw)}`;
  for (let i = 0; i < 3; i++) {
    const r = await webApp.inject({
      method: 'POST',
      url: '/hooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': waSig },
      payload: waRaw,
    });
    assert.equal(r.statusCode, 200);
  }
  const waMsgs = await db.query(`select 1 from chat_messages where tenant_id = $1 and provider_message_id = 'wamid.replay.1'`, [tA.tenantId]);
  assert.equal(waMsgs.length, 1, 'Replayed WhatsApp webhook stored once');

  // 3. Replayed Idempotency-Key: same body returns first reply; changed body returns 409 conflict
  const idemKey = `idem-${randomUUID()}`;
  const campBody = {
    name: 'Idem Camp',
    mission: 'invite_visit',
    agent_id: tA.agentId,
    phone_number_id: tA.numberId,
    max_concurrent: 2,
    timezone: 'Asia/Kolkata',
    window_start: '10:00',
    window_end: '18:00',
    days_of_week: [1],
    retry_policy: { max_attempts: 3, no_answer_min: [30], busy_min: [15], failed_min: [10] },
    starts_at: null,
    ends_at: null,
    audience: {},
  };
  const firstPost = await webApp.inject({
    method: 'POST',
    url: '/api/v1/campaigns',
    headers: { ...hdrA, 'idempotency-key': idemKey },
    payload: campBody,
  });
  assert.equal(firstPost.statusCode, 200);
  const secondPost = await webApp.inject({
    method: 'POST',
    url: '/api/v1/campaigns',
    headers: { ...hdrA, 'idempotency-key': idemKey },
    payload: campBody,
  });
  assert.equal(secondPost.statusCode, 200);
  assert.deepEqual(secondPost.json(), firstPost.json());
  const changedPost = await webApp.inject({
    method: 'POST',
    url: '/api/v1/campaigns',
    headers: { ...hdrA, 'idempotency-key': idemKey },
    payload: { ...campBody, name: 'Different Name' },
  });
  assert.equal(changedPost.statusCode, 409);
});

test('key rotation for ENCRYPTION_KEY and STREAM_SIGNING_KEY', async () => {
  const oldEncKey = deps.env.ENCRYPTION_KEY;
  const newEncKey = Buffer.alloc(32, 9).toString('base64');

  // Ensure every secret currently in DB is valid ciphertext under oldEncKey
  const badSecrets = await db.query<{ id: string; ciphertext: string }>(`select id, ciphertext from secrets`);
  for (const r of badSecrets) {
    try {
      decrypt(r.ciphertext, oldEncKey);
    } catch {
      await db.query(`update secrets set ciphertext = $2 where id = $1`, [r.id, encrypt(JSON.stringify({ auth_token: 'rotated_seed' }), oldEncKey)]);
    }
  }

  const rotatedCount = await rotateEncryptionKey(db, oldEncKey, newEncKey);
  assert.ok(rotatedCount >= 1);

  // Old key can no longer decrypt; new key decrypts cleanly through loadSecret and plivoLogin
  const afterRows = await db.query<{ id: string; ciphertext: string }>(`select id, ciphertext from secrets`);
  for (const r of afterRows) {
    assert.throws(() => decrypt(r.ciphertext, oldEncKey));
    assert.doesNotThrow(() => decrypt(r.ciphertext, newEncKey));
  }

  const newDeps = fakeDeps({ db, env: { ...deps.env, ENCRYPTION_KEY: newEncKey } });
  const loaded = await loadSecret<Record<string, unknown>>(newDeps, (await db.query<{ id: string }>(`select id from secrets where kind = 'plivo' limit 1`))[0]!.id);
  assert.ok(loaded);
  const login = await plivoLogin(newDeps, tA.accountId);
  assert.ok(login.authToken.length > 0);

  // Rotate back so shared deps.env remains valid for any subsequent operations
  await rotateEncryptionKey(db, newEncKey, oldEncKey);

  // Wrong old key rolls back atomically without corrupting any row
  const wrongKey = Buffer.alloc(32, 7).toString('base64');
  await assert.rejects(() => rotateEncryptionKey(db, wrongKey, newEncKey));
  const afterRollback = await db.query<{ id: string; ciphertext: string }>(`select id, ciphertext from secrets`);
  for (const r of afterRollback) {
    assert.doesNotThrow(() => decrypt(r.ciphertext, oldEncKey));
  }

  // STREAM_SIGNING_KEY rotation
  const oldStreamKey = deps.env.STREAM_SIGNING_KEY;
  const newStreamKey = 'rotated-stream-signing-key-2026-12-17';
  const now = deps.now();
  const tokOld = signStream(oldStreamKey, 'call-123', now);
  const tokNew = signStream(newStreamKey, 'call-123', now);

  assert.deepEqual(verifyStream(oldStreamKey, tokOld, now), { subject: 'call-123' });
  assert.equal(verifyStream(newStreamKey, tokOld, now), null, 'Old stream token must fail after STREAM_SIGNING_KEY rotation');
  assert.deepEqual(verifyStream(newStreamKey, tokNew, now), { subject: 'call-123' });
  assert.equal(verifyStream(oldStreamKey, tokNew, now), null);
  assert.notEqual(whatsappVerifyToken({ ...deps.env, STREAM_SIGNING_KEY: oldStreamKey }), whatsappVerifyToken({ ...deps.env, STREAM_SIGNING_KEY: newStreamKey }));
});
