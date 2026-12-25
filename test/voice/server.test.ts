import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { after, before, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { Db } from '../../src/db/client.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { createLog, type log } from '../../src/lib/log.ts';
import type { Telephony } from '../../src/telephony/plivo.ts';
import { signStream } from '../../src/telephony/stream-token.ts';
import { replayKept, saveOrKeep, type CallRecord } from '../../src/voice/keep.ts';
import { buildVoiceServer, checkPublicReachable } from '../../src/voice/server.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

let db: Db;
let seeded: Awaited<ReturnType<typeof seedTenant>>;
let plivo: FakePlivo;
let deps: ReturnType<typeof fakeDeps>;
let hangupCalls: Array<{ accountId: string; callUuid: string }> = [];

before(async () => {
  db = await makeDb();
  seeded = await seedTenant(db);
  plivo = new FakePlivo({ authId: `MA_${seeded.accountId.slice(0, 8)}`, authToken: 'secret-plivo-tok-xyz' });

  const tpl = getTemplate('education')!;
  const newVerId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-edu')`,
    [newVerId, seeded.tenantId, seeded.agentId, JSON.stringify(tpl.spec)],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [newVerId, seeded.agentId]);
  seeded.agentVersionId = newVerId;

  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, seeded.accountId]);
});

after(async () => {
  await plivo.stop().catch(() => {});
});

function makeTestVoice(over?: {
  dbOverride?: Db;
  capacity?: number;
  hangupGraceMs?: number;
  publicVoiceUrl?: string;
  ttsFetch?: typeof fetch;
  logger?: typeof log;
}) {
  const registry = new CallRegistry(over?.capacity ?? 40);
  const telephony: Telephony = {
    placeCall: async () => ({ requestUuid: 'req-1' }),
    hangUp: async (accountId, callUuid) => {
      hangupCalls.push({ accountId, callUuid });
    },
    transfer: async () => {},
    record: async () => null,
  };
  deps = fakeDeps({ db: over?.dbOverride ?? db, telephony });
  if (over?.publicVoiceUrl) {
    deps.env = { ...deps.env, PUBLIC_VOICE_URL: over.publicVoiceUrl };
  }
  const ttsFetch: typeof fetch = over?.ttsFetch ?? (async () =>
    new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 }));

  const srv = buildVoiceServer(deps, {
    registry,
    workerId: `voice-test-${randomUUID().slice(0, 6)}`,
    hangupGraceMs: over?.hangupGraceMs ?? 50,
    resumeWaitMs: 20,
    ttsFetch,
    logger: over?.logger,
    openStt: (() => ({
      write() {},
      setLanguage() {},
      close() {},
      seconds: () => 0,
    })) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
  });
  return { srv, registry, deps };
}

async function insertCall(over: { status?: string; direction?: 'outbound' | 'inbound'; phone?: string; accountId?: string } = {}) {
  const id = randomUUID();
  const phone = over.phone ?? `+9198765${String(Math.floor(Math.random() * 90000) + 10000)}`;
  await db.query(
    `insert into public.calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'invite_visit', $9)`,
    [id, seeded.tenantId, over.direction ?? 'outbound', phone, over.accountId ?? seeded.accountId, seeded.numberId, seeded.agentId, seeded.agentVersionId, over.status ?? 'ringing'],
  );
  return { id, phone };
}

test('signature verification on /plivo/* uses PUBLIC_VOICE_URL + raw decoded form; bad/missing/unknown account -> 403', async () => {
  const { srv } = makeTestVoice();
  const addr = await srv.listen();
  try {
    const { id } = await insertCall();
    const path = `/plivo/${seeded.accountId}/answer?c=${id}`;
    const targetUrl = `${addr}${path}`;
    const publicUrl = `https://voice.example.test${path}`;

    // Valid signature against PUBLIC_VOICE_URL (Host header differs from PUBLIC_VOICE_URL)
    const okRes = await plivo.sendCallback({
      targetUrl,
      publicUrl,
      params: { CallUUID: `cu-${id}`, From: '+911400000001', To: '+919876500001', Direction: 'outbound', CallStatus: 'in-progress' },
    });
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type') ?? '', /application\/xml/);
    assert.match(okRes.text, /<Stream[^>]*>wss:\/\/voice\.example\.test\/media\//);

    // Wrong signature -> 403
    const badSig = await plivo.sendCallback({
      targetUrl,
      publicUrl,
      params: { CallUUID: `cu-${id}` },
      signature: 'wrong-sig',
    });
    assert.equal(badSig.status, 403);

    // Missing signature -> 403
    const noSig = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallUUID=x',
    });
    assert.equal(noSig.status, 403);

    // Unknown account -> same 403
    const unknownAcc = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${randomUUID()}/answer?c=${id}`,
      publicUrl: `https://voice.example.test/plivo/${randomUUID()}/answer?c=${id}`,
      params: { CallUUID: 'cu-x' },
    });
    assert.equal(unknownAcc.status, 403);
  } finally {
    await srv.close();
  }
});

test('answer with c of another account, ended call, or missing c on outbound -> HANGUP_XML', async () => {
  const { srv } = makeTestVoice();
  const addr = await srv.listen();
  try {
    const otherAccId = randomUUID();
    const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', 'x') returning id`);
    await db.query(`insert into telephony_accounts (id, label, auth_id, secret_id) values ($1, 'other', 'MA_OTHER', $2)`, [otherAccId, sec!.id]);
    const otherCall = await insertCall({ accountId: otherAccId });
    const endedCall = await insertCall({ status: 'completed' });

    for (const q of [`?c=${otherCall.id}`, `?c=${endedCall.id}`, '']) {
      const path = `/plivo/${seeded.accountId}/answer${q}`;
      const res = await plivo.sendCallback({
        targetUrl: `${addr}${path}`,
        publicUrl: `https://voice.example.test${path}`,
        params: { CallUUID: `cu-${randomUUID()}`, Direction: 'outbound' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.text, '<Response><Hangup/></Response>');
    }
  } finally {
    await srv.close();
  }
});

test('WS /media/:token: >100 char token works on upgrade, single-use stream_id across 2 instances, stop before start, malformed JSON, 1 MB frame', async () => {
  const v1 = makeTestVoice();
  const v2 = makeTestVoice();
  const addr1 = await v1.srv.listen();
  const addr2 = await v2.srv.listen();
  const wsBase1 = addr1.replace(/^http/, 'ws');
  const wsBase2 = addr2.replace(/^http/, 'ws');

  try {
    const { id } = await insertCall({ status: 'in_progress' });
    const token = signStream(v1.deps.env.STREAM_SIGNING_KEY, id, v1.deps.now());
    assert.ok(token.length > 100, `expected > 100 char token, got ${token.length}`);

    // Expired/bad token refused at HTTP upgrade
    const expired = signStream(v1.deps.env.STREAM_SIGNING_KEY, id, new Date(v1.deps.now().getTime() - 200_000));
    await assert.rejects(() => plivo.connectStream(`${wsBase1}/media/${expired}`, { sendStart: false }));

    // stop before start, malformed JSON, 1 MB frame -> no crash
    const sBad = await plivo.connectStream(`${wsBase1}/media/${token}`, { sendStart: false });
    sBad.ws.send('{not-json');
    sBad.ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(900_000).toString('base64') } }));
    sBad.sendEvent({ event: 'stop' });
    await new Promise((r) => sBad.ws.once('close', r));

    // Real start on instance 1 claims stream_id
    const s1 = await plivo.connectStream(`${wsBase1}/media/${token}`, { callId: id, streamId: 'stream-1' });
    await s1.waitFor((list) => list.some((m) => m.event === 'playAudio'));

    // Second socket on instance 2 for the same call -> closed cleanly, no second row
    const s2 = await plivo.connectStream(`${wsBase2}/media/${token}`, { callId: id, streamId: 'stream-2' });
    await new Promise((r) => s2.ws.once('close', r));
    assert.equal(s2.received.length, 0);

    const [row] = await db.query<{ stream_id: string }>('select stream_id from calls where id = $1', [id]);
    assert.equal(row!.stream_id, 'stream-1');
    await s1.close();
  } finally {
    await v1.srv.close();
    await v2.srv.close();
  }
});

test('socket on instance without cached brain plays opening at once while loading brain', async () => {
  // New agentVersionId so it is not in loadBrain's cache; delay knowledge_chunks query by 120 ms
  const freshVersionId = randomUUID();
  const tpl = getTemplate('education')!;
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 99, 'published', $4, 'h2')`,
    [freshVersionId, seeded.tenantId, seeded.agentId, JSON.stringify(tpl.spec)],
  );
  const callId = randomUUID();
  await db.query(
    `insert into calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
     values ($1, $2, 'outbound', '+919876599900', $3, $4, $5, $6, 'invite_visit', 'in_progress')`,
    [callId, seeded.tenantId, seeded.accountId, seeded.numberId, seeded.agentId, freshVersionId],
  );

  let chunksFinishedAt = 0;
  const slowDb: Db = {
    tx: db.tx.bind(db),
    async query(sql, params) {
      if (/from knowledge_chunks/i.test(sql)) {
        await new Promise((r) => setTimeout(r, 150));
        chunksFinishedAt = Date.now();
      }
      return db.query(sql, params);
    },
  };

  const { srv, deps: d } = makeTestVoice({ dbOverride: slowDb });
  const addr = await srv.listen();
  try {
    const token = signStream(d.env.STREAM_SIGNING_KEY, callId, d.now());
    const stream = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${token}`, { callId });
    await stream.waitFor((list) => list.some((m) => m.event === 'playAudio'));
    const playedAt = Date.now();
    assert.ok(chunksFinishedAt === 0 || playedAt < chunksFinishedAt, 'opening playAudio must be sent before knowledge_chunks finishes loading');
    await new Promise((r) => setTimeout(r, 180));
    await stream.close();
  } finally {
    await srv.close();
  }
});

test('repeated/out-of-order callbacks never move finished call backwards; PLIVO_HANGUP pauses account, number, or invalidates lead', async () => {
  const { srv } = makeTestVoice();
  const addr = await srv.listen();
  try {
    const { id } = await insertCall({ status: 'in_progress' });
    const cu = `cu-${id}`;
    await db.query(`update calls set provider_call_uuid = $1, lead_id = $2 where id = $3`, [cu, seeded.leadIds[0], id]);

    // 1. Hangup with 2000 (invalid_number)
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/hangup`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/hangup`,
      params: { CallUUID: cu, HangupCauseCode: '2000', Duration: '15' },
    });
    const [after1] = await db.query<{ status: string; duration_sec: number }>('select status, duration_sec from calls where id = $1', [id]);
    assert.equal(after1!.status, 'failed');
    assert.equal(after1!.duration_sec, 15);

    const [lead] = await db.query<{ stage: string }>('select stage from leads where id = $1', [seeded.leadIds[0]]);
    assert.equal(lead!.stage, 'invalid');

    // 2. Late/out-of-order ring and repeated hangup with 4000 (completed) must NOT move finished call
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/ring`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/ring`,
      params: { CallUUID: cu },
    });
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/hangup`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/hangup`,
      params: { CallUUID: cu, HangupCauseCode: '4000', Duration: '99' },
    });
    const [after2] = await db.query<{ status: string }>('select status from calls where id = $1', [id]);
    assert.equal(after2!.status, 'failed');

    // 3. 3030 -> pause_number; 2070 -> pause_account
    const cNum = await insertCall({ status: 'ringing' });
    await db.query(`update calls set provider_call_uuid = $1 where id = $2`, [`cu-${cNum.id}`, cNum.id]);
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/hangup`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/hangup`,
      params: { CallUUID: `cu-${cNum.id}`, HangupCauseCode: '3030' },
    });
    const [numRow] = await db.query<{ status: string }>('select status from phone_numbers where id = $1', [seeded.numberId]);
    assert.equal(numRow!.status, 'paused');

    const cAcc = await insertCall({ status: 'ringing' });
    await db.query(`update calls set provider_call_uuid = $1 where id = $2`, [`cu-${cAcc.id}`, cAcc.id]);
    await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/hangup`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/hangup`,
      params: { CallUUID: `cu-${cAcc.id}`, HangupCauseCode: '2070' },
    });
    const [accRow] = await db.query<{ paused_until: Date | null }>('select paused_until from telephony_accounts where id = $1', [seeded.accountId]);
    assert.ok(accRow!.paused_until && accRow!.paused_until.getTime() > deps.now().getTime(), "pause is measured on the injected clock");
  } finally {
    await srv.close();
  }
});

test('/readyz 503 when full or draining; full instance plays lines_busy; 3s hangup fallback; heartbeat; boot check; no secrets in logs', async () => {
  hangupCalls = [];
  const logLines: string[] = [];
  const capLog = createLog(new Writable({
    write(chunk, _enc, cb) {
      logLines.push(chunk.toString());
      cb();
    },
  }));

  const { srv, registry, deps: d } = makeTestVoice({ capacity: 1, hangupGraceMs: 40, logger: capLog });
  const addr = await srv.listen();
  try {
    // Boot check against real listening server
    assert.equal(await checkPublicReachable({ ...d.env, PUBLIC_VOICE_URL: addr }, srv.bootId), true);
    assert.equal(await checkPublicReachable({ ...d.env, PUBLIC_VOICE_URL: addr }, 'wrong-boot-id'), false);

    // Ready initially
    assert.equal((await fetch(`${addr}/readyz`)).status, 200);

    // Heartbeat writes worker_heartbeats
    await srv.heartbeat();
    const hb = await db.query<{ service: string; capacity: number }>('select service, capacity from worker_heartbeats where worker_id = $1', [srv.workerId]);
    assert.equal(hb.length, 1);
    assert.equal(hb[0]!.service, 'voice');
    assert.equal(hb[0]!.capacity, 1);

    // Occupy capacity=1 with call 1
    const c1 = await insertCall({ status: 'ringing' });
    await db.query(`update calls set provider_call_uuid = $1 where id = $2`, [`cu-${c1.id}`, c1.id]);
    const tok1 = signStream(d.env.STREAM_SIGNING_KEY, c1.id, d.now());
    const s1 = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tok1}`, { callId: c1.id });
    await s1.waitFor((list) => list.some((m) => m.event === 'playAudio'));
    assert.equal(registry.full, true);
    assert.equal((await fetch(`${addr}/readyz`)).status, 503);

    // Full instance still answers call 2 with lines_busy (non-empty playAudio + hangup)!
    const c2 = await insertCall({ status: 'ringing' });
    const ans2 = await plivo.sendCallback({
      targetUrl: `${addr}/plivo/${seeded.accountId}/answer?c=${c2.id}`,
      publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/answer?c=${c2.id}`,
      params: { CallUUID: `cu-${c2.id}`, Direction: 'inbound' },
    });
    assert.equal(ans2.status, 200);
    assert.match(ans2.text, /<Stream/);
    const tok2 = signStream(d.env.STREAM_SIGNING_KEY, c2.id, d.now());
    const s2 = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tok2}`, { callId: c2.id });
    await s2.waitFor((list) => list.some((m) => m.event === 'checkpoint'));
    assert.ok(s2.audioBytes > 0, 'full instance must play lines_busy audio');
    await new Promise((r) => s2.ws.once('close', r));

    // Closing s1 from server side triggers 3s (40ms in test) REST hangUp if Plivo hasn't sent /hangup
    await registry.get(c1.id)?.end('system');
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(hangupCalls.some((h) => h.callUuid === `cu-${c1.id}`), 'expected REST hangUp after grace period');

    // Draining sets /readyz to 503 and finishes cleanly
    await srv.drain(100);
    assert.equal((await fetch(`${addr}/readyz`)).status, 503);

    const allLogs = logLines.join('\n');
    assert.ok(logLines.length > 0, 'expected voice_request logs to be captured');
    assert.ok(!allLogs.includes(plivo.authToken));
    assert.ok(!allLogs.includes(c1.phone));
    assert.ok(!allLogs.includes(c2.phone));
  } finally {
    await srv.close();
  }
});

test('a campaign call that meets a full instance hears lines_busy and its lead goes back to the campaign', async () => {
  const campId = randomUUID(), leadId = randomUUID(), clId = randomUUID();
  await db.query(`insert into leads (id, tenant_id, name, phone_e164) values ($1, $2, 'Asha', '+919876500011')`, [leadId, seeded.tenantId]);
  await db.query(`insert into campaigns (id, tenant_id, name, mission, purpose, agent_id, phone_number_id, status) values ($1, $2, 'Busy', 'invite_visit', 'promotional', $3, $4, 'running')`, [campId, seeded.tenantId, seeded.agentId, seeded.numberId]);
  const { srv, registry, deps: d } = makeTestVoice();
  registry.draining = true;
  const addr = await srv.listen();
  try {
    const c = await insertCall({ status: 'ringing' });
    await db.query(`insert into campaign_leads (id, tenant_id, campaign_id, lead_id, state, attempts, last_call_id) values ($1, $2, $3, $4, 'dialing', 1, $5)`, [clId, seeded.tenantId, campId, leadId, c.id]);
    await db.query(`update calls set campaign_id = $1, campaign_lead_id = $2, lead_id = $3 where id = $4`, [campId, clId, leadId, c.id]);
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${signStream(d.env.STREAM_SIGNING_KEY, c.id, d.now())}`, { callId: c.id });
    await new Promise((r) => s.ws.once('close', r));
    assert.ok(s.audioBytes > 0);
    await new Promise((r) => setTimeout(r, 150));
    const [cl] = await db.query<{ state: string }>(`select state from campaign_leads where id = $1`, [clId]);
    assert.ok(cl!.state !== 'dialing' && cl!.state !== 'in_call', cl!.state);
  } finally {
    await srv.close();
  }
});

test('a call that cannot be set up because of our own error hears a line, not silence', async () => {
  const c = await insertCall({ status: 'ringing' });
  const broken: Db = { ...db, query: (async (q: string, p?: unknown[]) => { if (/from (public\.)?tenants where id/.test(q)) throw new Error('db hiccup'); return db.query(q, p); }) as Db['query'], tx: db.tx.bind(db) };
  const { srv, deps: d } = makeTestVoice({ dbOverride: broken });
  const addr = await srv.listen();
  try {
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${signStream(d.env.STREAM_SIGNING_KEY, c.id, d.now())}`, { callId: c.id });
    await new Promise((r) => s.ws.once('close', r));
    assert.ok(s.audioBytes > 0);
  } finally {
    await srv.close();
  }
});

test('a caller to a number that belongs to nobody hears a line, not silence', async () => {
  const { srv, deps: d } = makeTestVoice();
  const addr = await srv.listen();
  try {
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${signStream(d.env.STREAM_SIGNING_KEY, `b.none.${randomUUID()}`, d.now())}`, { callId: randomUUID() });
    await new Promise((r) => s.ws.once('close', r));
    assert.ok(s.audioBytes > 0);
  } finally {
    await srv.close();
  }
});

test('a deploy lets running calls finish: heartbeats and supervisor commands go on until the last call has ended', async () => {
  const { shutdown } = await import('../../src/voice/main.ts');
  const order: string[] = [];
  let release!: () => void;
  const cmd = new AbortController();
  const hb = setInterval(() => { order.push('beat'); }, 5);
  const p = shutdown({
    srv: { drain: async () => { order.push('drain'); await new Promise<void>((r) => { release = r; }); }, close: async () => { order.push('close'); } },
    heartbeat: hb, commands: cmd, poller: new Promise<void>((r) => { cmd.signal.addEventListener('abort', () => r()); }),
    costs: { stop: async () => { order.push('costs'); } }, db: { close: async () => { order.push('db'); } },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(order.includes('beat'), 'without heartbeats the reaper hangs up on live callers after 30 s');
  assert.equal(cmd.signal.aborted, false);
  release();
  await p;
  assert.deepEqual(order.filter((x) => x !== 'beat'), ['drain', 'close', 'costs', 'db']);
});

test('drain tells the dialler at once that this instance takes no more calls', async () => {
  const { srv } = makeTestVoice();
  await srv.heartbeat();
  await srv.drain(50);
  const [row] = await db.query<{ draining: boolean }>('select draining from worker_heartbeats where worker_id = $1', [srv.workerId]);
  assert.equal(row!.draining, true);
  await srv.close();
});

test('a database that is away for a moment does not lose how the call ended or what was said; one that stays away leaves a file', async (t) => {
  const c = await insertCall({ status: 'ringing' });
  const failed = new Set<string>();
  const flaky: Db = { ...db, tx: db.tx.bind(db), query: (async (q: string, p?: unknown[]) => {
    const kind = /into public\.call_turns/.test(q) ? 'turn' : /ended_at = coalesce\(ended_at, \$13/.test(q) ? 'end' : null;
    if (kind && !failed.has(kind)) { failed.add(kind); throw new Error('connection terminated'); }
    return db.query(q, p);
  }) as Db['query'] };
  const { srv, deps: d } = makeTestVoice({ dbOverride: flaky });
  const addr = await srv.listen();
  try {
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${signStream(d.env.STREAM_SIGNING_KEY, c.id, d.now())}`, { callId: c.id });
    for (let i = 0; i < 100 && !s.audioBytes; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    s.ws.close();
    let row: { status: string; ended: boolean } | undefined;
    for (let i = 0; i < 80 && !row?.ended; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [row] = await db.query<{ status: string; ended: boolean }>(`select status, ended_at is not null and ended_by is not null as ended from calls where id = $1`, [c.id]);
    }
    assert.ok(failed.has('end'));
    assert.equal(row!.ended, true, row!.status);
    assert.equal((await db.query(`select 1 from call_turns where call_id = $1`, [c.id])).length > 0, failed.has('turn'));
  } finally {
    await srv.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'call-records-'));
  t.after(() => { for (const f of readdirSync(dir)) unlinkSync(join(dir, f)); rmdirSync(dir); });
  const gone = fakeDeps({ db: { ...db, tx: db.tx.bind(db), query: (async () => { throw new Error('still away'); }) as Db['query'] } });
  const back = { ...gone, db };
  const c2 = await insertCall({ status: 'in_progress' });
  const base = { callId: c2.id, tenantId: seeded.tenantId };
  const end: CallRecord = { ...base, what: 'end', callbackAt: null, endedAt: '2026-12-15T07:05:00.000Z', recordingPath: null, result: { status: 'completed', outcome: 'visit_booked', ended_by: 'agent',
    answered_by: 'human', language: 'en-IN', fields: { age: '7' }, transfer: null, error: null, customer_turns: 1, metrics: { turns: 1 } as never } };
  const turn: CallRecord = { ...base, what: 'turn', turn: { seq: 1, role: 'customer', text: 'Saturday is fine', language: 'en-IN', node_id: null, interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 900 } };
  assert.equal(await saveOrKeep(gone, end, { delays: [1, 1], dir }), false);
  assert.equal(await saveOrKeep(gone, turn, { delays: [1], dir }), false);
  const files = readdirSync(dir);
  assert.equal(files.length, 2);
  assert.equal(statSync(join(dir, files[0]!)).mode & 0o077, 0, 'the words of a caller are for our own user only');
  assert.equal(await replayKept(gone, { dir }), 0, 'still away: nothing is thrown away');
  assert.equal(readdirSync(dir).length, 2);

  // the disk of the old instance is gone after a deploy; the copy in storage is enough, and nothing is left behind afterwards
  for (const f of files) unlinkSync(join(dir, f));
  assert.equal(await replayKept(back, { dir }), 2);
  const [saved] = await db.query<{ status: string; outcome: string; fields: Record<string, string>; said: string }>(
    `select status, outcome, fields, (select text from call_turns where call_id = calls.id) as said from calls where id = $1`, [c2.id]);
  assert.deepEqual(saved, { status: 'completed', outcome: 'visit_booked', fields: { age: '7' }, said: 'Saturday is fine' });
  assert.deepEqual(await back.storage.list('recordings', 'kept-calls'), []);
  assert.equal(await replayKept(back, { dir }), 0);
});

const until = async (ok: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 150; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`never happened: ${what}`);
};
const askResume = (addr: string, id: string) => plivo.sendCallback({
  targetUrl: `${addr}/plivo/${seeded.accountId}/resume?c=${id}`, publicUrl: `https://voice.example.test/plivo/${seeded.accountId}/resume?c=${id}`,
  params: { CallUUID: `cu-${id}`, From: '+911400000001', To: '+919876500001', CallStatus: 'in-progress' },
});

test('when the process that runs a call dies, another one picks the caller up where they were', async () => {
  const { srv } = makeTestVoice();
  const addr = await srv.listen();
  try {
    // what a crash leaves: a claimed stream, no word about its end, and what was said and learned so far
    const c = await insertCall({ status: 'in_progress' });
    await db.query(`update calls set stream_id = 'dead-stream', worker_id = 'dead-worker', answered_at = now(), language = null, fields = '{"age":"7"}' where id = $1`, [c.id]);
    await db.query(`insert into call_turns (tenant_id, call_id, seq, role, text, language, started_ms) values ($1, $2, 1, 'agent', 'How old is your child?', 'en-IN', 0), ($1, $2, 2, 'customer', 'She is seven', 'en-IN', 2000)`, [seeded.tenantId, c.id]);

    const res = await askResume(addr, c.id);
    assert.match(res.text, /<Stream[^>]*>wss:/);
    assert.match(res.text, /<Redirect method="POST">https:\/\/voice\.example\.test\/plivo\/[^<]*\/resume\?c=/, 'a second crash is survived too');
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${/\/media\/([^<]+)</.exec(res.text)![1]}`, { callId: c.id });
    await until(() => s.audioBytes > 0, 'the agent speaks again');
    await until(() => srv.registry.size === 1, 'the call runs here');
    s.ws.close();
    await until(async () => (await db.query(`select 1 from calls where id = $1 and ended_at is not null`, [c.id])).length > 0, 'the call ends');
    const [row] = await db.query<{ fields: Record<string, string>; text: string }>(`select fields, (select text from call_turns where call_id = calls.id and seq = 3) as text from calls where id = $1`, [c.id]);
    assert.equal(row!.fields.age, '7', 'what they told us is still known');
    assert.match(row!.text, /cut off/i);

    assert.match((await askResume(addr, c.id)).text, /<Hangup\/>/, 'a call that ended is over');
  } finally { await srv.close(); }
});

test('a call that we ended is not picked up, a call that keeps crashing is let go, and the loser of a take-over writes nothing', async () => {
  const { srv } = makeTestVoice();
  const addr = await srv.listen();
  try {
    const done = await insertCall({ status: 'in_progress' });
    await db.query(`update calls set stream_id = 's1', metrics = '{"stream_done": true}' where id = $1`, [done.id]);
    assert.match((await askResume(addr, done.id)).text, /<Hangup\/>/);

    const loop = await insertCall({ status: 'in_progress' });
    await db.query(`update calls set stream_id = 's2', metrics = '{"resumes": 3}' where id = $1`, [loop.id]);
    assert.match((await askResume(addr, loop.id)).text, /<Hangup\/>/);

    const c = await insertCall({ status: 'ringing' });
    const s = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${signStream(deps.env.STREAM_SIGNING_KEY, c.id, deps.now())}`, { callId: c.id });
    await until(() => srv.registry.size === 1, 'the call runs');
    await db.query(`update calls set stream_id = 'taken-by-another' where id = $1`, [c.id]);
    s.ws.close();
    await until(() => srv.registry.size === 0, 'we let go');
    const [row] = await db.query<{ status: string }>(`select status from calls where id = $1`, [c.id]);
    assert.equal(row!.status, 'in_progress');
  } finally { await srv.close(); }
});

test('an instance without room hands the caller to one that has it, and says "busy" only when nobody has', async () => {
  const { srv } = makeTestVoice({ capacity: 1 });
  const addr = await srv.listen();
  const beat = (free: boolean) => db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, version, seen_at) values ('other', 'voice', $1, 40, false, 'x', $2)
     on conflict (worker_id) do update set active_calls = excluded.active_calls`, [free ? 0 : 40, deps.now()]);
  try {
    srv.registry.add('someone', {} as never);
    await db.query(`delete from worker_heartbeats`);
    await beat(true);
    const c = await insertCall({ status: 'in_progress' });
    const wss = `${addr.replace(/^http/, 'ws')}/media/${signStream(deps.env.STREAM_SIGNING_KEY, c.id, deps.now())}`;
    const s = await plivo.connectStream(wss, { callId: c.id });
    await until(() => s.ws.readyState >= 2, 'the socket closes');
    assert.equal(s.audioBytes, 0);
    assert.match((await askResume(addr, c.id)).text, /<Stream/);

    await beat(false);
    const s2 = await plivo.connectStream(wss, { callId: c.id });
    await until(() => s2.audioBytes > 0, 'the busy line');
    s2.ws.close();
  } finally {
    srv.registry.remove('someone');
    await db.query(`delete from worker_heartbeats`);
    await srv.close();
  }
});
