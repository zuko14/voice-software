import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  AgentList,
  BatchPage,
  Business,
  CampaignAction,
  CampaignCreated,
  CampaignDetail,
  CampaignPage,
  CampaignPreview,
  CampaignRow,
  CampaignSave,
  CampaignUpdated,
  ItemList,
  NumberRow,
} from '../../src/contracts/api.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, json, signIn, T1, world } from './world.ts';

type Campaign = z.infer<typeof CampaignRow>;
type Detail = z.infer<typeof CampaignDetail>;

const NOW = '2026-12-15T10:00:00.000Z';
const AGENT_ID = randomUUID();
const NUM_140_ID = randomUUID();
const NUM_PAUSED_ID = randomUUID();
const BATCH_1_ID = randomUUID();
const BATCH_2_ID = randomUUID();
const TPL_ID = randomUUID();
const CAMP_1_ID = randomUUID();

type Fake = {
  campaigns: Detail[];
  availableCredits: number;
  analyticsOk: boolean;
  previewDelayFirstMs: number;
  failNextLaunch?: boolean;
  previewCalls: Array<z.infer<typeof CampaignSave>>;
  createCalls: number;
  actions: Array<{ id: string; action: string }>;
  updates: Array<{ id: string; body: z.infer<typeof CampaignSave> }>;
  bad: string[];
};

function makeDetail(over: Partial<Campaign> = {}, extra: Partial<Omit<Detail, 'campaign'>> = {}): Detail {
  const id = over.id ?? CAMP_1_ID;
  const campaign: Campaign = {
    id,
    name: 'January Admissions',
    kind: 'bulk',
    mission: 'invite_trial',
    purpose: 'promotional',
    status: 'running',
    pause_reason: null,
    agent_id: AGENT_ID,
    total: 1000,
    pending: 400,
    active: 6,
    done: 512,
    blocked: 88,
    wins: 64,
    connect_rate: 0.48,
    eta_at: '2026-12-15T10:50:00.000Z',
    created_at: NOW,
    ...over,
  };
  return {
    campaign,
    settings: {
      name: campaign.name,
      kind: 'bulk',
      mission: campaign.mission,
      brief: 'Mention Saturday trial class at Kukatpally',
      agent_id: AGENT_ID,
      phone_number_id: NUM_140_ID,
      priority: 5,
      max_concurrent: 10,
      timezone: 'Asia/Kolkata',
      window_start: '10:00',
      window_end: '19:00',
      days_of_week: [1, 2, 3, 4, 5, 6],
      blackout_dates: [],
      retry_policy: { max_attempts: 4, no_answer_min: [60, 240, 1440], busy_min: [15, 60, 240], failed_min: [10, 60] },
      starts_at: null,
      ends_at: null,
      pilot_size: 20,
      max_new_per_day: 50,
      missed_call_template_id: TPL_ID,
      audience: { batch_ids: [BATCH_1_ID] },
    },
    outcomes: [
      { key: 'booked_trial', label: 'Booked trial', count: 64 },
      { key: 'not_interested', label: 'Not interested', count: 140 },
    ],
    credits_used: 820,
    waiting: [
      { reason: 'no_answer', count: 180, next_at: '2026-12-15T11:30:00.000Z' },
      { reason: 'busy', count: 42, next_at: '2026-12-15T10:45:00.000Z' },
      { reason: 'callback', count: 12, next_at: '2026-12-15T12:00:00.000Z' },
      { reason: 'line_dropped', count: 5, next_at: '2026-12-15T10:15:00.000Z' },
    ],
    batches: [{ wave: 1, label: 'Register photo batch', total: 1000, done: 600 }],
    blocked: [
      { reason: 'dnd_registered', count: 61 },
      { reason: 'inquiry_expired', count: 27 },
    ],
    pilot: null,
    ...extra,
  };
}

async function install(page: Page, f: Fake, o: { role?: 'admin' | 'supervisor' | 'viewer'; features?: string[] } = {}) {
  const role = o.role ?? 'supervisor';
  const features = o.features ?? ['campaigns', 'inbound', 'ocr'];
  await boot(page, world({ memberships: [{ tenant_id: T1, tenant_name: 'Pace Creators', role, status: 'active', features }] }));
  const rt = await realtime(page);

  await page.route('**/api/v1/credits', (r) =>
    json(r, { ...ENOUGH, available: f.availableCredits, monthly_left: f.availableCredits, extra_left: 0 }),
  );
  await page.route('**/api/v1/agents', (r) =>
    json(
      r,
      AgentList.parse({
        items: [
          {
            id: AGENT_ID,
            name: 'Ananya',
            direction: 'both',
            status: 'active',
            live_version: 2,
            languages: ['en-IN', 'te-IN'],
            missions: [
              { id: 'invite_trial', label: 'Invite to a trial class', direction: 'outbound', purpose: 'promotional' },
              { id: 'answer_inbound', label: 'Answer inquiries', direction: 'inbound', purpose: 'service' },
            ],
            calls_7d: 45,
            win_rate_7d: null,
            quality_7d: null,
            updated_at: NOW,
          },
        ],
      }),
    ),
  );
  await page.route('**/api/v1/numbers', (r) =>
    json(
      r,
      [
        NumberRow.parse({
          id: NUM_140_ID,
          telephony_account_id: randomUUID(),
          tenant_id: T1,
          e164: '+911408001234',
          series: '140',
          purpose: 'promotional',
          a2p_declared_at: '2026-12-01',
          carrier_dnd_scrub: true,
          status: 'active',
          inbound_agent_id: null,
          transfer_to_e164: null,
        }),
        NumberRow.parse({
          id: NUM_PAUSED_ID,
          telephony_account_id: randomUUID(),
          tenant_id: T1,
          e164: '+911408009999',
          series: '140',
          purpose: 'promotional',
          a2p_declared_at: '2026-12-01',
          carrier_dnd_scrub: true,
          status: 'paused',
          inbound_agent_id: null,
          transfer_to_e164: null,
        }),
      ],
    ),
  );
  await page.route('**/api/v1/lead-batches*', (r) =>
    json(
      r,
      BatchPage.parse({
        items: [
          { id: BATCH_1_ID, source: 'photo', label: 'Register photo batch', status: 'ready', counts: { found: 600, accepted: 560 }, error: null, created_at: NOW },
          { id: BATCH_2_ID, source: 'csv', label: 'December web enquiries', status: 'ready', counts: { found: 400, accepted: 352 }, error: null, created_at: NOW },
        ],
        next_cursor: null,
      }),
    ),
  );
  await page.route('**/api/v1/message-templates', (r) =>
    json(
      r,
      ItemList.parse({
        items: [{ id: TPL_ID, channel: 'whatsapp', name: 'missed_call_info', language: 'en', body: 'Sorry we missed you', variables: [], dlt_template_id: null, enabled: true, created_at: NOW }],
      }),
    ),
  );
  await page.route('**/api/v1/business', (r) =>
    json(
      r,
      Business.parse({
        name: 'Pace Creators',
        timezone: 'Asia/Kolkata',
        work_start: '10:00',
        work_end: '19:00',
        work_days: [1, 2, 3, 4, 5, 6],
        closed_dates: ['2026-12-25'],
      }),
    ),
  );
  await page.route('**/api/v1/analytics*', (r) => {
    if (!f.analyticsOk) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
    return json(r, {
      totals: { dials: 600, connected: 290, conversations: 260, wins: 64, minutes: 340, credits: 820, credits_per_win: 12.8 },
      funnel: [],
      by_day: [],
      by_hour: [],
      outcomes: [
        { key: 'booked_trial', count: 64 },
        { key: 'not_interested', count: 140 },
      ],
      by_mission: [],
      intents: [],
      objections: [
        { id: 'too_far', count: 48, won_after: 9 },
        { id: 'fees_high', count: 31, won_after: 5 },
      ],
      top_questions: [],
      latency: { first_audio_p50: 420, first_audio_p95: 710, content_p50: 610, content_p95: 940 },
      quality_avg: 86,
    });
  });

  await page.route(/\/api\/v1\/campaigns(\/|$|\?)/, async (r) => {
    const req = r.request();
    const method = req.method();
    const u = new URL(req.url());
    const path = u.pathname.replace('/api/v1/campaigns', '');
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;

    if (method === 'GET' && path === '') {
      return json(r, CampaignPage.parse({ items: f.campaigns.map((d) => d.campaign), next_cursor: null }));
    }

    if (method === 'POST' && path === '/preview') {
      const parsed = CampaignSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`preview: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      f.previewCalls.push(parsed.data);
      const callIdx = f.previewCalls.length;
      if (callIdx === 1 && f.previewDelayFirstMs > 0) {
        await new Promise((res) => setTimeout(res, f.previewDelayFirstMs));
        return json(
          r,
          CampaignPreview.parse({
            total: 500,
            callable_now: 111,
            blocked: [{ reason: 'dnc', count: 5 }],
            window: { start: parsed.data.window_start, end: parsed.data.window_end, clamped: false },
            eta: { throughput_per_min: 5.5, first_pass_minutes: 30, finishes_at: '2026-12-15T10:50:00.000Z', limited_by: 'concurrency' },
            credits: { low: 300, high: 400, available: f.availableCredits, enough: f.availableCredits >= 400 },
          }),
        );
      }
      const hasBatches = (parsed.data.audience.batch_ids?.length ?? 0) > 0;
      const total = hasBatches ? 1000 : 0;
      const callable_now = hasBatches ? 912 : 0;
      const low = hasBatches ? 1300 : 0;
      const high = hasBatches ? 1800 : 0;
      return json(
        r,
        CampaignPreview.parse({
          total,
          callable_now,
          blocked: hasBatches
            ? [
                { reason: 'dnd_registered', count: 61 },
                { reason: 'inquiry_expired', count: 27 },
              ]
            : [],
          window: { start: parsed.data.window_start, end: parsed.data.window_end, clamped: parsed.data.window_end > '21:00' },
          eta: {
            throughput_per_min: parsed.data.max_concurrent * 0.96,
            first_pass_minutes: 95,
            finishes_at: hasBatches ? '2026-12-15T10:50:00.000Z' : null,
            limited_by: f.availableCredits < high && hasBatches ? 'credits' : 'concurrency',
          },
          credits: { low, high, available: f.availableCredits, enough: f.availableCredits >= high },
        }),
      );
    }

    if (method === 'POST' && path === '') {
      const parsed = CampaignSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`create: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      f.createCalls++;
      const id = randomUUID();
      f.campaigns.unshift(
        makeDetail(
          { id, name: parsed.data.name, mission: parsed.data.mission, status: 'draft', total: 1000, pending: 912, done: 0, active: 0, blocked: 88, wins: 0 },
          { settings: parsed.data },
        ),
      );
      return json(r, CampaignCreated.parse({ id, window: { start: parsed.data.window_start, end: parsed.data.window_end, clamped: false } }));
    }

    const actionMatch = path.match(/^\/([^/]+)\/action$/);
    if (method === 'POST' && actionMatch) {
      const id = actionMatch[1]!;
      const b = CampaignAction.parse(body);
      f.actions.push({ id, action: b.action });
      if (b.action === 'launch' && f.failNextLaunch) {
        f.failNextLaunch = false;
        return json(r, { error: { code: 'no_credits', message: 'Your credits are used up.', request_id: 'r1' } }, 402);
      }
      const d = f.campaigns.find((x) => x.campaign.id === id);
      if (!d) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      if (b.action === 'launch' || b.action === 'resume') {
        d.campaign.status = 'running';
        d.campaign.pause_reason = null;
      } else if (b.action === 'pause') {
        d.campaign.status = 'paused';
        d.campaign.pause_reason = 'user';
      } else if (b.action === 'cancel') {
        d.campaign.status = 'canceled';
        d.campaign.pause_reason = null;
      }
      return json(r, CampaignRow.parse(d.campaign));
    }

    const idMatch = path.match(/^\/([^/]+)$/);
    if (method === 'GET' && idMatch) {
      const d = f.campaigns.find((x) => x.campaign.id === idMatch[1]);
      if (!d) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      return json(r, CampaignDetail.parse(d));
    }

    if (method === 'PATCH' && idMatch) {
      const parsed = CampaignSave.safeParse(body);
      if (!parsed.success) return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      const d = f.campaigns.find((x) => x.campaign.id === idMatch[1]);
      if (!d) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.updates.push({ id: idMatch[1]!, body: parsed.data });
      d.settings = parsed.data;
      return json(r, CampaignUpdated.parse({ ok: true, window: { start: parsed.data.window_start, end: parsed.data.window_end, clamped: false } }));
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
  });

  return rt;
}

test('new campaign page keeps everything on one page, guards against stale preview replies, orders lists, and shows credit warning', async ({ page }) => {
  const f: Fake = {
    campaigns: [],
    availableCredits: 640,
    analyticsOk: true,
    previewDelayFirstMs: 350,
    failNextLaunch: true,
    previewCalls: [],
    createCalls: 0,
    actions: [],
    updates: [],
    bad: [],
  };
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Campaigns' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns$/);
  await page.getByRole('link', { name: 'New campaign' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns\/new$/);

  // "Try with 20 people first" is on by default
  const pilotBox = page.getByLabel('Try with 20 people first');
  await expect(pilotBox).toBeChecked();

  // Only active caller IDs appear (paused number is excluded); "Why we call" is shown, not an editable select
  const callerSelect = page.getByLabel('Caller ID');
  await expect(callerSelect.locator('option')).toHaveCount(1);
  await expect(page.getByText('Why we call: Promotional')).toBeVisible();

  // Trigger two overlapping preview requests: 1st is delayed 350ms returning 111, 2nd returns 912 immediately
  await page.getByLabel('Register photo batch').check();
  await expect.poll(() => f.previewCalls.length).toBe(1);
  await page.getByLabel('December web enquiries').check();

  // Older slow reply (111) must never overwrite newer reply (912)
  await expect(page.getByRole('button', { name: 'Call 912 people' })).toBeVisible({ timeout: 2000 });
  await page.waitForTimeout(450);
  await expect(page.getByRole('button', { name: 'Call 912 people' })).toBeVisible();
  await expect(page.getByText('111 of 500')).toHaveCount(0);

  // Unchecking all batches while keeping state clean leaves preview cleared
  await page.getByRole('checkbox', { name: /Register photo batch/ }).uncheck();
  await page.getByRole('checkbox', { name: /December web enquiries/ }).uncheck();
  await expect(page.getByText('Pick a list or stage to see who can be called.')).toBeVisible();
  await page.getByRole('checkbox', { name: /Register photo batch/ }).check();
  await page.getByRole('checkbox', { name: /December web enquiries/ }).check();
  await expect(page.getByRole('button', { name: 'Call 912 people' })).toBeVisible();

  // Reorder batch 2 ahead of batch 1
  await page.getByRole('button', { name: 'Move December web enquiries up' }).click();
  await expect.poll(() => f.previewCalls.at(-1)?.audience.batch_ids).toEqual([BATCH_2_ID, BATCH_1_ID]);

  // Blocked people can be opened by reason
  await page.getByRole('button', { name: /61 on do-not-disturb/i }).click();
  await expect(page.getByText('This number is on the TRAI do-not-disturb register.')).toBeVisible();

  // Too few credits (640 < 1800): shows warning and Request extra credits button
  await expect(page.getByText(/You have 640\. Calls will stop after about/i)).toBeVisible();
  await page.getByRole('button', { name: 'Request extra credits' }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  // Fill brief, max new per day, lines, then launch (1st launch fails -> retry updates draft instead of duplicating)
  await page.getByLabel('Campaign name').fill('Weekend Trial Drive');
  await page.getByLabel('Anything special for this campaign?').fill('Mention free trial');
  await page.getByLabel('New people per day').fill('50');
  await page.getByLabel('Lines (calls at the same time)').fill('8');

  await page.getByRole('button', { name: 'Call 912 people' }).click();
  await expect(page.getByRole('alert')).toContainText('Your credits are used up');
  await page.getByRole('button', { name: 'Call 912 people' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+$/);
  expect(f.createCalls).toBe(1);
  expect(f.updates.length).toBe(1);
  expect(f.actions.some((a) => a.action === 'launch')).toBe(true);
  expect(f.bad).toEqual([]);
});

test('pilot pause shows 5 calls to listen and Continue/Change agent/Stop; credit pause shows pending and Request extra credits', async ({ page }) => {
  const pilotCalls = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const f: Fake = {
    campaigns: [
      makeDetail(
        { id: CAMP_1_ID, name: 'Pilot Run', status: 'paused', pause_reason: 'pilot', total: 912, pending: 892, active: 0, done: 20, wins: 3 },
        { pilot: { size: 20, called: 20, answered: 11, wins: 3, to_listen: pilotCalls } },
      ),
    ],
    availableCredits: 3410,
    analyticsOk: true,
    previewDelayFirstMs: 0,
    previewCalls: [],
    createCalls: 0,
    actions: [],
    updates: [],
    bad: [],
  };
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.getByRole('link', { name: 'Campaigns' }).click();
  await page.getByRole('link', { name: 'Pilot Run' }).click();
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${CAMP_1_ID}$`));

  await expect(page.getByText(/20 people called.*11 answered.*3/)).toBeVisible();
  for (let i = 1; i <= 5; i++) {
    await expect(page.getByRole('link', { name: `Call ${i}` })).toBeVisible();
  }
  await expect(page.getByRole('link', { name: 'Change the agent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();

  // Confirm cancel rejection leaves campaign untouched
  page.once('dialog', (d) => d.dismiss());
  await page.getByRole('button', { name: 'Stop' }).click();
  expect(f.actions.some((a) => a.action === 'cancel')).toBe(false);

  await page.getByRole('button', { name: /Call the other 892|Continue/i }).click();
  await expect.poll(() => f.actions.some((a) => a.action === 'resume')).toBe(true);

  // Switch campaign to credit-paused and check pending count, single primary button, single Resume button
  f.campaigns[0]!.campaign.status = 'paused';
  f.campaigns[0]!.campaign.pause_reason = 'credits';
  f.campaigns[0]!.campaign.pending = 350;
  f.campaigns[0]!.pilot = null;
  await page.reload();
  await expect(page.getByText(/credits ran out/i)).toBeVisible();
  await expect(page.getByText(/350 people are still to call/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(1);
  expect(await page.locator('.btn-primary').count()).toBe(1);
  await expect(page.getByRole('button', { name: 'Request extra credits' }).first()).toBeVisible();
});

test('campaigns list and running detail update via Realtime, show credits used, retries, reasons for no (analytics & fallback), and fit 360 px', async ({ page }) => {
  const f: Fake = {
    campaigns: [makeDetail({ status: 'running', active: 6, done: 512, pending: 400, wins: 64 })],
    availableCredits: 3410,
    analyticsOk: true,
    previewDelayFirstMs: 0,
    previewCalls: [],
    createCalls: 0,
    actions: [],
    updates: [],
    bad: [],
  };
  const rt = await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.getByRole('link', { name: 'Campaigns' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns$/);

  await expect(page.getByText('6 lines now')).toBeVisible();
  await expect.poll(() => rt.connected()).toBe(true);

  // Push Realtime campaign.progress -> list updates without reload
  f.campaigns[0]!.campaign.done = 600;
  f.campaigns[0]!.campaign.pending = 312;
  f.campaigns[0]!.campaign.active = 8;
  rt.push(`tenant:${T1}:live`, 'campaign.progress', {
    type: 'campaign.progress',
    campaign_id: CAMP_1_ID,
    pending: 312,
    active: 8,
    done: 600,
    wins: 72,
  });
  await expect(page.getByText('8 lines now')).toBeVisible();

  await page.getByRole('link', { name: 'January Admissions' }).click();
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${CAMP_1_ID}$`));

  // Shows credits used, retries by reason with next time, and analytics objections
  await expect(page.getByText('820')).toBeVisible();
  await expect(page.getByText('No answer')).toBeVisible();
  await expect(page.getByText('180')).toBeVisible();
  await expect(page.getByText('Too far', { exact: true })).toBeVisible(); // words, not the raw key too_far

  // Editing live lines is NOT clobbered by Realtime campaign.progress updates
  const linesInput = page.getByLabel('Lines (calls at the same time)');
  await linesInput.fill('7');
  f.campaigns[0]!.campaign.done = 610;
  rt.push(`tenant:${T1}:live`, 'campaign.progress', {
    type: 'campaign.progress',
    campaign_id: CAMP_1_ID,
    pending: 302,
    active: 8,
    done: 610,
    wins: 73,
  });
  await expect(page.getByText('610 / 1,000')).toBeVisible();
  await expect(linesInput).toHaveValue('7');

  // Analytics 404 fallback -> shows outcomes instead
  f.analyticsOk = false;
  await page.reload();
  await expect(page.getByText('Booked trial')).toBeVisible();
  await expect(page.getByText('Not interested')).toBeVisible();

  // 360 px mobile viewport has no horizontal overflow
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('viewer role sees campaign progress without edit/launch controls, and provider pause explains why', async ({ page }) => {
  const f: Fake = {
    campaigns: [
      makeDetail({ id: CAMP_1_ID, name: 'Provider Paused', status: 'paused', pause_reason: 'provider', pending: 120 }),
    ],
    availableCredits: 3410,
    analyticsOk: true,
    previewDelayFirstMs: 0,
    previewCalls: [],
    createCalls: 0,
    actions: [],
    updates: [],
    bad: [],
  };
  await install(page, f, { role: 'viewer' });
  await page.goto('/login?next=%2Fapp%2Fcampaigns');
  await signIn(page);
  await expect(page).toHaveURL(/\/app\/campaigns$/);
  await expect(page.getByRole('link', { name: 'New campaign' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Provider Paused' }).click();
  await expect(page.getByText('Paused because the phone network had trouble connecting')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);

  // Direct navigation to /app/campaigns/new as viewer shows no-permission state
  await page.goto('/login?next=%2Fapp%2Fcampaigns%2Fnew');
  await signIn(page);
  await expect(page.getByText('You do not have access to this page.')).toBeVisible();
  expect(f.previewCalls.length).toBe(0);
});
