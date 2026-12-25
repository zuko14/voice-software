import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { encrypt } from '../../src/lib/crypto.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createPlivo, ProviderBusy } from '../../src/telephony/plivo.ts';
import { dialXml, HANGUP_XML, streamXml } from '../../src/telephony/plivo-xml.ts';
import { signStream, verifyStream } from '../../src/telephony/stream-token.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb } from '../helpers/db.ts';

let plivoServer: FakePlivo;
let accountId: string;
let plivoClient: ReturnType<typeof createPlivo>;
let deps: ReturnType<typeof fakeDeps>;

before(async () => {
  plivoServer = new FakePlivo();
  const baseUrl = await plivoServer.start();
  const db = await makeDb();
  deps = fakeDeps({ db });

  const cipher = encrypt(JSON.stringify({ auth_token: plivoServer.authToken }), deps.env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(
    `insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`,
    [cipher],
  );
  accountId = randomUUID();
  await db.query(
    `insert into telephony_accounts (id, label, auth_id, secret_id) values ($1, 'main', $2, $3)`,
    [accountId, plivoServer.authId, sec!.id],
  );

  plivoClient = createPlivo(deps, { baseUrl, timeoutMs: 80 });
});

after(async () => {
  await plivoServer.stop();
});

test('plivo-xml: escapes &, <, >, " in streamXml and dialXml, exports HANGUP_XML', () => {
  assert.equal(HANGUP_XML, '<Response><Hangup/></Response>');

  const s = streamXml({
    wss: 'wss://voice.example.test/media/tok&a=1',
    statusUrl: 'https://voice.example.test/plivo/acc/stream-status?c=1&x="q"',
  });
  assert.match(s, /contentType="audio\/x-l16;rate=8000"/);
  assert.match(s, /statusCallbackUrl="https:\/\/voice\.example\.test\/plivo\/acc\/stream-status\?c=1&amp;x=&quot;q&quot;"/);
  assert.match(s, />wss:\/\/voice\.example\.test\/media\/tok&amp;a=1<\/Stream><Hangup\/><\/Response>/);

  const d = dialXml({
    to: '+9198<script>&"',
    callerId: '+91140"test"',
    actionUrl: 'https://voice.example.test/plivo/acc/dial-done?c=1&y=2',
    timeoutSec: 25,
    limitSec: 1800,
  });
  assert.match(d, /callerId="\+91140&quot;test&quot;"/);
  assert.match(d, /action="https:\/\/voice\.example\.test\/plivo\/acc\/dial-done\?c=1&amp;y=2"/);
  assert.match(d, /<Number>\+9198&lt;script&gt;&amp;&quot;<\/Number>/);
});

test('stream-token: 120s TTL, handles callId and w.<ver>.<mission>, rejects tampered or expired', () => {
  const key = 'stream-signing-key-test';
  const t0 = new Date('2026-12-15T10:00:00Z');
  const sub1 = randomUUID();
  const tok1 = signStream(key, sub1, t0);
  assert.deepEqual(verifyStream(key, tok1, new Date(t0.getTime() + 119_000)), { subject: sub1 });
  assert.deepEqual(verifyStream(key, tok1, new Date(t0.getTime() + 120_000)), { subject: sub1 });
  assert.equal(verifyStream(key, tok1, new Date(t0.getTime() + 120_001)), null);

  const sub2 = `w.${randomUUID()}.invite_visit`;
  const tok2 = signStream(key, sub2, t0);
  assert.deepEqual(verifyStream(key, tok2, t0), { subject: sub2 });

  // Tampered token / wrong key / garbage never throw
  const parts = tok1.split('.');
  assert.equal(verifyStream(key, `${parts[0]}.${parts[1]}.tampered`, t0), null);
  assert.equal(verifyStream('other-key', tok1, t0), null);
  assert.equal(verifyStream(key, 'not-a-token', t0), null);
});

test('plivo REST: placeCall sends urls, time_limit, amd; handles ProviderBusy, timeout, 401, hangUp, transfer, record', async () => {
  const callId = randomUUID();
  const { requestUuid } = await plivoClient.placeCall(accountId, {
    from: '+911400000001',
    to: '+919876543210',
    callId,
    ringSec: 30,
    maxSec: 300,
    mayTransfer: true,
    amd: true,
  });
  assert.ok(requestUuid);
  const posted = plivoServer.requests.at(-1)!.body as Record<string, unknown>;
  assert.equal(posted.answer_url, `https://voice.example.test/plivo/${accountId}/answer?c=${callId}`);
  assert.equal(posted.ring_url, `https://voice.example.test/plivo/${accountId}/ring`);
  assert.equal(posted.hangup_url, `https://voice.example.test/plivo/${accountId}/hangup`);
  assert.equal(posted.time_limit, 300 + 1830);
  assert.equal(posted.machine_detection, 'true');
  assert.equal(posted.machine_detection_url, `https://voice.example.test/plivo/${accountId}/amd`);

  // Without transfer -> maxSec + 30
  await plivoClient.placeCall(accountId, {
    from: '+911400000001',
    to: '+919876543210',
    callId: randomUUID(),
    ringSec: 30,
    maxSec: 300,
    mayTransfer: false,
    amd: false,
  });
  assert.equal((plivoServer.requests.at(-1)!.body as Record<string, unknown>).time_limit, 330);

  // Concurrency 403 -> ProviderBusy (maybePlaced = false)
  plivoServer.nextFault = { kind: 'concurrency' };
  await assert.rejects(
    () => plivoClient.placeCall(accountId, { from: '+911400000001', to: '+919876543210', callId: randomUUID(), ringSec: 30, maxSec: 300, mayTransfer: false, amd: false }),
    (err: unknown) => err instanceof ProviderBusy && err.maybePlaced === false,
  );

  // 429 with Retry-After -> ProviderBusy with retryAfterMs
  plivoServer.nextFault = { kind: 'rate_limit', retryAfterSec: 12 };
  await assert.rejects(
    () => plivoClient.placeCall(accountId, { from: '+911400000001', to: '+919876543210', callId: randomUUID(), ringSec: 30, maxSec: 300, mayTransfer: false, amd: false }),
    (err: unknown) => err instanceof ProviderBusy && err.retryAfterMs === 12_000 && err.maybePlaced === false,
  );

  // Timeout -> ProviderBusy with maybePlaced = true
  plivoServer.nextFault = { kind: 'timeout' };
  await assert.rejects(
    () => plivoClient.placeCall(accountId, { from: '+911400000001', to: '+919876543210', callId: randomUUID(), ringSec: 30, maxSec: 300, mayTransfer: false, amd: false }),
    (err: unknown) => err instanceof ProviderBusy && err.maybePlaced === true,
  );

  // 401 -> AppError (no secret leaked)
  plivoServer.nextFault = { kind: 'unauthorized' };
  await assert.rejects(
    () => plivoClient.placeCall(accountId, { from: '+911400000001', to: '+919876543210', callId: randomUUID(), ringSec: 30, maxSec: 300, mayTransfer: false, amd: false }),
    (err: unknown) => err instanceof AppError && !err.message.includes(plivoServer.authToken),
  );

  // record(), transfer(), hangUp() including 404
  const [created] = [...plivoServer.calls.values()];
  created!.bill_duration = 45;
  created!.total_amount = '0.38000';
  const rec = await plivoClient.record(accountId, created!.call_uuid);
  assert.equal(rec?.bill_duration, 45);
  assert.equal(rec?.total_amount, '0.38000');

  plivoServer.recordMissing = true;
  assert.equal(await plivoClient.record(accountId, created!.call_uuid), null);
  plivoServer.recordMissing = false;

  await plivoClient.transfer(accountId, created!.call_uuid, callId);
  assert.equal(created!.aleg_url, `https://voice.example.test/plivo/${accountId}/transfer?c=${callId}`);

  await plivoClient.hangUp(accountId, created!.call_uuid);
  await plivoClient.hangUp(accountId, 'nonexistent-uuid'); // 404 is fine
});

test('placeCall: an answer that does not prove the call was refused counts as maybe placed, so nobody is dialled twice', async () => {
  const o = { from: '+911400000001', to: '+919876543210', callId: randomUUID(), ringSec: 30, maxSec: 300, mayTransfer: false, amd: false };
  const via = (fetchFn: unknown) => createPlivo(deps, { fetchFn: fetchFn as typeof fetch }).placeCall(accountId, o);
  const busy = (maybePlaced: boolean) => (err: unknown) => err instanceof ProviderBusy && err.maybePlaced === maybePlaced;
  const refused = (code: string) => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code } }); };

  await assert.rejects(via(async () => new Response('bad gateway', { status: 502 })), busy(true));
  await assert.rejects(via(refused('ECONNRESET')), busy(true));
  await assert.rejects(via(async () => new Response('not json', { status: 201 })), busy(true));
  await assert.rejects(via(async () => new Response('{}', { status: 201 })), busy(true));
  // The request never left: safe to dial again.
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) await assert.rejects(via(refused(code)), busy(false));
});
