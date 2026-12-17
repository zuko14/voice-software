import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../src/db/client.ts';
import { AppError } from '../../src/lib/errors.ts';
import { log } from '../../src/lib/log.ts';
import { buildServer } from '../../src/api/server.ts';
import { route } from '../../src/api/route.ts';
import { ApiError } from '../../src/contracts/common.ts';
import { PublicConfig } from '../../src/contracts/api.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent'; // calls to log.* are still seen by mock.method
const shared = await makeDb(); // one migrated database for the file, as in test/db/queue.test.ts
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const WEB = mkdtempSync(join(tmpdir(), 'web-dist-'));
mkdirSync(join(WEB, 'assets'));
writeFileSync(join(WEB, 'index.html'), '<!doctype html><title>app</title>');
writeFileSync(join(WEB, 'assets', 'app-1a2b3c.js'), 'console.log(1)');

function setup(over: { db?: Db; web?: boolean } = {}) {
  const d = fakeDeps({ db: over.db ?? shared });
  const app = buildServer(d, { checkReplies: true, ...(over.web === false ? {} : { webDist: WEB }) });
  return { d, app };
}
type Setup = ReturnType<typeof setup>;
type Opt = { user?: string; tenant?: string; body?: unknown; key?: string; headers?: Record<string, string>; raw?: string };
const call = (s: Setup, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, o: Opt = {}) => s.app.inject({
  method, url,
  headers: {
    ...(o.user ? { authorization: `Bearer ${s.d.fake.signIn(o.user, {})}` } : {}),
    ...(o.tenant ? { 'x-tenant-id': o.tenant } : {}),
    ...(o.key ? { 'idempotency-key': o.key } : {}),
    ...(o.raw !== undefined ? { 'content-type': 'application/json' } : {}),
    ...o.headers,
  },
  ...(o.raw !== undefined ? { payload: o.raw } : o.body !== undefined ? { payload: o.body as object } : {}),
});
const noContent = z.object({ ok: z.literal(true) });

const newUser = async (tag: string) => (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID()}@example.test`]))[0]!.id;
const member = async (tenantId: string, role: string) => {
  const id = await newUser(role);
  await shared.query('insert into memberships(tenant_id,user_id,role) values($1,$2,$3)', [tenantId, id, role]);
  return id;
};
const platformAdmin = async (role: 'owner' | 'support') => {
  const id = await newUser(role);
  await shared.query('insert into platform_admins(user_id,role) values($1,$2)', [id, role]);
  return id;
};

// ---------- built-in routes, headers, static files ----------
test('GET /healthz and GET /config.json answer without sign-in, with request id and security headers', async () => {
  const s = setup();
  const h = await call(s, 'GET', '/healthz');
  assert.equal(h.statusCode, 200);
  assert.deepEqual(h.json(), { ok: true });
  assert.match(String(h.headers['x-request-id']), /^[0-9a-f-]{36}$/);
  const c = await call(s, 'GET', '/config.json');
  const cfg = PublicConfig.parse(c.json());
  assert.equal(cfg.supabase_url, 'https://project.example.test');
  assert.equal(cfg.supabase_anon_key, 'anon-test');
  assert.ok(!JSON.stringify(cfg).includes('service-test'), 'the service key must never be served');
  for (const r of [h, c]) {
    assert.match(String(r.headers['strict-transport-security']), /max-age=\d+/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    const csp = String(r.headers['content-security-policy']);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /connect-src[^;]*https:\/\/project\.example\.test[^;]*wss:\/\/project\.example\.test/);
  }
});

test('web/dist is served with an SPA fallback: hashed assets cached a year, index.html never', async () => {
  const s = setup();
  const asset = await call(s, 'GET', '/assets/app-1a2b3c.js');
  assert.equal(asset.statusCode, 200);
  assert.match(String(asset.headers['cache-control']), /max-age=31536000/);
  assert.match(String(asset.headers['cache-control']), /immutable/);
  for (const url of ['/', '/index.html', '/campaigns/123/edit']) {
    const r = await call(s, 'GET', url);
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, /<title>app<\/title>/);
    assert.match(String(r.headers['cache-control']), /no-cache/, url);
    assert.ok(r.headers['x-frame-options'], 'security headers also on static files');
  }
  // a missing file or an API path is a JSON 404, never the app shell
  for (const url of ['/assets/missing.js', '/api/v1/nothing', '/hooks/leads/x', '/plivo/acc/answer']) {
    const r = await call(s, 'GET', url);
    assert.equal(r.statusCode, 404, url);
    assert.equal(ApiError.parse(r.json()).error.code, 'not_found');
  }
});

test('without a web/dist folder the API still starts and unknown paths are JSON 404', async () => {
  const s = setup({ web: false });
  const r = await call(s, 'GET', '/');
  assert.equal(r.statusCode, 404);
  assert.equal(ApiError.parse(r.json()).error.code, 'not_found');
});

// ---------- errors ----------
test('errors always match ApiError and carry the request id; bad input is validation_failed', async () => {
  const s = setup();
  route(s.app, { method: 'POST', url: '/api/v1/echo', auth: 'user', body: z.object({ n: z.number().int() }), query: z.object({ q: z.coerce.number().default(7) }),
    reply: z.object({ n: z.number(), q: z.number() }), handler: async (c) => ({ n: c.body.n, q: c.query.q }) });
  const u = await newUser('plain');

  const noToken = await call(s, 'POST', '/api/v1/echo', { body: { n: 1 } });
  assert.equal(noToken.statusCode, 401);
  const err = ApiError.parse(noToken.json());
  assert.equal(err.error.code, 'unauthorized');
  assert.equal(err.error.request_id, noToken.headers['x-request-id']);

  const badToken = await call(s, 'POST', '/api/v1/echo', { body: { n: 1 }, headers: { authorization: 'Bearer nope' } });
  assert.equal(badToken.statusCode, 401);

  const bad = await call(s, 'POST', '/api/v1/echo', { user: u, body: { n: 'x' } });
  assert.equal(bad.statusCode, 422);
  assert.equal(ApiError.parse(bad.json()).error.code, 'validation_failed');
  assert.ok(ApiError.parse(bad.json()).error.details);

  const badJson = await call(s, 'POST', '/api/v1/echo', { user: u, raw: '{"n":' });
  assert.equal(badJson.statusCode, 422);
  assert.equal(ApiError.parse(badJson.json()).error.code, 'validation_failed');

  const big = await call(s, 'POST', '/api/v1/echo', { user: u, raw: JSON.stringify({ n: 1, pad: 'x'.repeat(1_100_000) }) });
  assert.equal(big.statusCode, 413);
  assert.equal(ApiError.parse(big.json()).error.code, 'payload_too_large');

  const ok = await call(s, 'POST', '/api/v1/echo', { user: u, body: { n: 3, extra: 'dropped' } });
  assert.deepEqual(ok.json(), { n: 3, q: 7 });
});

test('an unexpected error returns internal_error with no detail, and the stack goes to the log with the request id', async () => {
  const s = setup();
  route(s.app, { method: 'GET', url: '/api/v1/boom', auth: 'public', handler: async () => { throw new Error('secret-detail postgres://user:pw@host'); } });
  route(s.app, { method: 'GET', url: '/api/v1/known', auth: 'public', handler: async () => { throw new AppError('limit_reached', 'You have 3 agents', { max: 3 }); } });
  const logged = mock.method(log, 'error', () => {});
  try {
    const r = await call(s, 'GET', '/api/v1/boom');
    assert.equal(r.statusCode, 500);
    const e = ApiError.parse(r.json());
    assert.equal(e.error.code, 'internal_error');
    assert.equal(e.error.details, undefined);
    assert.ok(!r.body.includes('secret-detail') && !r.body.includes('postgres://'));
    const [fields] = logged.mock.calls.at(-1)!.arguments as [{ err: string; reqId: string }];
    assert.match(fields.err, /secret-detail[\s\S]*\bat /); // the stack
    assert.equal(fields.reqId, r.headers['x-request-id']);

    const k = await call(s, 'GET', '/api/v1/known');
    assert.equal(k.statusCode, 409);
    assert.deepEqual(ApiError.parse(k.json()).error, { code: 'limit_reached', message: 'You have 3 agents', details: { max: 3 }, request_id: String(k.headers['x-request-id']) });
  } finally { logged.mock.restore(); }
});

test('in tests a reply that does not match its schema fails the request', async () => {
  const s = setup();
  route(s.app, { method: 'GET', url: '/api/v1/wrong', auth: 'public', reply: noContent, handler: async () => ({ ok: false }) as never });
  const r = await call(s, 'GET', '/api/v1/wrong');
  assert.equal(r.statusCode, 500);
  assert.equal(ApiError.parse(r.json()).error.code, 'internal_error');
});

// ---------- who may call ----------
test('tenant routes: token, X-Tenant-Id, membership, minimum role and tenant status', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const other = await seedTenant(shared, { leads: 0 });
  const viewer = await member(t.tenantId, 'viewer');
  const telecaller = await member(t.tenantId, 'telecaller');
  const disabled = await member(t.tenantId, 'admin');
  await shared.query('update memberships set disabled_at = now() where user_id = $1', [disabled]);
  const stranger = await newUser('stranger');
  const seen: unknown[] = [];
  route(s.app, { method: 'GET', url: '/api/v1/t/viewer', auth: 'viewer', handler: async (c) => { seen.push([c.userId, c.tenantId, c.role]); return { ok: true }; } });
  route(s.app, { method: 'GET', url: '/api/v1/t/supervisor', auth: 'supervisor', handler: async () => ({ ok: true }) });
  route(s.app, { method: 'GET', url: '/api/v1/t/admin', auth: 'admin', handler: async () => ({ ok: true }) });
  route(s.app, { method: 'POST', url: '/api/v1/t/write', auth: 'viewer', handler: async () => ({ ok: true }) });
  const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode === 200 ? 200 : ApiError.parse(x.json()).error.code; };

  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { tenant: t.tenantId })), 'unauthorized');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: viewer })), 'validation_failed');                       // no X-Tenant-Id
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: viewer, tenant: 'not-a-uuid' })), 'validation_failed');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: stranger, tenant: t.tenantId })), 'not_found');          // not a member: 404, so a client's existence is not revealed
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: viewer, tenant: other.tenantId })), 'not_found');         // member of another client only
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: disabled, tenant: t.tenantId })), 'not_found');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: viewer, tenant: t.tenantId })), 200);
  assert.deepEqual(seen, [[viewer, t.tenantId, 'viewer']]);
  assert.equal(await code(call(s, 'GET', '/api/v1/t/supervisor', { user: viewer, tenant: t.tenantId })), 'forbidden');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/supervisor', { user: telecaller, tenant: t.tenantId })), 'forbidden');
  assert.equal(await code(call(s, 'GET', '/api/v1/t/supervisor', { user: t.supervisorId, tenant: t.tenantId })), 200);
  assert.equal(await code(call(s, 'GET', '/api/v1/t/supervisor', { user: t.adminId, tenant: t.tenantId })), 200);          // higher roles pass
  assert.equal(await code(call(s, 'GET', '/api/v1/t/admin', { user: t.supervisorId, tenant: t.tenantId })), 'forbidden');

  await shared.query(`update tenants set status = 'suspended' where id = $1`, [t.tenantId]);
  assert.equal(await code(call(s, 'GET', '/api/v1/t/viewer', { user: t.adminId, tenant: t.tenantId })), 200);               // a suspended client can still be read
  assert.equal(await code(call(s, 'POST', '/api/v1/t/write', { user: t.adminId, tenant: t.tenantId })), 'tenant_suspended'); // not written
});

test('user, platform and owner routes; owner routes need two-step sign-in', async () => {
  const s = setup();
  const plain = await newUser('plain');
  const support = await platformAdmin('support');
  const owner = await platformAdmin('owner');
  const roles: unknown[] = [];
  route(s.app, { method: 'GET', url: '/api/v1/u/self', auth: 'user', handler: async (c) => { roles.push([c.tenantId, c.role]); return { ok: true }; } });
  route(s.app, { method: 'GET', url: '/api/v1/owner/a', auth: 'platform', handler: async (c) => { roles.push(c.role); return { ok: true }; } });
  route(s.app, { method: 'POST', url: '/api/v1/owner/b', auth: 'owner', handler: async () => ({ ok: true }) });
  const status = async (url: string, user: string, aal: 'aal1' | 'aal2' = 'aal2', method: 'GET' | 'POST' = 'GET') => (await s.app.inject({ method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user, { aal })}` } })).statusCode;

  assert.equal(await status('/api/v1/u/self', plain, 'aal1'), 200);
  assert.equal(await status('/api/v1/owner/a', plain), 404);                                 // not a platform admin: the panel does not exist for them
  assert.equal(await status('/api/v1/owner/a', support), 200);
  assert.equal(await status('/api/v1/owner/a', owner), 200);
  assert.equal(await status('/api/v1/owner/b', support, 'aal2', 'POST'), 403);                 // support never writes money
  assert.equal(await status('/api/v1/owner/b', owner, 'aal2', 'POST'), 200);
  assert.equal(await status('/api/v1/owner/a', owner, 'aal1'), 403);                          // TOTP is mandatory on /owner/*
  assert.equal(await status('/api/v1/owner/b', owner, 'aal1', 'POST'), 403);
  assert.deepEqual(roles, [['', 'viewer'], 'platform', 'platform']);
});

test('a missing plan feature gives forbidden on writes, never on GET', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const h = async () => ({ ok: true as const });
  route(s.app, { method: 'GET', url: '/api/v1/t/gated', auth: 'viewer', feature: 'campaigns', handler: h });
  route(s.app, { method: 'POST', url: '/api/v1/t/gated', auth: 'admin', feature: 'campaigns', handler: h });
  route(s.app, { method: 'POST', url: '/api/v1/free', auth: 'admin', handler: h });
  await shared.query(`update tenant_limits set features = '{inbound}' where tenant_id = $1`, [t.tenantId]);
  const as = { user: t.adminId, tenant: t.tenantId };
  assert.equal((await call(s, 'GET', '/api/v1/t/gated', as)).statusCode, 200);
  const w = await call(s, 'POST', '/api/v1/t/gated', as);
  assert.equal(w.statusCode, 403);
  assert.deepEqual([ApiError.parse(w.json()).error.code, ApiError.parse(w.json()).error.message], ['forbidden', 'Your plan does not include this']);
  assert.equal((await call(s, 'POST', '/api/v1/free', as)).statusCode, 200);
  await shared.query(`update tenant_limits set features = '{inbound,campaigns}' where tenant_id = $1`, [t.tenantId]);
  assert.equal((await call(s, 'POST', '/api/v1/t/gated', as)).statusCode, 200);
});

// ---------- one transaction, as the user ----------
test('a tenant route runs in one withTenant transaction: RLS role, audit rows kept on success, none on failure', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  route(s.app, { method: 'POST', url: '/api/v1/t/ok', auth: 'admin', reply: z.object({ role: z.string() }),
    handler: async (c) => { await c.audit('test.ok', 'thing:1', { a: 1 }); return { role: (await c.db.query<{ r: string }>('select current_user r'))[0]!.r }; } });
  route(s.app, { method: 'POST', url: '/api/v1/t/fail', auth: 'admin',
    handler: async (c) => { await c.audit('test.fail', 'thing:2'); throw new AppError('conflict', 'nope'); } });
  const as = { user: t.adminId, tenant: t.tenantId };
  const ok = await call(s, 'POST', '/api/v1/t/ok', as);
  assert.deepEqual(ok.json(), { role: 'authenticated' });
  assert.equal((await call(s, 'POST', '/api/v1/t/fail', as)).statusCode, 409);
  const rows = await shared.query<{ action: string; actor_user_id: string }>('select action, actor_user_id from audit_log where tenant_id = $1 order by id', [t.tenantId]);
  assert.deepEqual(rows.map((r) => [r.action, r.actor_user_id]), [['test.ok', t.adminId]]);
});

// ---------- slow routes ----------
/** Counts open transactions. PGlite has one connection, so an open transaction also blocks every other query: a held one would stall the test. */
function counted(db: Db) {
  let open = 0;
  const pool: Db = { query: (text, params) => db.query(text, params), tx: async (fn) => { open++; try { return await db.tx(fn); } finally { open--; } } };
  return { pool, open: () => open };
}

test('a slow route holds no transaction while it waits, so 20 at once leave the pool free', async () => {
  const p = counted(shared);
  const s = setup({ db: p.pool });
  const t = await seedTenant(shared, { leads: 0 });
  const normalGate = Promise.withResolvers<void>();
  const slowGate = Promise.withResolvers<void>();
  const entered = { slow: 0, normal: 0 };
  route(s.app, { method: 'POST', url: '/api/v1/t/slow', auth: 'admin', slow: true, reply: z.object({ n: z.number() }),
    handler: async (c) => { entered.slow++; await slowGate.promise; await c.audit('test.slow', 'x:1'); return { n: Number((await c.db.query<{ n: number }>('select 1 n'))[0]!.n) }; } });
  route(s.app, { method: 'POST', url: '/api/v1/t/normal', auth: 'admin', handler: async () => { entered.normal++; await normalGate.promise; return { ok: true }; } });
  route(s.app, { method: 'GET', url: '/api/v1/t/ping', auth: 'viewer', handler: async () => ({ ok: true }) });
  const as = { user: t.adminId, tenant: t.tenantId };

  // the control: a normal route keeps its transaction open while it waits
  const normal = call(s, 'POST', '/api/v1/t/normal', as);
  while (entered.normal < 1) await sleep(5);
  assert.equal(p.open(), 1);
  normalGate.resolve();
  assert.equal((await normal).statusCode, 200);
  assert.equal(p.open(), 0);

  const slow = Array.from({ length: 20 }, () => call(s, 'POST', '/api/v1/t/slow', as));
  while (entered.slow < 20) await sleep(5);
  assert.equal(p.open(), 0);
  const ping = await Promise.race([call(s, 'GET', '/api/v1/t/ping', as), sleep(2000).then(() => null)]);
  assert.equal(ping?.statusCode, 200, 'the database is free for other requests');
  slowGate.resolve();
  const done = await Promise.all(slow);
  assert.ok(done.every((r) => r.statusCode === 200 && r.json().n === 1));
  assert.equal((await shared.query('select 1 from audit_log where tenant_id = $1 and action = $2', [t.tenantId, 'test.slow'])).length, 20);
});

// ---------- idempotency ----------
test('Idempotency-Key: same body returns the first reply once, another body is a conflict, a running request is a conflict', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  const runs: number[] = [];
  const gate = { p: Promise.resolve() as Promise<void> };
  // slow: PGlite has one connection, so a request that waits inside a transaction would block the second one
  route(s.app, { method: 'POST', url: '/api/v1/t/make', auth: 'admin', idempotent: true, slow: true, body: z.object({ name: z.string() }), reply: z.object({ n: z.number(), name: z.string() }),
    handler: async (c) => { runs.push(1); await gate.p; return { n: runs.length, name: c.body.name }; } });
  const as = { user: t.adminId, tenant: t.tenantId };
  const code = (r: { statusCode: number; json(): unknown }) => (r.statusCode === 200 ? 200 : ApiError.parse(r.json()).error.code);

  const a = await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-aaaaaaaa', body: { name: 'x' } });
  const b = await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-aaaaaaaa', body: { name: 'x' } });
  assert.deepEqual([a.statusCode, b.statusCode, runs.length], [200, 200, 1]);
  assert.deepEqual(b.json(), a.json());
  assert.equal(code(await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-aaaaaaaa', body: { name: 'other' } })), 'conflict');
  assert.equal(runs.length, 1);

  // no key: every request runs. A key that is too short is rejected.
  await call(s, 'POST', '/api/v1/t/make', { ...as, body: { name: 'x' } });
  await call(s, 'POST', '/api/v1/t/make', { ...as, body: { name: 'x' } });
  assert.equal(runs.length, 3);
  assert.equal(code(await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'short', body: { name: 'x' } })), 'validation_failed');

  // the key belongs to one user: another admin with the same key runs the handler
  const second = await member(t.tenantId, 'admin');
  assert.equal(code(await call(s, 'POST', '/api/v1/t/make', { user: second, tenant: t.tenantId, key: 'key-aaaaaaaa', body: { name: 'x' } })), 200);
  assert.equal(runs.length, 4);

  // running: the second request with the same key does not run the handler again
  const hold = Promise.withResolvers<void>();
  gate.p = hold.promise;
  const first = call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-running1', body: { name: 'r' } });
  while (runs.length < 5) await sleep(5);
  assert.equal(code(await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-running1', body: { name: 'r' } })), 'conflict');
  assert.equal(runs.length, 5);
  hold.resolve();
  assert.equal((await first).statusCode, 200);
  assert.deepEqual((await call(s, 'POST', '/api/v1/t/make', { ...as, key: 'key-running1', body: { name: 'r' } })).json(), (await first).json());
  assert.equal(runs.length, 5);
});

test('Idempotency-Key: a first request with no reply after 60 s is retried; an error reply is not remembered', async () => {
  const s = setup();
  const t = await seedTenant(shared, { leads: 0 });
  let runs = 0;
  let fail = true;
  route(s.app, { method: 'POST', url: '/api/v1/t/maybe', auth: 'admin', idempotent: true, handler: async () => { runs++; if (fail) throw new AppError('conflict', 'try later'); return { ok: true }; } });
  const as = { user: t.adminId, tenant: t.tenantId };
  const hash = (await import('../../src/lib/crypto.ts')).sha256Hex(JSON.stringify(null));

  // a crashed first request left a row with no reply
  const stale = async (secondsAgo: number, key: string) => shared.query(
    'insert into idempotency_keys(user_id, route, key, body_hash, created_at) values($1,$2,$3,$4,$5)',
    [t.adminId, 'POST /api/v1/t/maybe', key, hash, new Date(s.d.now().getTime() - secondsAgo * 1000)]);
  await stale(30, 'key-recent01');
  await stale(61, 'key-stale001');
  fail = false;
  assert.equal((await call(s, 'POST', '/api/v1/t/maybe', { ...as, key: 'key-recent01' })).statusCode, 409);
  assert.equal(runs, 0);
  assert.equal((await call(s, 'POST', '/api/v1/t/maybe', { ...as, key: 'key-stale001' })).statusCode, 200);
  assert.equal(runs, 1);
  assert.equal((await call(s, 'POST', '/api/v1/t/maybe', { ...as, key: 'key-stale001' })).statusCode, 200);
  assert.equal(runs, 1, 'the retried request stored its reply');

  fail = true;
  assert.equal((await call(s, 'POST', '/api/v1/t/maybe', { ...as, key: 'key-error001' })).statusCode, 409);
  fail = false;
  assert.equal((await call(s, 'POST', '/api/v1/t/maybe', { ...as, key: 'key-error001' })).statusCode, 200); // runs again, not the stored error
  assert.equal(runs, 3);
});

// ---------- rate limit ----------
test('300 requests a minute per user, then rate_limited with Retry-After; the next minute starts fresh', async () => {
  const s = setup();
  const a = await newUser('a');
  const b = await newUser('b');
  route(s.app, { method: 'GET', url: '/api/v1/ping', auth: 'user', handler: async () => ({ ok: true }) });
  const token = s.d.fake.signIn(a);
  const hit = () => s.app.inject({ method: 'GET', url: '/api/v1/ping', headers: { authorization: `Bearer ${token}` } });
  for (let i = 0; i < 300; i++) assert.equal((await hit()).statusCode, 200, `request ${i + 1}`);
  s.d.fake.clock.advance(20_000);
  const over = await hit();
  assert.equal(over.statusCode, 429);
  assert.equal(ApiError.parse(over.json()).error.code, 'rate_limited');
  assert.equal(over.headers['retry-after'], '40');
  assert.equal((await call(s, 'GET', '/api/v1/ping', { user: b })).statusCode, 200);       // another user is not affected
  assert.equal((await call(s, 'GET', '/healthz')).statusCode, 200);                         // public routes are not counted
  s.d.fake.clock.advance(40_000);
  assert.equal((await hit()).statusCode, 200);
});
