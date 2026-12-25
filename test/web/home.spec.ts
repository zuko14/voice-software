import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  AgentList,
  Analytics,
  BatchPage,
  CampaignPage,
  LiveCalls,
  NumberHealth,
  ProposalPage,
  TaskPage,
} from '../../src/contracts/api.ts';
import type { CreditsSummary } from '../../src/contracts/billing.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world, type Membership } from './world.ts';

const AGENT_1 = randomUUID();
const CAMPAIGN_1 = randomUUID();
const CAMPAIGN_2 = randomUUID();
const BATCH_1 = randomUUID();
const NUMBER_1 = randomUUID();
const LEAD_1 = randomUUID();
const TASK_HOT = randomUUID();
const TASK_Q = randomUUID();
const PROPOSAL_1 = randomUUID();
const CALL_LIVE = randomUUID();

type AnalyticsData = z.infer<typeof Analytics>;
type Summary = z.infer<typeof CreditsSummary>;

const LOW_CREDITS: Summary = {
  ...ENOUGH,
  monthly_left: 182,
  extra_left: 0,
  available: 182,
  alert: 'low',
  days_left: 1,
};

function makeAnalytics(over: Partial<AnalyticsData> = {}): AnalyticsData {
  return {
    totals: {
      dials: 142,
      connected: 88,
      conversations: 61,
      wins: 14,
      minutes: 196,
      credits: 168,
      credits_per_win: 12,
    },
    funnel: [
      { step: 'dials', count: 142 },
      { step: 'reached', count: 88 },
      { step: 'talked', count: 61 },
      { step: 'interested', count: 29 },
      { step: 'won', count: 14 },
    ],
    by_day: [
      { day: '2026-12-13', dials: 60, connected: 38, wins: 6 },
      { day: '2026-12-14', dials: 82, connected: 50, wins: 8 },
    ],
    by_hour: [
      { hour: 10, dials: 40, connect_rate: 0.45 },
      { hour: 16, dials: 52, connect_rate: 0.65 },
    ],
    outcomes: [
      { key: 'booked_visit', count: 14 },
      { key: 'callback', count: 9 },
      { key: 'not_interested', count: 18 },
    ],
    by_mission: [
      {
        agent_id: AGENT_1,
        mission: 'invite_visit',
        label: 'Invite for a visit',
        conversations: 61,
        wins: 14,
        credits_per_win: 12,
      },
    ],
    intents: [
      { key: 'request_callback', count: 9 },
      { key: 'question', count: 24 },
      { key: 'objection', count: 12 },
    ],
    objections: [
      { id: 'too_expensive', count: 12, won_after: 4 },
      { id: 'too_far', count: 6, won_after: 1 },
    ],
    top_questions: [
      { topic: 'timings', count: 15, answered: true },
      { topic: 'parking', count: 7, answered: false },
    ],
    latency: {
      first_audio_p50: 410,
      first_audio_p95: 760,
      content_p50: 450,
      content_p95: 820,
    },
    quality_avg: 86,
    ...over,
  };
}

const ZERO_ANALYTICS = makeAnalytics({
  totals: { dials: 0, connected: 0, conversations: 0, wins: 0, minutes: 0, credits: 0, credits_per_win: null },
  funnel: [
    { step: 'dials', count: 0 },
    { step: 'reached', count: 0 },
    { step: 'talked', count: 0 },
    { step: 'interested', count: 0 },
    { step: 'won', count: 0 },
  ],
  by_day: [],
  by_hour: [],
  outcomes: [],
  by_mission: [],
  intents: [],
  objections: [],
  top_questions: [],
  latency: { first_audio_p50: null, first_audio_p95: null, content_p50: null, content_p95: null },
  quality_avg: null,
});

const ONE_ANALYTICS = makeAnalytics({
  totals: { dials: 1, connected: 1, conversations: 1, wins: 1, minutes: 2, credits: 4, credits_per_win: 4 },
  intents: [{ key: 'request_callback', count: 1 }],
});

type Fake = {
  credits: Summary;
  today: AnalyticsData;
  thisWeek: AnalyticsData;
  lastWeek: AnalyticsData;
  agents: z.infer<typeof AgentList>['items'];
  campaigns: z.infer<typeof CampaignPage>['items'];
  batches: z.infer<typeof BatchPage>['items'];
  tasks: z.infer<typeof TaskPage>['items'];
  numbersHealth: z.infer<typeof NumberHealth>['items'];
  proposals: z.infer<typeof ProposalPage>['items'];
  live: z.infer<typeof LiveCalls>;
  bad: string[];
};

function makeFake(over: Partial<Fake> = {}): Fake {
  return {
    credits: ENOUGH,
    today: makeAnalytics(),
    thisWeek: makeAnalytics({ totals: { dials: 280, connected: 170, conversations: 120, wins: 28, minutes: 340, credits: 336, credits_per_win: 12 } }),
    lastWeek: makeAnalytics({ totals: { dials: 250, connected: 140, conversations: 100, wins: 20, minutes: 300, credits: 300, credits_per_win: 15 } }),
    agents: [
      {
        id: AGENT_1,
        name: 'Ananya',
        direction: 'both',
        status: 'live',
        live_version: 2,
        languages: ['en-IN', 'te-IN'],
        missions: [{ id: 'invite_visit', label: 'Invite for a visit', direction: 'outbound', purpose: 'promotional' }],
        calls_7d: 280,
        win_rate_7d: null,
        quality_7d: null,
        updated_at: '2026-12-14T00:00:00.000Z',
      },
    ],
    campaigns: [
      {
        id: CAMPAIGN_1,
        name: 'December Admissions',
        kind: 'bulk',
        mission: 'invite_visit',
        purpose: 'promotional',
        status: 'running',
        pause_reason: null,
        agent_id: AGENT_1,
        total: 500,
        pending: 210,
        active: 4,
        done: 280,
        blocked: 10,
        wins: 28,
        connect_rate: 0.61,
        eta_at: '2026-12-15T12:30:00.000Z',
        created_at: '2026-12-10T08:00:00.000Z',
      },
      {
        id: CAMPAIGN_2,
        name: 'Parent Outreach',
        kind: 'bulk',
        mission: 'invite_visit',
        purpose: 'promotional',
        status: 'paused',
        pause_reason: 'quality',
        agent_id: AGENT_1,
        total: 200,
        pending: 150,
        active: 0,
        done: 45,
        blocked: 5,
        wins: 2,
        connect_rate: 0.4,
        eta_at: null,
        created_at: '2026-12-11T08:00:00.000Z',
      },
    ],
    batches: [
      {
        id: BATCH_1,
        source: 'photo',
        label: 'Walk-in register',
        status: 'needs_review',
        counts: { found: 96, accepted: 87, review: 9 },
        error: null,
        created_at: '2026-12-14T08:00:00.000Z',
      },
    ],
    tasks: [
      {
        id: TASK_HOT,
        kind: 'hot_lead',
        title: 'Hot lead wants Saturday visit',
        detail: 'Asked to speak with admissions team',
        urgent: true,
        status: 'open',
        lead: { id: LEAD_1, name: 'Meera Nair', phone_e164: '+919876543211' },
        call_id: null,
        assigned_to: null,
        due_at: '2026-12-15T06:00:00.000Z',
        created_at: '2026-12-15T05:00:00.000Z',
      },
      {
        id: TASK_Q,
        kind: 'question',
        title: 'Question about school bus route',
        detail: 'Does the bus cover Miyapur?',
        urgent: false,
        status: 'open',
        lead: { id: LEAD_1, name: 'Meera Nair', phone_e164: '+919876543211' },
        call_id: null,
        assigned_to: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        due_at: '2026-12-15T07:00:00.000Z',
        created_at: '2026-12-15T05:05:00.000Z',
      },
    ],
    numbersHealth: [
      {
        number_id: NUMBER_1,
        e164: '+918040001122',
        dials_7d: 240,
        answer_rate_7d: 0.18,
        answer_rate_prev_7d: 0.48,
        dnc_rate_7d: 0.02,
        short_call_rate_7d: 0.25,
        state: 'tired',
        advice: 'Stop promotional calls from this number for 7 days; check whether phones show it as spam',
      },
    ],
    proposals: [
      {
        id: PROPOSAL_1,
        agent_id: AGENT_1,
        kind: 'fact_missing',
        title: '7 people asked about parking',
        rationale: 'Add a verified answer for parking.',
        patch: { kind: 'ask_admin_fact', question: 'Do you have parking?', topic: 'parking', asked_count: 7 },
        status: 'awaiting_approval',
        needs_fact: true,
        evidence: [],
        regression: null,
        experiment: null,
        created_at: '2026-12-14T18:00:00.000Z',
      },
    ],
    live: {
      items: [
        {
          id: CALL_LIVE,
          direction: 'outbound',
          customer_phone: '+919876543210',
          lead_name: 'Kavya Reddy',
          status: 'in_progress',
          outcome: null,
          language: 'en-IN',
          intent: null,
          interest_score: null,
          summary: null,
          duration_sec: null,
          quality: null,
          agent_name: 'Ananya',
          mission: 'invite_visit',
          campaign_name: 'December Admissions',
          created_at: '2026-12-15T05:10:00.000Z',
          answered_at: '2026-12-15T05:10:05.000Z',
          node_id: 'greet',
          last_text: 'Hello Kavya',
        },
      ],
      capacity: 10,
      active: 2,
    },
    bad: [],
  };
  return { ...over } as Fake; // spread carefully below
}

function createFake(over: Partial<Fake> = {}): Fake {
  return { ...makeFake(), ...over };
}

async function openAs(
  page: Page,
  f: Fake,
  role: Membership['role'] = 'admin',
  features: Membership['features'] = ['campaigns', 'inbound', 'ocr', 'self_improvement'],
) {
  const mem: Membership = { ...club(T1, 'Sea View Clinic', role), features };
  const w = world({ memberships: [mem] });
  await boot(page, w);
  const rt = await realtime(page);

  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    const p = u.pathname.replace('/api/v1', '');
    const m = r.request().method();

    if (p === '/me' && m === 'GET') {
      return json(r, {
        user_id: w.userId,
        email: w.email,
        full_name: w.full_name,
        must_change_password: false,
        platform_role: null,
        memberships: w.memberships,
      });
    }
    if (p === '/credits' && m === 'GET') {
      return json(r, { ...f.credits, limits: { ...f.credits.limits, features } });
    }
    if (p === '/agents' && m === 'GET') return json(r, AgentList.parse({ items: f.agents }));
    if (p === '/campaigns' && m === 'GET') return json(r, CampaignPage.parse({ items: f.campaigns, next_cursor: null }));
    if (p === '/lead-batches' && m === 'GET') return json(r, BatchPage.parse({ items: f.batches, next_cursor: null }));
    if (p === '/tasks' && m === 'GET') {
      if (role === 'viewer') return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 't1' } }, 403);
      const list = role === 'telecaller' ? f.tasks.filter((t) => t.assigned_to === w.userId) : f.tasks;
      return json(r, TaskPage.parse({ items: list, next_cursor: null }));
    }
    if (p === '/numbers/health' && m === 'GET') {
      if (role === 'viewer' || role === 'telecaller') return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 'n1' } }, 403);
      return json(r, NumberHealth.parse({ items: f.numbersHealth }));
    }
    if (p === '/proposals' && m === 'GET') {
      if (role !== 'admin') return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 'p1' } }, 403);
      return json(r, ProposalPage.parse({ items: f.proposals, next_cursor: null }));
    }
    if (p === '/live' && m === 'GET') return json(r, LiveCalls.parse(f.live));
    if (p === '/analytics' && m === 'GET') {
      const from = u.searchParams.get('from') ?? '';
      const to = u.searchParams.get('to') ?? '';
      if (from && to && from === to) return json(r, Analytics.parse(f.today));
      // Distinguish this week vs last week by date range
      if (to && from) {
        const daysSpan = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86_400_000);
        const daysAgoEnd = Math.round((Date.now() - new Date(to).getTime()) / 86_400_000);
        if (daysSpan <= 7 && daysAgoEnd >= 6) return json(r, Analytics.parse(f.lastWeek));
      }
      return json(r, Analytics.parse(f.thisWeek));
    }

    f.bad.push(`${m} ${p}`);
    return json(r, { error: { code: 'not_found', message: `unfaked ${m} ${p}`, request_id: 'x' } }, 404);
  });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  return rt;
}

test('Home opens with one sentence correct for 0, 1, and many, and updates live via Realtime', async ({ page }) => {
  // 0 calls
  const fZero = createFake({ today: ZERO_ANALYTICS, live: { items: [], capacity: 10, active: 0 } });
  await openAs(page, fZero, 'admin');
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(page.getByText('No calls today yet.')).toBeVisible();

  // 1 call (singular grammar)
  const p1 = await page.context().newPage();
  const fOne = createFake({ today: ONE_ANALYTICS });
  const rt1 = await openAs(p1, fOne, 'admin');
  await expect(p1.getByText('1 call today. 1 person talked. 1 booked. 1 wants a callback.')).toBeVisible();

  // Realtime call.state updates sentence without reload
  await expect.poll(() => rt1.connected()).toBe(true);
  fOne.today = makeAnalytics();
  rt1.push(`tenant:${T1}:live`, 'call.state', { type: 'call.state', call_id: CALL_LIVE, status: 'completed', outcome: 'booked_visit' });
  await expect(p1.getByText('142 calls today. 61 people talked. 14 booked. 9 want a callback.')).toBeVisible();
  expect(fZero.bad).toEqual([]);
  expect(fOne.bad).toEqual([]);
});

test('What needs you shows all 7 kinds most urgent first with buttons, and filters strictly by role', async ({ page }) => {
  const f = createFake({ credits: LOW_CREDITS });
  await openAs(page, f, 'admin');

  const needs = page.getByRole('region', { name: 'What needs you' });
  await expect(needs).toBeVisible();

  // All 7 kinds present with actionable buttons/links
  await expect(needs.getByText(/182 credits left/i)).toBeVisible();
  await expect(needs.getByRole('button', { name: /Request extra credits/i })).toBeVisible();

  await expect(needs.getByText(/Parent Outreach.*paused/i)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Review campaign/i })).toBeVisible();

  await expect(needs.getByText(/\+91 80400 01122/)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Check numbers/i })).toBeVisible();

  await expect(needs.getByText(/Hot lead/i)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Assign owner/i })).toBeVisible();

  await expect(needs.getByText(/9 photo rows to check/i)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Check rows/i })).toBeVisible();

  await expect(needs.getByText(/could not answer/i)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Teach the agent/i })).toBeVisible();

  await expect(needs.getByText(/1 improvement to approve/i)).toBeVisible();
  await expect(needs.getByRole('link', { name: /Review improvements/i })).toBeVisible();

  // Most urgent first: low/paused/tired come before improvements
  const itemsText = await needs.locator('li').allInnerTexts();
  expect(itemsText.length).toBe(7);
  expect(itemsText[0]).toMatch(/Parent Outreach|182 credits/);
  expect(itemsText[itemsText.length - 1]).toMatch(/improvement to approve/i);

  // Supervisor does NOT see admin-only improvements or Teach the agent
  const supPage = await page.context().newPage();
  await openAs(supPage, f, 'supervisor');
  const supNeeds = supPage.getByRole('region', { name: 'What needs you' });
  await expect(supNeeds.getByText(/9 photo rows to check/i)).toBeVisible();
  await expect(supNeeds.getByText(/improvement to approve/i)).toHaveCount(0);
  await expect(supNeeds.getByRole('link', { name: /Teach the agent/i })).toHaveCount(0);

  // Viewer sees NO actionable items in What needs you
  const viewerPage = await page.context().newPage();
  await openAs(viewerPage, f, 'viewer');
  await expect(viewerPage.getByRole('region', { name: 'What needs you' })).toHaveCount(0);
  expect(f.bad).toEqual([]);
});

test('Home shows full-size credits bar, running campaigns & live calls, 3 week-over-week sentences, and checklist for new clients without charts; the only drawing is the day line, which is also said in words', async ({ page }) => {
  const f = createFake();
  await openAs(page, f, 'admin');

  // Full-size credits bar from P0-19
  await expect(page.getByRole('region', { name: 'Credits and renewal' })).toBeVisible();

  // Running now section
  const running = page.getByRole('region', { name: 'Running now' });
  await expect(running.getByText('December Admissions')).toBeVisible();
  await expect(running.getByText(/280 of 500/)).toBeVisible();
  await expect(running.getByText(/4 lines/i)).toBeVisible();
  await expect(running.getByRole('link', { name: /Open live monitor/i })).toBeVisible();

  // This week against last week: 3 sentences, not charts
  const compare = page.getByRole('region', { name: 'This week against last week' });
  await expect(compare.getByText(/170 people were reached and 120 talked/i)).toBeVisible();
  await expect(compare.getByText(/28 booked/i)).toBeVisible();
  await expect(compare.getByText(/12 credits per booking/i)).toBeVisible();
  await expect(page.locator('#content svg')).toHaveCount(1);
  await expect(page.locator('.dayline-plot svg')).toHaveCount(1);
  await expect(page.getByText(/Calls today by hour\..*10 am: 40 called/)).toHaveCount(1);

  // New client sees the first-run checklist instead of empty week-over-week or charts
  const newPage = await page.context().newPage();
  const fNew = createFake({
    credits: { ...ENOUGH, status: 'not_started', calls_today: 0 },
    today: ZERO_ANALYTICS,
    thisWeek: ZERO_ANALYTICS,
    lastWeek: ZERO_ANALYTICS,
    agents: [],
    campaigns: [],
    batches: [],
    tasks: [],
    numbersHealth: [],
    proposals: [],
    live: { items: [], capacity: 10, active: 0 },
  });
  await openAs(newPage, fNew, 'admin');
  await expect(newPage.getByRole('region', { name: 'Get started' })).toBeVisible();
  await expect(newPage.getByRole('link', { name: /Create your agent/i })).toBeVisible();
  await expect(newPage.getByRole('region', { name: 'This week against last week' })).toHaveCount(0);
  await expect(newPage.locator('#content svg')).toHaveCount(0);
});

test('charts load only on Reports, every chart has a screen-reader table behind it, and CSV exports', async ({ page }) => {
  const f = createFake();
  const loadedScripts: string[] = [];
  page.on('request', (req) => {
    if (req.resourceType() === 'script' || req.url().endsWith('.js')) {
      loadedScripts.push(req.url());
    }
  });

  await openAs(page, f, 'admin');
  // Charts / Reports chunk must NOT be loaded on Home
  expect(loadedScripts.some((u) => /Reports|charts/i.test(u))).toBe(false);

  // Navigate to Reports
  await page.getByRole('link', { name: 'Reports', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/reports/);
  await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
  expect(loadedScripts.some((u) => /Reports|charts/i.test(u))).toBe(true);

  // Every chart figure has an accessible table behind it
  const figures = page.locator('figure');
  await expect.poll(() => figures.count()).toBeGreaterThanOrEqual(4); // the charts render once the analytics reply is in
  const count = await figures.count();
  for (let i = 0; i < count; i++) {
    await expect(figures.nth(i).locator('table')).toHaveCount(1);
  }

  // Key sections from 02 §5.9
  await expect(page.getByText(/Best time to call.*4(?::00)? pm/i)).toBeVisible();
  await expect(page.getByText(/Too expensive/i).first()).toBeVisible();
  await expect(page.getByText(/4 won anyway/i).first()).toBeVisible();
  await expect(page.getByText('parking')).toBeVisible();
  await expect(page.getByText('No answer')).toBeVisible();
  await expect(page.getByText(/12 credits per booking/i).first()).toBeVisible();

  // Export to CSV
  const dlP = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export to CSV' }).click();
  const dl = await dlP;
  expect(dl.suggestedFilename()).toContain('.csv');
  expect(f.bad).toEqual([]);
});
