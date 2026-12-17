// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/jobs.ts
import { z } from 'zod';
import { Id } from './common.ts';

export const JobKind = z.enum([
  'knowledge.ingest', 'knowledge.enrich', 'agent.prewarm',
  'leads.ocr', 'leads.import',
  'calls.reap', 'calls.reconcile', 'calls.finalize', 'calls.bill',
  'message.send', 'webhook.deliver', 'chat.reply', 'automations.tick', 'numbers.health',
  'improve.evaluate', 'improve.cluster', 'improve.propose', 'improve.regress', 'improve.experiment_tick',
  'lead.erase', 'retention.sweep',
  'credits.cycle', 'credits.alert', 'costs.reconcile', 'costs.monthly', 'money.audit',
]);
export type JobKind = z.infer<typeof JobKind>;

export const JobPayload = {
  'knowledge.ingest': z.object({ document_id: Id }),
  'knowledge.enrich': z.object({ chunk_ids: z.array(Id).min(1).max(50) }), // embeddings, spoken wording, variants
  'agent.prewarm': z.object({ agent_version_id: Id }),                      // synthesise and cache every fixed line
  'leads.ocr': z.object({ batch_id: Id, image_path: z.string() }),
  'leads.import': z.object({ batch_id: Id }),
  'calls.reap': z.object({}),                                               // every minute
  'calls.reconcile': z.object({ call_id: Id }),                             // ask Plivo for the true status and duration
  'calls.finalize': z.object({ call_id: Id }),                              // summary, next step, follow-ups
  'calls.bill': z.object({ call_id: Id }),                                  // credits and the real Plivo cost, from Plivo's own record. Queued by the database
  'message.send': z.object({ message_id: Id }),
  'webhook.deliver': z.object({ delivery_id: Id }),
  'chat.reply': z.object({ chat_id: Id }),                                   // one WhatsApp answer for everything unread
  'automations.tick': z.object({}),                                         // every minute
  'numbers.health': z.object({}),                                           // nightly, per caller ID
  'improve.evaluate': z.object({ call_id: Id }),
  'improve.cluster': z.object({ agent_id: Id }),
  'improve.propose': z.object({ cluster_id: Id }),
  'improve.regress': z.object({ proposal_id: Id }),
  'improve.experiment_tick': z.object({ experiment_id: Id }),
  'lead.erase': z.object({ tenant_id: Id, lead_id: Id }),
  'retention.sweep': z.object({}),                                          // nightly
  'credits.cycle': z.object({}),                                            // hourly: renew months (app.roll_cycles)
  'credits.alert': z.object({ level: z.enum(['low', 'zero']) }),            // tell the client's admins and the owner once. Queued by the database
  'costs.reconcile': z.object({}),                                          // hourly: replace estimates by real figures, compare bills
  'costs.monthly': z.object({ month: z.iso.date() }),                       // number rent for that month, once per number
  'money.audit': z.object({}),                                              // nightly: balances = ledgers, holds = live calls, nothing unbilled
} satisfies Record<JobKind, z.ZodType>;
export type PayloadOf<K extends JobKind> = z.infer<(typeof JobPayload)[K]>;
