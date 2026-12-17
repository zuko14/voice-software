import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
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
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

/** Budgets from docs/08-DESIGN-SYSTEM.md §10 (P7-06). */
export const BUDGETS = {
  lcpMs: 1800,
  firstScreenJsGzipBytes: 180 * 1024,
  inpMs: 200,
  cls: 0.05,
  englishFontsBytes: 60 * 1024,
  liveMonitorMinFps: 50,
} as const;

const NOW = '2026-12-17T10:00:00.000Z';
const AGENT_ID = randomUUID();
const CAMPAIGN_ID = randomUUID();
const NUMBER_ID = randomUUID();

const ANALYTICS: z.infer<typeof Analytics> = {
  totals: {
    dials: 140,
    connected: 90,
    conversations: 60,
    wins: 14,
    minutes: 180,
    credits: 168,
    credits_per_win: 12,
  },
  funnel: [
    { step: 'dials', count: 140 },
    { step: 'reached', count: 90 },
    { step: 'talked', count: 60 },
    { step: 'interested', count: 28 },
    { step: 'won', count: 14 },
  ],
  by_day: [
    { day: '2026-12-16', dials: 60, connected: 38, wins: 6 },
    { day: '2026-12-17', dials: 80, connected: 52, wins: 8 },
  ],
  by_hour: [{ hour: 10, dials: 45, connect_rate: 0.55 }],
  outcomes: [{ key: 'booked_visit', count: 14 }],
  by_mission: [
    {
      agent_id: AGENT_ID,
      mission: 'invite_visit',
      label: 'Invite for a visit',
      conversations: 60,
      wins: 14,
      credits_per_win: 12,
    },
  ],
  intents: [{ key: 'question', count: 20 }],
  objections: [{ id: 'too_expensive', count: 10, won_after: 4 }],
  top_questions: [{ topic: 'timings', count: 12, answered: true }],
  latency: { first_audio_p50: 410, first_audio_p95: 760, content_p50: 450, content_p95: 820 },
  quality_avg: 86,
};

async function throttle4xCpuAnd4G(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 20,
    downloadThroughput: (4 * 1024 * 1024) / 8,
    uploadThroughput: (1.5 * 1024 * 1024) / 8,
    connectionType: 'cellular4g',
  });
  return cdp;
}

async function installHomeRoutes(page: Page, liveItems: z.infer<typeof LiveCalls>['items'] = []) {
  await boot(
    page,
    world({
      memberships: [
        {
          ...club(T1, 'Sea View Clinic', 'admin'),
          features: ['campaigns', 'inbound', 'ocr', 'whatsapp', 'whatsapp_chat', 'self_improvement'],
        },
      ],
    }),
  );
  await realtime(page);
  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    const p = u.pathname;
    if (p === '/api/v1/credits') return json(r, ENOUGH);
    if (p === '/api/v1/analytics') return json(r, Analytics.parse(ANALYTICS));
    if (p === '/api/v1/agents') {
      return json(
        r,
        AgentList.parse({
          items: [
            {
              id: AGENT_ID,
              name: 'Ananya',
              direction: 'outbound',
              status: 'live',
              live_version: 2,
              languages: ['en-IN', 'te-IN'],
              missions: [{ id: 'invite_visit', label: 'Invite for a visit', direction: 'outbound', purpose: 'service' }],
              calls_7d: 60,
              win_rate_7d: 0.23,
              quality_7d: 86,
              updated_at: NOW,
            },
          ],
        }),
      );
    }
    if (p === '/api/v1/campaigns') {
      return json(
        r,
        CampaignPage.parse({
          items: [
            {
              id: CAMPAIGN_ID,
              name: 'December Admissions',
              kind: 'bulk',
              mission: 'invite_visit',
              purpose: 'service',
              status: 'running',
              pause_reason: null,
              agent_id: AGENT_ID,
              total: 200,
              pending: 120,
              active: 4,
              done: 76,
              blocked: 0,
              wins: 14,
              connect_rate: 0.64,
              eta_at: NOW,
              created_at: NOW,
            },
          ],
          next_cursor: null,
        }),
      );
    }
    if (p === '/api/v1/live') {
      return json(
        r,
        LiveCalls.parse({
          items: liveItems,
          capacity: 60,
          active: liveItems.length,
        }),
      );
    }
    if (p === '/api/v1/lead-batches') return json(r, BatchPage.parse({ items: [], next_cursor: null }));
    if (p === '/api/v1/tasks') return json(r, TaskPage.parse({ items: [], next_cursor: null }));
    if (p === '/api/v1/numbers/health') {
      return json(
        r,
        NumberHealth.parse({
          items: [
            {
              number_id: NUMBER_ID,
              e164: '+918040001122',
              dials_7d: 140,
              answer_rate_7d: 0.64,
              answer_rate_prev_7d: 0.61,
              dnc_rate_7d: 0.01,
              short_call_rate_7d: 0.05,
              state: 'good',
              advice: 'Looking healthy.',
            },
          ],
        }),
      );
    }
    if (p === '/api/v1/proposals') return json(r, ProposalPage.parse({ items: [], next_cursor: null }));
    return r.fallback();
  });
}

test('first-screen JS is <= 180 KB gzip and English screen fonts are <= 60 KB', async ({ page }) => {
  const dist = new URL('../../web/dist/', import.meta.url).pathname;
  const html = readFileSync(`${dist}index.html`, 'utf8');
  const files = new Set([...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]!));
  expect(files.size).toBeGreaterThan(0);
  const firstScreenGzip = [...files].reduce((n, f) => n + gzipSync(readFileSync(`${dist}${f}`)).length, 0);
  expect(firstScreenGzip).toBeLessThanOrEqual(BUDGETS.firstScreenJsGzipBytes);

  let fontBytes = 0;
  page.on('response', async (res) => {
    const url = res.url();
    const ct = res.headers()['content-type'] ?? '';
    if (ct.includes('font') || /\.(?:woff2?|ttf|otf)(?:\?|$)/i.test(url)) {
      const body = await res.body().catch(() => Buffer.alloc(0));
      fontBytes += body.length;
    }
  });

  await installHomeRoutes(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(page.getByTestId('home-sentence')).toBeVisible();
  expect(fontBytes).toBeLessThanOrEqual(BUDGETS.englishFontsBytes);
});

test('signed-in /app meets LCP <= 1.8 s, INP <= 200 ms, and CLS <= 0.05 under 4x CPU slowdown and 4G', async ({ page }) => {
  await installHomeRoutes(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  const perfPage = await page.context().newPage();
  await installHomeRoutes(perfPage);
  await perfPage.addInitScript(() => {
    const w = window as unknown as {
      __perf: { lcp: number; cls: number; maxInp: number; events: number };
    };
    w.__perf = { lcp: 0, cls: 0, maxInp: 0, events: 0 };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        w.__perf.lcp = Math.max(w.__perf.lcp, entry.startTime);
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });

    let sessionValue = 0;
    let sessionStart = -Infinity;
    let sessionPrev = -Infinity;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { hadRecentInput?: boolean; value?: number }>) {
        if (entry.hadRecentInput) continue;
        const value = entry.value ?? 0;
        if (entry.startTime - sessionPrev < 1000 && entry.startTime - sessionStart < 5000) {
          sessionValue += value;
        } else {
          sessionStart = entry.startTime;
          sessionValue = value;
        }
        sessionPrev = entry.startTime;
        w.__perf.cls = Math.max(w.__perf.cls, sessionValue);
      }
    }).observe({ type: 'layout-shift', buffered: true });

    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { interactionId?: number }>) {
        if (!entry.interactionId) continue;
        w.__perf.events += 1;
        w.__perf.maxInp = Math.max(w.__perf.maxInp, entry.duration);
      }
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
  });

  const cdp = await throttle4xCpuAnd4G(perfPage);
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  await perfPage.goto('/app');
  await expect(perfPage.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(perfPage.getByTestId('home-sentence')).toBeVisible();

  // Trigger a real user interaction on /app to observe INP under 4x CPU slowdown.
  await perfPage.getByRole('button', { name: 'Account' }).click();
  await expect(perfPage.getByRole('dialog')).toBeVisible();
  await perfPage.keyboard.press('Escape');
  await expect(perfPage.getByRole('dialog')).toHaveCount(0);

  // Give PerformanceObserver one animation frame to flush LCP/CLS/event entries.
  await perfPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const metrics = await perfPage.evaluate(() => {
    const w = window as unknown as { __perf: { lcp: number; cls: number; maxInp: number; events: number } };
    return w.__perf;
  });

  expect(metrics.lcp).toBeGreaterThan(0);
  expect(metrics.lcp).toBeLessThanOrEqual(BUDGETS.lcpMs);
  expect(metrics.cls).toBeLessThanOrEqual(BUDGETS.cls);
  expect(metrics.events).toBeGreaterThan(0);
  expect(metrics.maxInp).toBeLessThanOrEqual(BUDGETS.inpMs);

  await cdp.detach();
  await perfPage.close();
});

test('live monitor with 50 lanes scrolls at >= 50 fps under 4x CPU slowdown and 4G', async ({ page }) => {
  const lanes: z.infer<typeof LiveCalls>['items'] = Array.from({ length: 50 }, (_, i) => ({
    id: randomUUID(),
    direction: 'outbound',
    customer_phone: `+91987654${String(1000 + i).padStart(4, '0')}`,
    lead_name: `Caller ${i + 1}`,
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
    created_at: NOW,
    answered_at: NOW,
    node_id: 'intro',
    last_text: 'Hello, checking your visit time.',
    agent_id: AGENT_ID,
    transfer_user_id: null,
    transfer_reason: null,
    last_turn_at: NOW,
    needs_person: i < 2 ? 'asked_for_person' : null,
  }));

  await installHomeRoutes(page, lanes);
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  await page.getByRole('link', { name: 'Live', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/live/);
  await expect(page.locator('.live-lane')).toHaveCount(50);

  const cdp = await throttle4xCpuAnd4G(page);
  const fps = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let frames = 0;
        let first = 0;
        let last = 0;
        const step = (ts: number) => {
          if (!first) first = ts;
          last = ts;
          frames++;
          window.scrollBy(0, 12);
          if (ts - first < 900) {
            requestAnimationFrame(step);
          } else {
            const secs = (last - first) / 1000;
            resolve(secs > 0 ? frames / secs : 0);
          }
        };
        requestAnimationFrame(step);
      }),
  );

  expect(fps).toBeGreaterThanOrEqual(BUDGETS.liveMonitorMinFps);
  await cdp.detach();
});
