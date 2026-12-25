import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import * as apiContracts from '../../src/contracts/api.ts';
import * as billingContracts from '../../src/contracts/billing.ts';
import * as commonContracts from '../../src/contracts/common.ts';
import * as eventsContracts from '../../src/contracts/events.ts';
import { LiveEvent, MonitorEvent } from '../../src/contracts/events.ts';
import * as improveContracts from '../../src/contracts/improve.ts';
import * as turnContracts from '../../src/contracts/turn.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import type { Db } from '../../src/db/client.ts';
import { tick as tickAutomations } from '../../src/dialer/automations.ts';
import { clusterAgent } from '../../src/improve/cluster.ts';
import { tickExperiment } from '../../src/improve/experiment.ts';
import { regress } from '../../src/improve/gate.ts';
import { evaluateCall } from '../../src/improve/judge.ts';
import { propose } from '../../src/improve/propose.ts';
import { loadBrain } from '../../src/knowledge/brain.ts';
import { encrypt, hmacHex, sha256Hex } from '../../src/lib/crypto.ts';
import { log } from '../../src/lib/log.ts';
import { replyToChat } from '../../src/omni/chat.ts';
import { sendMessageJob } from '../../src/omni/messages.ts';
import { deliverWebhook } from '../../src/omni/webhooks.ts';
import { resolveInbound } from '../../src/voice/inbound.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

type Role = 'owner' | 'support' | 'admin' | 'supervisor' | 'telecaller' | 'viewer' | 'other_tenant' | 'nobody';
type AuthKind =
  | 'public'
  | 'user'
  | 'platform'
  | 'owner'
  | 'owner_hidden'
  | 'viewer'
  | 'telecaller'
  | 'supervisor'
  | 'admin'
  | 'hook_leads'
  | 'hook_whatsapp'
  | 'plivo';

type RouteSpec = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  auth: AuthKind;
  path?: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
};

const ROLE_ORDER: Record<'viewer' | 'telecaller' | 'supervisor' | 'admin', number> = {
  viewer: 0,
  telecaller: 1,
  supervisor: 2,
  admin: 3,
};

const ID_0 = '00000000-0000-4000-8000-000000000001';

// Every route on buildServer + buildVoiceServer MUST appear here. Missing routes fail the test.
const MATRIX: RouteSpec[] = [
  // Public & session
  { method: 'GET', url: '/healthz', auth: 'public' },
  { method: 'GET', url: '/config.json', auth: 'public' },
  { method: 'GET', url: '/api/v1/me', auth: 'user' },
  { method: 'POST', url: '/api/v1/me/password', auth: 'user', body: { password: 'NewPassword123!' } },

  // External hooks (token/signature auth, not Bearer JWT)
  { method: 'GET', url: '/hooks/leads/:token', auth: 'hook_leads', path: '/hooks/leads/unknown-token-1234567890' },
  { method: 'POST', url: '/hooks/leads/:token', auth: 'hook_leads', path: '/hooks/leads/unknown-token-1234567890', body: {} },
  { method: 'GET', url: '/hooks/whatsapp', auth: 'hook_whatsapp', path: '/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=hi' },
  { method: 'POST', url: '/hooks/whatsapp', auth: 'hook_whatsapp', body: {} },

  // Owner panel
  { method: 'GET', url: '/api/v1/owner/overview', auth: 'platform' },
  { method: 'GET', url: '/api/v1/owner/tenants', auth: 'platform' },
  { method: 'POST', url: '/api/v1/owner/tenants', auth: 'owner', body: { name: 'Bad', slug: 'bad' } },
  { method: 'GET', url: '/api/v1/owner/tenants/:id', auth: 'platform', path: `/api/v1/owner/tenants/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/owner/tenants/:id', auth: 'owner', path: `/api/v1/owner/tenants/${ID_0}`, body: {} },
  { method: 'PATCH', url: '/api/v1/owner/tenants/:id/limits', auth: 'owner', path: `/api/v1/owner/tenants/${ID_0}/limits`, body: {} },
  { method: 'POST', url: '/api/v1/owner/tenants/:id/admins', auth: 'owner', path: `/api/v1/owner/tenants/${ID_0}/admins`, body: {} },
  { method: 'PATCH', url: '/api/v1/owner/tenants/:id/members/:user_id', auth: 'owner', path: `/api/v1/owner/tenants/${ID_0}/members/${ID_0}`, body: {} },
  { method: 'POST', url: '/api/v1/owner/tenants/:id/plan', auth: 'owner_hidden', path: `/api/v1/owner/tenants/${ID_0}/plan`, body: {} },
  { method: 'PATCH', url: '/api/v1/owner/tenants/:id/subscription', auth: 'owner_hidden', path: `/api/v1/owner/tenants/${ID_0}/subscription`, body: {} },
  { method: 'POST', url: '/api/v1/owner/tenants/:id/credits', auth: 'owner_hidden', path: `/api/v1/owner/tenants/${ID_0}/credits`, body: {} },
  { method: 'GET', url: '/api/v1/owner/tenants/:id/credits', auth: 'platform', path: `/api/v1/owner/tenants/${ID_0}/credits` },
  { method: 'GET', url: '/api/v1/owner/telephony-accounts', auth: 'platform' },
  { method: 'POST', url: '/api/v1/owner/telephony-accounts', auth: 'owner', body: {} },
  { method: 'PATCH', url: '/api/v1/owner/telephony-accounts/:id', auth: 'owner', path: `/api/v1/owner/telephony-accounts/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/owner/numbers', auth: 'platform' },
  { method: 'POST', url: '/api/v1/owner/numbers', auth: 'owner', body: {} },
  { method: 'PATCH', url: '/api/v1/owner/numbers/:id', auth: 'owner', path: `/api/v1/owner/numbers/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/owner/compliance-rules', auth: 'platform' },
  { method: 'PATCH', url: '/api/v1/owner/compliance-rules/:purpose', auth: 'owner', path: '/api/v1/owner/compliance-rules/promotional', body: {} },
  { method: 'GET', url: '/api/v1/owner/credit-requests', auth: 'owner_hidden' },
  { method: 'POST', url: '/api/v1/owner/credit-requests/:id/decision', auth: 'owner_hidden', path: `/api/v1/owner/credit-requests/${ID_0}/decision`, body: {} },
  { method: 'POST', url: '/api/v1/owner/support-sessions', auth: 'platform', body: {} },
  { method: 'DELETE', url: '/api/v1/owner/support-sessions/:id', auth: 'platform', path: `/api/v1/owner/support-sessions/${ID_0}` },
  { method: 'GET', url: '/api/v1/owner/settings', auth: 'owner_hidden' },
  { method: 'PATCH', url: '/api/v1/owner/settings', auth: 'owner_hidden', body: {} },
  { method: 'GET', url: '/api/v1/owner/audit', auth: 'platform' },
  { method: 'GET', url: '/api/v1/owner/plans', auth: 'owner_hidden' },
  { method: 'POST', url: '/api/v1/owner/plans', auth: 'owner_hidden', body: {} },
  { method: 'PATCH', url: '/api/v1/owner/plans/:id', auth: 'owner_hidden', path: `/api/v1/owner/plans/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/owner/revenue', auth: 'owner_hidden' },
  { method: 'PATCH', url: '/api/v1/owner/revenue/:id', auth: 'owner_hidden', path: `/api/v1/owner/revenue/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/owner/costs', auth: 'owner_hidden', path: '/api/v1/owner/costs?from=2026-12-01&to=2026-12-15' },
  { method: 'GET', url: '/api/v1/owner/costs.csv', auth: 'owner_hidden', path: '/api/v1/owner/costs.csv?from=2026-12-01&to=2026-12-15' },
  { method: 'GET', url: '/api/v1/owner/costs/leaks', auth: 'owner_hidden', path: '/api/v1/owner/costs/leaks?from=2026-12-01&to=2026-12-15' },
  { method: 'GET', url: '/api/v1/owner/calls/:id/cost', auth: 'owner_hidden', path: `/api/v1/owner/calls/${ID_0}/cost` },
  { method: 'GET', url: '/api/v1/owner/rates', auth: 'owner_hidden' },
  { method: 'POST', url: '/api/v1/owner/rates', auth: 'owner_hidden', body: {} },
  { method: 'POST', url: '/api/v1/owner/fx', auth: 'owner_hidden', body: {} },
  { method: 'GET', url: '/api/v1/owner/infra', auth: 'owner_hidden' },
  { method: 'POST', url: '/api/v1/owner/infra', auth: 'owner_hidden', body: {} },
  { method: 'GET', url: '/api/v1/owner/bills', auth: 'owner_hidden' },
  { method: 'POST', url: '/api/v1/owner/bills', auth: 'owner_hidden', body: {} },

  // Tenant routes: Team, business, numbers, credits, audit
  { method: 'GET', url: '/api/v1/business', auth: 'viewer' },
  { method: 'PATCH', url: '/api/v1/business', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/members', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/members', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/members/:user_id', auth: 'admin', path: `/api/v1/members/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/audit', auth: 'admin' },
  { method: 'GET', url: '/api/v1/numbers', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/numbers/health', auth: 'supervisor' },
  { method: 'PATCH', url: '/api/v1/numbers/:id/routing', auth: 'admin', path: `/api/v1/numbers/${ID_0}/routing`, body: {} },
  { method: 'GET', url: '/api/v1/credits', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/credits/usage', auth: 'supervisor', path: '/api/v1/credits/usage?from=2026-12-01&to=2026-12-15&by=agent' },
  { method: 'GET', url: '/api/v1/credits/history', auth: 'supervisor' },
  { method: 'GET', url: '/api/v1/credits/history.csv', auth: 'supervisor' },
  { method: 'POST', url: '/api/v1/credits/requests', auth: 'supervisor', body: {} },
  { method: 'DELETE', url: '/api/v1/credits/requests/:id', auth: 'supervisor', path: `/api/v1/credits/requests/${ID_0}` },

  // Agents, knowledge, voices, web-call
  { method: 'GET', url: '/api/v1/templates', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/agents', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/agents', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/agents/:id', auth: 'viewer', path: `/api/v1/agents/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/agents/:id', auth: 'admin', path: `/api/v1/agents/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/agents/:id/versions', auth: 'viewer', path: `/api/v1/agents/${ID_0}/versions` },
  { method: 'PATCH', url: '/api/v1/agents/:id/draft', auth: 'admin', path: `/api/v1/agents/${ID_0}/draft`, body: {} },
  { method: 'POST', url: '/api/v1/agents/:id/draft-help', auth: 'admin', path: `/api/v1/agents/${ID_0}/draft-help`, body: {} },
  { method: 'POST', url: '/api/v1/agents/:id/publish', auth: 'admin', path: `/api/v1/agents/${ID_0}/publish` },
  { method: 'POST', url: '/api/v1/agents/:id/rollback', auth: 'admin', path: `/api/v1/agents/${ID_0}/rollback`, body: {} },
  { method: 'POST', url: '/api/v1/agents/:id/preview-turn', auth: 'admin', path: `/api/v1/agents/${ID_0}/preview-turn`, body: {} },
  { method: 'POST', url: '/api/v1/agents/:id/web-call', auth: 'admin', path: `/api/v1/agents/${ID_0}/web-call`, body: {} },
  { method: 'POST', url: '/api/v1/voices/preview', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/agents/:id/documents', auth: 'viewer', path: `/api/v1/agents/${ID_0}/documents` },
  { method: 'POST', url: '/api/v1/agents/:id/documents', auth: 'admin', path: `/api/v1/agents/${ID_0}/documents`, body: {} },
  { method: 'DELETE', url: '/api/v1/documents/:id', auth: 'admin', path: `/api/v1/documents/${ID_0}` },
  { method: 'GET', url: '/api/v1/agents/:id/chunks', auth: 'viewer', path: `/api/v1/agents/${ID_0}/chunks` },
  { method: 'POST', url: '/api/v1/agents/:id/chunks', auth: 'admin', path: `/api/v1/agents/${ID_0}/chunks`, body: {} },
  { method: 'PATCH', url: '/api/v1/chunks/:id', auth: 'admin', path: `/api/v1/chunks/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/chunks/:id', auth: 'admin', path: `/api/v1/chunks/${ID_0}` },
  { method: 'POST', url: '/api/v1/agents/:id/search', auth: 'viewer', path: `/api/v1/agents/${ID_0}/search`, body: {} },

  // Leads, uploads, DNC, lead sources
  { method: 'POST', url: '/api/v1/uploads', auth: 'supervisor', body: {} },
  { method: 'POST', url: '/api/v1/lead-batches', auth: 'supervisor', body: {} },
  { method: 'GET', url: '/api/v1/lead-batches', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/lead-batches/preview', auth: 'supervisor', body: {} },
  { method: 'GET', url: '/api/v1/lead-batches/:id/rows', auth: 'supervisor', path: `/api/v1/lead-batches/${ID_0}/rows` },
  { method: 'GET', url: '/api/v1/lead-batches/:id/rejected', auth: 'supervisor', path: `/api/v1/lead-batches/${ID_0}/rejected` },
  { method: 'POST', url: '/api/v1/ocr-rows/:id/decision', auth: 'supervisor', path: `/api/v1/ocr-rows/${ID_0}/decision`, body: {} },
  { method: 'GET', url: '/api/v1/leads', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/leads/:id', auth: 'viewer', path: `/api/v1/leads/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/leads/:id', auth: 'telecaller', path: `/api/v1/leads/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/leads/:id', auth: 'admin', path: `/api/v1/leads/${ID_0}` },
  { method: 'POST', url: '/api/v1/dnc', auth: 'supervisor', body: {} },
  { method: 'GET', url: '/api/v1/dnc', auth: 'supervisor' },
  { method: 'POST', url: '/api/v1/dnd-import', auth: 'supervisor', body: {} },
  { method: 'POST', url: '/api/v1/lead-sources', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/lead-sources', auth: 'admin' },
  { method: 'PATCH', url: '/api/v1/lead-sources/:id', auth: 'admin', path: `/api/v1/lead-sources/${ID_0}`, body: {} },

  // Campaigns, calls, live, commands
  { method: 'GET', url: '/api/v1/campaigns', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/campaigns', auth: 'supervisor', body: {} },
  { method: 'POST', url: '/api/v1/campaigns/preview', auth: 'supervisor', body: {} },
  { method: 'GET', url: '/api/v1/campaigns/:id', auth: 'viewer', path: `/api/v1/campaigns/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/campaigns/:id', auth: 'supervisor', path: `/api/v1/campaigns/${ID_0}`, body: {} },
  { method: 'POST', url: '/api/v1/campaigns/:id/action', auth: 'supervisor', path: `/api/v1/campaigns/${ID_0}/action`, body: {} },
  { method: 'POST', url: '/api/v1/calls', auth: 'supervisor', body: {} },
  { method: 'GET', url: '/api/v1/calls', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/calls/export', auth: 'supervisor' },
  { method: 'GET', url: '/api/v1/calls/:id', auth: 'viewer', path: `/api/v1/calls/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/calls/:id/fields', auth: 'supervisor', path: `/api/v1/calls/${ID_0}/fields`, body: {} },
  { method: 'GET', url: '/api/v1/live', auth: 'viewer' },
  { method: 'GET', url: '/api/v1/calls/:id/commands', auth: 'supervisor', path: `/api/v1/calls/${ID_0}/commands` },
  { method: 'POST', url: '/api/v1/calls/:id/commands', auth: 'supervisor', path: `/api/v1/calls/${ID_0}/commands`, body: {} },

  // Calendars, messages, webhooks, tasks, automations, actions, chats
  { method: 'GET', url: '/api/v1/calendars', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/calendars', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/calendars/:id', auth: 'admin', path: `/api/v1/calendars/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/calendars/:id/slots', auth: 'viewer', path: `/api/v1/calendars/${ID_0}/slots` },
  { method: 'GET', url: '/api/v1/appointments', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/appointments', auth: 'supervisor', body: {} },
  { method: 'PATCH', url: '/api/v1/appointments/:id', auth: 'supervisor', path: `/api/v1/appointments/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/message-templates', auth: 'viewer' },
  { method: 'POST', url: '/api/v1/message-templates', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/message-templates/:id', auth: 'admin', path: `/api/v1/message-templates/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/message-templates/:id', auth: 'admin', path: `/api/v1/message-templates/${ID_0}` },
  { method: 'GET', url: '/api/v1/integrations', auth: 'admin' },
  { method: 'POST', url: '/api/v1/integrations', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/webhooks', auth: 'admin' },
  { method: 'POST', url: '/api/v1/webhooks', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/webhooks/:id', auth: 'admin', path: `/api/v1/webhooks/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/webhooks/:id/deliveries', auth: 'admin', path: `/api/v1/webhooks/${ID_0}/deliveries` },
  { method: 'POST', url: '/api/v1/webhooks/:id/test', auth: 'admin', path: `/api/v1/webhooks/${ID_0}/test` },
  { method: 'POST', url: '/api/v1/webhook-deliveries/:id/resend', auth: 'admin', path: `/api/v1/webhook-deliveries/${ID_0}/resend` },
  { method: 'GET', url: '/api/v1/tasks', auth: 'telecaller' },
  { method: 'PATCH', url: '/api/v1/tasks/:id', auth: 'telecaller', path: `/api/v1/tasks/${ID_0}`, body: {} },
  { method: 'GET', url: '/api/v1/automations', auth: 'supervisor' },
  { method: 'POST', url: '/api/v1/automations', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/automations/:id', auth: 'admin', path: `/api/v1/automations/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/automations/:id', auth: 'admin', path: `/api/v1/automations/${ID_0}` },
  { method: 'POST', url: '/api/v1/automations/preview', auth: 'admin', body: {} },
  { method: 'GET', url: '/api/v1/actions', auth: 'admin' },
  { method: 'POST', url: '/api/v1/actions', auth: 'admin', body: {} },
  { method: 'PATCH', url: '/api/v1/actions/:id', auth: 'admin', path: `/api/v1/actions/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/actions/:id', auth: 'admin', path: `/api/v1/actions/${ID_0}` },
  { method: 'POST', url: '/api/v1/actions/:id/test', auth: 'admin', path: `/api/v1/actions/${ID_0}/test`, body: {} },
  { method: 'GET', url: '/api/v1/chats', auth: 'telecaller' },
  { method: 'GET', url: '/api/v1/chats/:id', auth: 'telecaller', path: `/api/v1/chats/${ID_0}` },
  { method: 'PATCH', url: '/api/v1/chats/:id', auth: 'telecaller', path: `/api/v1/chats/${ID_0}`, body: {} },
  { method: 'POST', url: '/api/v1/chats/:id/messages', auth: 'telecaller', path: `/api/v1/chats/${ID_0}/messages`, body: {} },

  // Analytics & self-improvement
  { method: 'GET', url: '/api/v1/analytics', auth: 'viewer', path: '/api/v1/analytics?from=2026-12-01&to=2026-12-15' },
  { method: 'POST', url: '/api/v1/calls/:id/verdict', auth: 'supervisor', path: `/api/v1/calls/${ID_0}/verdict`, body: {} },
  { method: 'GET', url: '/api/v1/proposals', auth: 'admin' },
  { method: 'POST', url: '/api/v1/proposals/:id/decision', auth: 'admin', path: `/api/v1/proposals/${ID_0}/decision`, body: {} },
  { method: 'GET', url: '/api/v1/agents/:id/golden', auth: 'admin', path: `/api/v1/agents/${ID_0}/golden` },
  { method: 'POST', url: '/api/v1/agents/:id/golden', auth: 'admin', path: `/api/v1/agents/${ID_0}/golden`, body: {} },
  { method: 'PATCH', url: '/api/v1/golden/:id', auth: 'admin', path: `/api/v1/golden/${ID_0}`, body: {} },
  { method: 'DELETE', url: '/api/v1/golden/:id', auth: 'admin', path: `/api/v1/golden/${ID_0}` },
  { method: 'POST', url: '/api/v1/agents/:id/golden/from-call', auth: 'admin', path: `/api/v1/agents/${ID_0}/golden/from-call`, body: {} },

  // Voice service routes
  { method: 'GET', url: '/readyz', auth: 'public' },
  { method: 'POST', url: '/plivo/:account/answer', auth: 'plivo', path: `/plivo/${ID_0}/answer`, body: {} },
  { method: 'POST', url: '/plivo/:account/ring', auth: 'plivo', path: `/plivo/${ID_0}/ring`, body: {} },
  { method: 'POST', url: '/plivo/:account/hangup', auth: 'plivo', path: `/plivo/${ID_0}/hangup`, body: {} },
  { method: 'POST', url: '/plivo/:account/stream-status', auth: 'plivo', path: `/plivo/${ID_0}/stream-status`, body: {} },
  { method: 'POST', url: '/plivo/:account/resume', auth: 'plivo', path: `/plivo/${ID_0}/resume`, body: {} },
  { method: 'POST', url: '/plivo/:account/amd', auth: 'plivo', path: `/plivo/${ID_0}/amd`, body: {} },
  { method: 'POST', url: '/plivo/:account/transfer', auth: 'plivo', path: `/plivo/${ID_0}/transfer`, body: {} },
  { method: 'POST', url: '/plivo/:account/dial-done', auth: 'plivo', path: `/plivo/${ID_0}/dial-done`, body: {} },
];

function extractFastifyRoutes(app: FastifyInstance): Array<{ method: string; url: string }> {
  const raw = app.printRoutes({ commonPrefix: false });
  const stack: string[] = [];
  const out: Array<{ method: string; url: string }> = [];
  for (const line of raw.split('\n')) {
    const m = /^([│ ]*)(?:├──|└──) ([^ (]+)(?: \(([^)]+)\))?$/.exec(line);
    if (!m) continue;
    const depth = m[1]!.length / 4;
    stack.length = depth;
    const prefix = depth > 0 ? stack[depth - 1]! : '';
    const full = prefix + m[2]!;
    stack[depth] = full;
    if (m[3]) {
      for (const meth of m[3].split(', ')) {
        if (meth !== 'HEAD') out.push({ method: meth, url: full });
      }
    }
  }
  return out;
}

const FORBIDDEN_CLIENT_KEYS = new Set([
  'cost_paise',
  'usd_micros',
  'usd_inr',
  'usd_inr_rate',
  'profit_paise',
  'margin_pct',
  'target_margin_pct',
  'hosting_paise',
  'providers_paise',
  'provider_paise',
  'infra_paise',
  'cost_per_minute_paise',
  'revenue_share_paise',
  'lost_paise',
  'provider_reported',
  'raw_amount',
  'tokens_in',
  'tokens_cached',
  'tokens_out',
  'token_count',
  'price_usd_micros',
  'our_paise',
  'difference_paise',
  'estimated_paise',
  'estimated_pct',
  'llm_in',
  'llm_cached_in',
  'llm_out',
  'tts_chars',
  'tts_cached_chars',
  'speculative_hit_rate',
  'hedges',
  'provider_failovers',
  'cost_events',
  'provider_cost_events',
]);

function scanJsonSchemaForbiddenKeys(schemaObj: unknown, path = '$'): string[] {
  const hits: string[] = [];
  if (!schemaObj || typeof schemaObj !== 'object') return hits;
  if (Array.isArray(schemaObj)) {
    schemaObj.forEach((v, i) => hits.push(...scanJsonSchemaForbiddenKeys(v, `${path}[${i}]`)));
    return hits;
  }
  const obj = schemaObj as Record<string, unknown>;
  if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      if (FORBIDDEN_CLIENT_KEYS.has(k)) hits.push(`${path}.properties.${k}`);
      hits.push(...scanJsonSchemaForbiddenKeys(v, `${path}.properties.${k}`));
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'properties') continue;
    if (v && typeof v === 'object') {
      hits.push(...scanJsonSchemaForbiddenKeys(v, `${path}.${k}`));
    }
  }
  return hits;
}

function scanForbiddenKeys(value: unknown, path = '$'): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => hits.push(...scanForbiddenKeys(v, `${path}[${i}]`)));
    return hits;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_CLIENT_KEYS.has(k)) hits.push(`${path}.${k}`);
      hits.push(...scanForbiddenKeys(v, `${path}.${k}`));
    }
  }
  return hits;
}

let db: Db;
let deps: ReturnType<typeof fakeDeps>;
let webApp: FastifyInstance;
let voiceSrv: ReturnType<typeof buildVoiceServer>;
let voiceApp: FastifyInstance;
let tA: Awaited<ReturnType<typeof seedTenant>>;
let tB: Awaited<ReturnType<typeof seedTenant>>;
let tokens: Record<Exclude<Role, 'nobody'>, string>;
let ownerId: string;
let supportId: string;
let telecallerAId: string;
let viewerAId: string;

before(async () => {
  log.level = 'silent';
  db = await makeDb();
  deps = fakeDeps({ db });
  tA = await seedTenant(db);
  tB = await seedTenant(db);

  const [scale] = await db.query<{ id: string }>(`select id from plans where key = 'scale'`);
  await db.query(`select app.assign_plan($1, $2)`, [tA.tenantId, scale!.id]);

  ownerId = randomUUID();
  supportId = randomUUID();
  telecallerAId = randomUUID();
  viewerAId = randomUUID();

  await db.query(`insert into auth.users(id, email) values($1, 'owner@p7.test'),($2, 'support@p7.test'),($3, 'tc@p7.test'),($4, 'vw@p7.test')`, [
    ownerId,
    supportId,
    telecallerAId,
    viewerAId,
  ]);
  await db.query(`insert into platform_admins(user_id, role) values($1, 'owner'),($2, 'support')`, [ownerId, supportId]);
  await db.query(`insert into memberships(tenant_id, user_id, role) values($1,$2,'telecaller'),($1,$3,'viewer')`, [
    tA.tenantId,
    telecallerAId,
    viewerAId,
  ]);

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

  tokens = {
    owner: deps.fake.signIn(ownerId, { aal: 'aal2' }),
    support: deps.fake.signIn(supportId, { aal: 'aal2' }),
    admin: deps.fake.signIn(tA.adminId, { aal: 'aal1' }),
    supervisor: deps.fake.signIn(tA.supervisorId, { aal: 'aal1' }),
    telecaller: deps.fake.signIn(telecallerAId, { aal: 'aal1' }),
    viewer: deps.fake.signIn(viewerAId, { aal: 'aal1' }),
    other_tenant: deps.fake.signIn(tB.adminId, { aal: 'aal1' }),
  };

  webApp = buildServer(deps, { checkReplies: true });
  voiceSrv = buildVoiceServer(deps);
  voiceApp = voiceSrv.app;
  await webApp.ready();
  await voiceApp.ready();
});

after(async () => {
  await webApp?.close();
  await voiceSrv?.close();
});

test('route completeness: every registered web and voice route is covered in MATRIX', () => {
  const matrixKeys = new Set(MATRIX.map((r) => `${r.method} ${r.url}`));
  const missing: string[] = [];
  for (const r of [...extractFastifyRoutes(webApp), ...extractFastifyRoutes(voiceApp)]) {
    const key = `${r.method} ${r.url}`;
    if (!matrixKeys.has(key)) missing.push(key);
  }
  assert.deepEqual(missing, [], `Routes missing from security MATRIX: ${missing.join(', ')}`);
});

test('RBAC matrix: every route tested across all roles, other tenant, nobody, aal1 owner, and support session', async () => {
  const roles: Role[] = ['owner', 'support', 'admin', 'supervisor', 'telecaller', 'viewer', 'other_tenant', 'nobody'];

  for (const r of MATRIX) {
    const targetApp = r.url.startsWith('/plivo/') || r.url === '/readyz' ? voiceApp : webApp;
    const reqPath = r.path ?? r.url;

    for (const role of roles) {
      const headers: Record<string, string> = { ...(r.headers ?? {}) };
      if (role !== 'nobody') {
        headers.authorization = `Bearer ${tokens[role]}`;
        headers['x-tenant-id'] = tA.tenantId;
      }
      const res = await targetApp.inject({
        method: r.method,
        url: reqPath,
        headers,
        payload: r.body,
      });

      if (r.auth === 'public') {
        assert.ok(res.statusCode < 500, `${r.method} ${r.url} (${role}) server error ${res.statusCode}`);
        continue;
      }
      if (r.auth === 'hook_leads') {
        assert.equal(res.statusCode, 404, `${r.method} ${r.url} (${role}) expected 404 for unknown token, got ${res.statusCode}`);
        continue;
      }
      if (r.auth === 'hook_whatsapp') {
        assert.equal(res.statusCode, r.method === 'GET' ? 403 : 401, `${r.method} ${r.url} (${role}) got ${res.statusCode}`);
        continue;
      }
      if (r.auth === 'plivo') {
        assert.equal(res.statusCode, 403, `${r.method} ${r.url} (${role}) expected 403 without Plivo sig, got ${res.statusCode}`);
        continue;
      }

      if (role === 'nobody') {
        assert.equal(res.statusCode, 401, `${r.method} ${r.url} (nobody) expected 401, got ${res.statusCode}`);
        continue;
      }

      if (r.auth === 'user') {
        assert.notEqual(res.statusCode, 401);
        assert.notEqual(res.statusCode, 403);
        continue;
      }

      if (r.auth === 'platform' || r.auth === 'owner' || r.auth === 'owner_hidden') {
        if (role !== 'owner' && role !== 'support') {
          assert.equal(res.statusCode, 404, `${r.method} ${r.url} (${role}) must hide owner routes as 404, got ${res.statusCode}`);
        } else if (role === 'support') {
          if (r.auth === 'owner_hidden') assert.equal(res.statusCode, 404, `${r.method} ${r.url} (support) expected 404`);
          else if (r.auth === 'owner') assert.equal(res.statusCode, 403, `${r.method} ${r.url} (support) expected 403`);
          else assert.ok(res.statusCode !== 401 && res.statusCode !== 403, `${r.method} ${r.url} (support) got ${res.statusCode}`);
        } else {
          assert.ok(res.statusCode !== 401 && res.statusCode !== 403, `${r.method} ${r.url} (owner) got ${res.statusCode}`);
        }
        continue;
      }

      // Tenant role route
      if (role === 'owner' || role === 'support' || role === 'other_tenant') {
        assert.equal(res.statusCode, 404, `${r.method} ${r.url} (${role}) expected 404 without membership, got ${res.statusCode}`);
        continue;
      }

      const have = ROLE_ORDER[role];
      const need = ROLE_ORDER[r.auth];
      if (have < need) {
        assert.equal(res.statusCode, 403, `${r.method} ${r.url} (${role}) expected 403 (< ${r.auth}), got ${res.statusCode}`);
      } else {
        assert.ok(res.statusCode !== 401 && res.statusCode !== 403, `${r.method} ${r.url} (${role}) expected allowed, got ${res.statusCode}`);
      }
    }
  }

  // Self-availability update allowed for telecaller; changing another member or role (including own role) is 403
  const selfAvail = await webApp.inject({
    method: 'PATCH',
    url: `/api/v1/members/${telecallerAId}`,
    headers: { authorization: `Bearer ${tokens.telecaller}`, 'x-tenant-id': tA.tenantId },
    payload: { available_for_transfer: true },
  });
  assert.equal(selfAvail.statusCode, 200);
  const selfEscalate = await webApp.inject({
    method: 'PATCH',
    url: `/api/v1/members/${telecallerAId}`,
    headers: { authorization: `Bearer ${tokens.telecaller}`, 'x-tenant-id': tA.tenantId },
    payload: { role: 'admin' },
  });
  assert.equal(selfEscalate.statusCode, 403);

  // Supervisor cannot request knowledge PDF upload (admin-only)
  const supKnowledgeUpload = await webApp.inject({
    method: 'POST',
    url: '/api/v1/uploads',
    headers: { authorization: `Bearer ${tokens.supervisor}`, 'x-tenant-id': tA.tenantId },
    payload: { purpose: 'knowledge', files: [{ name: 'doc.pdf', size: 100, mime: 'application/pdf' }] },
  });
  assert.equal(supKnowledgeUpload.statusCode, 403);

  // aal1 platform owner and aal1 support are rejected on /api/v1/owner/*
  const aal1Owner = deps.fake.signIn(ownerId, { aal: 'aal1' });
  const aal1Res = await webApp.inject({
    method: 'GET',
    url: '/api/v1/owner/overview',
    headers: { authorization: `Bearer ${aal1Owner}` },
  });
  assert.equal(aal1Res.statusCode, 403);
  const aal1Support = deps.fake.signIn(supportId, { aal: 'aal1' });
  assert.equal(
    (await webApp.inject({ method: 'GET', url: '/api/v1/owner/overview', headers: { authorization: `Bearer ${aal1Support}` } })).statusCode,
    403,
  );

  // Support session (O): created via POST /owner/support-sessions, writes audit_log, allows GET, refuses writes, expires -> 404
  const sessCreate = await webApp.inject({
    method: 'POST',
    url: '/api/v1/owner/support-sessions',
    headers: { authorization: `Bearer ${tokens.support}` },
    payload: { tenant_id: tA.tenantId, reason: 'Investigating test issue' },
  });
  assert.equal(sessCreate.statusCode, 200);
  const sessId = (sessCreate.json() as { id: string }).id;
  const supportAudit = await db.query(
    `select 1 from audit_log where tenant_id = $1 and actor_user_id = $2 and action = 'support.start'`,
    [tA.tenantId, supportId],
  );
  assert.equal(supportAudit.length, 1, 'Support session start must write to client audit_log');
  const supportRead = await webApp.inject({
    method: 'GET',
    url: '/api/v1/agents',
    headers: { authorization: `Bearer ${tokens.support}`, 'x-tenant-id': tA.tenantId },
  });
  assert.equal(supportRead.statusCode, 200);
  const supportWrite = await webApp.inject({
    method: 'PATCH',
    url: '/api/v1/business',
    headers: { authorization: `Bearer ${tokens.support}`, 'x-tenant-id': tA.tenantId },
    payload: { name: 'Blocked' },
  });
  assert.equal(supportWrite.statusCode, 403);
  await db.query(`update support_sessions set expires_at = $2 where id = $1`, [sessId, new Date(deps.now().getTime() - 1000)]);
  assert.equal(
    (await webApp.inject({ method: 'GET', url: '/api/v1/agents', headers: { authorization: `Bearer ${tokens.support}`, 'x-tenant-id': tA.tenantId } })).statusCode,
    404,
  );
  await db.query(`update support_sessions set ended_at = now() where id = $1`, [sessId]);
});

test('Starter plan lacks non-Starter features on all writes (06 §2) and custom empty plan lacks campaigns/inbound/ocr; jobs do not run', async () => {
  // Put Tenant A on Starter
  const [starter] = await db.query<{ id: string }>(`select id from plans where key = 'starter'`);
  assert.ok(starter);
  await db.query(`select app.assign_plan($1, $2)`, [tA.tenantId, starter.id]);

  const adminHdr = { authorization: `Bearer ${tokens.admin}`, 'x-tenant-id': tA.tenantId };
  const supHdr = { authorization: `Bearer ${tokens.supervisor}`, 'x-tenant-id': tA.tenantId };

  // Seed entities needed so routes reach feature checks (not 404 before)
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns(tenant_id, name, purpose, agent_id, mission, phone_number_id, status)
     values($1, 'Starter Camp', 'promotional', $2, 'enroll', $3, 'running') returning id`,
    [tA.tenantId, tA.agentId, tA.numberId],
  );
  const [tplWa] = await db.query<{ id: string }>(
    `insert into message_templates(tenant_id, channel, name, language, body, variables)
     values($1, 'whatsapp', 'wa_tpl', 'en', 'Hi {{1}}', array['name']) returning id`,
    [tA.tenantId],
  );
  const [tplSms] = await db.query<{ id: string }>(
    `insert into message_templates(tenant_id, channel, name, language, body, variables, dlt_template_id)
     values($1, 'sms', 'sms_tpl', 'en', 'Hi {{1}}', array['name'], '123456') returning id`,
    [tA.tenantId],
  );
  const [whSec] = await db.query<{ id: string }>(
    `insert into secrets(tenant_id, kind, ciphertext, hint) values($1, 'webhook_signing', $2, '1234') returning id`,
    [tA.tenantId, encrypt('whsec_test', deps.env.ENCRYPTION_KEY)],
  );
  const [whEp] = await db.query<{ id: string }>(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled)
     values($1, 'https://crm.example.test/hook', array['call.completed'], $2, true) returning id`,
    [tA.tenantId, whSec!.id],
  );
  const [whDel] = await db.query<{ id: string }>(
    `insert into webhook_deliveries(tenant_id, endpoint_id, event, payload, status)
     values($1, $2, 'call.completed', '{}'::jsonb, 'pending') returning id`,
    [tA.tenantId, whEp!.id],
  );
  const [autoRow] = await db.query<{ id: string }>(
    `insert into automations(tenant_id, name, trigger, config, campaign_id, enabled)
     values($1, 'A', 'stage_reached', '{"trigger":"stage_reached","stage":"interested","minutes":10}'::jsonb, $2, true) returning id`,
    [tA.tenantId, camp!.id],
  );
  const [actRow] = await db.query<{ id: string }>(
    `insert into custom_actions(tenant_id, key, description, method, url, params, reply_map, changes_data, enabled)
     values($1, 'lookup_fee', 'Lookup fee', 'GET', 'https://api.example.test/fee', '[]'::jsonb, '{"fee":"fee"}'::jsonb, false, true) returning id`,
    [tA.tenantId],
  );
  const [chatRow] = await db.query<{ id: string }>(
    `insert into chats(tenant_id, lead_id, agent_id, mission, status, last_customer_at)
     values($1, $2, $3, 'enroll', 'agent', $4) returning id`,
    [tA.tenantId, tA.leadIds[0], tA.agentId, deps.now()],
  );
  const [callRow] = await db.query<{ id: string }>(
    `insert into calls(tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, duration_sec, answered_at, ended_at)
     values($1, 'outbound', $2, $3, $4, $5, $6, 'enroll', '+919876543210', 'completed', 45, $7, $7) returning id`,
    [tA.tenantId, tA.leadIds[0], tA.agentId, tA.agentVersionId, tA.numberId, tA.accountId, deps.now()],
  );
  const [clusterRow] = await db.query<{ id: string }>(
    `insert into failure_clusters(tenant_id, agent_id, mission, type, topic, size, impact, status)
     values($1, $2, 'enroll', 'rag_gap', 'parking', 3, 5, 'open') returning id`,
    [tA.tenantId, tA.agentId],
  );
  const [propRow] = await db.query<{ id: string }>(
    `insert into improvement_proposals(tenant_id, agent_id, cluster_id, kind, title, rationale, patch, base_version_id, status, needs_fact)
     values($1, $2, $3, 'ask_admin_fact', 'Missing info', 'Asked 3 times', '{"kind":"ask_admin_fact","question":"Parking?","topic":"parking","asked_count":3}'::jsonb, $4, 'awaiting_approval', true) returning id`,
    [tA.tenantId, tA.agentId, clusterRow!.id, tA.agentVersionId],
  );
  const [goldRow] = await db.query<{ id: string }>(
    `insert into golden_calls(tenant_id, agent_id, name, mode, language, script, expectations, critical, enabled)
     values($1, $2, 'G1', 'scripted', 'en-IN', '{"lead":{},"mission":"enroll","direction":"outbound","now":"2026-12-15T07:00:00Z","utterances":["hi"],"max_turns":5}'::jsonb, '[{"type":"max_turns","value":5}]'::jsonb, false, true) returning id`,
    [tA.tenantId, tA.agentId],
  );
  const rawLeadTok = 'starter_ingest_token_1234567890abcdef';
  const [lsRow] = await db.query<{ id: string }>(
    `insert into lead_sources(tenant_id, kind, label, token_hash, campaign_id, enabled)
     values($1, 'generic', 'Web form', $2, $3, true) returning id`,
    [tA.tenantId, sha256Hex(rawLeadTok), camp!.id],
  );

  // Every feature Starter lacks must be refused (403 forbidden) on writes
  const starterBlockedWrites: Array<{ method: 'POST' | 'PATCH' | 'DELETE'; url: string; body?: Record<string, unknown>; headers?: Record<string, string> }> = [
    // whatsapp & sms
    { method: 'POST', url: '/api/v1/integrations', body: { kind: 'whatsapp_cloud', phone_number_id: '123456', access_token: 'tok', app_secret: 'sec' } },
    { method: 'POST', url: '/api/v1/integrations', body: { kind: 'sms_plivo', sender_id: 'IRATST', dlt_entity_id: '111111' } },
    { method: 'POST', url: '/api/v1/message-templates', body: { channel: 'whatsapp', name: 't1', language: 'en', body: 'Hi', variables: [], dlt_template_id: null } },
    { method: 'POST', url: '/api/v1/message-templates', body: { channel: 'sms', name: 't2', language: 'en', body: 'Hi', variables: [], dlt_template_id: '123' } },
    { method: 'PATCH', url: `/api/v1/message-templates/${tplWa!.id}`, body: { channel: 'whatsapp', name: 'wa_tpl', language: 'en', body: 'Hi', variables: [], dlt_template_id: null } },
    { method: 'PATCH', url: `/api/v1/message-templates/${tplSms!.id}`, body: { channel: 'sms', name: 'sms_tpl', language: 'en', body: 'Hi', variables: [], dlt_template_id: '123' } },
    { method: 'DELETE', url: `/api/v1/message-templates/${tplWa!.id}` },
    { method: 'DELETE', url: `/api/v1/message-templates/${tplSms!.id}` },
    // webhooks
    { method: 'POST', url: '/api/v1/webhooks', body: { url: 'https://crm.example.test/h', events: ['call.completed'], enabled: true } },
    { method: 'PATCH', url: `/api/v1/webhooks/${whEp!.id}`, body: { url: 'https://crm.example.test/h', events: ['call.completed'], enabled: true } },
    { method: 'POST', url: `/api/v1/webhooks/${whEp!.id}/test` },
    { method: 'POST', url: `/api/v1/webhook-deliveries/${whDel!.id}/resend` },
    // api_ingest
    { method: 'POST', url: '/api/v1/lead-sources', body: { kind: 'generic', label: 'Form', campaign_id: null, field_map: {} } },
    { method: 'PATCH', url: `/api/v1/lead-sources/${lsRow!.id}`, body: { label: 'Form 2' } },
    // automations
    { method: 'POST', url: '/api/v1/automations', body: { name: 'A2', campaign_id: camp!.id, enabled: true, config: { trigger: 'stage_reached', stage: 'interested', minutes: 10 } } },
    { method: 'PATCH', url: `/api/v1/automations/${autoRow!.id}`, body: { name: 'A2', campaign_id: camp!.id, enabled: true, config: { trigger: 'stage_reached', stage: 'interested', minutes: 10 } } },
    { method: 'DELETE', url: `/api/v1/automations/${autoRow!.id}` },
    { method: 'POST', url: '/api/v1/automations/preview', body: { name: 'A2', campaign_id: camp!.id, enabled: true, config: { trigger: 'stage_reached', stage: 'interested', minutes: 10 } } },
    // custom_actions
    { method: 'POST', url: '/api/v1/actions', body: { key: 'a2', description: 'd', method: 'GET', url: 'https://api.example.test/x', params: [], reply_map: { ok: 'ok' }, changes_data: false, enabled: true } },
    { method: 'PATCH', url: `/api/v1/actions/${actRow!.id}`, body: { key: 'a2', description: 'd', method: 'GET', url: 'https://api.example.test/x', params: [], reply_map: { ok: 'ok' }, changes_data: false, enabled: true } },
    { method: 'DELETE', url: `/api/v1/actions/${actRow!.id}` },
    { method: 'POST', url: `/api/v1/actions/${actRow!.id}/test`, body: { values: {} } },
    // whatsapp_chat
    { method: 'PATCH', url: `/api/v1/chats/${chatRow!.id}`, body: { status: 'human' } },
    { method: 'POST', url: `/api/v1/chats/${chatRow!.id}/messages`, body: { text: 'Hello' } },
    // self_improvement
    { method: 'POST', url: `/api/v1/proposals/${propRow!.id}/decision`, body: { action: 'reject', reason: 'no thanks' } },
    { method: 'POST', url: `/api/v1/agents/${tA.agentId}/golden`, body: { name: 'G2', mode: 'scripted', language: 'en-IN', script: { lead: {}, mission: 'enroll', direction: 'outbound', now: '2026-12-15T07:00:00Z', utterances: ['hi'], max_turns: 5 }, expectations: [{ type: 'max_turns', value: 5 }], critical: false, enabled: true } },
    { method: 'PATCH', url: `/api/v1/golden/${goldRow!.id}`, body: { name: 'G2', mode: 'scripted', language: 'en-IN', script: { lead: {}, mission: 'enroll', direction: 'outbound', now: '2026-12-15T07:00:00Z', utterances: ['hi'], max_turns: 5 }, expectations: [{ type: 'max_turns', value: 5 }], critical: false, enabled: true } },
    { method: 'DELETE', url: `/api/v1/golden/${goldRow!.id}` },
    { method: 'POST', url: `/api/v1/agents/${tA.agentId}/golden/from-call`, body: { call_id: callRow!.id, name: 'From call' } },
  ];

  for (const req of starterBlockedWrites) {
    const res = await webApp.inject({
      method: req.method,
      url: req.url,
      headers: req.headers ?? adminHdr,
      payload: req.body,
    });
    assert.equal(res.statusCode, 403, `Starter should block ${req.method} ${req.url} with 403, got ${res.statusCode}: ${res.body}`);
    assert.equal(res.json().error.code, 'forbidden');
  }

  // Starter reads of existing rows still work (06 §2)
  assert.equal((await webApp.inject({ method: 'GET', url: '/api/v1/webhooks', headers: adminHdr })).statusCode, 200);
  assert.equal((await webApp.inject({ method: 'GET', url: '/api/v1/proposals', headers: adminHdr })).statusCode, 200);

  // Starter jobs do not execute the lacking features
  let fetchCalled = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCalled++;
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
  };

  // message.send blocked without whatsapp feature
  const [msgWa] = await db.query<{ id: string }>(
    `insert into messages(tenant_id, template_id, lead_id, channel, to_e164, variables, status, idempotency_key)
     values($1, $2, $3, 'whatsapp', '+919876543210', '["Ravi"]'::jsonb, 'queued', $4) returning id`,
    [tA.tenantId, tplWa!.id, tA.leadIds[0], `starter-wa-${randomUUID()}`],
  );
  await sendMessageJob(deps, tA.tenantId, msgWa!.id, { fetchFn: mockFetch });
  assert.equal(fetchCalled, 0, 'message.send must not send when whatsapp feature is absent');
  const [msgWaAfter] = await db.query<{ status: string }>(`select status from messages where id = $1`, [msgWa!.id]);
  assert.equal(msgWaAfter?.status, 'failed');

  // webhook.deliver blocked without webhooks feature
  await deliverWebhook(deps, whDel!.id, {
    fetchFn: async () => {
      fetchCalled++;
      return { status: 200, headers: new Headers(), body: Buffer.from('ok') };
    },
  });
  assert.equal(fetchCalled, 0, 'webhook.deliver must not deliver without webhooks feature');

  // /hooks/leads/:token stores lead but does NOT add to campaign without api_ingest
  const hookRes = await webApp.inject({
    method: 'POST',
    url: `/hooks/leads/${rawLeadTok}`,
    payload: { phone: '9876543219', name: 'Starter Hook Lead', external_id: 'ext-1' },
  });
  assert.equal(hookRes.statusCode, 200);
  const campLeads = await db.query(`select 1 from campaign_leads where campaign_id = $1`, [camp!.id]);
  assert.equal(campLeads.length, 0, 'hook without api_ingest must not queue into campaign');

  // automations.tick does not enqueue for Starter
  const autoTickRes = await tickAutomations(deps);
  assert.equal(autoTickRes.added, 0);

  // loadBrain omits custom_actions without custom_actions feature
  const brain = await loadBrain(db, tA.tenantId, tA.agentVersionId);
  assert.equal(brain.actions.length, 0, 'loadBrain must omit custom actions when feature is absent');

  // chat.reply does not reply without whatsapp_chat
  await db.query(
    `insert into chat_messages(tenant_id, chat_id, role, text, provider_message_id) values($1, $2, 'customer', 'Hi', 'wamid.in.1')`,
    [tA.tenantId, chatRow!.id],
  );
  await replyToChat(deps, chatRow!.id, { fetchFn: mockFetch });
  assert.equal(fetchCalled, 0, 'chat.reply must not send when whatsapp_chat feature is absent');

  // improve.* jobs do not spend LLM or run without self_improvement
  const llmCallsBefore = deps.fake.llm.calls.length;
  await evaluateCall(deps, callRow!.id);
  assert.equal(deps.fake.llm.calls.length, llmCallsBefore, 'evaluateCall must not call LLM without self_improvement');
  await clusterAgent(deps, tA.agentId);
  assert.equal(await propose(deps, clusterRow!.id), null);
  assert.equal(await regress(deps, propRow!.id), null);
  const [expRow] = await db.query<{ id: string }>(
    `insert into experiments(tenant_id, agent_id, proposal_id, control_version_id, candidate_version_id, candidate_share, status)
     values($1, $2, $3, $4, $4, 0.1, 'running') returning id`,
    [tA.tenantId, tA.agentId, propRow!.id, tA.agentVersionId],
  );
  await tickExperiment(deps, expRow!.id);
  const [expAfter] = await db.query<{ status: string }>(`select status from experiments where id = $1`, [expRow!.id]);
  assert.equal(expAfter?.status, 'running');

  // Also test features Starter HAS (campaigns, inbound, ocr) when stripped from tenant_limits.features
  await db.query(`update tenant_limits set features = '{}' where tenant_id = $1`, [tA.tenantId]);
  const campBody = { name: 'C', purpose: 'promotional', agent_id: tA.agentId, phone_number_id: tA.numberId, timezone: 'Asia/Kolkata', window_start: '10:00', window_end: '18:00', days_of_week: [1], lead_batch_ids: [], retry: { max_attempts: 3, intervals_min: [30, 120] } };
  assert.equal((await webApp.inject({ method: 'POST', url: '/api/v1/campaigns', headers: supHdr, payload: campBody })).statusCode, 403);
  assert.equal((await webApp.inject({ method: 'POST', url: '/api/v1/campaigns/preview', headers: supHdr, payload: campBody })).statusCode, 403);
  assert.equal((await webApp.inject({ method: 'PATCH', url: `/api/v1/campaigns/${camp!.id}`, headers: supHdr, payload: campBody })).statusCode, 403);
  assert.equal((await webApp.inject({ method: 'POST', url: `/api/v1/campaigns/${camp!.id}/action`, headers: supHdr, payload: { action: 'pause' } })).statusCode, 403);
  assert.equal((await webApp.inject({ method: 'PATCH', url: `/api/v1/numbers/${tA.numberId}/routing`, headers: adminHdr, payload: { inbound_agent_id: null, transfer_to_e164: null } })).statusCode, 403);
  assert.equal((await webApp.inject({ method: 'POST', url: '/api/v1/lead-batches', headers: supHdr, payload: { source: 'photo', label: 'p', storage_paths: [], consent_basis: 'explicit', consent_note: 'ok' } })).statusCode, 403);

  // claim_dials without campaigns feature yields 0 rows; resolveInbound without inbound feature refuses agent
  const claimed = await db.query(`select * from app.claim_dials(10, $1)`, [deps.now()]);
  assert.equal(claimed.length, 0);
  const [numRow] = await db.query<{ id: string; e164: string }>(`select id, e164 from phone_numbers where id = $1`, [tA.numberId]);
  const inboundRes = await resolveInbound(deps, tA.accountId, { CallUUID: 'u-no-inbound', To: numRow!.e164, From: '+919876543211' });
  assert.equal(inboundRes.busy, 'no_agent');

  // Restore Growth features on Tenant A for downstream tests
  const [growth] = await db.query<{ id: string }>(`select id from plans where key = 'growth'`);
  await db.query(`select app.assign_plan($1, $2)`, [tA.tenantId, growth!.id]);
});

test('no cost, margin, provider price, or token count in any client route schema, real reply, CSV, Realtime event, or error text', async () => {
  // 1. Scan EVERY client route's reply Zod schema (parsed from src/api/routes/*.ts) for forbidden 05 §8.3 / CallMetrics fields
  const allContractExports: Record<string, unknown> = {
    ...commonContracts,
    ...apiContracts,
    ...billingContracts,
    ...improveContracts,
    ...turnContracts,
    ...eventsContracts,
  };
  const routesDir = new URL('../../src/api/routes/', import.meta.url);
  const routeFiles = readdirSync(routesDir).filter((f) => f.endsWith('.ts'));
  const scannedSchemas = new Set<string>();
  for (const file of routeFiles) {
    const src = readFileSync(new URL(file, routesDir), 'utf8');
    // Match route(app, { ... url: '...', ... reply: SchemaName ... }) calls on non-owner routes
    for (const block of src.matchAll(/route\(app,\s*\{([\s\S]*?)handler\s*:/g)) {
      const cfg = block[1]!;
      const urlM = /\burl\s*:\s*'([^']+)'/.exec(cfg);
      if (urlM && urlM[1]!.startsWith('/api/v1/owner/')) continue;
      const replyM = /\breply\s*:\s*(?:z\.array\()?([A-Z]\w+)/.exec(cfg);
      if (!replyM) continue;
      const schemaName = replyM[1]!;
      if (scannedSchemas.has(schemaName)) continue;
      scannedSchemas.add(schemaName);
      const schema = allContractExports[schemaName];
      assert.ok(schema && typeof schema === 'object' && '_zod' in schema, `Missing contract schema ${schemaName} referenced by ${file}`);
      const jsonSchema = z.toJSONSchema(schema as z.ZodType, { unrepresentable: 'any' });
      const schemaHits = scanJsonSchemaForbiddenKeys(jsonSchema);
      assert.deepEqual(schemaHits, [], `Client reply schema ${schemaName} (${file}) exposes forbidden cost/token fields: ${schemaHits.join(', ')}`);
    }
  }
  assert.ok(scannedSchemas.has('CallDetail') && scannedSchemas.has('Analytics') && scannedSchemas.has('CreditsSummary'));
  // Also scan LiveEvent / MonitorEvent contracts
  for (const evSchemaName of ['LiveEvent', 'MonitorEvent'] as const) {
    const jsonSchema = z.toJSONSchema(allContractExports[evSchemaName] as z.ZodType, { unrepresentable: 'any' });
    assert.deepEqual(scanJsonSchemaForbiddenKeys(jsonSchema), []);
  }

  // 2. Seed rich call/turn/cost/batch/calendar/webhook/chat rows so real replies have full objects, not empty arrays
  const [costCall] = await db.query<{ id: string }>(
    `insert into calls(
       tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, outcome, duration_sec, credits_used, error, metrics
     ) values (
       $1, 'outbound', $2, $3, $4, $5, $6,
       'invite_visit', '+919876543210', 'completed', 'visit_booked', 65, 3,
       'plivo 502 usd_micros=999 cost_paise=420 token limit',
       '{"turns":2,"first_audio_p50":280,"first_audio_p95":310,"content_p50":520,"content_p95":600,"barge_ins":0,"false_barge_ins":0,"speculative_hit_rate":0.5,"hedges":1,"guardrail_hits":0,"stt_restarts":0,"provider_failovers":0,"agent_talk_ms":4000,"customer_talk_ms":2000,"tts_chars":250,"tts_cached_chars":50,"llm_in":1200,"llm_cached_in":800,"llm_out":90}'::jsonb
     ) returning id`,
    [tA.tenantId, tA.leadIds[0], tA.agentId, tA.agentVersionId, tA.numberId, tA.accountId],
  );
  await db.query(
    `insert into call_turns(tenant_id, call_id, seq, role, text, language, started_ms)
     values ($1, $2, 1, 'agent', 'Hello!', 'en-IN', 0), ($1, $2, 2, 'customer', 'Hi', 'en-IN', 900)`,
    [tA.tenantId, costCall!.id],
  );
  await db.query(
    `insert into provider_cost_events(idempotency_key, tenant_id, call_id, provider, service, purpose, model, quantity, tokens_in, tokens_out, cost_paise, usd_micros, usd_inr_rate, source, occurred_at)
     values ($1, $2, $3, 'openrouter', 'llm', 'voice_turn', 'claude', 1, 1200, 90, 42, 4565, 92, 'provider_reported', $4)`,
    [`sec-cost-${randomUUID()}`, tA.tenantId, costCall!.id, deps.now()],
  );
  const [cal] = await db.query<{ id: string }>(
    `insert into calendars(tenant_id, name, timezone, slot_minutes, weekly_hours)
     values($1, 'Sec Cal', 'Asia/Kolkata', 30, '{"1":[["09:00","17:00"]]}'::jsonb) returning id`,
    [tA.tenantId],
  );
  const [batch] = await db.query<{ id: string }>(
    `insert into lead_batches(tenant_id, source, label, consent_basis, consent_note, status, created_by)
     values($1, 'csv', 'Sec Batch', 'explicit', 'ok', 'ready', $2) returning id`,
    [tA.tenantId, tA.adminId],
  );
  await deps.storage.put('lead-uploads', `${tA.tenantId}/rejected-${batch!.id}.csv`, Buffer.from('Phone,Reason\n123,bad\n'), 'text/csv');
  const [camp] = await db.query<{ id: string }>(`select id from campaigns where tenant_id = $1 limit 1`, [tA.tenantId]);
  const [chat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 limit 1`, [tA.tenantId]);
  const [whEp] = await db.query<{ id: string }>(`select id from webhook_endpoints where tenant_id = $1 limit 1`, [tA.tenantId]);

  // 3. Call client GET routes + CSV exports as admin and scan every JSON / CSV / error response
  const adminHdr = { authorization: `Bearer ${tokens.admin}`, 'x-tenant-id': tA.tenantId };
  const clientGets = [
    '/api/v1/me',
    '/api/v1/business',
    '/api/v1/members',
    '/api/v1/audit',
    '/api/v1/numbers',
    '/api/v1/numbers/health',
    '/api/v1/credits',
    '/api/v1/credits/usage?from=2026-12-01&to=2026-12-31&by=agent',
    '/api/v1/credits/history',
    '/api/v1/credits/history.csv',
    '/api/v1/templates',
    '/api/v1/agents',
    `/api/v1/agents/${tA.agentId}`,
    `/api/v1/agents/${tA.agentId}/versions`,
    `/api/v1/agents/${tA.agentId}/documents`,
    `/api/v1/agents/${tA.agentId}/chunks`,
    '/api/v1/lead-batches',
    `/api/v1/lead-batches/${batch!.id}/rows`,
    `/api/v1/lead-batches/${batch!.id}/rejected`,
    '/api/v1/leads',
    `/api/v1/leads/${tA.leadIds[0]}`,
    '/api/v1/dnc',
    '/api/v1/lead-sources',
    '/api/v1/campaigns',
    ...(camp ? [`/api/v1/campaigns/${camp.id}`] : []),
    '/api/v1/calls',
    `/api/v1/calls/${costCall!.id}`,
    `/api/v1/calls/${costCall!.id}/commands`,
    '/api/v1/calls/export',
    '/api/v1/live',
    '/api/v1/calendars',
    `/api/v1/calendars/${cal!.id}/slots?from=2026-12-21T00:00:00Z&to=2026-12-22T00:00:00Z`,
    '/api/v1/appointments',
    '/api/v1/message-templates',
    '/api/v1/integrations',
    '/api/v1/webhooks',
    ...(whEp ? [`/api/v1/webhooks/${whEp.id}/deliveries`] : []),
    '/api/v1/tasks',
    '/api/v1/automations',
    '/api/v1/actions',
    '/api/v1/chats',
    ...(chat ? [`/api/v1/chats/${chat.id}`] : []),
    '/api/v1/analytics?from=2026-12-01&to=2026-12-31',
    '/api/v1/proposals',
    `/api/v1/agents/${tA.agentId}/golden`,
  ];

  for (const url of clientGets) {
    const res = await webApp.inject({ method: 'GET', url, headers: adminHdr });
    assert.equal(res.statusCode, 200, `GET ${url} failed with ${res.statusCode}: ${res.body}`);
    if (url.endsWith('.csv') || url.endsWith('/export') || url.endsWith('/rejected')) {
      for (const bad of FORBIDDEN_CLIENT_KEYS) {
        assert.ok(!res.body.toLowerCase().includes(bad), `CSV ${url} leaked ${bad}`);
      }
    } else {
      const hits = scanForbiddenKeys(res.json());
      assert.deepEqual(hits, [], `GET ${url} leaked forbidden cost/token keys: ${hits.join(', ')}`);
      for (const rawLeak of ['usd_micros', 'cost_paise', 'llm_in', 'tts_chars', '4565']) {
        if (url.startsWith('/api/v1/calls')) {
          assert.ok(!res.body.includes(rawLeak), `GET ${url} leaked raw internal string ${rawLeak}`);
        }
      }
    }
  }

  // 4. Realtime events emitted during test must match LiveEvent/MonitorEvent and contain no cost/token/phone fields
  for (const ev of deps.fake.realtime) {
    if (ev.topic.startsWith('tenant:') && ev.topic.endsWith(':live')) {
      const parsed = LiveEvent.safeParse(ev.payload);
      assert.ok(parsed.success, `Invalid LiveEvent ${JSON.stringify(ev.payload)}`);
      assert.deepEqual(scanForbiddenKeys(ev.payload), []);
    } else if (ev.topic.startsWith('tenant:') && ev.topic.endsWith(':monitor')) {
      const parsed = MonitorEvent.safeParse(ev.payload);
      assert.ok(parsed.success);
      assert.deepEqual(scanForbiddenKeys(ev.payload), []);
    }
  }

  // 5. Error responses never contain cost/margin/token terms
  const errRes = await webApp.inject({ method: 'GET', url: `/api/v1/calls/${ID_0}`, headers: adminHdr });
  assert.equal(errRes.statusCode, 404);
  assert.deepEqual(scanForbiddenKeys(errRes.json()), []);
});
