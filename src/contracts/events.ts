// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/events.ts
import { z } from 'zod';
import { Id, IsoTime, Lang } from './common.ts';

// Supabase Realtime broadcast, private channel `tenant:<tenant_id>:live`: every member may join, so it never carries what a customer said.
export const LiveEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('call.state'), call_id: Id, status: z.string(), outcome: z.string().nullable(), at: IsoTime }),
  z.object({ type: z.literal('task.created'), task_id: Id, kind: z.string(), urgent: z.boolean(), assigned_to: Id.nullable() }),
  z.object({ type: z.literal('chat.updated'), chat_id: Id }),
  z.object({ type: z.literal('campaign.progress'), campaign_id: Id, pending: z.number(), active: z.number(), done: z.number(), wins: z.number() }),
  z.object({ type: z.literal('credits.updated'), alert: z.enum(['none', 'low', 'zero']) }),           // the page then reloads GET /api/v1/credits
  z.object({ type: z.literal('batch.progress'), batch_id: Id, status: z.string(), counts: z.record(z.string(), z.number()) }),
  z.object({ type: z.literal('document.updated'), agent_id: Id, document_id: Id, status: z.string() }),         // a document of the Business Brain changed state; the page then reloads GET /api/v1/agents/:id/documents (P1-12)
]);
export type LiveEvent = z.infer<typeof LiveEvent>;
// Private channel `tenant:<tenant_id>:monitor`: admins and supervisors only.
export const MonitorEvent = z.object({ type: z.literal('call.turn'), call_id: Id, seq: z.number(), role: z.string(), text: z.string(), node_id: z.string().nullable(), at: IsoTime });
export type MonitorEvent = z.infer<typeof MonitorEvent>;
// Private channel `platform:live`: the platform owner only.
export const OwnerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('credit.request'), request_id: Id, tenant_id: Id, tenant_name: z.string(), credits: z.number().int().nullable() }),
  z.object({ type: z.literal('credit.alert'), tenant_id: Id, tenant_name: z.string(), level: z.enum(['low', 'zero']) }),
  z.object({ type: z.literal('alert'), key: z.string(), severity: z.enum(['info', 'warn', 'page']), text: z.string() }),
]);
export type OwnerEvent = z.infer<typeof OwnerEvent>;
// Private channel `call:<tenant_id>:<call_id>:audio`, only while a supervisor listens: one 200 ms mixed-down frame per message.
export const AudioEvent = z.object({ seq: z.number().int(), pcm8k_b64: z.string() });

// Outbound webhook body. Header: X-Signature: t=<unix seconds>,v1=<hex hmac_sha256(secret, `${t}.${rawBody}`)>
export const WebhookEnvelope = z.object({ id: Id, type: z.string(), created_at: IsoTime, tenant_id: Id, data: z.record(z.string(), z.unknown()) });
export const CallCompletedData = z.object({
  call_id: Id, direction: z.string(), phone: z.string(), lead: z.object({ id: Id.nullable(), name: z.string().nullable() }), campaign_id: Id.nullable(), agent_id: Id, mission: z.string(),
  status: z.string(), outcome: z.string().nullable(), intent: z.string().nullable(), interest_score: z.number().nullable(), summary: z.string().nullable(), next_action: z.string().nullable(),
  language: Lang.nullable(), fields: z.record(z.string(), z.unknown()), duration_sec: z.number().nullable(), started_at: IsoTime.nullable(),
});
