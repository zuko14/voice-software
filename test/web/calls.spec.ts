import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  AgentList,
  CallDetail,
  CallFieldsFix,
  CallPage,
  CampaignPage,
} from '../../src/contracts/api.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world, type Membership } from './world.ts';

const CALL_1 = randomUUID();
const CALL_2 = randomUUID();
const CALL_3 = randomUUID();
const AGENT_1 = randomUUID();
const CAMPAIGN_1 = randomUUID();
const CHUNK_FEE = randomUUID();
const CHUNK_TIME = randomUUID();

/** Builds a valid silent 8 kHz 8-bit mono PCM WAV buffer of `seconds` duration for browser <audio> tests. */
function makeSilentWav(seconds: number): Buffer {
  const sampleRate = 8000;
  const dataSize = sampleRate * seconds;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM
  buf.writeUInt16LE(1, 20); // format = 1
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44); // 8-bit PCM silence midpoint
  return buf;
}

const WAV_12S = makeSilentWav(12);

type CallListRow = z.infer<typeof CallPage>['items'][number];
type Detail = z.infer<typeof CallDetail>;

type Fake = {
  calls: CallListRow[];
  details: Record<string, Detail>;
  listQueries: string[];
  detailFetches: Record<string, number>;
  exportQueries: string[];
  fieldPatches: Array<{ id: string; body: z.infer<typeof CallFieldsFix> }>;
  staleUrls: Set<string>;
  bad: string[];
};

function makeFake(): Fake {
  const c1: CallListRow = {
    id: CALL_1,
    direction: 'outbound',
    customer_phone: '+919876543210',
    lead_name: 'Lakshmi Devi',
    status: 'completed',
    outcome: 'booked_visit',
    language: 'te-IN',
    intent: 'question',
    interest_score: 90,
    summary: 'Asked about fees and timings in Telugu and Hindi, then booked Saturday.',
    duration_sec: 12,
    quality: 88,
    agent_name: 'Ananya',
    mission: 'invite_visit',
    campaign_name: 'December Admissions',
    created_at: '2026-12-14T10:30:00.000Z',
  };
  const c2: CallListRow = {
    id: CALL_2,
    direction: 'inbound',
    customer_phone: '+919811122233',
    lead_name: 'Ramesh Verma',
    status: 'completed',
    outcome: 'callback',
    language: 'hi-IN',
    intent: 'request_callback',
    interest_score: 65,
    summary: 'Asked to call back after 6 pm.',
    duration_sec: 45,
    quality: 74,
    agent_name: 'Ananya',
    mission: 'answer_inbound',
    campaign_name: null,
    created_at: '2026-12-14T09:15:00.000Z',
  };
  const c3: CallListRow = {
    id: CALL_3,
    direction: 'outbound',
    customer_phone: '+919800001122',
    lead_name: 'Sita Sharma',
    status: 'failed',
    outcome: null,
    language: 'en-IN',
    intent: null,
    interest_score: null,
    summary: null,
    duration_sec: 0,
    quality: null,
    agent_name: 'Ananya',
    mission: 'invite_visit',
    campaign_name: 'December Admissions',
    created_at: '2026-12-13T16:00:00.000Z',
  };

  const d1: Detail = {
    call: c1,
    fields: {
      visit_day: 'Saturday morning',
      student_grade: 'Class 8',
    },
    unsure_fields: ['visit_day'],
    turns: [
      {
        seq: 1,
        role: 'agent',
        text: 'నమస్కారం, మీకు టైమింగ్స్ మరియు ఫీజు వివరాలు చెప్పమంటారా?',
        language: 'te-IN',
        node_id: 'greet',
        interrupted: false,
        guardrail_hits: [],
        facts: [{ chunk_id: CHUNK_TIME, topic: 'timings' }],
        latency: {
          eager_at: 100,
          committed_at: 150,
          llm_first_token: 220,
          first_part: 280,
          tts_first_byte: 340,
          first_audio_sent: 360,
          first_content_sent: 360,
          speculative_hit: true,
          retrieval_ms: 14,
          filler: false,
          hedged: false,
        },
        started_ms: 500,
      },
      {
        seq: 2,
        role: 'customer',
        text: 'हाँ, कृपया फीस और Saturday morning विजिट के बारे में बताइए।',
        language: 'hi-IN',
        node_id: 'greet',
        interrupted: false,
        guardrail_hits: [],
        facts: [],
        latency: null,
        started_ms: 4200,
      },
      {
        seq: 3,
        role: 'agent',
        text: 'ఫీజు సంవత్సరానికి నలభై ఐదు వేల రూపాయలు. శనివారం ఉదయం పది గంటలకు రావచ్చు.',
        language: 'te-IN',
        node_id: 'answer',
        interrupted: true,
        guardrail_hits: ['locked_fact', 'ungrounded_number'],
        facts: [
          { chunk_id: CHUNK_FEE, topic: 'annual_fees' },
          { chunk_id: CHUNK_TIME, topic: 'timings' },
        ],
        latency: {
          eager_at: 120,
          committed_at: 170,
          llm_first_token: 260,
          first_part: 330,
          tts_first_byte: 410,
          first_audio_sent: 430,
          first_content_sent: 430,
          speculative_hit: false,
          retrieval_ms: 18,
          filler: false,
          hedged: false,
        },
        started_ms: 7800,
      },
    ],
    recording_url: 'https://sb.example.test/recordings/call-1-v1.wav',
    quality: {
      turns: 3,
      first_audio_p50: 395,
      first_audio_p95: 430,
      content_p50: 395,
      content_p95: 430,
      barge_ins: 1,
      false_barge_ins: 0,
      guardrail_hits: 2,
      agent_talk_ms: 6200,
      customer_talk_ms: 3400,
    },
    peaks: [
      { who: 'agent', start_ms: 500, end_ms: 3500, peaks: [0.4, 0.7, 0.6, 0.5] },
      { who: 'customer', start_ms: 4200, end_ms: 7200, peaks: [0.5, 0.8, 0.4] },
      { who: 'agent', start_ms: 7800, end_ms: 11200, peaks: [0.6, 0.8, 0.5] },
    ],
    credits_used: 3,
    evaluation: {
      overall: 88,
      goal_met: true,
      scores: { clarity: 92, accuracy: 86, politeness: 90, flow: 84 },
      policy_violations: [],
      failures: [],
      human_verdict: null,
      human_note: '',
      rubric_version: 1,
      created_at: '2026-12-14T10:31:00.000Z',
    },
    error: null,
  };

  return {
    calls: [c1, c2, c3],
    details: { [CALL_1]: d1 },
    listQueries: [],
    detailFetches: {},
    exportQueries: [],
    fieldPatches: [],
    staleUrls: new Set(),
    bad: [],
  };
}

async function openAs(page: Page, f: Fake, role: Membership['role'] = 'admin') {
  const w = world({ memberships: [club(T1, 'Sea View Clinic', role)] });
  await boot(page, w);
  const rt = await realtime(page);

  await page.route('https://sb.example.test/recordings/**', async (r) => {
    const url = r.request().url();
    if (f.staleUrls.has(url)) {
      await r.fulfill({ status: 403, contentType: 'text/plain', body: 'Signature expired' });
      return;
    }
    await r.fulfill({
      status: 200,
      contentType: 'audio/wav',
      headers: { 'accept-ranges': 'bytes', 'content-length': String(WAV_12S.length) },
      body: WAV_12S,
    });
  });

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
    if (p === '/credits' && m === 'GET') return json(r, ENOUGH);

    if (p === '/agents' && m === 'GET') {
      return json(
        r,
        AgentList.parse({
          items: [
            {
              id: AGENT_1,
              name: 'Ananya',
              direction: 'both',
              status: 'live',
              live_version: 2,
              languages: ['en-IN', 'te-IN', 'hi-IN'],
              missions: [{ id: 'invite_visit', label: 'Invite for a visit', direction: 'outbound', purpose: 'promotional' }],
              calls_7d: 12,
              win_rate_7d: null,
              quality_7d: null,
              updated_at: '2026-12-14T00:00:00.000Z',
            },
          ],
        }),
      );
    }

    if (p === '/campaigns' && m === 'GET') {
      return json(
        r,
        CampaignPage.parse({
          items: [
            {
              id: CAMPAIGN_1,
              name: 'December Admissions',
              kind: 'bulk',
              mission: 'invite_visit',
              purpose: 'promotional',
              status: 'running',
              pause_reason: null,
              agent_id: AGENT_1,
              total: 100,
              pending: 40,
              active: 2,
              done: 55,
              blocked: 5,
              wins: 14,
              connect_rate: 0.6,
              eta_at: null,
              created_at: '2026-12-13T08:00:00.000Z',
            },
          ],
          next_cursor: null,
        }),
      );
    }

    if (p === '/calls' && m === 'GET') {
      f.listQueries.push(u.search);
      const q = (u.searchParams.get('q') ?? '').trim().toLowerCase();
      const status = u.searchParams.get('status') ?? '';
      const outcome = u.searchParams.get('outcome') ?? '';
      const cursor = u.searchParams.get('cursor');

      let filtered = f.calls.filter((c) => {
        if (q && !(c.lead_name ?? '').toLowerCase().includes(q) && !c.customer_phone.toLowerCase().includes(q) && !(c.summary ?? '').toLowerCase().includes(q)) return false;
        if (status && c.status !== status) return false;
        if (outcome && c.outcome !== outcome) return false;
        return true;
      });
      if (role === 'viewer') {
        filtered = filtered.map((c) => ({ ...c, customer_phone: '+91 ••••• •3210' }));
      }
      if (!cursor && filtered.length > 2 && !q && !status && !outcome) {
        return json(r, CallPage.parse({ items: filtered.slice(0, 2), next_cursor: 'page-2' }));
      }
      if (cursor === 'page-2') {
        return json(r, CallPage.parse({ items: filtered.slice(2), next_cursor: null }));
      }
      return json(r, CallPage.parse({ items: filtered, next_cursor: null }));
    }

    if (p === '/calls/export' && m === 'GET') {
      f.exportQueries.push(u.search);
      if (role === 'viewer' || role === 'telecaller') {
        return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 'e1' } }, 403);
      }
      return r.fulfill({
        status: 200,
        contentType: 'text/csv; charset=utf-8',
        body: '\uFEFFCall ID,Lead Name\r\n1,Lakshmi Devi\r\n',
      });
    }

    const detailM = /^\/calls\/([^/]+)$/.exec(p);
    if (detailM && m === 'GET') {
      const id = detailM[1]!;
      const det = f.details[id];
      if (!det) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'nf' } }, 404);
      const count = (f.detailFetches[id] ?? 0) + 1;
      f.detailFetches[id] = count;

      const freshUrl = count > 1
        ? `https://sb.example.test/recordings/call-1-v${count}.wav`
        : det.recording_url;

      const out: Detail = {
        ...det,
        recording_url: role === 'viewer' || role === 'telecaller' ? null : freshUrl,
        call: role === 'viewer' ? { ...det.call, customer_phone: '+91 ••••• •3210' } : det.call,
      };
      return json(r, CallDetail.parse(out));
    }

    const fixM = /^\/calls\/([^/]+)\/fields$/.exec(p);
    if (fixM && m === 'PATCH') {
      if (role === 'viewer' || role === 'telecaller') {
        return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 'f1' } }, 403);
      }
      const id = fixM[1]!;
      const body = CallFieldsFix.parse(r.request().postDataJSON());
      f.fieldPatches.push({ id, body });
      const det = f.details[id];
      if (det) {
        det.fields = { ...det.fields, ...body.fields };
        const fixed = new Set(Object.keys(body.fields));
        det.unsure_fields = det.unsure_fields.filter((k) => !fixed.has(k));
      }
      return json(r, { ok: true });
    }

    if (p === '/live' && m === 'GET') return json(r, { items: [], capacity: 10, active: 0 });
    if (p === '/tasks' && m === 'GET') return json(r, { items: [], next_cursor: null });
    if (p === '/lead-batches' && m === 'GET') return json(r, { items: [], next_cursor: null });
    if (p === '/numbers/health' && m === 'GET') return json(r, { items: [] });
    if (p === '/proposals' && m === 'GET') return json(r, { items: [], next_cursor: null });
    if (p === '/analytics' && m === 'GET') {
      return json(r, {
        totals: { dials: 0, connected: 0, conversations: 0, wins: 0, minutes: 0, credits: 0, credits_per_win: null },
        funnel: [],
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
    }

    f.bad.push(`${m} ${p}`);
    return json(r, { error: { code: 'not_found', message: `unfaked ${m} ${p}`, request_id: 'x' } }, 404);
  });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  return rt;
}

test('calls list keeps filters in the URL, paginates, exports CSV for supervisors+, and opens a call', async ({ page }) => {
  const f = makeFake();
  await openAs(page, f, 'supervisor');

  await page.getByRole('link', { name: 'Calls' }).click();
  await expect(page).toHaveURL(/\/app\/calls$/);
  await expect(page.getByRole('heading', { name: 'Calls', level: 1 })).toBeVisible();

  await expect(page.getByText('Lakshmi Devi')).toBeVisible();
  await expect(page.getByText('Ramesh Verma')).toBeVisible();
  await expect(page.getByText('Sita Sharma')).toHaveCount(0);

  // Keyset pagination loads remaining rows
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByText('Sita Sharma')).toBeVisible();

  // Filters live in the URL and survive a reload
  await page.getByLabel('Search').fill('Lakshmi');
  await page.getByLabel('Status').selectOption('completed');
  await expect(page).toHaveURL(/q=Lakshmi/);
  await expect(page).toHaveURL(/status=completed/);
  await expect(page.getByText('Lakshmi Devi')).toBeVisible();
  await expect(page.getByText('Ramesh Verma')).toHaveCount(0);

  await page.reload();
  await expect(page.getByLabel('Search')).toHaveValue('Lakshmi');
  await expect(page.getByLabel('Status')).toHaveValue('completed');
  await expect(page.getByText('Lakshmi Devi')).toBeVisible();

  // Export CSV triggers download with active filters
  const downloadP = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export to CSV' }).click();
  const download = await downloadP;
  expect(download.suggestedFilename()).toContain('.csv');
  expect(f.exportQueries.some((qs) => qs.includes('q=Lakshmi') && qs.includes('status=completed'))).toBe(true);

  await page.getByRole('link', { name: 'Lakshmi Devi' }).click();
  await expect(page).toHaveURL(new RegExp(`/app/calls/${CALL_1}$`));
  expect(f.bad).toEqual([]);
});

test('clicking a sentence seeks audio within 300 ms, and a two-hour-old tab renews the audio link and still plays', async ({ page }) => {
  const f = makeFake();
  await openAs(page, f, 'admin');

  await page.goto(`/app/calls/${CALL_1}`);
  await expect(page.getByRole('heading', { name: /Lakshmi Devi/ })).toBeVisible();

  const audio = page.locator('audio');
  await expect(audio).toHaveAttribute('src', 'https://sb.example.test/recordings/call-1-v1.wav');
  await expect.poll(async () => audio.evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThanOrEqual(1);

  // Clicking the second sentence (started_ms = 4200) seeks audio to ~4.2 s (±300 ms)
  await page.getByRole('button', { name: /हाँ, कृपया फीस/ }).click();
  await expect.poll(async () => audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThanOrEqual(3.9);
  const jumpedAt = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
  expect(Math.abs(jumpedAt - 4.2)).toBeLessThanOrEqual(0.3);

  // Simulate a two-hour-old tab: old URL expires (403) and Date.now advances 2 hours
  f.staleUrls.add('https://sb.example.test/recordings/call-1-v1.wav');
  await page.evaluate(() => {
    const base = Date.now();
    Date.now = () => base + 2 * 60 * 60 * 1000;
  });

  // Clicking the third sentence (started_ms = 7800) renews the signed recording URL and plays from ~7.8 s
  await page.getByRole('button', { name: /ఫీజు సంవత్సరానికి/ }).click();
  await expect.poll(() => f.detailFetches[CALL_1] ?? 0).toBeGreaterThanOrEqual(2);
  await expect(audio).toHaveAttribute('src', 'https://sb.example.test/recordings/call-1-v2.wav');
  await expect.poll(async () => audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThanOrEqual(7.5);
  const renewedAt = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
  expect(Math.abs(renewedAt - 7.8)).toBeLessThanOrEqual(0.3);
  expect(f.bad).toEqual([]);
});

test('Telugu and Hindi sentences use the right font and line height, agent facts show, interrupted turns are marked, and guardrail hits are in plain words', async ({ page }) => {
  const f = makeFake();
  await openAs(page, f, 'admin');
  await page.goto(`/app/calls/${CALL_1}`);

  // Telugu font & line-height (>= 1.6)
  const teSpan = page.locator('[lang="te-IN"]').filter({ hasText: 'నమస్కారం' });
  await expect(teSpan).toBeVisible();
  const teStyle = await teSpan.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { font: cs.fontFamily, line: parseFloat(cs.lineHeight), size: parseFloat(cs.fontSize) };
  });
  expect(teStyle.font).toMatch(/Anek Telugu|Noto Sans Telugu/i);
  expect(teStyle.line / teStyle.size).toBeGreaterThanOrEqual(1.6);

  // Hindi font & line-height
  const hiSpan = page.locator('[lang="hi-IN"]').filter({ hasText: 'हाँ, कृपया फीस' });
  await expect(hiSpan).toBeVisible();
  const hiStyle = await hiSpan.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { font: cs.fontFamily, line: parseFloat(cs.lineHeight), size: parseFloat(cs.fontSize) };
  });
  expect(hiStyle.font).toMatch(/Anek Devanagari|Noto Sans Devanagari/i);
  expect(hiStyle.line / hiStyle.size).toBeGreaterThanOrEqual(1.5);

  // Agent sentence can show its facts
  const factsToggle = page.getByRole('button', { name: /Facts used \(2\)/ });
  await factsToggle.click();
  await expect(page.getByText('annual_fees')).toBeVisible();
  await expect(page.getByText('timings').first()).toBeVisible();

  // Interrupted agent sentence is clearly marked
  await expect(page.getByText(/did not hear to the end|Not heard to the end/i)).toBeVisible();

  // Guardrail hits are shown in plain words (never raw snake_case keys)
  const safety = page.getByRole('region', { name: 'Safety checks' });
  await expect(safety.getByText(/Held back an "only if asked" fact/i)).toBeVisible();
  await expect(safety.getByText(/Stopped an unverified number/i)).toBeVisible();
  await expect(page.getByText('locked_fact')).toHaveCount(0);
  await expect(page.getByText('ungrounded_number')).toHaveCount(0);
  expect(f.bad).toEqual([]);
});

test('doubtful answers show please check next to the sentence and can be corrected; quality parts and credits used show; viewer is masked', async ({ page }) => {
  const f = makeFake();
  await openAs(page, f, 'supervisor');
  await page.goto(`/app/calls/${CALL_1}`);

  // Credits used (no ₹) and quality score with its parts
  await expect(page.getByRole('region', { name: 'Summary' }).getByText('3 credits')).toBeVisible();
  const quality = page.getByRole('region', { name: 'Quality score' });
  await expect(quality.getByText('88 / 100')).toBeVisible();
  await expect(quality.getByText(/Clarity/i)).toBeVisible();
  await expect(quality.getByText('92')).toBeVisible();

  // Doubtful answer marked "Please check" both next to the sentence where it was said and in What we learned
  await expect(page.getByText('Please check').first()).toBeVisible();
  const turnCard = page.getByRole('region', { name: 'Transcript' }).locator('li').filter({ hasText: 'Saturday morning' });
  await expect(turnCard.getByText(/Please check/i)).toBeVisible();

  // Correct the doubtful field -> PATCH /api/v1/calls/:id/fields clears "Please check"
  const learned = page.getByRole('region', { name: 'What we learned' });
  await learned.getByRole('button', { name: 'Correct' }).first().click();
  await learned.getByLabel(/visit day/i).fill('Sunday 11 am');
  await learned.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => f.fieldPatches.length).toBe(1);
  expect(f.fieldPatches[0]).toEqual({ id: CALL_1, body: { fields: { visit_day: 'Sunday 11 am' } } });
  await expect(learned.getByText('Sunday 11 am')).toBeVisible();
  await expect(learned.getByText('Please check')).toHaveCount(0);

  // Viewer sees masked phone, no audio element, no Export, and no Correct button
  const viewerPage = await page.context().newPage();
  await openAs(viewerPage, f, 'viewer');
  await viewerPage.getByRole('link', { name: 'Calls' }).click();
  await expect(viewerPage.getByRole('button', { name: 'Export to CSV' })).toHaveCount(0);
  await expect(viewerPage.getByText('+91 ••••• •3210').first()).toBeVisible();
  await viewerPage.goto(`/app/calls/${CALL_1}`);
  await expect(viewerPage.locator('audio')).toHaveCount(0);
  await expect(viewerPage.getByRole('button', { name: 'Correct' })).toHaveCount(0);
  expect(f.bad).toEqual([]);
});
