import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { Db } from '../../src/db/client.ts';
import { dispatchOnce, runDispatcher } from '../../src/dialer/dispatcher.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { createPlivo, ProviderBusy, type Telephony } from '../../src/telephony/plivo.ts';
import { signStream } from '../../src/telephony/stream-token.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;
let plivo: FakePlivo;
let baseUrl: string;
const baseClock = new Date('2026-12-15T07:00:00Z'); // Tue 12:30 IST (inside legal hours & default window)

before(async () => {
  db = await makeDb();
  plivo = new FakePlivo({ authId: 'MA_DISPATCH_TEST', authToken: 'plivo-dispatch-secret-xyz' });
  baseUrl = await plivo.start();
});

after(async () => {
  await plivo.stop();
});

beforeEach(async () => {
  plivo.requests = [];
  plivo.calls.clear();
  plivo.nextFault = null;
  await db.query(`update campaigns set status = 'paused' where status in ('running', 'scheduled')`);
  await db.query(`update calls set status = 'completed' where status in ('dialing', 'ringing', 'in_progress', 'transferring')`);
});

async function setupEnv(opts: {
  leads?: number;
  credits?: number;
  maxConcurrent?: number;
  maxDailyCalls?: number;
  bucketCapacity?: number;
  refillPerSec?: number;
  voiceCapacity?: number;
  voiceActive?: number;
  heartbeatAgeSec?: number;
  draining?: boolean;
  skipHeartbeat?: boolean;
  mayTransfer?: boolean;
  twoMissions?: boolean;
} = {}) {
  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date(baseClock));

  const s = await seedTenant(db, { leads: opts.leads ?? 5 });

  // Give the account valid encrypted Plivo credentials matching FakePlivo (reuse existing account row if already created)
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  const [existingAcc] = await db.query<{ id: string }>(`select id from telephony_accounts where auth_id = $1`, [plivo.authId]);
  if (existingAcc) {
    await db.query(`update phone_numbers set telephony_account_id = $1 where id = $2`, [existingAcc.id, s.numberId]);
    s.accountId = existingAcc.id;
  }
  await db.query(
    `update telephony_accounts
     set auth_id = $1, secret_id = $2, max_concurrent_calls = $3,
         bucket_capacity = $4, tokens = $4, refill_per_sec = $5, refilled_at = $6, paused_until = null
     where id = $7`,
    [
      plivo.authId,
      sec!.id,
      opts.maxConcurrent ?? 50,
      opts.bucketCapacity ?? 50,
      opts.refillPerSec ?? 50,
      deps.now(),
      s.accountId,
    ],
  );

  // Set agent spec (optionally with transfer or two missions)
  const tpl = structuredClone(getTemplate('education')!.spec);
  if (opts.mayTransfer) {
    tpl.transfer = { enabled: true, to: '+919876500000', when: ['asks for human'] };
  }
  if (opts.twoMissions) {
    tpl.lines.opening_visit = { text: { 'en-IN': 'Hello from campus visit desk.' }, who: 'engine' };
    tpl.lines.opening_fees = { text: { 'en-IN': 'Hello from fee reminder desk.' }, who: 'engine' };
    tpl.missions = [
      { ...tpl.missions[0]!, id: 'invite_visit', label: 'Campus Visit', purpose: 'promotional', opening: 'opening_visit' },
      { ...tpl.missions[0]!, id: 'fee_reminder', label: 'Fee Reminder', purpose: 'promotional', opening: 'opening_fees' },
    ];
  }
  const verId = randomUUID();
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, $3, 2, 'published', $4::jsonb, $5)`,
    [verId, s.tenantId, s.agentId, JSON.stringify(tpl), `h-${verId.slice(0, 8)}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [verId, s.agentId]);
  s.agentVersionId = verId;

  // Set limits & credits
  await db.query(
    `update tenant_limits set max_concurrent_calls = $1, inbound_reserved_lines = 0, max_daily_calls = $2 where tenant_id = $3`,
    [opts.maxConcurrent ?? 20, opts.maxDailyCalls ?? 10_000, s.tenantId],
  );
  if (opts.credits !== undefined) {
    await db.query(
      `select app.consume_credits($1, 'adjustment', (select monthly_left + extra_left from subscriptions where tenant_id = $1), $2, false)`,
      [s.tenantId, `reset-${randomUUID()}`],
    );
    if (opts.credits > 0) {
      await db.query(`select app.grant_credits($1, 'topup', $2, 0, $3)`, [s.tenantId, opts.credits, `init-${randomUUID()}`]);
    }
  }

  // Clear stale heartbeats from previous tests so each test controls voice capacity cleanly
  await db.query(`delete from worker_heartbeats where service = 'voice'`);
  if (!opts.skipHeartbeat) {
    const seenAt = new Date(deps.now().getTime() - (opts.heartbeatAgeSec ?? 0) * 1000);
    await db.query(
      `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, version, seen_at)
       values ($1, 'voice', $2, $3, $4, '1.0.0', $5)`,
      [`voice-${randomUUID().slice(0, 8)}`, opts.voiceActive ?? 0, opts.voiceCapacity ?? 40, opts.draining ?? false, seenAt],
    );
  }

  deps.telephony = createPlivo(deps, { baseUrl, timeoutMs: 80 });
  return { ...s, deps, tpl };
}

async function createCampaign(
  s: Awaited<ReturnType<typeof setupEnv>>,
  o: { mission?: string; maxConcurrent?: number; leadIds?: string[]; status?: string } = {},
) {
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, agent_id, phone_number_id, status, max_concurrent, mission, purpose)
     values ($1, $2, $3, $4, $5, $6, $7, 'promotional') returning id`,
    [s.tenantId, `camp-${randomUUID().slice(0, 6)}`, s.agentId, s.numberId, o.status ?? 'running', o.maxConcurrent ?? 20, o.mission ?? 'invite_visit'],
  );
  const ids = o.leadIds ?? s.leadIds;
  for (let i = 0; i < ids.length; i++) {
    await db.query(
      `insert into campaign_leads (tenant_id, campaign_id, lead_id, next_attempt_at)
       values ($1, $2, $3, $4)`,
      [s.tenantId, camp!.id, ids[i], new Date(s.deps.now().getTime() - (ids.length - i) * 10)],
    );
  }
  return camp!.id;
}

test('claims nothing without a fresh non-draining voice heartbeat with room, and caps batch to available room', async () => {
  const s = await setupEnv({ leads: 5, skipHeartbeat: true });
  await createCampaign(s);

  // 1. No voice heartbeat at all
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // 2. Worker heartbeat only (not voice)
  await db.query(`insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at) values ('wk-1', 'worker', 0, 10, false, $1)`, [s.deps.now()]);
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // 3. Stale voice heartbeat (> 30s)
  await db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('v-stale', 'voice', 0, 10, false, $1)`,
    [new Date(s.deps.now().getTime() - 31_000)],
  );
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // 4. Draining voice heartbeat
  await db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('v-drain', 'voice', 0, 10, true, $1)`,
    [s.deps.now()],
  );
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // 5. Full voice heartbeat (active_calls == capacity)
  await db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('v-full', 'voice', 10, 10, false, $1)`,
    [s.deps.now()],
  );
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // 6. Fresh voice heartbeat with room = 2 -> claims exactly 2 of 5 due leads
  await db.query(
    `insert into worker_heartbeats (worker_id, service, active_calls, capacity, draining, seen_at)
     values ('v-ok', 'voice', 8, 10, false, $1)`,
    [s.deps.now()],
  );
  const res = await dispatchOnce(s.deps);
  assert.deepEqual(res, { claimed: 2, placed: 2, failed: 0 });
  assert.equal(plivo.calls.size, 2);
});

test('passes max_seconds of the claimed row to placeCall and saves provider_request_id', async () => {
  const s = await setupEnv({ leads: 3, credits: 13, mayTransfer: true });
  await createCampaign(s);

  const res = await dispatchOnce(s.deps);
  assert.deepEqual(res, { claimed: 2, placed: 2, failed: 0 });

  const rows = await db.query<{ id: string; max_seconds: number; provider_request_id: string | null }>(
    `select id, max_seconds, provider_request_id from calls where tenant_id = $1 order by max_seconds desc`,
    [s.tenantId],
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.max_seconds, 300);
  assert.equal(rows[1]!.max_seconds, 90);
  assert.ok(rows[0]!.provider_request_id);
  assert.ok(rows[1]!.provider_request_id);

  const postedLimits = plivo.requests.map((r) => (r.body as { time_limit: number }).time_limit).sort((a, b) => b - a);
  // mayTransfer = true -> time_limit = maxSec + 1830
  assert.deepEqual(postedLimits, [300 + 1830, 90 + 1830]);
});

test('ProviderBusy pauses account and returns lead without counting attempt, except maybePlaced stays dialing for reaper; 400 and 401 follow 06 §5.4', async () => {
  // 1. 429 with Retry-After: 12 -> ProviderBusy (maybePlaced = false)
  plivo.nextFault = { kind: 'rate_limit', retryAfterSec: 12 };
  const s1 = await setupEnv({ leads: 1 });
  const camp1 = await createCampaign(s1);
  const r429 = await dispatchOnce(s1.deps);
  assert.deepEqual(r429, { claimed: 1, placed: 0, failed: 1 });

  const [acct1] = await db.query<{ paused_until: Date | null }>(`select paused_until from telephony_accounts where id = $1`, [s1.accountId]);
  assert.equal(acct1!.paused_until?.getTime(), s1.deps.now().getTime() + 12_000);
  const [cl1] = await db.query<{ state: string; attempts: number; first_attempt_at: Date | null }>(
    `select state, attempts, first_attempt_at from campaign_leads where campaign_id = $1`,
    [camp1],
  );
  assert.equal(cl1!.state, 'retry_wait');
  assert.equal(cl1!.attempts, 0);
  assert.equal(cl1!.first_attempt_at, null);
  const [sub1] = await db.query<{ reserved: number }>(`select reserved from subscriptions where tenant_id = $1`, [s1.tenantId]);
  assert.equal(sub1!.reserved, 0);

  // While paused -> claims 0
  assert.deepEqual(await dispatchOnce(s1.deps), { claimed: 0, placed: 0, failed: 0 });
  // After pause expires -> places call cleanly
  s1.deps.fake.clock.advance(13_000);
  await db.query(`update worker_heartbeats set seen_at = $1 where service = 'voice'`, [s1.deps.now()]);
  assert.deepEqual(await dispatchOnce(s1.deps), { claimed: 1, placed: 1, failed: 0 });
  await db.query(`update calls set status = 'completed' where tenant_id = $1`, [s1.tenantId]);
  await db.query(`update campaigns set status = 'paused' where id = $1`, [camp1]);

  // 2. Timeout -> ProviderBusy (maybePlaced = true) stays dialing for reaper
  const s2 = await setupEnv({ leads: 1 });
  const camp2 = await createCampaign(s2);
  plivo.nextFault = { kind: 'timeout' };
  const rTimeout = await dispatchOnce(s2.deps);
  assert.deepEqual(rTimeout, { claimed: 1, placed: 0, failed: 1 });

  const [acct2] = await db.query<{ paused_until: Date | null }>(`select paused_until from telephony_accounts where id = $1`, [s2.accountId]);
  assert.equal(acct2!.paused_until?.getTime(), s2.deps.now().getTime() + 60_000);
  const [call2] = await db.query<{ status: string }>(`select status from calls where tenant_id = $1`, [s2.tenantId]);
  assert.equal(call2!.status, 'dialing');
  const [cl2] = await db.query<{ state: string; attempts: number }>(`select state, attempts from campaign_leads where campaign_id = $1`, [camp2]);
  assert.equal(cl2!.state, 'dialing');
  assert.equal(cl2!.attempts, 1);

  // Never dialed twice even after pause expires
  s2.deps.fake.clock.advance(65_000);
  await db.query(`update worker_heartbeats set seen_at = $1 where service = 'voice'`, [s2.deps.now()]);
  assert.deepEqual(await dispatchOnce(s2.deps), { claimed: 0, placed: 0, failed: 0 });

  // Reaper settles it after 3 min
  await db.query(`select app.reap_stale_calls(now() + interval '5 minutes')`);
  const [call2After] = await db.query<{ status: string }>(`select status from calls where tenant_id = $1`, [s2.tenantId]);
  assert.equal(call2After!.status, 'failed');
  const [cl2After] = await db.query<{ state: string }>(`select state from campaign_leads where campaign_id = $1`, [camp2]);
  assert.equal(cl2After!.state, 'retry_wait');
  await db.query(`update campaigns set status = 'paused' where id = $1`, [camp2]);

  // 3. 401 Unauthorized -> pauses account, calls notifyOwner, fails call, returns lead without counting attempt
  const s3 = await setupEnv({ leads: 1 });
  const camp3 = await createCampaign(s3);
  plivo.nextFault = { kind: 'unauthorized' };
  const r401 = await dispatchOnce(s3.deps);
  assert.deepEqual(r401, { claimed: 1, placed: 0, failed: 1 });
  const [acct3] = await db.query<{ paused_until: Date | null }>(`select paused_until from telephony_accounts where id = $1`, [s3.accountId]);
  assert.ok(acct3!.paused_until && acct3!.paused_until.getTime() > s3.deps.now().getTime());
  assert.ok(s3.deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));
  const [cl3] = await db.query<{ state: string; attempts: number }>(`select state, attempts from campaign_leads where campaign_id = $1`, [camp3]);
  assert.equal(cl3!.state, 'retry_wait');
  assert.equal(cl3!.attempts, 0);
  await db.query(`update campaigns set status = 'paused' where id = $1`, [camp3]);

  // 4. 400 Bad Request -> call failed, lead goes to retry_wait with attempt counted
  const s4 = await setupEnv({ leads: 1 });
  const camp4 = await createCampaign(s4);
  plivo.nextFault = { kind: 'bad_request' };
  const r400 = await dispatchOnce(s4.deps);
  assert.deepEqual(r400, { claimed: 1, placed: 0, failed: 1 });
  const [call4] = await db.query<{ status: string; outcome: string | null }>(`select status, outcome from calls where tenant_id = $1`, [s4.tenantId]);
  assert.equal(call4!.status, 'failed');
  assert.equal(call4!.outcome, 'error_callback');
  const [cl4] = await db.query<{ state: string; attempts: number }>(`select state, attempts from campaign_leads where campaign_id = $1`, [camp4]);
  assert.equal(cl4!.state, 'retry_wait');
  assert.equal(cl4!.attempts, 1);
  await db.query(`update campaigns set status = 'paused' where id = $1`, [camp4]);
});

test('crash between claim and placeCall is repaired by the reaper, never dialed twice', async () => {
  const s = await setupEnv({ leads: 1 });
  const campId = await createCampaign(s);

  // Simulate crash right inside placeCall before it succeeds or records requestUuid
  let crashOnce = true;
  const origPlace = s.deps.telephony.placeCall;
  let dialedCount = 0;
  s.deps.telephony = {
    ...s.deps.telephony,
    async placeCall(accId, o) {
      if (crashOnce) {
        crashOnce = false;
        throw new Error('simulated worker SIGKILL mid-flight');
      }
      dialedCount++;
      return origPlace(accId, o);
    },
  };

  // Even more directly: simulate raw claim_dials commit followed by process death (call left in 'dialing')
  const [claimed] = await db.query<{ call_id: string }>(`select call_id from app.claim_dials(1, $1)`, [s.deps.now()]);
  assert.ok(claimed?.call_id);

  // New dispatcher boots and runs -> never dials that lead twice
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });
  assert.equal(dialedCount, 0);

  // Reaper runs after 3 minutes -> marks call failed, frees credits, moves lead to retry_wait (+10 min)
  await db.query(`select app.reap_stale_calls(now() + interval '5 minutes')`);
  const [callRow] = await db.query<{ status: string }>(`select status from calls where id = $1`, [claimed.call_id]);
  assert.equal(callRow!.status, 'failed');
  const [sub] = await db.query<{ reserved: number }>(`select reserved from subscriptions where tenant_id = $1`, [s.tenantId]);
  assert.equal(sub!.reserved, 0);
  const [cl] = await db.query<{ state: string }>(`select state from campaign_leads where campaign_id = $1`, [campId]);
  assert.equal(cl!.state, 'retry_wait');

  // After retry delay, dispatcher places the call once
  await db.query(`update campaign_leads set next_attempt_at = $1 where campaign_id = $2`, [s.deps.now(), campId]);
  crashOnce = false;
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 1, placed: 1, failed: 0 });
  assert.equal(dialedCount, 1);
});

test('two concurrent dispatchers against one database never exceed any cap across 200 leads', async () => {
  const s = await setupEnv({
    leads: 200,
    credits: 100_000,
    maxConcurrent: 8,
    maxDailyCalls: 250,
    bucketCapacity: 200,
    refillPerSec: 200,
    voiceCapacity: 200,
  });
  const campId = await createCampaign(s, { maxConcurrent: 6 }); // campaign cap 6 < tenant cap 8

  let activeNow = 0;
  let peakActive = 0;
  let totalPlaced = 0;
  const activeLeads = new Set<string>();
  let duplicateConcurrent = false;

  const pendingDone: Promise<unknown>[] = [];
  const makeMockTelephony = (): Telephony => ({
    async placeCall(_accId, o) {
      activeNow++;
      if (activeNow > peakActive) peakActive = activeNow;
      if (activeLeads.has(o.to)) duplicateConcurrent = true;
      activeLeads.add(o.to);
      totalPlaced++;
      // Finish call asynchronously after a tiny delay so both dispatchers race continuously
      const p = new Promise<void>((resolve) => {
        setTimeout(() => {
          activeLeads.delete(o.to);
          activeNow--;
          void db.query(
            `update calls set status = 'completed', stream_id = $2, ended_at = now() where id = $1`,
            [o.callId, `s-${o.callId}`],
          )
            .then(() => db.query(`update campaign_leads set state = 'done' where last_call_id = $1`, [o.callId]))
            .finally(resolve);
        }, 15);
      });
      pendingDone.push(p);
      return { requestUuid: `req-${randomUUID()}` };
    },
    hangUp: async () => {},
    transfer: async () => {},
    record: async () => null,
  });

  const d1 = { ...s.deps, telephony: makeMockTelephony() };
  const d2 = { ...s.deps, telephony: makeMockTelephony() };

  const stop = new AbortController();
  const loop1 = runDispatcher(d1, stop.signal, { pollMs: 5 });
  const loop2 = runDispatcher(d2, stop.signal, { pollMs: 5 });

  // Wait until all 200 leads are done (or timeout)
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const [rem] = await db.query<{ c: number }>(`select count(*)::int c from campaign_leads where campaign_id = $1 and state <> 'done'`, [campId]);
    if (rem!.c === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  stop.abort();
  await Promise.all([loop1, loop2, ...pendingDone]);

  assert.equal(duplicateConcurrent, false, 'no lead dialed concurrently twice');
  assert.ok(peakActive <= 6, `expected peak active <= campaign cap 6, got ${peakActive}`);
  assert.equal(totalPlaced, 200, `expected all 200 leads placed, got ${totalPlaced}`);
  const [doneCount] = await db.query<{ c: number }>(`select count(*)::int c from campaign_leads where campaign_id = $1 and state = 'done'`, [campId]);
  assert.equal(doneCount!.c, 200);
});

test('two campaigns with different missions and the same agent run side by side from minute 1, each playing its own mission opening', async () => {
  const s = await setupEnv({ leads: 10, maxConcurrent: 6, twoMissions: true });
  const campVisit = await createCampaign(s, { mission: 'invite_visit', maxConcurrent: 6, leadIds: s.leadIds.slice(0, 5) });
  const campFees = await createCampaign(s, { mission: 'fee_reminder', maxConcurrent: 6, leadIds: s.leadIds.slice(5, 10) });

  const res = await dispatchOnce(s.deps);
  assert.deepEqual(res, { claimed: 6, placed: 6, failed: 0 });

  const claimed = await db.query<{ id: string; campaign_id: string; mission: string }>(
    `select id, campaign_id, mission from calls where tenant_id = $1 order by created_at`,
    [s.tenantId],
  );
  assert.equal(claimed.filter((c) => c.campaign_id === campVisit && c.mission === 'invite_visit').length, 3);
  assert.equal(claimed.filter((c) => c.campaign_id === campFees && c.mission === 'fee_reminder').length, 3);

  // Connect one call from each mission to the real voice server and verify each plays its own mission's opening
  const spokenTexts: string[] = [];
  const ttsFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; inputs?: string[] };
    const t = body.text ?? body.inputs?.[0] ?? '';
    spokenTexts.push(t);
    return new Response(JSON.stringify({ audios: [Buffer.alloc(3200, 1).toString('base64')] }), { status: 200 });
  };
  const srv = buildVoiceServer(s.deps, {
    ttsFetch,
    openStt: (() => ({ write() {}, setLanguage() {}, close() {}, seconds: () => 0 })) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
  });
  const addr = await srv.listen();
  try {
    const visitCall = claimed.find((c) => c.mission === 'invite_visit')!;
    const feesCall = claimed.find((c) => c.mission === 'fee_reminder')!;
    for (const c of [visitCall, feesCall]) {
      const tok = signStream(s.deps.env.STREAM_SIGNING_KEY, c.id, s.deps.now());
      const ws = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tok}`, { callId: c.id });
      await ws.waitFor((list) => list.some((m) => m.event === 'playAudio'));
      await ws.close();
    }
    assert.ok(spokenTexts.some((t) => t.includes('campus visit desk')), `expected visit opening, got ${JSON.stringify(spokenTexts)}`);
    assert.ok(spokenTexts.some((t) => t.includes('fee reminder desk')), `expected fees opening, got ${JSON.stringify(spokenTexts)}`);
  } finally {
    await srv.close();
  }
});

test('20 free lines with credits for two calls: two start, rest wait while held, pauses with credits only when 0 left/held, resumes after grant', async () => {
  const s = await setupEnv({ leads: 10, maxConcurrent: 20, credits: 20 });
  const campId = await createCampaign(s, { maxConcurrent: 20 });

  // 1. Two calls start (holding 20 credits); 8 wait
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 2, placed: 2, failed: 0 });
  assert.deepEqual(await db.query(`select status, pause_reason from campaigns where id = $1`, [campId]), [{ status: 'running', pause_reason: null }]);

  // 2. While those 2 calls hold all credits, dispatcher waits and does NOT pause the campaign
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });
  assert.deepEqual(await db.query(`select status, pause_reason from campaigns where id = $1`, [campId]), [{ status: 'running', pause_reason: null }]);

  // 3. Live calls finish and consume all 20 credits
  const live = await db.query<{ id: string }>(`select id from calls where campaign_id = $1`, [campId]);
  for (const c of live) {
    await db.query(`update calls set status = 'completed', answered_at = now(), ended_at = now(), duration_sec = 300 where id = $1`, [c.id]);
    await db.query(`select app.settle_call($1, 300)`, [c.id]);
    await db.query(`update campaign_leads set state = 'done' where last_call_id = $1`, [c.id]);
  }

  // 4. Now 0 left and 0 held -> campaign pauses with reason 'credits'
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });
  assert.deepEqual(await db.query(`select status, pause_reason from campaigns where id = $1`, [campId]), [{ status: 'paused', pause_reason: 'credits' }]);

  // 5. Grant credits + resume -> continues with next person
  await db.query(`select app.grant_credits($1, 'topup', 20, 0, $2)`, [s.tenantId, `grant-${randomUUID()}`]);
  await db.query(`select app.resume_credit_paused($1)`, [s.tenantId]);
  const resumed = await dispatchOnce(s.deps);
  assert.deepEqual(resumed, { claimed: 2, placed: 2, failed: 0 });
});

test('Plivo hangup codes 1010, 2070, 4590 and 5030 pause the account (using deps.now) and call notifyOwner; 7011 alerts owner', async () => {
  for (const code of [1010, 2070, 4590, 5030] as const) {
    const s = await setupEnv({ leads: 2 });
    await createCampaign(s, { maxConcurrent: 1 });
    assert.deepEqual(await dispatchOnce(s.deps), { claimed: 1, placed: 1, failed: 0 });
    const [c] = await db.query<{ id: string; provider_request_id: string }>(`select id, provider_request_id from calls where tenant_id = $1`, [s.tenantId]);

    const srv = buildVoiceServer(s.deps);
    const addr = await srv.listen();
    try {
      const res = await plivo.sendCallback({
        targetUrl: `${addr}/plivo/${s.accountId}/hangup`,
        publicUrl: `https://voice.example.test/plivo/${s.accountId}/hangup`,
        params: { CallUUID: `cu-${code}-${c!.id}`, RequestUUID: c!.provider_request_id, HangupCauseCode: String(code) },
      });
      assert.equal(res.status, 200);

      const [acct] = await db.query<{ paused_until: Date | null }>(`select paused_until from telephony_accounts where id = $1`, [s.accountId]);
      assert.ok(
        acct!.paused_until && acct!.paused_until.getTime() >= s.deps.now().getTime() + 3_599_000,
        `code ${code} must pause account for 1h relative to deps.now()`,
      );
      const alert = s.deps.fake.realtime.find((e) => e.topic === 'platform:live' && e.event === 'alert');
      assert.ok(alert, `code ${code} must call notifyOwner`);
      assert.match(JSON.stringify(alert.payload), new RegExp(String(code)));

      // While account is paused, lead 2 (still pending) must NOT be claimed
      assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

      // After 1 hour pause expires, lead 2 is claimed
      s.deps.fake.clock.advance(3_601_000);
      await db.query(`update worker_heartbeats set seen_at = $1 where service = 'voice'`, [s.deps.now()]);
      assert.deepEqual(await dispatchOnce(s.deps), { claimed: 1, placed: 1, failed: 0 });
    } finally {
      await srv.close();
    }
  }

  // Code 7011 (dead PUBLIC_VOICE_URL): marks call failed, alerts owner, does not pause account
  const s7 = await setupEnv({ leads: 1 });
  await createCampaign(s7);
  assert.deepEqual(await dispatchOnce(s7.deps), { claimed: 1, placed: 1, failed: 0 });
  const [c7] = await db.query<{ id: string; provider_request_id: string }>(`select id, provider_request_id from calls where tenant_id = $1`, [s7.tenantId]);
  const srv7 = buildVoiceServer(s7.deps);
  const addr7 = await srv7.listen();
  try {
    const res7 = await plivo.sendCallback({
      targetUrl: `${addr7}/plivo/${s7.accountId}/hangup`,
      publicUrl: `https://voice.example.test/plivo/${s7.accountId}/hangup`,
      params: { CallUUID: `cu-7011-${c7!.id}`, RequestUUID: c7!.provider_request_id, HangupCauseCode: '7011' },
    });
    assert.equal(res7.status, 200);
    const [call7] = await db.query<{ status: string }>(`select status from calls where id = $1`, [c7!.id]);
    assert.equal(call7!.status, 'failed');
    const [acct7] = await db.query<{ paused_until: Date | null }>(`select paused_until from telephony_accounts where id = $1`, [s7.accountId]);
    assert.equal(acct7!.paused_until, null);
    const alert7 = s7.deps.fake.realtime.find((e) => e.topic === 'platform:live' && e.event === 'alert' && JSON.stringify(e.payload).includes('7011'));
    assert.ok(alert7, 'code 7011 must notify owner');
  } finally {
    await srv7.close();
  }
});

test('five calls in a row without a stream pause the campaign with reason provider', async () => {
  const s = await setupEnv({ leads: 10 });
  const campId = await createCampaign(s, { maxConcurrent: 2 });

  const insertPastCall = async (status: string, streamId: string | null, offsetSec: number) => {
    const id = randomUUID();
    const t = new Date(s.deps.now().getTime() - offsetSec * 1000);
    await db.query(
      `insert into calls (id, tenant_id, direction, campaign_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, stream_id, created_at)
       values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', $8, $9, $10, $11)`,
      [id, s.tenantId, campId, s.agentId, s.agentVersionId, s.numberId, s.accountId, `+9198700${String(Math.floor(Math.random() * 90000) + 10000)}`, status, streamId, t],
    );
  };

  // 5 no_answer calls without stream must NOT pause
  for (let i = 0; i < 5; i++) await insertPastCall('no_answer', null, 500 - i);
  // 4 failed calls without stream must NOT pause
  for (let i = 0; i < 4; i++) await insertPastCall('failed', null, 400 - i);
  let r = await dispatchOnce(s.deps);
  assert.ok(r.claimed > 0, '4 failed without stream should not pause');
  await db.query(`update calls set status = 'completed', stream_id = 's-ok' where campaign_id = $1 and status = 'dialing'`, [campId]);
  await db.query(`update campaign_leads set state = 'done' where campaign_id = $1 and state = 'dialing'`, [campId]);

  // 1 completed WITH stream breaks any streak even if 5 older failed calls exist
  // Now add 5 consecutive failed/completed calls WITHOUT stream after the s-ok call (stamped at the old now)
  s.deps.fake.clock.advance(20_000); // < 30 s so the voice heartbeat stays fresh
  for (let i = 0; i < 5; i++) await insertPastCall(i % 2 === 0 ? 'failed' : 'completed', null, 10 - i);

  r = await dispatchOnce(s.deps);
  assert.deepEqual(r, { claimed: 0, placed: 0, failed: 0 });
  assert.deepEqual(
    await db.query(`select status, pause_reason from campaigns where id = $1`, [campId]),
    [{ status: 'paused', pause_reason: 'provider' }],
  );
  assert.ok(s.deps.fake.realtime.some((e) => e.topic === 'platform:live' && e.event === 'alert'));

  // Resuming after fixing the provider does NOT immediately re-pause on the old 5 calls
  await db.query(`update campaigns set status = 'running', pause_reason = null where id = $1`, [campId]);
  const resumed = await dispatchOnce(s.deps);
  assert.ok(resumed.claimed > 0, 'resumed campaign must dial new calls without re-pausing on old streak');
});

test('voiceRoom subtracts in-flight dialing/ringing calls so consecutive ticks do not over-dial past voice capacity', async () => {
  const s = await setupEnv({ leads: 5, voiceCapacity: 2, voiceActive: 0 });
  const campId = await createCampaign(s, { maxConcurrent: 5 });

  // Tick 1 claims 2 calls (dialing)
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 2, placed: 2, failed: 0 });

  // Tick 2 before voice heartbeat updates or calls answer -> must NOT claim 2 more
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 0, placed: 0, failed: 0 });

  // Once 1 call transitions to ringing and 1 finishes, room becomes 1
  const dialingCalls = await db.query<{ id: string }>(`select id from calls where campaign_id = $1 order by id`, [campId]);
  await db.query(`update calls set status = 'ringing' where id = $1`, [dialingCalls[0]!.id]);
  await db.query(`update calls set status = 'completed', ended_at = now() where id = $1`, [dialingCalls[1]!.id]);
  assert.deepEqual(await dispatchOnce(s.deps), { claimed: 1, placed: 1, failed: 0 });
});

test('mixed batch handles ProviderBusy, success, and 4xx independently, and post-placeCall DB error never fails a placed call', async () => {
  const s = await setupEnv({ leads: 4, maxConcurrent: 10 });
  const acc2 = randomUUID();
  const acc3 = randomUUID();
  const num2 = randomUUID();
  const num3 = randomUUID();
  const [sec] = await db.query<{ id: string }>(`select secret_id as id from telephony_accounts where id = $1`, [s.accountId]);
  await db.query(
    `insert into telephony_accounts (id, label, auth_id, secret_id, max_concurrent_calls, bucket_capacity, tokens, refill_per_sec, refilled_at)
     values ($1, 'acc2', 'MA_ACC_2', $3, 10, 10, 10, 10, $4),
            ($2, 'acc3', 'MA_ACC_3', $3, 10, 10, 10, 10, $4)`,
    [acc2, acc3, sec!.id, s.deps.now()],
  );
  await db.query(
    `insert into phone_numbers (id, tenant_id, telephony_account_id, e164, series, purpose, status, a2p_declared_at, carrier_dnd_scrub)
     values ($1, $3, $4, '+911400000002', '140', 'promotional', 'active', now(), true),
            ($2, $3, $5, '+911400000003', '140', 'promotional', 'active', now(), true)`,
    [num2, num3, s.tenantId, acc2, acc3],
  );

  const c1 = await createCampaign(s, { maxConcurrent: 1, leadIds: [s.leadIds[0]!] });
  const c2 = await createCampaign(s, { maxConcurrent: 1, leadIds: [s.leadIds[1]!] });
  await db.query(`update campaigns set phone_number_id = $1 where id = $2`, [num2, c2]);
  const c3 = await createCampaign(s, { maxConcurrent: 1, leadIds: [s.leadIds[2]!] });
  await db.query(`update campaigns set phone_number_id = $1 where id = $2`, [num3, c3]);

  s.deps.telephony = {
    async placeCall(accId, _o) {
      if (accId === s.accountId) throw new ProviderBusy('rate limit', { retryAfterMs: 30_000, maybePlaced: false });
      if (accId === acc2) return { requestUuid: '' }; // empty string must not collide on unique index
      throw new Error('plivo 400');
    },
    hangUp: async () => {},
    transfer: async () => {},
    record: async () => null,
  };

  const res = await dispatchOnce(s.deps);
  assert.deepEqual(res, { claimed: 3, placed: 1, failed: 2 });

  const [cl1] = await db.query<{ state: string; attempts: number }>(`select state, attempts from campaign_leads where campaign_id = $1`, [c1]);
  assert.equal(cl1!.state, 'retry_wait');
  assert.equal(cl1!.attempts, 0);

  const [call2] = await db.query<{ status: string; provider_request_id: string | null }>(`select status, provider_request_id from calls where campaign_id = $1`, [c2]);
  assert.equal(call2!.status, 'dialing');
  assert.equal(call2!.provider_request_id, null);

  const [call3] = await db.query<{ status: string; outcome: string | null }>(`select status, outcome from calls where campaign_id = $1`, [c3]);
  assert.equal(call3!.status, 'failed');
  assert.equal(call3!.outcome, 'error_callback');

  // Even if updating provider_request_id throws after placeCall succeeds, the call stays dialing (placed)
  await db.query(`update campaigns set status = 'paused' where id in ($1, $2, $3)`, [c1, c2, c3]);
  const c4 = await createCampaign(s, { maxConcurrent: 1, leadIds: [s.leadIds[3]!] });
  await db.query(`update campaigns set phone_number_id = $1 where id = $2`, [num2, c4]);
  const origQuery = s.deps.db.query.bind(s.deps.db);
  s.deps.db = {
    ...s.deps.db,
    async query(sql, params) {
      if (/set provider_request_id/i.test(sql)) throw new Error('transient db write error');
      return origQuery(sql, params);
    },
  };
  s.deps.telephony = {
    async placeCall() { return { requestUuid: 'req-ok-after-db-glitch' }; },
    hangUp: async () => {},
    transfer: async () => {},
    record: async () => null,
  };
  const res4 = await dispatchOnce(s.deps);
  assert.deepEqual(res4, { claimed: 1, placed: 1, failed: 0 });
  const [call4] = await origQuery<{ status: string }>(`select status from calls where campaign_id = $1`, [c4]);
  assert.equal(call4!.status, 'dialing');
});

test('campaign.completed webhook goes out once per campaign, however it was completed', async () => {
  const s = await setupEnv({ leads: 1 });
  await db.query(`update tenant_limits set features = array_append(features, 'webhooks') where tenant_id = $1`, [s.tenantId]);
  const [sec] = await db.query<{ id: string }>(`insert into secrets(tenant_id, kind, ciphertext) values($1, 'webhook_signing', 'enc') returning id`, [s.tenantId]);
  await db.query(
    `insert into webhook_endpoints(tenant_id, url, events, secret_id, enabled) values($1, 'https://crm.example.test/c', array['campaign.completed'], $2, true)`,
    [s.tenantId, sec!.id],
  );
  const viaDispatcher = await createCampaign(s);
  await db.query(`update campaign_leads set state = 'done' where campaign_id = $1`, [viaDispatcher]);
  const viaOtherPath = await createCampaign(s, { status: 'completed' }); // e.g. claim_dials at ends_at, or the list read

  await dispatchOnce(s.deps);
  await dispatchOnce(s.deps);

  const rows = await db.query<{ event: string; payload: { data: { campaign_id: string } } }>(
    `select event, payload from webhook_deliveries where tenant_id = $1 order by payload->'data'->>'campaign_id'`,
    [s.tenantId],
  );
  assert.deepEqual(rows.map((r) => [r.event, r.payload.data.campaign_id]), [viaDispatcher, viaOtherPath].sort().map((id) => ['campaign.completed', id]));
});
