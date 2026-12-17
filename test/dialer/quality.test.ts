import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import { actCampaign } from '../../src/dialer/campaigns.ts';
import { checkQuality } from '../../src/dialer/quality.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

beforeEach(async () => {
  await db.query(`update campaigns set status = 'paused' where status = 'running'`);
});

async function createCampaign(s: Awaited<ReturnType<typeof seedTenant>>, name = 'QualityCamp') {
  const [c] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, agent_id, phone_number_id, status, mission, purpose)
     values ($1, $2, $3, $4, 'running', 'invite_visit', 'promotional')
     returning id`,
    [s.tenantId, name, s.agentId, s.numberId],
  );
  return c!.id;
}

async function insertCalls(
  s: Awaited<ReturnType<typeof seedTenant>>,
  campaignId: string | null,
  rows: Array<{
    phone: string;
    outcome?: string | null;
    status?: string;
    answeredAt?: Date | null;
    answeredBy?: string;
    createdAt: Date;
  }>,
) {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    await db.query(
      `insert into calls (
         id, tenant_id, direction, campaign_id, agent_id, agent_version_id, phone_number_id, telephony_account_id,
         mission, customer_phone, status, outcome, answered_at, answered_by, created_at
       ) values ($1, $2, 'outbound', $3, $4, $5, $6, $7, 'invite_visit', $8, $9, $10, $11, $12, $13)`,
      [
        randomUUID(),
        s.tenantId,
        campaignId,
        s.agentId,
        s.agentVersionId,
        s.numberId,
        s.accountId,
        r.phone,
        r.status ?? 'completed',
        r.outcome ?? 'not_interested',
        r.answeredAt === undefined ? r.createdAt : r.answeredAt,
        r.answeredBy ?? 'human',
        r.createdAt,
      ],
    );
  }
}

test('checkQuality pauses a campaign only when dnc exceeds 5% of its last 100 conversations, ignoring machines/unanswered and pre-resume history', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-15T07:00:00Z'); // 12:30 IST
  const campId = await createCampaign(s);

  // 1. Small sample: 1 conversation with 1 dnc must NOT pause immediately
  await insertCalls(s, campId, [{ phone: '+919800000001', outcome: 'dnc', createdAt: new Date(now.getTime() - 200_000) }]);
  await checkQuality(db, now);
  let [camp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [campId]);
  assert.equal(camp!.status, 'running');

  // 2. Build up to 100 conversations with exactly 5 dnc (5.0%) -> still NOT above 5%
  // Place the 4 additional dnc calls near the middle so adding 2 new calls does not evict them
  const batch99 = Array.from({ length: 99 }, (_, i) => ({
    phone: `+9198001${String(i).padStart(5, '0')}`,
    outcome: i >= 50 && i < 54 ? 'dnc' : 'not_interested',
    createdAt: new Date(now.getTime() - (199 - i) * 1000),
  }));
  // Add unanswered & machine calls with outcome 'machine'/'no_response' that must NOT dilute or trigger
  batch99.push(
    { phone: '+919800200001', outcome: 'machine', status: 'completed', answeredAt: new Date(now.getTime() - 5000), answeredBy: 'machine', createdAt: new Date(now.getTime() - 5000) } as never,
    { phone: '+919800200002', outcome: 'no_response', status: 'no_answer', answeredAt: null, answeredBy: 'unknown', createdAt: new Date(now.getTime() - 4000) } as never,
  );
  await insertCalls(s, campId, batch99);
  await checkQuality(db, now);
  [camp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [campId]);
  assert.equal(camp!.status, 'running', '5/100 (5.0%) must not pause');

  // 3. Add 20 more conversations where 18 are not_interested and 2 are dnc -> oldest 20 (including 1 dnc) drop out of last 100;
  // let's make sure last 100 has 6 dnc -> pauses!
  // Currently last 100 has 5 dnc; adding 1 more dnc (and 0 old dnc dropping since oldest was #1 dnc -> wait: oldest #1 WAS dnc, so add 2 dnc in 2 new calls!)
  await insertCalls(s, campId, [
    { phone: '+919800300001', outcome: 'dnc', createdAt: new Date(now.getTime() - 2000) },
    { phone: '+919800300002', outcome: 'dnc', createdAt: new Date(now.getTime() - 1000) },
  ]);
  await checkQuality(db, now);
  [camp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [campId]);
  assert.equal(camp!.status, 'paused');
  assert.equal(camp!.pause_reason, 'quality');

  const auditPause = await db.query<{ action: string }>(
    `select action from audit_log where tenant_id = $1 and action = 'campaign.quality_paused' and target = $2`,
    [s.tenantId, `campaigns:${campId}`],
  );
  assert.equal(auditPause.length, 1);

  // 4. Resuming the campaign must NOT immediately re-pause on the old 6 dnc calls
  await actCampaign(db, s.tenantId, campId, 'resume', s.adminId, now);
  await checkQuality(db, new Date(now.getTime() + 1000));
  [camp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [campId]);
  assert.equal(camp!.status, 'running');
  assert.equal(camp!.pause_reason, null);
});

test('checkQuality ignores active in_progress calls and screening calls so they do not dilute dnc rate', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-15T07:00:00Z');
  const campId = await createCampaign(s, 'InProgressDiluteCamp');

  // 82 finished human conversations with 5 dnc -> 5 / 82 = 6.10% (> 5%)
  const rows: Array<{
    phone: string;
    outcome?: string | null;
    status?: string;
    answeredAt?: Date | null;
    answeredBy?: string;
    createdAt: Date;
  }> = Array.from({ length: 82 }, (_, i) => ({
    phone: `+9198200${String(i).padStart(5, '0')}`,
    outcome: i < 5 ? 'dnc' : 'not_interested',
    createdAt: new Date(now.getTime() - (200 - i) * 1000),
  }));

  // Plus 18 active in_progress calls (answered_at set, outcome null) and 10 screening calls:
  // if included, 5 / 100 = 5.00% would fail to pause!
  for (let i = 0; i < 18; i++) {
    rows.push({
      phone: `+9198201${String(i).padStart(5, '0')}`,
      status: 'in_progress',
      outcome: null,
      answeredAt: new Date(now.getTime() - (20 - i) * 1000),
      answeredBy: 'human',
      createdAt: new Date(now.getTime() - (20 - i) * 1000),
    });
  }
  for (let i = 0; i < 10; i++) {
    rows.push({
      phone: `+9198202${String(i).padStart(5, '0')}`,
      status: 'completed',
      outcome: 'machine',
      answeredAt: new Date(now.getTime() - (35 - i) * 1000),
      answeredBy: 'screening',
      createdAt: new Date(now.getTime() - (35 - i) * 1000),
    });
  }

  await insertCalls(s, campId, rows);
  await checkQuality(db, now);

  const [camp] = await db.query<{ status: string; pause_reason: string | null }>(
    `select status, pause_reason from campaigns where id = $1`,
    [campId],
  );
  assert.equal(camp!.status, 'paused', 'active in_progress calls must not dilute finished dnc rate');
  assert.equal(camp!.pause_reason, 'quality');
});

test('checkQuality only looks at the last 100 conversations (older dnc spike does not pause if last 100 is <= 5%)', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const now = new Date('2026-12-15T07:00:00Z');
  const campId = await createCampaign(s, 'WindowCamp');

  // Insert 20 old dnc calls, followed by 100 clean calls -> last 100 has 0% dnc
  const rows: Array<{ phone: string; outcome: string; createdAt: Date }> = [];
  for (let i = 0; i < 20; i++) {
    rows.push({ phone: `+9198100${String(i).padStart(5, '0')}`, outcome: 'dnc', createdAt: new Date(now.getTime() - (200 - i) * 1000) });
  }
  for (let i = 0; i < 100; i++) {
    rows.push({ phone: `+9198101${String(i).padStart(5, '0')}`, outcome: 'not_interested', createdAt: new Date(now.getTime() - (150 - i) * 1000) });
  }
  await insertCalls(s, campId, rows);
  await checkQuality(db, now);

  const [camp] = await db.query<{ status: string; pause_reason: string | null }>(`select status, pause_reason from campaigns where id = $1`, [campId]);
  assert.equal(camp!.status, 'running');
});

test('checkQuality alerts once per local day when a caller ID dials > 1,000 unique numbers in a day', async () => {
  const s = await seedTenant(db, { leads: 1 });
  const deps = fakeDeps({ db });
  const day1 = new Date('2026-12-15T07:00:00Z'); // 2026-12-15 12:30 IST

  // Bulk insert 1,000 unique outbound numbers + 20 duplicate dials of existing numbers -> 1,000 unique (NOT > 1,000)
  const phones1000 = Array.from({ length: 1000 }, (_, i) => `+919900${String(i).padStart(6, '0')}`);
  const dupPhones = phones1000.slice(0, 20);
  const allDay1 = [...phones1000, ...dupPhones];
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5, 'invite_visit', p, 'no_answer', $6
     from unnest($7::text[]) as p`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId, day1, allDay1],
  );

  await checkQuality(db, day1, { deps });
  const alerts0 = await db.query(`select id from audit_log where tenant_id = $1 and action = 'number.daily_volume_alert'`, [s.tenantId]);
  assert.equal(alerts0.length, 0, '1,000 unique numbers must not trigger alert');
  assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live').length, 0);

  // Add the 1,001st unique number on the same local day -> triggers alert once
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, created_at
     ) values ($1, 'outbound', $2, $3, $4, $5, 'invite_visit', '+919909999999', 'no_answer', $6)`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId, day1],
  );

  await checkQuality(db, day1, { deps });
  await checkQuality(db, new Date(day1.getTime() + 60_000), { deps }); // second check same day must dedupe

  const alerts1 = await db.query<{ detail: { unique_numbers: number; day: string } }>(
    `select detail from audit_log where tenant_id = $1 and action = 'number.daily_volume_alert'`,
    [s.tenantId],
  );
  assert.equal(alerts1.length, 1);
  assert.equal(alerts1[0]!.detail.unique_numbers, 1001);
  assert.equal(alerts1[0]!.detail.day, '2026-12-15');
  assert.equal(deps.fake.realtime.filter((e) => e.topic === 'platform:live' && e.event === 'alert').length, 1);

  // Next local day with 1,001 unique numbers triggers a fresh alert for the new day
  const day2 = new Date('2026-12-16T07:00:00Z');
  const phones1001 = Array.from({ length: 1001 }, (_, i) => `+919910${String(i).padStart(6, '0')}`);
  await db.query(
    `insert into calls (
       tenant_id, direction, agent_id, agent_version_id, phone_number_id, telephony_account_id,
       mission, customer_phone, status, created_at
     )
     select $1, 'outbound', $2, $3, $4, $5, 'invite_visit', p, 'no_answer', $6
     from unnest($7::text[]) as p`,
    [s.tenantId, s.agentId, s.agentVersionId, s.numberId, s.accountId, day2, phones1001],
  );
  await checkQuality(db, day2, { deps });
  const alerts2 = await db.query(`select detail from audit_log where tenant_id = $1 and action = 'number.daily_volume_alert'`, [s.tenantId]);
  assert.equal(alerts2.length, 2);
});
