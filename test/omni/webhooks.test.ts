import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { DeliveryPage, WebhookCreated } from '../../src/contracts/api.ts';
import { WebhookEnvelope } from '../../src/contracts/events.ts';
import { runJobs } from '../../src/db/queue.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createSafeFetch, safeFetch, type SafeFetchOptions, type SafeResponse } from '../../src/lib/http.ts';
import { deliverWebhook, emit, signBody, testWebhookEndpoint } from '../../src/omni/webhooks.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

async function disableWebhooks(db: Awaited<ReturnType<typeof makeDb>>, tenantId: string): Promise<void> {
  await db.query(
    `update public.tenant_limits
     set features = array_remove(features, 'webhooks')
     where tenant_id = $1`,
    [tenantId],
  );
}

async function enableWebhooks(db: Awaited<ReturnType<typeof makeDb>>, tenantId: string): Promise<void> {
  await db.query(
    `update public.tenant_limits
     set features = array_append(features, 'webhooks')
     where tenant_id = $1 and not ('webhooks' = any(features))`,
    [tenantId],
  );
}

test('signBody matches the Node and Python verification samples in docs/guides/webhooks.md', () => {
  const guide = readFileSync(new URL('../../docs/guides/webhooks.md', import.meta.url), 'utf8');
  const jsMatch = guide.match(/```(?:js|javascript|ts)\n([\s\S]*?)```/);
  const pyMatch = guide.match(/```python\n([\s\S]*?)```/);
  assert.ok(jsMatch?.[1], 'docs/guides/webhooks.md must include a Node verification sample');
  assert.ok(pyMatch?.[1], 'docs/guides/webhooks.md must include a Python verification sample');

  const secret = 'whsec_test_secret_123456';
  const rawBody = JSON.stringify({
    id: randomUUID(),
    type: 'call.completed',
    created_at: '2026-12-15T07:00:00.000Z',
    tenant_id: randomUUID(),
    data: { outcome: 'booked' },
  });
  const nowSec = 1797318000;
  const at = new Date(nowSec * 1000);
  const sig = signBody(secret, rawBody, at);
  assert.match(sig, new RegExp(`^t=${nowSec},v1=[0-9a-f]{64}$`));

  // Execute the Node sample from the guide
  const nodeFnBody = jsMatch[1].replace(/^import\s+[^\n]+\n+/gm, '');
  const nodeVerify = new Function(
    'createHmac',
    'timingSafeEqual',
    `${nodeFnBody}\nreturn verifyWebhookSignature;`,
  )(createHmac, timingSafeEqual) as (
    rawBody: string,
    header: string | undefined,
    secret: string,
    nowSec?: number,
  ) => boolean;

  assert.equal(nodeVerify(rawBody, sig, secret, nowSec + 120), true);
  assert.equal(nodeVerify(rawBody + ' ', sig, secret, nowSec + 120), false);
  assert.equal(nodeVerify(rawBody, sig, 'wrong-secret', nowSec + 120), false);
  assert.equal(nodeVerify(rawBody, sig, secret, nowSec + 301), false);
  assert.equal(nodeVerify(rawBody, sig.replace(`t=${nowSec}`, 't=1e3'), secret, 1000), false);

  // Execute the Python sample from the guide against the exact same signBody output
  const pyScript = [
    pyMatch[1],
    'import json, sys',
    'args = json.loads(sys.stdin.read())',
    'assert verify_webhook_signature(args["body"], args["sig"], args["secret"], args["now_ok"]) is True',
    'assert verify_webhook_signature(args["body"] + " ", args["sig"], args["secret"], args["now_ok"]) is False',
    'assert verify_webhook_signature(args["body"], args["sig"], "wrong-secret", args["now_ok"]) is False',
    'assert verify_webhook_signature(args["body"], args["sig"], args["secret"], args["now_stale"]) is False',
  ].join('\n');

  execFileSync('python3', ['-c', pyScript], {
    input: JSON.stringify({
      body: rawBody,
      sig,
      secret,
      now_ok: nowSec + 120,
      now_stale: nowSec + 301,
    }),
    encoding: 'utf8',
  });
});

test('emit filters by enabled, subscribed event, and webhooks feature; deliverWebhook retries 8x with same id, rejects redirects, and truncates response body to 1 KB', async () => {
  const db = await makeDb();
  const s = await seedTenant(db);
  const deps = fakeDeps({ db });

  // Without feature 'webhooks', emit inserts nothing
  await disableWebhooks(db, s.tenantId);
  const [sec] = await db.query<{ id: string }>(
    `insert into public.secrets (tenant_id, kind, ciphertext, hint)
     values ($1, 'webhook_signing', $2, 'test')
     returning id`,
    [s.tenantId, (await import('../../src/lib/crypto.ts')).encrypt('whsec_secret_1', deps.env.ENCRYPTION_KEY)],
  );
  const [epCall] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled)
     values ($1, 'https://crm.example.test/hook', array['call.completed'], $2, true)
     returning id`,
    [s.tenantId, sec!.id],
  );
  await db.query(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled)
     values ($1, 'https://crm.example.test/disabled', array['call.completed'], $2, false)`,
    [s.tenantId, sec!.id],
  );
  await db.query(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled)
     values ($1, 'https://crm.example.test/other', array['booking.created'], $2, true)`,
    [s.tenantId, sec!.id],
  );

  await emit(db, s.tenantId, 'call.completed', { call_id: randomUUID() });
  assert.equal((await db.query(`select 1 from public.webhook_deliveries where tenant_id = $1`, [s.tenantId])).length, 0);

  // Enable feature -> emit creates 1 delivery + 1 job
  await enableWebhooks(db, s.tenantId);
  await emit(db, s.tenantId, 'call.completed', { call_id: randomUUID(), note: 'hello' });

  const deliveries = await db.query<{ id: string; endpoint_id: string; payload: unknown; status: string }>(
    `select id, endpoint_id, payload, status from public.webhook_deliveries where tenant_id = $1`,
    [s.tenantId],
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.endpoint_id, epCall!.id);
  assert.equal(deliveries[0]!.status, 'pending');
  const envelope = WebhookEnvelope.parse(deliveries[0]!.payload);
  assert.equal(envelope.id, deliveries[0]!.id);
  assert.equal(envelope.type, 'call.completed');

  // Redirect (302) must NOT be followed and must fail delivery
  let redirectTargetHit = false;
  const srv = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/target' });
      res.end('go away');
      return;
    }
    if (req.url === '/target') {
      redirectTargetHit = true;
      res.writeHead(200);
      res.end('should not reach');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    const testFetch = createSafeFetch({ allowIps: ['127.0.0.1'] });
    // Real safeFetch with followRedirects: false returns 302 without hitting /target
    const redirRes = await testFetch(`http://127.0.0.1:${port}/redirect`, { method: 'POST', followRedirects: false });
    assert.equal(redirRes.status, 302);
    assert.equal(redirectTargetHit, false);

    // deliverWebhook fails on 3xx redirect (using followRedirects: false)
    const redirectFetch: typeof safeFetch = async (_url, o) => {
      assert.equal(o?.followRedirects, false);
      return { status: 302, headers: new Headers({ location: 'https://other.example.test/target' }), body: Buffer.alloc(0) };
    };
    await assert.rejects(
      deliverWebhook(deps, deliveries[0]!.id, { attempt: 1, fetchFn: redirectFetch }),
    );

    // Real safeFetch blocks loopback/private URLs
    await db.query(`update public.webhook_endpoints set url = 'https://127.0.0.1/ssrf' where id = $1`, [epCall!.id]);
    await assert.rejects(
      deliverWebhook(deps, deliveries[0]!.id, { attempt: 2, fetchFn: safeFetch }),
      (e: unknown) => e instanceof AppError && e.code === 'validation_failed',
    );

    // Successful 200 delivery with >1 KB UTF-8 body truncates response_body to <= 1024 bytes
    const bigBody = 'నమస్తే-'.repeat(400); // > 4 KB UTF-8
    const seenIds: string[] = [];
    const seenSigs: string[] = [];
    const okFetch: typeof safeFetch = async (_url, o?: SafeFetchOptions): Promise<SafeResponse> => {
      const parsed = JSON.parse(o?.body ?? '{}') as { id: string };
      seenIds.push(parsed.id);
      seenSigs.push(o?.headers?.['x-signature'] ?? '');
      return { status: 200, headers: new Headers(), body: Buffer.from(bigBody, 'utf8') };
    };
    await db.query(`update public.webhook_endpoints set url = 'https://crm.example.test/hook' where id = $1`, [epCall!.id]);
    await deliverWebhook(deps, deliveries[0]!.id, { attempt: 3, fetchFn: okFetch });

    const [done] = await db.query<{ status: string; attempts: number; response_code: number; response_body: string }>(
      `select status, attempts, response_code, response_body from public.webhook_deliveries where id = $1`,
      [deliveries[0]!.id],
    );
    assert.equal(done!.status, 'delivered');
    assert.equal(done!.attempts, 3);
    assert.equal(done!.response_code, 200);
    assert.ok(Buffer.byteLength(done!.response_body, 'utf8') <= 1024);
    assert.ok(!done!.response_body.includes('\ufffd'), 'UTF-8 truncation must not split multi-byte characters');
    assert.deepEqual(seenIds, [deliveries[0]!.id]);
    assert.ok(seenSigs[0]?.startsWith('t='));

    // Endpoint consecutive_failures reset to 0 on success
    const [epAfter] = await db.query<{ consecutive_failures: number; enabled: boolean }>(
      `select consecutive_failures, enabled from public.webhook_endpoints where id = $1`,
      [epCall!.id],
    );
    assert.equal(epAfter!.consecutive_failures, 0);
    assert.equal(epAfter!.enabled, true);
  } finally {
    srv.close();
  }
});

test('8 failed tries through worker queue keep same delivery id and mark delivery failed + job dead; 50 consecutive failures disable endpoint', async () => {
  const db = await makeDb();
  const s = await seedTenant(db);
  await enableWebhooks(db, s.tenantId);
  const deps = fakeDeps({ db });

  const [sec] = await db.query<{ id: string }>(
    `insert into public.secrets (tenant_id, kind, ciphertext, hint)
     values ($1, 'webhook_signing', $2, 'test')
     returning id`,
    [s.tenantId, (await import('../../src/lib/crypto.ts')).encrypt('whsec_secret_8x', deps.env.ENCRYPTION_KEY)],
  );
  const [ep] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled)
     values ($1, 'https://crm.example.test/fail', array['call.completed'], $2, true)
     returning id`,
    [s.tenantId, sec!.id],
  );

  // Verify job_queue max_attempts = 8 and delivery id stays identical across all 8 attempts
  await emit(db, s.tenantId, 'call.completed', { call_id: randomUUID() });
  const [del] = await db.query<{ id: string }>(
    `select id from public.webhook_deliveries where endpoint_id = $1`,
    [ep!.id],
  );

  const seenAttemptTimestamps: string[] = [];
  const seenBodyIds: string[] = [];
  const failFetch: typeof safeFetch = async (_url, o) => {
    seenBodyIds.push((JSON.parse(o?.body ?? '{}') as { id: string }).id);
    seenAttemptTimestamps.push(o?.headers?.['x-signature'] ?? '');
    return { status: 503, headers: new Headers(), body: Buffer.from('upstream unavailable') };
  };

  for (let attempt = 1; attempt <= 8; attempt++) {
    deps.fake.clock.advance(60_000);
    // Run via job_queue claim/fail cycle to prove 8 tries -> dead
    await db.query(
      `update public.job_queue set run_at = now() - interval '1 second' where kind = 'webhook.deliver' and payload->>'delivery_id' = $1 and status = 'queued'`,
      [del!.id],
    );
    const [job] = await db.query<{ id: number; attempts: number }>(
      `select * from app.claim_jobs('w-test', 1, 120)`,
    );
    assert.ok(job, `expected job for attempt ${attempt}`);
    assert.equal(job.attempts, attempt);

    await assert.rejects(deliverWebhook(deps, del!.id, { attempt: job.attempts, fetchFn: failFetch }));
    const [res] = await db.query<{ status: string }>(
      `select app.fail_job($1, 'w-test', '503') as status`,
      [job.id],
    );

    const [dRow] = await db.query<{ status: string; attempts: number; response_code: number }>(
      `select status, attempts, response_code from public.webhook_deliveries where id = $1`,
      [del!.id],
    );
    assert.equal(dRow!.attempts, attempt);
    assert.equal(dRow!.response_code, 503);
    if (attempt < 8) {
      assert.equal(res!.status, 'queued');
      assert.equal(dRow!.status, 'pending');
    } else {
      assert.equal(res!.status, 'dead');
      assert.equal(dRow!.status, 'failed');
    }
  }
  assert.equal(seenBodyIds.length, 8);
  assert.ok(seenBodyIds.every((id) => id === del!.id));
  assert.equal(new Set(seenAttemptTimestamps).size, 8, 'each retry signs with fresh timestamp');

  // Also test the registered worker handler in src/worker/handlers.ts
  assert.ok(handlers['webhook.deliver'], 'webhook.deliver handler must be registered');

  // 42 more failures reach 50 consecutive failures -> endpoint disabled + audit + owner alert
  for (let i = 9; i <= 50; i++) {
    const [d] = await db.query<{ id: string }>(
      `insert into public.webhook_deliveries (tenant_id, endpoint_id, event, payload, status)
       values ($1, $2, 'call.completed', $3::jsonb, 'pending')
       returning id`,
      [
        s.tenantId,
        ep!.id,
        JSON.stringify({ id: randomUUID(), type: 'call.completed', created_at: deps.now().toISOString(), tenant_id: s.tenantId, data: {} }),
      ],
    );
    await assert.rejects(deliverWebhook(deps, d!.id, { attempt: 1, fetchFn: failFetch }));
  }

  const [epOff] = await db.query<{ enabled: boolean; consecutive_failures: number }>(
    `select enabled, consecutive_failures from public.webhook_endpoints where id = $1`,
    [ep!.id],
  );
  assert.equal(epOff!.enabled, false);
  assert.equal(epOff!.consecutive_failures, 50);

  const audits = await db.query<{ action: string }>(
    `select action from public.audit_log where tenant_id = $1 and action = 'webhook.disabled'`,
    [s.tenantId],
  );
  assert.equal(audits.length, 1);
  assert.ok(deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));

  // Run worker loop once on a queued job for a disabled endpoint -> marks failed cleanly without hitting network
  const [dDisabled] = await db.query<{ id: string }>(
    `insert into public.webhook_deliveries (tenant_id, endpoint_id, event, payload, status)
     values ($1, $2, 'call.completed', $3::jsonb, 'pending')
     returning id`,
    [
      s.tenantId,
      ep!.id,
      JSON.stringify({ id: randomUUID(), type: 'call.completed', created_at: deps.now().toISOString(), tenant_id: s.tenantId, data: {} }),
    ],
  );
  await db.query(`select app.enqueue_job('webhook.deliver', $1::jsonb, $2)`, [
    JSON.stringify({ delivery_id: dDisabled!.id }),
    s.tenantId,
  ]);
  const ctl = new AbortController();
  const workerP = runJobs(deps, handlers, {
    workerId: 'w-disabled',
    concurrency: 1,
    signal: ctl.signal,
    timing: { pollMs: 20, drainMs: 200 },
  });
  await new Promise((r) => setTimeout(r, 80));
  ctl.abort();
  await workerP;
  const [dAfterDisabled] = await db.query<{ status: string; response_body: string | null }>(
    `select status, response_body from public.webhook_deliveries where id = $1`,
    [dDisabled!.id],
  );
  assert.equal(dAfterDisabled!.status, 'failed');
  assert.equal(dAfterDisabled!.response_body, 'Webhook endpoint is disabled');

  // Concurrent failures crossing threshold 50 write webhook.disabled audit log & owner alert once
  const [epRace] = await db.query<{ id: string }>(
    `insert into public.webhook_endpoints (tenant_id, url, events, secret_id, enabled, consecutive_failures)
     values ($1, 'https://crm.example.test/race', array['call.completed'], $2, true, 49)
     returning id`,
    [s.tenantId, sec!.id],
  );
  const dRaceIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const [d] = await db.query<{ id: string }>(
      `insert into public.webhook_deliveries (tenant_id, endpoint_id, event, payload, status)
       values ($1, $2, 'call.completed', $3::jsonb, 'pending')
       returning id`,
      [
        s.tenantId,
        epRace!.id,
        JSON.stringify({ id: randomUUID(), type: 'call.completed', created_at: deps.now().toISOString(), tenant_id: s.tenantId, data: {} }),
      ],
    );
    dRaceIds.push(d!.id);
  }
  await Promise.all(
    dRaceIds.map((id) => assert.rejects(deliverWebhook(deps, id, { attempt: 1, fetchFn: failFetch }))),
  );
  const raceAudits = await db.query<{ action: string }>(
    `select action from public.audit_log where tenant_id = $1 and target = $2 and action = 'webhook.disabled'`,
    [s.tenantId, `webhook_endpoint:${epRace!.id}`],
  );
  assert.equal(raceAudits.length, 1);

  // testWebhookEndpoint throws not_found for missing endpoint
  await assert.rejects(
    testWebhookEndpoint(deps, s.tenantId, randomUUID(), failFetch),
    (e: unknown) => e instanceof AppError && e.code === 'not_found',
  );
});

test('webhook API routes enforce roles, feature flag, secret hiding, deliveries paging, test button, and resend', async () => {
  const db = await makeDb();
  const s = await seedTenant(db);
  const other = await seedTenant(db);
  const deps = fakeDeps({ db });

  let testStatus = 200;
  let testBody = '{"received":true}';
  const webhookFetch: typeof safeFetch = async () => ({
    status: testStatus,
    headers: new Headers(),
    body: Buffer.from(testBody, 'utf8'),
  });

  const app = buildServer(deps, { checkReplies: true, webhookFetch });
  const adminHdr = { authorization: `Bearer ${deps.fake.signIn(s.adminId)}`, 'x-tenant-id': s.tenantId };
  const supHdr = { authorization: `Bearer ${deps.fake.signIn(s.supervisorId)}`, 'x-tenant-id': s.tenantId };
  const otherHdr = { authorization: `Bearer ${deps.fake.signIn(other.adminId)}`, 'x-tenant-id': other.tenantId };

  // Feature missing -> POST /webhooks returns 403 forbidden
  await disableWebhooks(db, s.tenantId);
  const noFeat = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks',
    headers: adminHdr,
    payload: { url: 'https://crm.example.test/calls', events: ['call.completed'], enabled: true },
  });
  assert.equal(noFeat.statusCode, 403);

  await enableWebhooks(db, s.tenantId);

  // Supervisor is forbidden (admin only)
  const supPost = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks',
    headers: supHdr,
    payload: { url: 'https://crm.example.test/calls', events: ['call.completed'], enabled: true },
  });
  assert.equal(supPost.statusCode, 403);

  // Create webhook -> returns id + signing_secret once
  const createdRes = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks',
    headers: adminHdr,
    payload: { url: 'https://crm.example.test/calls', events: ['call.completed', 'booking.created'], enabled: true },
  });
  assert.equal(createdRes.statusCode, 200);
  const created = WebhookCreated.parse(createdRes.json());
  assert.ok(created.signing_secret.length >= 16);

  // List webhooks -> never leaks signing_secret
  const listRes = await app.inject({ method: 'GET', url: '/api/v1/webhooks', headers: adminHdr });
  assert.equal(listRes.statusCode, 200);
  const listJson = listRes.json() as { items: Array<Record<string, unknown>> };
  assert.equal(listJson.items.length, 1);
  assert.equal(listJson.items[0]!.url, 'https://crm.example.test/calls');
  assert.equal('signing_secret' in listJson.items[0]!, false);
  assert.equal('secret_id' in listJson.items[0]!, false);
  assert.equal(JSON.stringify(listJson).includes(created.signing_secret), false);

  // Cross-tenant access -> 404
  const crossPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/webhooks/${created.id}`,
    headers: otherHdr,
    payload: { url: 'https://evil.example.test/x', events: ['call.completed'], enabled: true },
  });
  assert.equal(crossPatch.statusCode, 404);

  // Test endpoint ("Send a test"): returns real reply (200 and 302 redirect failure)
  const testOkRes = await app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/${created.id}/test`,
    headers: adminHdr,
  });
  assert.equal(testOkRes.statusCode, 200);
  const testOk = testOkRes.json() as { ok: boolean; http_status: number | null; seen_by_agent: Record<string, string>; error: string | null };
  assert.equal(testOk.ok, true);
  assert.equal(testOk.http_status, 200);
  assert.equal(testOk.seen_by_agent.response, '{"received":true}');
  assert.equal(testOk.error, null);

  testStatus = 302;
  testBody = '';
  const testRedirRes = await app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/${created.id}/test`,
    headers: adminHdr,
  });
  assert.equal(testRedirRes.statusCode, 200);
  const testRedir = testRedirRes.json() as { ok: boolean; http_status: number | null; error: string | null };
  assert.equal(testRedir.ok, false);
  assert.equal(testRedir.http_status, 302);
  assert.ok(testRedir.error);

  // Emit 3 deliveries, fail one, page through deliveries, and resend
  for (let i = 0; i < 3; i++) {
    deps.fake.clock.advance(1000);
    await emit(db, s.tenantId, 'call.completed', { seq: i }, deps.now());
  }
  const delPage1Res = await app.inject({
    method: 'GET',
    url: `/api/v1/webhooks/${created.id}/deliveries?limit=2`,
    headers: adminHdr,
  });
  assert.equal(delPage1Res.statusCode, 200);
  const delPage1 = DeliveryPage.parse(delPage1Res.json());
  assert.equal(delPage1.items.length, 2);
  assert.ok(delPage1.next_cursor);

  const delPage2Res = await app.inject({
    method: 'GET',
    url: `/api/v1/webhooks/${created.id}/deliveries?limit=2&cursor=${encodeURIComponent(delPage1.next_cursor)}`,
    headers: adminHdr,
  });
  assert.equal(delPage2Res.statusCode, 200);
  const delPage2 = DeliveryPage.parse(delPage2Res.json());
  assert.equal(delPage2.items.length, 1);
  assert.equal(delPage2.next_cursor, null);

  // Simulate delivery failure after 8 tries -> resend re-queues with same delivery_id
  const failedDeliveryId = delPage1.items[0]!.id;
  await db.query(
    `update public.webhook_deliveries set status = 'failed', attempts = 8, response_code = 500, response_body = 'err' where id = $1`,
    [failedDeliveryId],
  );
  await db.query(
    `update public.job_queue set status = 'dead' where kind = 'webhook.deliver' and payload->>'delivery_id' = $1`,
    [failedDeliveryId],
  );

  const resendRes = await app.inject({
    method: 'POST',
    url: `/api/v1/webhook-deliveries/${failedDeliveryId}/resend`,
    headers: adminHdr,
  });
  assert.equal(resendRes.statusCode, 200);

  const [requeued] = await db.query<{ status: string; attempts: number }>(
    `select status, attempts from public.webhook_deliveries where id = $1`,
    [failedDeliveryId],
  );
  assert.equal(requeued!.status, 'pending');
  const jobs = await db.query<{ payload: { delivery_id: string } }>(
    `select payload from public.job_queue where kind = 'webhook.deliver' and status = 'queued' and payload->>'delivery_id' = $1`,
    [failedDeliveryId],
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.delivery_id, failedDeliveryId);

  // Disabling endpoint blocks resend with 409, and re-enabling resets consecutive_failures
  await db.query(`update public.webhook_endpoints set enabled = false, consecutive_failures = 50 where id = $1`, [created.id]);
  const resendOff = await app.inject({
    method: 'POST',
    url: `/api/v1/webhook-deliveries/${failedDeliveryId}/resend`,
    headers: adminHdr,
  });
  assert.equal(resendOff.statusCode, 409);

  const reEnableRes = await app.inject({
    method: 'PATCH',
    url: `/api/v1/webhooks/${created.id}`,
    headers: adminHdr,
    payload: { url: 'https://crm.example.test/calls-v2', events: ['call.completed'], enabled: true },
  });
  assert.equal(reEnableRes.statusCode, 200);
  const [epReEnabled] = await db.query<{ url: string; enabled: boolean; consecutive_failures: number }>(
    `select url, enabled, consecutive_failures from public.webhook_endpoints where id = $1`,
    [created.id],
  );
  assert.equal(epReEnabled!.url, 'https://crm.example.test/calls-v2');
  assert.equal(epReEnabled!.enabled, true);
  assert.equal(epReEnabled!.consecutive_failures, 0);
});
