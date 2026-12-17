import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildServer } from '../../src/api/server.ts';
import { AuditPage, NumberRow, PlatformOverview, SupportSession, TelephonyAccountRow } from '../../src/contracts/api.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { decrypt } from '../../src/lib/crypto.ts';
import { log } from '../../src/lib/log.ts';
import { applicationUrls, loadSecret, plivoLogin } from '../../src/telephony/accounts.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

log.level = 'silent';
const shared = await makeDb();

const newUser = async (tag: string) => (await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`${tag}-${randomUUID().slice(0, 8)}@example.test`]))[0]!.id;
const platformAdmin = async (role: 'owner' | 'support') => { const id = await newUser(role); await shared.query('insert into platform_admins(user_id, role) values($1, $2)', [id, role]); return id; };
const owner = await platformAdmin('owner');
const support = await platformAdmin('support');
const owner2 = await platformAdmin('owner');
const tag = () => randomUUID().slice(0, 8);
const TOKEN = 'tok-' + 'a1b2c3d4e5f6a7b8c9d0'; // a made-up Plivo auth token, 24 chars

function setup() {
  const d = fakeDeps({ db: shared });
  return { d, app: buildServer(d, { checkReplies: true }) };
}
type S = ReturnType<typeof setup>;
const call = (s: S, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, user: string, body?: unknown, tenant?: string) => s.app.inject({
  method, url, headers: { authorization: `Bearer ${s.d.fake.signIn(user)}`, ...(tenant ? { 'x-tenant-id': tenant } : {}) }, ...(body !== undefined ? { payload: body as object } : {}),
});
type Res = Awaited<ReturnType<typeof call>>;
const code = (r: Res) => (r.statusCode < 300 ? r.statusCode : ApiError.parse(r.json()).error.code);
const ok = (r: Res) => { assert.equal(r.statusCode, 200, r.body); return r.json(); };
const one = async <T>(text: string, params: unknown[] = []) => (await shared.query<T>(text, params))[0]!;
const audits = (tenantId: string | null, action: string) => shared.query<{ actor_user_id: string; actor_kind: string; target: string; detail: { old?: Record<string, unknown> | null; new?: Record<string, unknown> | null; reason?: string } }>(
  `select actor_user_id, actor_kind, target, detail from audit_log where tenant_id is not distinct from $1 and action = $2 order by id`, [tenantId, action]);

const accountBody = (over: Record<string, unknown> = {}) => ({ tenant_id: null, label: `Plivo ${tag()}`, auth_id: `MA${tag().toUpperCase()}${tag().toUpperCase()}`, auth_token: TOKEN, max_concurrent_calls: 50, calls_per_second: 2, series_max: { '140': 20 }, ...over });
const makeAccount = async (s: S, over: Record<string, unknown> = {}) => TelephonyAccountRow.parse(ok(await call(s, 'POST', '/api/v1/owner/telephony-accounts', owner, accountBody(over))));
const nextE164 = (() => { let n = 0; return () => `+91777${String(++n).padStart(7, '0')}`; })();
const numberBody = (accountId: string, over: Record<string, unknown> = {}) => ({ telephony_account_id: accountId, tenant_id: null, e164: nextE164(), series: '140', purpose: 'promotional', a2p_declared_at: null, carrier_dnd_scrub: false, ...over });
const makeNumber = async (s: S, accountId: string, over: Record<string, unknown> = {}) => Created.parse(ok(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(accountId, over)))).id;
const runningCampaign = (t: { tenantId: string; agentId: string }, numberId: string, status = 'running', purpose = 'promotional') =>
  one<{ id: string }>(`insert into campaigns(tenant_id, name, mission, purpose, agent_id, phone_number_id, status) values($1, 'Test', 'default', $4, $2, $3, $5) returning id`, [t.tenantId, t.agentId, numberId, purpose, status]);

// ---------- telephony accounts ----------
test('POST /owner/telephony-accounts stores the token encrypted and gives it back only as the last four characters', async () => {
  const s = setup();
  const body = accountBody({ calls_per_second: 2, series_max: { '140': 20, '1600': 10 } });
  const row = TelephonyAccountRow.parse(ok(await call(s, 'POST', '/api/v1/owner/telephony-accounts', owner, body)));
  assert.equal(row.key_hint, TOKEN.slice(-4));
  assert.equal(row.auth_id, body.auth_id);
  assert.equal(row.calls_per_second, 2);
  assert.deepEqual(row.series_max, { '140': 20, '1600': 10 });
  assert.deepEqual(row.application_urls, applicationUrls(s.d.env, row.id));
  assert.deepEqual(row.application_urls, { answer_url: `https://voice.example.test/plivo/${row.id}/answer`, hangup_url: `https://voice.example.test/plivo/${row.id}/hangup` });
  assert.equal(JSON.stringify(row).includes(TOKEN), false);

  const stored = await one<{ ciphertext: string; hint: string; kind: string; tenant_id: string | null; secret_id: string }>(
    'select s.ciphertext, s.hint, s.kind, s.tenant_id, a.secret_id from telephony_accounts a join secrets s on s.id = a.secret_id where a.id = $1', [row.id]);
  assert.equal(stored.ciphertext.includes(TOKEN), false, 'the token must not be stored as it was typed');
  assert.equal(decrypt(stored.ciphertext, s.d.env.ENCRYPTION_KEY).includes(TOKEN), true);
  assert.deepEqual([stored.kind, stored.hint, stored.tenant_id], ['plivo', TOKEN.slice(-4), null]);
  assert.equal(JSON.stringify(await loadSecret<{ auth_token: string }>(s.d, stored.secret_id)).includes(TOKEN), true);
  assert.deepEqual(await plivoLogin(s.d, row.id), { authId: body.auth_id, authToken: TOKEN });

  const [a] = await audits(null, 'telephony_account.create');
  assert.ok(a && a.actor_kind === 'platform_admin' && a.actor_user_id === owner);
  const every = JSON.stringify(await shared.query('select * from audit_log'));
  assert.equal(every.includes(TOKEN), false, 'no audit row may hold the token');
});

test('a tenant-bound account keeps its client; its secret belongs to that client', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const row = await makeAccount(s, { tenant_id: t.tenantId });
  assert.equal(row.tenant_id, t.tenantId);
  assert.equal((await one<{ tenant_id: string }>('select s.tenant_id from secrets s join telephony_accounts a on a.secret_id = s.id where a.id = $1', [row.id])).tenant_id, t.tenantId);
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/telephony-accounts', owner, accountBody({ tenant_id: randomUUID() }))), 'validation_failed');
});

test('the same Plivo Auth ID twice is a conflict and leaves no orphan secret', async () => {
  const s = setup();
  const body = accountBody();
  ok(await call(s, 'POST', '/api/v1/owner/telephony-accounts', owner, body));
  const before = (await one<{ n: number }>('select count(*)::int as n from secrets')).n;
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/telephony-accounts', owner, body)), 'conflict');
  assert.equal((await one<{ n: number }>('select count(*)::int as n from secrets')).n, before);
});

test('PATCH with a new auth token keeps the account id, the secret id and the addresses; only the hint changes', async () => {
  const s = setup();
  const row = await makeAccount(s);
  const before = await one<{ secret_id: string; ciphertext: string }>('select a.secret_id, s.ciphertext from telephony_accounts a join secrets s on s.id = a.secret_id where a.id = $1', [row.id]);
  const fresh = 'new-' + 'z9y8x7w6v5u4t3s2r1q0';
  ok(await call(s, 'PATCH', `/api/v1/owner/telephony-accounts/${row.id}`, owner, { auth_token: fresh, label: 'Renamed', max_concurrent_calls: 80, calls_per_second: 5, series_max: { '140': 30 }, amount_currency: 'USD' }));
  const after = await one<{ secret_id: string; ciphertext: string; hint: string; label: string; max_concurrent_calls: number; amount_currency: string }>(
    'select a.secret_id, s.ciphertext, s.hint, a.label, a.max_concurrent_calls, a.amount_currency from telephony_accounts a join secrets s on s.id = a.secret_id where a.id = $1', [row.id]);
  assert.equal(after.secret_id, before.secret_id);
  assert.notEqual(after.ciphertext, before.ciphertext);
  assert.equal(decrypt(after.ciphertext, s.d.env.ENCRYPTION_KEY).includes(fresh), true);
  assert.deepEqual([after.hint, after.label, after.max_concurrent_calls, after.amount_currency], [fresh.slice(-4), 'Renamed', 80, 'USD']);

  const listed = TelephonyAccountRow.array().parse(ok(await call(s, 'GET', '/api/v1/owner/telephony-accounts', owner))).find((r) => r.id === row.id)!;
  assert.deepEqual([listed.calls_per_second, listed.series_max, listed.amount_currency, listed.key_hint], [5, { '140': 30 }, 'USD', fresh.slice(-4)]);
  assert.deepEqual(listed.application_urls, row.application_urls);
  const [a] = await audits(null, 'telephony_account.update');
  assert.equal(JSON.stringify(a).includes(fresh) || JSON.stringify(a).includes(TOKEN), false, 'the audit row says the token changed, not what it was');
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/telephony-accounts/${randomUUID()}`, owner, { label: 'x' })), 'not_found');
});

test('plivoLogin is cached for 60 seconds, then read again', async () => {
  const s = setup();
  const row = await makeAccount(s);
  const first = await plivoLogin(s.d, row.id);
  const key = s.d.env.ENCRYPTION_KEY;
  const { encrypt } = await import('../../src/lib/crypto.ts');
  await shared.query('update secrets set ciphertext = $2 where id = (select secret_id from telephony_accounts where id = $1)', [row.id, encrypt(JSON.stringify({ auth_token: 'rotated-token-0123456789' }), key)]);
  s.d.fake.clock.advance(59_000);
  assert.deepEqual(await plivoLogin(s.d, row.id), first);
  s.d.fake.clock.advance(2_000);
  assert.equal((await plivoLogin(s.d, row.id)).authToken, 'rotated-token-0123456789');
  await assert.rejects(plivoLogin(s.d, randomUUID()), /not found/i);
});

test('only the owner writes accounts; support reads them, a client admin does not know the route exists', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const row = await makeAccount(s);
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/telephony-accounts', support, accountBody())), 'forbidden');
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/telephony-accounts/${row.id}`, support, { label: 'x' })), 'forbidden');
  assert.equal(code(await call(s, 'GET', '/api/v1/owner/telephony-accounts', support)), 200);
  assert.equal(code(await call(s, 'GET', '/api/v1/owner/telephony-accounts', t.adminId)), 'not_found');
});

// ---------- numbers ----------
test('owner creates and lists numbers; the client sees only its own at GET /numbers', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  const acc = await makeAccount(s);
  const id = await makeNumber(s, acc.id, { tenant_id: a.tenantId, a2p_declared_at: '2026-12-01', carrier_dnd_scrub: true });
  const all = NumberRow.array().parse(ok(await call(s, 'GET', '/api/v1/owner/numbers', support)));
  const mine = all.find((n) => n.id === id)!;
  assert.deepEqual([mine.tenant_id, mine.a2p_declared_at, mine.carrier_dnd_scrub, mine.status, mine.inbound_agent_id], [a.tenantId, '2026-12-01', true, 'active', null]);

  const seen = NumberRow.array().parse(ok(await call(s, 'GET', '/api/v1/numbers', a.supervisorId, undefined, a.tenantId)));
  assert.ok(seen.some((n) => n.id === id) && seen.every((n) => n.tenant_id === a.tenantId));
  assert.equal(seen.some((n) => n.id === a.numberId), true);
  assert.equal(NumberRow.array().parse(ok(await call(s, 'GET', '/api/v1/numbers', b.adminId, undefined, b.tenantId))).some((n) => n.id === id), false);
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', b.adminId, undefined, a.tenantId)), 'not_found');
  const [log1] = await audits(a.tenantId, 'number.create');
  assert.ok(log1 && log1.actor_kind === 'platform_admin');
});

test('a number twice is a conflict; a support user cannot add or change one', async () => {
  const s = setup();
  const acc = await makeAccount(s);
  const body = numberBody(acc.id);
  ok(await call(s, 'POST', '/api/v1/owner/numbers', owner, body));
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, body)), 'conflict');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', support, numberBody(acc.id))), 'forbidden');
  const id = await makeNumber(s, acc.id);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${id}`, support, { status: 'paused' })), 'forbidden');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(randomUUID()))), 'validation_failed'); // no such account
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(acc.id, { tenant_id: randomUUID() }))), 'validation_failed'); // no such client
});

test('a promotional number must be series 140, on create and on every change', async () => {
  const s = setup();
  const acc = await makeAccount(s);
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(acc.id, { purpose: 'promotional', series: '1600' }))), 'validation_failed');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(acc.id, { purpose: 'promotional', series: 'mobile' }))), 'validation_failed');
  const service = await makeNumber(s, acc.id, { purpose: 'service', series: '1600' });
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${service}`, owner, { purpose: 'promotional' })), 'validation_failed');
  const promo = await makeNumber(s, acc.id);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${promo}`, owner, { series: '1601' })), 'validation_failed');
  assert.equal((await one<{ series: string }>('select series from phone_numbers where id = $1', [promo])).series, '140');
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${service}`, owner, { purpose: 'promotional', series: '140' })); // both together are fine
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${randomUUID()}`, owner, { status: 'paused' })), 'not_found');
});

test('a number on a client\'s own Plivo account can belong to that client only, and never changes account', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  const acc = await makeAccount(s, { tenant_id: a.tenantId });
  const other = await makeAccount(s);
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(acc.id, { tenant_id: b.tenantId }))), 'validation_failed');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/numbers', owner, numberBody(acc.id, { tenant_id: null }))), 'validation_failed');
  const id = await makeNumber(s, acc.id, { tenant_id: a.tenantId });
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${id}`, owner, { tenant_id: b.tenantId })), 'validation_failed');
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${id}`, owner, { telephony_account_id: other.id, status: 'paused' })); // the account is not something a patch can set
  assert.deepEqual(await one<{ telephony_account_id: string; status: string }>('select telephony_account_id, status from phone_numbers where id = $1', [id]), { telephony_account_id: acc.id, status: 'paused' });
});

test('assigning a number to another client removes its inbound agent and transfer line, and both clients\' logs say so', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  await shared.query(`update phone_numbers set inbound_agent_id = $2, transfer_to_e164 = '+919000000099' where id = $1`, [a.numberId, a.agentId]);
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: b.tenantId }));
  const n = await one<{ tenant_id: string; inbound_agent_id: string | null; transfer_to_e164: string | null }>('select tenant_id, inbound_agent_id, transfer_to_e164 from phone_numbers where id = $1', [a.numberId]);
  assert.deepEqual(n, { tenant_id: b.tenantId, inbound_agent_id: null, transfer_to_e164: null });
  for (const t of [a.tenantId, b.tenantId]) {
    const [row] = await audits(t, 'number.update');
    assert.ok(row && row.detail.old?.tenant_id === a.tenantId && row.detail.new?.tenant_id === b.tenantId, `audit row for ${t}`);
  }
});

test('the routing is kept when the client stays the same, and when the number goes back to the pool it is cleared too', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  await shared.query('update phone_numbers set inbound_agent_id = $2 where id = $1', [a.numberId, a.agentId]);
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: a.tenantId, carrier_dnd_scrub: false, a2p_declared_at: '2026-12-02' }));
  assert.equal((await one<{ inbound_agent_id: string | null }>('select inbound_agent_id from phone_numbers where id = $1', [a.numberId])).inbound_agent_id, a.agentId);
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: null }));
  assert.equal((await one<{ inbound_agent_id: string | null }>('select inbound_agent_id from phone_numbers where id = $1', [a.numberId])).inbound_agent_id, null);
});

test('a number used by a running campaign cannot be moved; one with only past campaigns cannot either (they keep its client)', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  const c = await runningCampaign(a, a.numberId);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: b.tenantId })), 'conflict');
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: null })), 'conflict');
  assert.equal((await one<{ tenant_id: string }>('select tenant_id from phone_numbers where id = $1', [a.numberId])).tenant_id, a.tenantId);
  ok(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { a2p_declared_at: '2026-12-03' })); // other changes are fine
  await shared.query(`update campaigns set status = 'paused' where id = $1`, [c.id]);
  assert.equal(code(await call(s, 'PATCH', `/api/v1/owner/numbers/${a.numberId}`, owner, { tenant_id: b.tenantId })), 'conflict'); // the campaign rows still point at the number and its client
  assert.equal((await one<{ tenant_id: string }>('select tenant_id from phone_numbers where id = $1', [a.numberId])).tenant_id, a.tenantId);
});

// ---------- compliance rules ----------
test('compliance rules: support and owner read; changing one needs a source note and says how many running campaigns it touches', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  await runningCampaign(a, a.numberId);
  await runningCampaign(b, b.numberId);
  await runningCampaign(b, b.numberId, 'paused');
  const items = (ok(await call(s, 'GET', '/api/v1/owner/compliance-rules', support)) as { items: Array<{ purpose: string }> }).items;
  assert.deepEqual(items.map((r) => r.purpose).sort(), ['collections', 'promotional', 'service', 'transactional']);

  const rule = { earliest: '10:00', latest: '20:00', allowed_series: ['140'], requires_a2p_declaration: true, inquiry_valid_days: 7, dnd_valid_days: 30, max_attempts_per_day: 2 };
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/compliance-rules/promotional', owner, { ...rule, source_note: 'too short' })), 'validation_failed'); // 9 characters
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/compliance-rules/promotional', support, { ...rule, source_note: 'TRAI circular of 1 Dec 2026' })), 'forbidden');
  assert.equal(code(await call(s, 'PATCH', '/api/v1/owner/compliance-rules/nonsense', owner, { ...rule, source_note: 'TRAI circular of 1 Dec 2026' })), 'not_found');
  const before = await one<{ latest: string }>(`select latest::text from compliance_rules where purpose = 'promotional'`, []);
  assert.equal(before.latest, '21:00:00');

  const r = ok(await call(s, 'PATCH', '/api/v1/owner/compliance-rules/promotional', owner, { ...rule, source_note: 'TRAI circular of 1 Dec 2026' })) as { ok: true; affected_campaigns: number };
  assert.deepEqual(r, { ok: true, affected_campaigns: 2 });
  const after = await one<{ latest: string; max_attempts_per_day: number; source_note: string }>(`select latest::text, max_attempts_per_day, source_note from compliance_rules where purpose = 'promotional'`, []);
  assert.deepEqual(after, { latest: '20:00:00', max_attempts_per_day: 2, source_note: 'TRAI circular of 1 Dec 2026' });
  const [row] = await audits(null, 'compliance_rule.update');
  assert.ok(row && row.target === 'compliance_rules:promotional' && row.detail.old?.latest === '21:00' && row.detail.new?.latest === '20:00');

  // a rule with no running campaign says 0
  assert.equal((ok(await call(s, 'PATCH', '/api/v1/owner/compliance-rules/collections', owner, { ...rule, source_note: 'RBI circular of 12 Aug 2022' })) as { affected_campaigns: number }).affected_campaigns, 0);
});

// ---------- support sessions ----------
test('a support session opens read access to one client for 30 minutes and shows in that client\'s audit log', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId)), 'not_found'); // before: nothing
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: t.tenantId, reason: 'ok' })), 'validation_failed');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: randomUUID(), reason: 'Customer asked about a call' })), 'not_found');
  assert.equal(code(await call(s, 'POST', '/api/v1/owner/support-sessions', t.adminId, { tenant_id: t.tenantId, reason: 'Customer asked about a call' })), 'not_found');

  const ses = SupportSession.parse(ok(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: t.tenantId, reason: 'Customer asked about a call' })));
  assert.equal(ses.tenant_id, t.tenantId);
  assert.equal(new Date(ses.expires_at).getTime() - s.d.now().getTime(), 30 * 60_000);

  ok(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId));
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', support, undefined, (await seedTenant(shared)).tenantId)), 'not_found'); // only that client

  const seen = AuditPage.parse(ok(await call(s, 'GET', '/api/v1/audit', t.adminId, undefined, t.tenantId)));
  const start = seen.items.find((i) => i.action === 'support.start')!;
  assert.ok(start && start.actor_kind === 'platform_admin' && start.actor_user_id === support);
  assert.equal((start.detail as { reason: string }).reason, 'Customer asked about a call');
});

test('a support session allows GET only', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  ok(await call(s, 'POST', '/api/v1/owner/support-sessions', owner, { tenant_id: t.tenantId, reason: 'Checking a campaign' }));
  ok(await call(s, 'GET', '/api/v1/members', owner, undefined, t.tenantId));
  const invite = { email: `x-${tag()}@example.test`, full_name: 'Not Allowed', role: 'viewer' };
  assert.equal(code(await call(s, 'POST', '/api/v1/members', owner, invite, t.tenantId)), 'forbidden');
  assert.equal(code(await call(s, 'PATCH', `/api/v1/members/${t.supervisorId}`, owner, { role: 'viewer' }, t.tenantId)), 'forbidden');
  assert.equal((await one<{ role: string }>('select role from memberships where user_id = $1', [t.supervisorId])).role, 'supervisor');
});

test('a support session expires by itself', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  ok(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: t.tenantId, reason: 'Looking at a failed call' }));
  s.d.fake.clock.advance(29 * 60_000);
  ok(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId));
  s.d.fake.clock.advance(2 * 60_000);
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId)), 'not_found');
});

test('a support session can be ended early, by its owner only, and the end is in the client\'s log', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  const ses = SupportSession.parse(ok(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: t.tenantId, reason: 'Looking at a failed call' })));
  assert.equal(code(await call(s, 'DELETE', `/api/v1/owner/support-sessions/${ses.id}`, owner)), 'not_found'); // someone else's
  ok(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId));
  ok(await call(s, 'DELETE', `/api/v1/owner/support-sessions/${ses.id}`, support));
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', support, undefined, t.tenantId)), 'not_found');
  assert.equal(code(await call(s, 'DELETE', `/api/v1/owner/support-sessions/${ses.id}`, support)), 'not_found'); // already over
  const [end] = await audits(t.tenantId, 'support.end');
  assert.ok(end && end.actor_user_id === support && end.target === `support_sessions:${ses.id}`);
});

test('a session of one person does not open access for another platform admin', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  ok(await call(s, 'POST', '/api/v1/owner/support-sessions', support, { tenant_id: t.tenantId, reason: 'Looking at a failed call' }));
  assert.equal(code(await call(s, 'GET', '/api/v1/numbers', owner2, undefined, t.tenantId)), 'not_found');
});

// ---------- audit ----------
test('GET /audit: a client admin sees only their own client\'s rows, newest first, in pages; a supervisor is refused', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const b = await seedTenant(shared);
  const acc = await makeAccount(s);
  for (let i = 0; i < 3; i++) await makeNumber(s, acc.id, { tenant_id: a.tenantId, purpose: 'service', series: '1600' });
  await makeNumber(s, acc.id, { tenant_id: b.tenantId, purpose: 'service', series: '1600' });

  const p1 = AuditPage.parse(ok(await call(s, 'GET', '/api/v1/audit?limit=2', a.adminId, undefined, a.tenantId)));
  assert.equal(p1.items.length, 2);
  assert.ok(p1.next_cursor);
  const p2 = AuditPage.parse(ok(await call(s, 'GET', `/api/v1/audit?limit=2&cursor=${p1.next_cursor}`, a.adminId, undefined, a.tenantId)));
  const all = [...p1.items, ...p2.items];
  assert.ok(all.length >= 3 && all.every((r) => r.tenant_id === a.tenantId));
  assert.deepEqual(all.map((r) => r.id), [...all.map((r) => r.id)].sort((x, y) => y - x));
  assert.equal(new Set(all.map((r) => r.id)).size, all.length);
  const bRow = (await shared.query<{ id: number }>('select id from audit_log where tenant_id = $1', [b.tenantId]))[0]!;
  assert.equal(AuditPage.parse(ok(await call(s, 'GET', '/api/v1/audit?limit=200', a.adminId, undefined, a.tenantId))).items.some((r) => r.id === bRow.id), false);
  assert.equal(code(await call(s, 'GET', '/api/v1/audit', a.supervisorId, undefined, a.tenantId)), 'forbidden');
  assert.equal(code(await call(s, 'GET', '/api/v1/audit?cursor=nonsense', a.adminId, undefined, a.tenantId)), 'validation_failed');
});

test('GET /owner/audit: platform staff read every client; a client admin does not know it exists', async () => {
  const s = setup();
  const a = await seedTenant(shared);
  const acc = await makeAccount(s);
  await makeNumber(s, acc.id, { tenant_id: a.tenantId, purpose: 'service', series: '1600' });
  const page = AuditPage.parse(ok(await call(s, 'GET', '/api/v1/owner/audit?limit=200', support)));
  assert.ok(page.items.some((r) => r.action === 'number.create' && r.tenant_id === a.tenantId));
  assert.ok(page.items.some((r) => r.action === 'telephony_account.create' && r.tenant_id === null));
  assert.equal(code(await call(s, 'GET', '/api/v1/owner/audit', a.adminId)), 'not_found');
});

// ---------- overview ----------
test('GET /owner/overview: money for the owner, null for support; workers, low credits and open requests are read', async () => {
  const s = setup();
  const t = await seedTenant(shared);
  await shared.query(`update subscriptions set credit_alert = 'low' where tenant_id = $1`, [t.tenantId]);
  await shared.query(`insert into credit_requests(tenant_id, requested_by, credits) values($1, $2, 500)`, [t.tenantId, t.adminId]);
  const w = `w-${tag()}`;
  await shared.query(`insert into worker_heartbeats(worker_id, service, active_calls, capacity, seen_at) values($1, 'voice', 3, 40, $2)`, [w, s.d.now()]);
  await shared.query(`insert into worker_heartbeats(worker_id, service, active_calls, capacity, seen_at) values($1, 'voice', 9, 90, $2)`, [`old-${w}`, new Date(s.d.now().getTime() - 3_600_000)]);

  const o = PlatformOverview.parse(ok(await call(s, 'GET', '/api/v1/owner/overview', owner)));
  assert.ok(o.money_month && typeof o.money_month.revenue_paise === 'number' && typeof o.money_month.profit_paise === 'number');
  assert.deepEqual(o.workers.filter((x) => x.worker_id.endsWith(w)).map((x) => x.worker_id), [w]); // a worker last seen an hour ago is gone
  assert.ok(o.capacity >= 40 && o.capacity < 130);
  assert.ok(o.open_requests >= 1);
  assert.ok(o.low_credits.some((l) => l.tenant_id === t.tenantId && l.alert === 'low'));
  assert.ok(o.tenants_active >= 1);

  const sup = PlatformOverview.parse(ok(await call(s, 'GET', '/api/v1/owner/overview', support)));
  assert.equal(sup.money_month, null);
  assert.equal(JSON.stringify(sup).includes('cost'), false, 'support sees no cost, margin or price');
  assert.equal(code(await call(s, 'GET', '/api/v1/owner/overview', t.adminId)), 'not_found');
});
