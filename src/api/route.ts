import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Feature } from '../contracts/billing.ts';
import type { TenantRole } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { withTenant } from '../db/tenant.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { authenticate, requireTenant } from './auth.ts';

export type ApiState = { deps: Deps; checkReplies: boolean; hits: Map<string, { n: number; resetAt: number }> };
declare module 'fastify' {
  interface FastifyInstance { api: ApiState }
  interface FastifyRequest { userId: string }
}

export type ReqCtx<P, Q, B> = { userId: string; tenantId: string; role: TenantRole | 'platform'; params: P; query: Q; body: B; db: Db; deps: Deps; reqId: string;
  audit(action: string, target: string, detail?: unknown): Promise<void> };

type Auth = 'public' | 'user' | 'platform' | 'owner' | TenantRole;
const PASSWORD_EXEMPT = new Set(['/api/v1/me', '/api/v1/me/password']); // all that a person who must change their password may call
const LIMIT = 300; // requests a minute per user (06 §3)
const STALE_MS = 60_000; // a first request with no reply after this is retried
const KEEP_MS = 24 * 3_600_000;

const forbidden = (m = 'You do not have access to this') => new AppError('forbidden', m);

function parse<T>(schema: z.ZodType<T> | undefined, value: unknown, where: string): T {
  if (!schema) return undefined as T;
  const r = schema.safeParse(value);
  if (!r.success) throw new AppError('validation_failed', 'Some fields are not valid', { in: where, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return r.data;
}

// shortcut: counted per web instance in memory, so N instances allow N × 300; entries are tiny (one per user), upgrade to a shared counter when the web service scales out.
function countRequest(api: ApiState, userId: string, reply: FastifyReply): void {
  const now = api.deps.now().getTime();
  let h = api.hits.get(userId);
  if (!h || h.resetAt <= now) api.hits.set(userId, (h = { n: 0, resetAt: now + 60_000 }));
  if (++h.n > LIMIT) {
    reply.header('retry-after', String(Math.ceil((h.resetAt - now) / 1000)));
    throw new AppError('rate_limited', 'Too many requests. Wait a moment and try again');
  }
}

type Who = { userId: string; tenantId: string; role: TenantRole | 'platform' };

// Resolves who is calling and checks the role in short queries, so nothing is held while a handler runs.
async function identify(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, d: { auth: Auth; url: string; method: string; hideFromSupport?: boolean }): Promise<Who> {
  const { deps } = app.api;
  if (d.auth === 'public') return { userId: '', tenantId: '', role: 'viewer' };
  const { userId, aal } = await authenticate(deps, req.headers.authorization);
  req.userId = userId;
  countRequest(app.api, userId, reply);
  if (!PASSWORD_EXEMPT.has(d.url)) {
    const [p] = await deps.db.query<{ must_change_password: boolean }>('select must_change_password from user_profiles where user_id = $1', [userId]);
    if (p?.must_change_password) throw new AppError('forbidden', 'Set a new password to continue', { reason: 'must_change_password' });
  }
  if (d.auth === 'user') return { userId, tenantId: '', role: 'viewer' }; // no client chosen: the lowest role

  if (d.auth === 'platform' || d.auth === 'owner') {
    const [admin] = await deps.db.query<{ role: 'owner' | 'support' }>('select role from platform_admins where user_id = $1', [userId]);
    if (!admin) throw new AppError('not_found', 'Not found'); // a client's own admin must not learn that the owner panel exists
    if (aal !== 'aal2') throw forbidden('Two-step sign-in is required'); // 03 §9: TOTP is mandatory for the owner panel
    if (d.auth === 'owner' && admin.role !== 'owner') throw d.hideFromSupport ? new AppError('not_found', 'Not found') : forbidden(); // money screens do not exist for support
    return { userId, tenantId: '', role: 'platform' };
  }

  const tenantId = req.headers['x-tenant-id'] as string; // requireTenant refuses anything that is not a uuid
  const role = await requireTenant(deps, userId, tenantId, d.auth, d.method !== 'GET', aal);
  return { userId, tenantId, role };
}

// Reads need no feature; writes need it in tenant_limits.features (06 §2).
async function requireFeature(deps: Deps, tenantId: string, feature: z.infer<typeof Feature>): Promise<void> {
  const ok = await deps.db.query('select 1 from tenant_limits where tenant_id = $1 and $2 = any(features)', [tenantId, feature]);
  if (!ok.length) throw forbidden('Your plan does not include this');
}

type Replay = { status: number; response: unknown };

// Returns a stored reply to send instead of running, or null when this request owns the key and must run.
async function beginIdempotent(deps: Deps, userId: string, routeKey: string, key: string, hash: string): Promise<Replay | null> {
  const now = deps.now();
  const at = [userId, routeKey, key];
  const ins = await deps.db.query('insert into idempotency_keys(user_id, route, key, body_hash, created_at) values($1,$2,$3,$4,$5) on conflict do nothing returning 1', [...at, hash, now]);
  if (ins.length) return null;
  const [row] = await deps.db.query<{ body_hash: string; status: number | null; response: unknown; created_at: Date }>(
    'select body_hash, status, response, created_at from idempotency_keys where user_id = $1 and route = $2 and key = $3', at);
  if (!row) throw new AppError('conflict', 'Please try again');
  const age = now.getTime() - row.created_at.getTime();
  const expired = age > KEEP_MS;
  if (!expired && row.body_hash !== hash) throw new AppError('conflict', 'This Idempotency-Key was already used for a different request');
  if (!expired && row.status !== null) return { status: row.status, response: row.response };
  if (!expired && age <= STALE_MS) throw new AppError('conflict', 'The first request with this Idempotency-Key is still running');
  // Old and unanswered, or too old to trust: one retrier takes it over (compare and swap on created_at).
  const took = await deps.db.query(
    'update idempotency_keys set body_hash = $4, status = null, response = null, created_at = $5 where user_id = $1 and route = $2 and key = $3 and created_at = $6 returning 1',
    [...at, hash, now, row.created_at]);
  if (!took.length) throw new AppError('conflict', 'The first request with this Idempotency-Key is still running');
  return null;
}

export function route<P, Q, B, R>(app: FastifyInstance, d: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; auth: Auth;
  params?: z.ZodType<P>; query?: z.ZodType<Q>; body?: z.ZodType<B>; reply?: z.ZodType<R>; idempotent?: boolean; feature?: z.infer<typeof Feature>; slow?: boolean; hideFromSupport?: boolean; csv?: string; mime?: string;
  handler(c: ReqCtx<P, Q, B>): Promise<R> }): void {
  app.route({
    method: d.method, url: d.url,
    handler: async (req, reply) => {
      const { deps, checkReplies } = app.api;
      const who = await identify(app, req, reply, d);
      if (d.feature && d.method !== 'GET') await requireFeature(deps, who.tenantId, d.feature);
      const params = parse(d.params, req.params, 'params');
      const query = parse(d.query, req.query, 'query');
      const body = d.body ? parse(d.body, req.body, 'body') : (undefined as B);

      let key: string | undefined;
      if (d.idempotent) {
        const raw = req.headers['idempotency-key'];
        if (raw !== undefined) {
          key = z.string().min(8).max(200).safeParse(raw).data;
          if (!key) throw new AppError('validation_failed', 'Idempotency-Key must be 8 to 200 characters');
        }
      }
      const routeKey = `${d.method} ${d.url}`;
      if (key) {
        const replay = await beginIdempotent(deps, who.userId, routeKey, key, sha256Hex(JSON.stringify(req.body ?? null)));
        if (replay) return reply.code(replay.status).send(replay.response);
      }

      const ctxFor = (db: Db): ReqCtx<P, Q, B> => ({
        ...who, params, query, body, db, deps, reqId: req.id,
        audit: async (action, target, detail) => {
          await db.query('select app.audit($1, $2, $3, $4::jsonb, $5::inet)', [who.tenantId || null, action, target, JSON.stringify(detail ?? {}), req.ip]);
        },
      });
      const claims = { userId: who.userId, tenantId: who.tenantId || null };
      try {
        let result: R;
        if (d.auth === 'public') result = await d.handler(ctxFor(deps.db));
        else if (d.slow) result = await d.handler(ctxFor({ query: (t, p) => withTenant(deps.db, claims, (tx) => tx.query(t, p)), tx: (fn) => withTenant(deps.db, claims, fn) })); // one short transaction per call, none while waiting
        else result = await withTenant(deps.db, claims, (tx) => d.handler(ctxFor(tx)));
        if (checkReplies && d.reply) {
          const ok = d.reply.safeParse(result);
          if (!ok.success) throw new Error(`reply of ${routeKey} does not match its schema: ${ok.error.message}`);
        }
        if (key) await deps.db.query('update idempotency_keys set status = 200, response = $4::jsonb where user_id = $1 and route = $2 and key = $3', [who.userId, routeKey, key, JSON.stringify(result ?? null)]);
        if (d.csv) reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${d.csv}-${deps.now().toISOString().slice(0, 10)}.csv"`);
        else if (d.mime) reply.type(d.mime);
        return reply.send(result);
      } catch (e) {
        // an error is not remembered: the same key may try again
        if (key) await deps.db.query('delete from idempotency_keys where user_id = $1 and route = $2 and key = $3', [who.userId, routeKey, key]).catch(() => {});
        throw e;
      }
    },
  });
}
