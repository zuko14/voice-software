import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { PublicConfig } from '../contracts/api.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { TRUSTED_PROXIES, type safeFetch } from '../lib/http.ts';
import { log } from '../lib/log.ts';
import { route } from './route.ts';
import { actionRoutes } from './routes/actions.ts';
import { agentRoutes } from './routes/agents.ts';
import { analyticsRoutes } from './routes/analytics.ts';
import { automationRoutes } from './routes/automations.ts';
import { batchRoutes } from './routes/batches.ts';
import { businessRoutes } from './routes/business.ts';
import { callRoutes } from './routes/calls.ts';
import { callNowRoutes } from './routes/calls-now.ts';
import { calendarRoutes } from './routes/calendars.ts';
import { campaignRoutes } from './routes/campaigns.ts';
import { chatRoutes } from './routes/chats.ts';
import { commandRoutes } from './routes/commands.ts';
import { creditRoutes } from './routes/credits.ts';
import { chunkRoutes } from './routes/chunks.ts';
import { dncRoutes } from './routes/dnc.ts';
import { documentRoutes } from './routes/documents.ts';
import { goldenRoutes } from './routes/golden.ts';
import { leadHookRoutes } from './routes/hooks-leads.ts';
import { whatsappHookRoutes } from './routes/hooks-whatsapp.ts';
import { leadSourceRoutes } from './routes/lead-sources.ts';
import { leadRoutes } from './routes/leads.ts';
import { liveRoutes } from './routes/live.ts';
import { messageRoutes } from './routes/messages.ts';
import { ocrRowRoutes } from './routes/ocr-rows.ts';
import type { MetaFetchFn } from '../leads/sources.ts';
import { previewRoutes } from './routes/preview.ts';
import { proposalRoutes } from './routes/proposals.ts';
import { searchRoutes } from './routes/search.ts';
import { memberRoutes } from './routes/members.ts';
import { meRoutes } from './routes/me.ts';
import { numberHealthRoutes } from './routes/number-health.ts';
import { numberRoutes } from './routes/numbers.ts';
import { ownerCreditRoutes } from './routes/owner-credits.ts';
import { ownerCostRoutes } from './routes/owner-costs.ts';
import { ownerOpsRoutes } from './routes/owner-ops.ts';
import { ownerPlanRoutes } from './routes/owner-plans.ts';
import { ownerTenantRoutes } from './routes/owner-tenants.ts';
import { taskRoutes } from './routes/tasks.ts';
import { templateRoutes } from './routes/templates.ts';
import { uploadRoutes } from './routes/uploads.ts';
import { verdictRoutes } from './routes/verdict.ts';
import { voiceRoutes } from './routes/voices.ts';
import { webCallRoutes } from './routes/web-call.ts';
import { webhookRoutes } from './routes/webhooks.ts';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const NOT_THE_APP = /^\/(api|hooks|plivo|media)\//; // these paths never fall back to index.html
const YEAR = 'public, max-age=31536000, immutable';

// Fastify's own errors, said in our words. Anything else is ours to hide.
function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const e = err as { code?: string; statusCode?: number };
  if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return new AppError('payload_too_large', 'That request is too large');
  if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return new AppError('unsupported_file', 'That kind of content is not accepted');
  if (e.code?.startsWith('FST_ERR_CTP') && e.statusCode && e.statusCode < 500) return new AppError('validation_failed', 'The request body could not be read');
  return new AppError('internal_error', 'Something went wrong');
}

function sendError(req: FastifyRequest, reply: FastifyReply, e: AppError) {
  return reply.code(e.status).send({ error: { code: e.code, message: e.message, ...(e.details !== undefined && { details: e.details }), request_id: req.id } });
}

export function buildServer(deps: Deps, o: { webDist?: string; checkReplies?: boolean; ttsFetch?: typeof fetch; metaFetch?: MetaFetchFn; msgFetch?: typeof fetch; waVerifyToken?: string; webhookFetch?: typeof safeFetch; actionFetch?: typeof safeFetch } = {}): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: TRUSTED_PROXIES, genReqId: () => randomUUID() });
  app.decorate('api', { deps, checkReplies: o.checkReplies ?? false, hits: new Map() });
  app.decorateRequest('userId', '');

  const supabase = new URL(deps.env.SUPABASE_URL);
  const voice = new URL(deps.env.PUBLIC_VOICE_URL);
  const csp = [
    "default-src 'self'", "script-src 'self' blob:", "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${supabase.origin}`, `media-src 'self' blob: ${supabase.origin}`,
    `connect-src 'self' ${supabase.origin} wss://${supabase.host} wss://${voice.host}`,
    "frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'",
  ].join('; ');

  app.addHook('onRequest', async (req, reply) => { reply.header('x-request-id', req.id); });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('content-security-policy', csp).header('strict-transport-security', 'max-age=31536000; includeSubDomains').header('x-frame-options', 'DENY');
  });
  // One line per request, with the route pattern and never the URL: paths carry tokens (/hooks/leads/:token, /media/:token).
  app.addHook('onResponse', async (req, reply) => {
    log.info({ reqId: req.id, method: req.method, route: req.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime), userId: req.userId || undefined }, 'request');
  });

  app.setErrorHandler((err, req, reply) => {
    const e = toAppError(err);
    if (e.code === 'internal_error') log.error({ err: (err as Error).stack ?? String(err), reqId: req.id, route: req.routeOptions.url }, 'unhandled error');
    return sendError(req, reply, e);
  });

  const spa = o.webDist !== undefined && existsSync(o.webDist);
  if (spa) {
    void app.register(fastifyStatic, {
      root: o.webDist!, prefix: '/', cacheControl: false,
      setHeaders: (res, path) => { res.header('cache-control', /[\\/]assets[\\/]/.test(path) ? YEAR : 'no-cache'); }, // hashed files never change; index.html must
    });
  }
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!;
    if (spa && (req.method === 'GET' || req.method === 'HEAD') && !NOT_THE_APP.test(path) && !extname(path)) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return sendError(req, reply, new AppError('not_found', 'Not found'));
  });

  route(app, { method: 'GET', url: '/healthz', auth: 'public', handler: async () => ({ ok: true }) });
  route(app, { method: 'GET', url: '/config.json', auth: 'public', reply: PublicConfig,
    handler: async () => ({ supabase_url: deps.env.SUPABASE_URL, supabase_anon_key: deps.env.SUPABASE_ANON_KEY ?? '', version: VERSION }) });
  meRoutes(app);
  memberRoutes(app);
  ownerTenantRoutes(app);
  ownerOpsRoutes(app);
  ownerPlanRoutes(app);
  creditRoutes(app);
  ownerCreditRoutes(app);
  ownerCostRoutes(app);
  templateRoutes(app);
  agentRoutes(app);
  documentRoutes(app);
  dncRoutes(app);
  batchRoutes(app);
  ocrRowRoutes(app);
  leadRoutes(app);
  leadSourceRoutes(app);
  leadHookRoutes(app, { metaFetch: o.metaFetch });
  messageRoutes(app);
  whatsappHookRoutes(app, { verifyToken: o.waVerifyToken, msgFetch: o.msgFetch });
  chatRoutes(app, { fetchFn: o.msgFetch });
  chunkRoutes(app);
  searchRoutes(app);
  previewRoutes(app);
  voiceRoutes(app, { fetchFn: o.ttsFetch });
  numberRoutes(app);
  numberHealthRoutes(app);
  callRoutes(app);
  callNowRoutes(app);
  liveRoutes(app);
  commandRoutes(app);
  campaignRoutes(app);
  automationRoutes(app);
  calendarRoutes(app);
  taskRoutes(app);
  businessRoutes(app);
  webCallRoutes(app);
  webhookRoutes(app, { fetchFn: o.webhookFetch });
  actionRoutes(app, { fetchFn: o.actionFetch });
  analyticsRoutes(app);
  goldenRoutes(app);
  proposalRoutes(app);
  verdictRoutes(app);
  uploadRoutes(app);
  return app;
}
