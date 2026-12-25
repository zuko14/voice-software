import { prewarmAgent } from '../agents/prewarm.ts';
import { auditMoney } from '../billing/audit.ts';
import { creditAlert } from '../billing/credits.ts';
import { rollCycles } from '../billing/cycle.ts';
import { chargeMonthly, reconcile } from '../billing/reconcile.ts';
import { LAST_ATTEMPT, type Handlers } from '../db/queue.ts';
import { billCall } from '../dialer/billing.ts';
import { tick as tickAutomations } from '../dialer/automations.ts';
import { finalizeCall } from '../dialer/finalize.ts';
import { clusterAgent } from '../improve/cluster.ts';
import { tickExperiment } from '../improve/experiment.ts';
import { regress } from '../improve/gate.ts';
import { evaluateCall } from '../improve/judge.ts';
import { propose } from '../improve/propose.ts';
import { runNumberHealthJob } from '../dialer/number-health.ts';
import { reapCalls, reconcileCall } from '../dialer/reap.ts';
import { enrichChunks } from '../knowledge/enrich.ts';
import { ingestDocument } from '../knowledge/ingest.ts';
import { eraseLead } from '../leads/erase.ts';
import { importLeadBatch } from '../leads/import.ts';
import { runOcrJob } from '../leads/ocr-job.ts';
import { log } from '../lib/log.ts';
import { replyToChat } from '../omni/chat.ts';
import { sendMessageJob } from '../omni/messages.ts';
import { deliverWebhook } from '../omni/webhooks.ts';
import { sweep } from './retention.ts';

// Later tasks add one line each: 'calls.bill': billCall, ...
export const handlers: Handlers = {
  'calls.reap': async (_p, c) => {
    const res = await reapCalls(c.deps);
    if (res.reaped || res.reconciled) log.info(res, 'calls reaped');
  },
  'calls.reconcile': async (p, c) => {
    await reconcileCall(c.deps, p.call_id);
  },
  'calls.bill': async (p, c) => {
    await billCall(c.deps, p.call_id, c.attempt);
  },
  'calls.finalize': async (p, c) => {
    await finalizeCall(c.deps, p.call_id);
  },
  'credits.cycle': async (_payload, c) => { log.info(await rollCycles(c.deps, c.deps.now()), 'credit cycles rolled'); },
  'credits.alert': async (p, c) => {
    if (!c.tenantId) throw new Error('credits.alert needs a client'); // the database always queues it with one
    await creditAlert(c.deps, c.tenantId, p.level);
  },
  'knowledge.ingest': async (p, c) => {
    if (!c.tenantId) throw new Error('knowledge.ingest needs a client'); // the route always queues it with one
    await ingestDocument(c.deps, c.tenantId, p.document_id);
  },
  'knowledge.enrich': (p, c) => enrichChunks(c.deps, p.chunk_ids),
  'agent.prewarm': async (p, c) => {
    if (!c.tenantId) throw new Error('agent.prewarm needs a client'); // publish always queues it with one
    await prewarmAgent(c.deps, c.tenantId, p.agent_version_id);
  },
  'leads.ocr': async (p, c) => {
    if (!c.tenantId) throw new Error('leads.ocr needs a client');
    await runOcrJob(c.deps, c.tenantId, p.batch_id, p.image_path);
  },
  'leads.import': async (p, c) => {
    if (!c.tenantId) throw new Error('leads.import needs a client');
    await importLeadBatch(c.deps, c.tenantId, p.batch_id);
  },
  'message.send': async (p, c) => {
    if (!c.tenantId) throw new Error('message.send needs a client');
    await sendMessageJob(c.deps, c.tenantId, p.message_id, { lastTry: c.attempt >= LAST_ATTEMPT });
  },
  'chat.reply': async (p, c) => {
    await replyToChat(c.deps, p.chat_id, { lastTry: c.attempt >= LAST_ATTEMPT });
  },
  'webhook.deliver': async (p, c) => {
    await deliverWebhook(c.deps, p.delivery_id, { attempt: c.attempt });
  },
  'automations.tick': async (_p, c) => {
    const res = await tickAutomations(c.deps);
    if (res.added || res.skippedLate) log.info(res, 'automations ticked');
  },
  'numbers.health': async (_p, c) => {
    const res = await runNumberHealthJob(c.deps);
    if (res.checked) log.info(res, 'numbers health updated');
  },
  'costs.reconcile': async (_p, c) => {
    const res = await reconcile(c.deps, c.deps.now());
    if (res.replaced || res.bills) log.info(res, 'costs reconciled');
  },
  'costs.monthly': async (p, c) => {
    const numbers = await chargeMonthly(c.deps, p.month);
    if (numbers) log.info({ month: p.month, numbers }, 'monthly number rent charged');
  },
  'money.audit': async (_p, c) => {
    const issues = await auditMoney(c.deps, c.deps.now());
    if (issues.length) log.warn({ count: issues.length, kinds: issues.map((i) => i.kind) }, 'money audit found issues');
  },
  'improve.evaluate': async (p, c) => {
    await evaluateCall(c.deps, p.call_id);
  },
  'improve.cluster': async (p, c) => {
    await clusterAgent(c.deps, p.agent_id);
  },
  'improve.propose': async (p, c) => {
    await propose(c.deps, p.cluster_id);
  },
  'improve.regress': async (p, c) => {
    await regress(c.deps, p.proposal_id);
  },
  'improve.experiment_tick': async (p, c) => {
    await tickExperiment(c.deps, p.experiment_id);
  },
  'lead.erase': async (p, c) => {
    await eraseLead(c.deps, p.tenant_id, p.lead_id);
  },
  'retention.sweep': async (_p, c) => {
    const res = await sweep(c.deps, { signal: c.signal });
    if (Object.values(res).some((n) => n > 0)) log.info(res, 'retention sweep completed');
  },
};
