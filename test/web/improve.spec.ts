import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { z } from 'zod';
import { getTemplate } from '../../src/agents/templates/index.ts';
import {
  AgentDetail,
  AgentList,
  CallDetail,
  CallPage,
  GoldenFromCall,
  GoldenSave,
  ProposalDecision,
  ProposalPage,
  VoicePreview,
} from '../../src/contracts/api.ts';
import { ENOUGH } from './live.ts';
import { boot, club, json, signIn, T1, world, type Membership } from './world.ts';

const AGENT_HIGH = randomUUID();
const AGENT_LOW = randomUUID();
const CALL_EVIDENCE = randomUUID();
const CALL_RECENT = randomUUID();
const PROP_FACT = randomUUID();
const PROP_OBJECTION = randomUUID();
const PROP_LOW_COV = randomUUID();
const PROP_TRIAL = randomUUID();
const PROP_WORSE = randomUUID();
const PROP_SMALL = randomUUID();
const GOLDEN_1 = randomUUID();

type ProposalItem = z.infer<typeof ProposalPage>['items'][number];

function makeSilentWav(seconds: number): Buffer {
  const sampleRate = 8000;
  const dataSize = sampleRate * seconds;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44);
  return buf;
}

const WAV_10S = makeSilentWav(10);
const WAV_2S = makeSilentWav(2);
const edu = getTemplate('education')!;

type GoldenItem = {
  id: string;
  agent_id: string;
  name: string;
  source_call_id: string | null;
  mode: 'scripted' | 'persona';
  language: 'en-IN' | 'te-IN' | 'hi-IN';
  script: z.infer<typeof GoldenSave>['script'];
  expectations: z.infer<typeof GoldenSave>['expectations'];
  critical: boolean;
  enabled: boolean;
  created_at: string;
};

type Fake = {
  proposals: ProposalItem[];
  goldens: GoldenItem[];
  decisions: Array<{ id: string; body: z.infer<typeof ProposalDecision> }>;
  voicePreviews: Array<z.infer<typeof VoicePreview>>;
  callDetailGets: string[];
  goldenCreates: Array<z.infer<typeof GoldenSave>>;
  goldenFromCalls: Array<z.infer<typeof GoldenFromCall>>;
  goldenPatches: Array<{ id: string; body: z.infer<typeof GoldenSave> }>;
  goldenDeletes: string[];
  proposalRequests: number;
  bad: string[];
};

function makeProposals(): ProposalItem[] {
  return [
    {
      id: PROP_FACT,
      agent_id: AGENT_HIGH,
      kind: 'ask_admin_fact',
      title: '14 people asked about parking. Your agent had no answer.',
      rationale: 'Callers asked whether basement parking is free during campus visits.',
      patch: {
        kind: 'ask_admin_fact',
        question: 'Do you have parking for visitors?',
        topic: 'parking',
        asked_count: 14,
      },
      status: 'awaiting_approval',
      needs_fact: true,
      evidence: [
        {
          call_id: CALL_EVIDENCE,
          turn_seq: 3,
          text: 'Is there free parking near the main gate?',
        },
      ],
      regression: null,
      experiment: null,
      created_at: '2026-12-16T09:00:00.000Z',
    },
    {
      id: PROP_OBJECTION,
      agent_id: AGENT_HIGH,
      kind: 'objection_playbook',
      title: 'People who say "too far" usually hang up.',
      rationale: 'Mentioning the 5-minute metro shuttle keeps the conversation going.',
      patch: {
        kind: 'objection_playbook',
        id: 'too_far',
        triggers: ['too far', 'long distance'],
        guidance: 'Share that our free shuttle leaves every 15 minutes from Ameerpet metro.',
      },
      status: 'awaiting_approval',
      needs_fact: false,
      evidence: [
        {
          call_id: CALL_EVIDENCE,
          turn_seq: 5,
          text: 'Your campus is too far from our house.',
        },
      ],
      regression: {
        id: randomUUID(),
        status: 'passed',
        verdict: { pass: true, reasons: [], coverage: 'ok' },
        summary: { total_runs: 144, passed_runs: 144, goldens: 24 },
        started_at: '2026-12-16T08:30:00.000Z',
        finished_at: '2026-12-16T08:34:00.000Z',
      },
      experiment: null,
      created_at: '2026-12-16T08:35:00.000Z',
    },
    {
      id: PROP_LOW_COV,
      agent_id: AGENT_LOW,
      kind: 'line_edit',
      title: 'Make the greeting shorter so callers do not wait.',
      rationale: 'Shorter opening lines led to fewer early hang-ups.',
      patch: {
        kind: 'line_edit',
        line: 'opening',
        text: { 'en-IN': 'Hello! I am calling from Sea View Academy about your campus visit.' },
      },
      status: 'awaiting_approval',
      needs_fact: false,
      evidence: [],
      regression: {
        id: randomUUID(),
        status: 'passed',
        verdict: { pass: true, reasons: [], coverage: 'low' },
        summary: { total_runs: 48, passed_runs: 48, goldens: 8 },
        started_at: '2026-12-16T08:00:00.000Z',
        finished_at: '2026-12-16T08:02:00.000Z',
      },
      experiment: null,
      created_at: '2026-12-16T08:05:00.000Z',
    },
  ];
}

function makeFake(proposals = makeProposals()): Fake {
  return {
    proposals,
    goldens: [
      {
        id: GOLDEN_1,
        agent_id: AGENT_HIGH,
        name: 'Parent asks about fee dates',
        source_call_id: CALL_EVIDENCE,
        mode: 'scripted',
        language: 'en-IN',
        script: {
          lead: { name: 'Caller' },
          mission: 'invite_visit',
          direction: 'outbound',
          now: '2026-12-16T10:00:00+05:30',
          utterances: ['When do admissions close?'],
          max_turns: 10,
        },
        expectations: [{ type: 'outcome', one_of: ['visit_booked', 'callback'] }],
        critical: true,
        enabled: true,
        created_at: '2026-12-15T10:00:00.000Z',
      },
    ],
    decisions: [],
    voicePreviews: [],
    callDetailGets: [],
    goldenCreates: [],
    goldenFromCalls: [],
    goldenPatches: [],
    goldenDeletes: [],
    proposalRequests: 0,
    bad: [],
  };
}

async function setup(page: Page, fake: Fake, o: { role?: Membership['role']; selfImprovement?: boolean } = {}) {
  const role = o.role ?? 'admin';
  const features = o.selfImprovement === false
    ? ['campaigns', 'inbound']
    : ['campaigns', 'inbound', 'self_improvement'];
  const w = world({
    memberships: [{ ...club(T1, 'Sea View Academy', role), features }],
  });
  await boot(page, w);

  await page.route('https://sb.example.test/recordings/**', async (r) => {
    await r.fulfill({
      status: 200,
      contentType: 'audio/wav',
      headers: { 'accept-ranges': 'bytes', 'content-length': String(WAV_10S.length) },
      body: WAV_10S,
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

    if (p === '/credits' && m === 'GET') {
      return json(r, { ...ENOUGH, limits: { ...ENOUGH.limits, features } });
    }

    if (p === '/agents' && m === 'GET') {
      return json(
        r,
        AgentList.parse({
          items: [
            {
              id: AGENT_HIGH,
              name: 'Ananya',
              direction: 'both',
              status: 'live',
              live_version: 2,
              languages: ['en-IN', 'te-IN'],
              missions: [{ id: 'invite_visit', label: 'Invite for a visit', direction: 'outbound', purpose: 'promotional' }],
              calls_7d: 840,
              win_rate_7d: 0.14,
              quality_7d: 87,
              updated_at: '2026-12-16T00:00:00.000Z',
            },
            {
              id: AGENT_LOW,
              name: 'Meera',
              direction: 'outbound',
              status: 'live',
              live_version: 1,
              languages: ['en-IN'],
              missions: [{ id: 'invite_visit', label: 'Invite for a visit', direction: 'outbound', purpose: 'promotional' }],
              calls_7d: 35,
              win_rate_7d: 0.12,
              quality_7d: 84,
              updated_at: '2026-12-16T00:00:00.000Z',
            },
          ],
        }),
      );
    }

    const agentM = /^\/agents\/([^/]+)$/.exec(p);
    if (agentM && m === 'GET') {
      const id = agentM[1]!;
      const name = id === AGENT_LOW ? 'Meera' : 'Ananya';
      const spec = structuredClone(edu.spec);
      return json(
        r,
        AgentDetail.parse({
          agent: {
            id,
            name,
            direction: 'both',
            status: 'live',
            live_version: 2,
            languages: spec.languages,
            missions: spec.missions.map((ms) => ({ id: ms.id, label: ms.label, direction: ms.direction, purpose: ms.purpose })),
            calls_7d: id === AGENT_HIGH ? 840 : 35,
            win_rate_7d: 0.14,
            quality_7d: 87,
            updated_at: '2026-12-16T00:00:00.000Z',
          },
          draft: null,
          live: {
            version_id: randomUUID(),
            version: 2,
            spec,
            spec_hash: 'hash-1',
          },
          problems: [],
        }),
      );
    }

    if (p === '/proposals' && m === 'GET') {
      fake.proposalRequests++;
      if (role !== 'admin') {
        return json(r, { error: { code: 'forbidden', message: 'Forbidden', request_id: 'f1' } }, 403);
      }
      return json(r, ProposalPage.parse({ items: fake.proposals, next_cursor: null }));
    }

    const decM = /^\/proposals\/([^/]+)\/decision$/.exec(p);
    if (decM && m === 'POST') {
      const id = decM[1]!;
      const raw = r.request().postDataJSON();
      const parsed = ProposalDecision.safeParse(raw);
      if (!parsed.success) {
        fake.bad.push(`Bad ProposalDecision: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Bad decision', request_id: 'v1' } }, 422);
      }
      fake.decisions.push({ id, body: parsed.data });

      const target = fake.proposals.find((x) => x.id === id);
      if (!target) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'nf' } }, 404);

      if (parsed.data.action === 'answer_fact') {
        target.status = 'promoted';
        target.needs_fact = false;
      } else if (parsed.data.action === 'approve') {
        if (parsed.data.rollout === 'canary') {
          target.status = 'canary';
          target.experiment = {
            id: randomUUID(),
            status: 'running',
            candidate_share: 0.1,
            control_n: 106,
            control_wins: 12,
            candidate_n: 106,
            candidate_wins: 15,
            decision: { mode: 'canary', action: 'continue', why: 'Trying the new version with 1 in 10 callers.' },
            started_at: '2026-12-16T09:05:00.000Z',
            ended_at: null,
          };
        } else {
          target.status = 'promoted';
          target.experiment = {
            id: randomUUID(),
            status: 'promoted',
            candidate_share: 0,
            control_n: 40,
            control_wins: 5,
            candidate_n: 12,
            candidate_wins: 2,
            decision: { mode: 'watch', watching: true, why: 'Watching the new version for 7 days or 200 conversations.' },
            started_at: '2026-12-16T09:05:00.000Z',
            ended_at: null,
          };
        }
      } else if (parsed.data.action === 'reject') {
        target.status = 'rejected';
      } else if (parsed.data.action === 'rollback') {
        target.status = 'rolled_back';
        target.experiment = {
          ...(typeof target.experiment === 'object' && target.experiment ? target.experiment : {}),
          status: 'rolled_back',
          decision: { action: 'rollback', reason: parsed.data.reason, by: w.userId },
          ended_at: '2026-12-16T10:00:00.000Z',
        };
      }
      return json(r, { ok: true });
    }

    const callM = /^\/calls\/([^/]+)$/.exec(p);
    if (callM && m === 'GET') {
      const cid = callM[1]!;
      fake.callDetailGets.push(cid);
      return json(
        r,
        CallDetail.parse({
          call: {
            id: cid,
            direction: 'outbound',
            customer_phone: '+919876543210',
            lead_name: 'Lakshmi Devi',
            status: 'completed',
            outcome: 'callback',
            language: 'en-IN',
            intent: 'question',
            interest_score: 70,
            summary: 'Asked about parking and campus distance.',
            duration_sec: 10,
            quality: 75,
            agent_name: 'Ananya',
            mission: 'invite_visit',
            campaign_name: 'December Admissions',
            created_at: '2026-12-15T10:00:00.000Z',
          },
          fields: {},
          unsure_fields: [],
          turns: [
            { seq: 1, role: 'agent', text: 'Hello from Sea View Academy.', language: 'en-IN', node_id: 'open', interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 0 },
            { seq: 2, role: 'customer', text: 'Hi, tell me about the visit.', language: 'en-IN', node_id: null, interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 1800 },
            { seq: 3, role: 'customer', text: 'Is there free parking near the main gate?', language: 'en-IN', node_id: null, interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 4500 },
            { seq: 4, role: 'agent', text: 'Let me check and get back to you.', language: 'en-IN', node_id: 'q', interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 6200 },
            { seq: 5, role: 'customer', text: 'Your campus is too far from our house.', language: 'en-IN', node_id: null, interrupted: false, guardrail_hits: [], facts: [], latency: null, started_ms: 7800 },
          ],
          recording_url: 'https://sb.example.test/recordings/evidence.wav',
          quality: null,
          peaks: null,
          credits_used: 1,
          evaluation: null,
          error: null,
        }),
      );
    }

    if (p === '/calls' && m === 'GET') {
      return json(
        r,
        CallPage.parse({
          items: [
            {
              id: CALL_RECENT,
              direction: 'outbound',
              customer_phone: '+919876500001',
              lead_name: 'Karthik Reddy',
              status: 'completed',
              outcome: 'visit_booked',
              language: 'en-IN',
              intent: 'book',
              interest_score: 90,
              summary: 'Booked Saturday morning visit.',
              duration_sec: 54,
              quality: 92,
              agent_name: 'Ananya',
              mission: 'invite_visit',
              campaign_name: null,
              created_at: '2026-12-16T07:00:00.000Z',
            },
          ],
          next_cursor: null,
        }),
      );
    }

    if (p === '/voices/preview' && m === 'POST') {
      const raw = r.request().postDataJSON();
      const parsed = VoicePreview.safeParse(raw);
      if (!parsed.success) {
        fake.bad.push(`Bad VoicePreview: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Bad voice preview', request_id: 'vp1' } }, 422);
      }
      fake.voicePreviews.push(parsed.data);
      return r.fulfill({
        status: 200,
        contentType: 'audio/wav',
        headers: { 'content-length': String(WAV_2S.length) },
        body: WAV_2S,
      });
    }

    const goldListM = /^\/agents\/([^/]+)\/golden$/.exec(p);
    if (goldListM && m === 'GET') {
      const agentId = goldListM[1]!;
      return json(r, { items: fake.goldens.filter((g) => g.agent_id === agentId) });
    }

    if (goldListM && m === 'POST') {
      const agentId = goldListM[1]!;
      const raw = r.request().postDataJSON();
      const parsed = GoldenSave.safeParse(raw);
      if (!parsed.success) {
        fake.bad.push(`Bad GoldenSave: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid test call', request_id: 'g1' } }, 422);
      }
      fake.goldenCreates.push(parsed.data);
      const id = randomUUID();
      fake.goldens.push({
        id,
        agent_id: agentId,
        name: parsed.data.name,
        source_call_id: null,
        mode: parsed.data.mode,
        language: parsed.data.language as 'en-IN',
        script: parsed.data.script,
        expectations: parsed.data.expectations,
        critical: parsed.data.critical,
        enabled: parsed.data.enabled,
        created_at: '2026-12-16T10:00:00.000Z',
      });
      return json(r, { id });
    }

    const fromCallM = /^\/agents\/([^/]+)\/golden\/from-call$/.exec(p);
    if (fromCallM && m === 'POST') {
      const agentId = fromCallM[1]!;
      const raw = r.request().postDataJSON();
      const parsed = GoldenFromCall.safeParse(raw);
      if (!parsed.success) {
        fake.bad.push(`Bad GoldenFromCall: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid call selection', request_id: 'gc1' } }, 422);
      }
      fake.goldenFromCalls.push(parsed.data);
      const id = randomUUID();
      fake.goldens.push({
        id,
        agent_id: agentId,
        name: parsed.data.name,
        source_call_id: parsed.data.call_id,
        mode: 'scripted',
        language: 'en-IN',
        script: {
          lead: {},
          mission: 'invite_visit',
          direction: 'outbound',
          now: '2026-12-16T07:00:00+05:30',
          utterances: ['Booked Saturday morning visit.'],
          max_turns: 10,
        },
        expectations: [{ type: 'outcome', one_of: ['visit_booked'] }],
        critical: false,
        enabled: true,
        created_at: '2026-12-16T10:05:00.000Z',
      });
      return json(r, { id });
    }

    const goldIdM = /^\/golden\/([^/]+)$/.exec(p);
    if (goldIdM && m === 'PATCH') {
      const id = goldIdM[1]!;
      const parsed = GoldenSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        fake.bad.push(`Bad GoldenSave PATCH: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid update', request_id: 'gp1' } }, 422);
      }
      fake.goldenPatches.push({ id, body: parsed.data });
      const idx = fake.goldens.findIndex((g) => g.id === id);
      if (idx >= 0) {
        fake.goldens[idx] = {
          ...fake.goldens[idx]!,
          ...parsed.data,
          language: parsed.data.language as 'en-IN',
        };
      }
      return json(r, { ok: true });
    }

    if (goldIdM && m === 'DELETE') {
      const id = goldIdM[1]!;
      fake.goldenDeletes.push(id);
      fake.goldens = fake.goldens.filter((g) => g.id !== id);
      return json(r, { ok: true });
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'nf2' } }, 404);
  });
}

test('admin answers a missing fact quickly, plays evidence at the exact moment, and can undo', async ({ page }) => {
  const fake = makeFake();
  await setup(page, fake);

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Improve', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/improve$/);
  await expect(page.getByRole('heading', { name: 'Improve', level: 1 })).toBeVisible();

  const factCard = page.locator('article').filter({ hasText: '14 people asked about parking' });
  await expect(factCard).toBeVisible();

  // Evidence plays the exact moment in the call (turn 3 -> 4500 ms = 4.5 s)
  await factCard.getByRole('button', { name: /Play moment/i }).click();
  await expect.poll(() => fake.callDetailGets).toContain(CALL_EVIDENCE);
  const evidenceAudio = factCard.locator('audio');
  await expect(evidenceAudio).toBeVisible();
  await expect.poll(() =>
    evidenceAudio.evaluate((el: HTMLAudioElement) => Math.abs(el.currentTime - 4.5) < 0.8 && !el.paused),
  ).toBe(true);

  // Answer missing fact in well under 30 seconds
  const t0 = Date.now();
  await factCard.getByLabel(/What should it say\?/i).fill('Free basement parking is open from 7 am to 10 pm.');
  await factCard.getByRole('radio', { name: 'Only if asked' }).check();
  await factCard.getByRole('button', { name: /Save answer/i }).click();

  await expect.poll(() => fake.decisions.length).toBe(1);
  expect(Date.now() - t0).toBeLessThan(30_000);
  expect(fake.decisions[0]).toEqual({
    id: PROP_FACT,
    body: {
      action: 'answer_fact',
      answer: 'Free basement parking is open from 7 am to 10 pm.',
      class: 'conditional',
      triggers: [],
    },
  });

  // Undo remains visible after approval/saving
  const undoBtn = factCard.getByRole('button', { name: 'Undo' });
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await factCard.getByLabel(/Why/i).fill('Updated parking timings');
  await factCard.getByRole('button', { name: /Confirm undo/i }).click();
  await expect.poll(() => fake.decisions.length).toBe(2);
  expect(fake.decisions[1]?.body.action).toBe('rollback');
  expect(fake.bad).toEqual([]);
});

test('Hear it plays the new wording in the agent voice, test results use plain words with low coverage noted, and no statistics words appear', async ({ page }) => {
  const fake = makeFake();
  await setup(page, fake);

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/improve');

  const objCard = page.locator('article').filter({ hasText: 'People who say "too far" usually hang up.' });
  await expect(objCard).toBeVisible();
  await expect(objCard).toContainText('Tested on 24 saved calls: 24 passed, nothing got worse.');

  const lowCovCard = page.locator('article').filter({ hasText: 'Make the greeting shorter' });
  await expect(lowCovCard).toContainText(/Tested on 8 saved calls/i);
  await expect(lowCovCard).toContainText(/low coverage/i);
  await expect(lowCovCard).toContainText(/fewer than 20/i);

  // No statistics words on the main cards
  const allCardText = (await page.locator('[data-testid="suggestions-list"]').innerText()).toLowerCase();
  for (const banned of [
    'bayesian',
    'posterior',
    'beta(',
    'p-value',
    'p value',
    'confidence interval',
    'significance',
    'thompson',
    'variance',
    'p95',
    'sigma',
    'regression',
    'control arm',
    'candidate arm',
    'conditional disclosure',
  ]) {
    expect(allCardText).not.toContain(banned);
  }

  // "Hear it" plays the new wording in the agent's voice
  await objCard.getByRole('button', { name: 'Hear it' }).click();
  await expect.poll(() => fake.voicePreviews.length).toBe(1);
  expect(fake.voicePreviews[0]?.text).toContain('Ameerpet metro');
  expect(fake.voicePreviews[0]?.provider).toBe('sarvam');
  const previewAudio = objCard.locator('audio[data-testid="hear-it-audio"]');
  await expect(previewAudio).toBeVisible();
  await expect.poll(() => previewAudio.evaluate((el: HTMLAudioElement) => !el.paused || el.readyState >= 1)).toBe(true);

  // Reject works with a short reason
  await lowCovCard.getByRole('button', { name: 'Reject' }).click();
  await lowCovCard.getByLabel(/Why/i).fill('Keep our full welcome line');
  await lowCovCard.getByRole('button', { name: /Confirm reject/i }).click();
  await expect.poll(() => fake.decisions.length).toBe(1);
  expect(fake.decisions[0]).toEqual({
    id: PROP_LOW_COV,
    body: { action: 'reject', reason: 'Keep our full welcome line' },
  });
  expect(fake.bad).toEqual([]);
});

test('approval shows plain-word trial progress, promotion result, automatic return when worse, and always-visible Undo', async ({ page }) => {
  const trialProposal: ProposalItem = {
    id: PROP_TRIAL,
    agent_id: AGENT_HIGH,
    kind: 'objection_playbook',
    title: 'People who say "too far" usually hang up.',
    rationale: 'Share shuttle stop details.',
    patch: {
      kind: 'objection_playbook',
      id: 'too_far',
      triggers: ['too far'],
      guidance: 'Free shuttle runs every 15 minutes from Ameerpet metro.',
    },
    status: 'awaiting_approval',
    needs_fact: false,
    evidence: [],
    regression: {
      id: randomUUID(),
      status: 'passed',
      verdict: { pass: true, reasons: [], coverage: 'ok' },
      summary: { total_runs: 144, passed_runs: 144, goldens: 24 },
      started_at: '2026-12-16T08:00:00.000Z',
      finished_at: '2026-12-16T08:05:00.000Z',
    },
    experiment: null,
    created_at: '2026-12-16T09:00:00.000Z',
  };

  const worseProposal: ProposalItem = {
    id: PROP_WORSE,
    agent_id: AGENT_HIGH,
    kind: 'prompt_patch',
    title: 'Mention weekend batch timing earlier.',
    rationale: 'Help working parents hear weekend hours sooner.',
    patch: {
      kind: 'prompt_patch',
      node_id: 'open',
      goal: 'Mention Saturday and Sunday classes right after greeting.',
    },
    status: 'rolled_back',
    needs_fact: false,
    evidence: [],
    regression: {
      id: randomUUID(),
      status: 'passed',
      verdict: { pass: true, reasons: [], coverage: 'ok' },
      summary: { total_runs: 144, passed_runs: 144, goldens: 24 },
      started_at: '2026-12-15T08:00:00.000Z',
      finished_at: '2026-12-15T08:05:00.000Z',
    },
    experiment: {
      id: randomUUID(),
      status: 'rolled_back',
      candidate_share: 0,
      control_n: 120,
      control_wins: 18,
      candidate_n: 120,
      candidate_wins: 10,
      decision: {
        mode: 'canary',
        action: 'rollback',
        why: 'Success rate fell behind (8% vs 15%), so we put the old version back.',
      },
      started_at: '2026-12-15T09:00:00.000Z',
      ended_at: '2026-12-15T18:00:00.000Z',
    },
    created_at: '2026-12-15T08:30:00.000Z',
  };

  const smallAgentProposal: ProposalItem = {
    id: PROP_SMALL,
    agent_id: AGENT_LOW,
    kind: 'line_edit',
    title: 'Shorten the goodbye line.',
    rationale: 'Clearer ending.',
    patch: {
      kind: 'line_edit',
      line: 'opening',
      text: { 'en-IN': 'Hello from Sea View Academy.' },
    },
    status: 'awaiting_approval',
    needs_fact: false,
    evidence: [],
    regression: {
      id: randomUUID(),
      status: 'passed',
      verdict: { pass: true, reasons: [], coverage: 'ok' },
      summary: { total_runs: 120, passed_runs: 120, goldens: 20 },
      started_at: '2026-12-16T07:00:00.000Z',
      finished_at: '2026-12-16T07:02:00.000Z',
    },
    experiment: null,
    created_at: '2026-12-16T07:05:00.000Z',
  };

  const fake = makeFake([trialProposal, worseProposal, smallAgentProposal]);
  await setup(page, fake);

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/improve');

  const trialCard = page.locator('article').filter({ hasText: 'People who say "too far" usually hang up.' });
  await trialCard.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => fake.decisions.length).toBe(1);
  expect(fake.decisions[0]).toEqual({ id: PROP_TRIAL, body: { action: 'approve', rollout: 'canary' } });

  // Trial progress in plain words + always-visible Undo
  await expect(trialCard).toContainText('with 1 in 10 callers');
  await expect(trialCard).toContainText('212 of about 1,000 calls so far');
  await expect(trialCard.getByRole('button', { name: 'Undo' })).toBeVisible();

  // Later: trial wins and promotes for everyone, Undo still visible
  fake.proposals[0]!.status = 'promoted';
  fake.proposals[0]!.experiment = {
    id: randomUUID(),
    status: 'promoted',
    candidate_share: 1,
    control_n: 500,
    control_wins: 55,
    candidate_n: 500,
    candidate_wins: 70,
    decision: { mode: 'canary', action: 'promote', why: 'Success rate improved (11% to 14%). Now used for everyone.' },
    started_at: '2026-12-16T09:05:00.000Z',
    ended_at: '2026-12-17T09:05:00.000Z',
  };
  await page.reload();
  const promotedCard = page.locator('article').filter({ hasText: 'People who say "too far" usually hang up.' });
  await expect(promotedCard).toContainText('11% to 14%');
  await expect(promotedCard).toContainText('Now used for everyone.');
  await expect(promotedCard.getByRole('button', { name: 'Undo' })).toBeVisible();

  // Automatic return to old version when it did worse
  const worseCard = page.locator('article').filter({ hasText: 'Mention weekend batch timing earlier.' });
  await expect(worseCard).toContainText('put the old version back');

  // Smaller-volume agent uses full rollout + 7-day watch, Undo visible
  const smallCard = page.locator('article').filter({ hasText: 'Shorten the goodbye line.' });
  await smallCard.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => fake.decisions.length).toBe(2);
  expect(fake.decisions[1]).toEqual({ id: PROP_SMALL, body: { action: 'approve', rollout: 'full' } });
  await expect(smallCard).toContainText(/7 days/i);
  await expect(smallCard.getByRole('button', { name: 'Undo' })).toBeVisible();
  expect(fake.bad).toEqual([]);
});

test('saved test calls tab manages test calls, non-admins are blocked, and 360 px mobile has no sideways scroll', async ({ page }) => {
  const fake = makeFake();
  await setup(page, fake);

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/improve');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await page.getByRole('tab', { name: 'Saved test calls' }).click();
  await expect(page.getByText('Parent asks about fee dates')).toBeVisible();
  await expect(page.getByText(/fewer than 20/i)).toBeVisible();

  // Save a test call from a real call
  await page.getByLabel('Recent call').selectOption(CALL_RECENT);
  await page.getByLabel('Test call name').fill('Karthik Saturday booking');
  await page.getByRole('button', { name: 'Save from call' }).click();
  await expect.poll(() => fake.goldenFromCalls.length).toBe(1);
  expect(fake.goldenFromCalls[0]).toEqual({ call_id: CALL_RECENT, name: 'Karthik Saturday booking' });
  await expect(page.getByText('Karthik Saturday booking')).toBeVisible();

  // Toggle active -> paused (PATCH /api/v1/golden/:id)
  const existingRow = page.locator('tr').filter({ hasText: 'Parent asks about fee dates' });
  await existingRow.getByRole('button', { name: 'Pause' }).click();
  await expect.poll(() => fake.goldenPatches.length).toBe(1);
  expect(fake.goldenPatches[0]?.body.enabled).toBe(false);

  // Create a custom saved test call (POST /api/v1/agents/:id/golden)
  await page.getByRole('button', { name: 'New test call' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Evening visit inquiry');
  await page.getByLabel(/What the caller says/i).fill('Can I visit at 6 pm?');
  await page.getByRole('button', { name: 'Save test call' }).click();
  await expect.poll(() => fake.goldenCreates.length).toBe(1);
  expect(fake.goldenCreates[0]?.name).toBe('Evening visit inquiry');
  await expect(page.getByText('Evening visit inquiry')).toBeVisible();

  // Delete the newly added saved test call
  const newRow = page.locator('tr, li').filter({ hasText: 'Karthik Saturday booking' });
  await newRow.getByRole('button', { name: 'Remove' }).click();
  await expect.poll(() => fake.goldenDeletes.length).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Plan without self_improvement sees plain message and makes zero proposals requests
  const noFeatPage = await page.context().newPage();
  const noFeatFake = makeFake();
  await setup(noFeatPage, noFeatFake, { selfImprovement: false });
  await noFeatPage.goto('/login');
  await signIn(noFeatPage);
  await expect(noFeatPage).toHaveURL(/\/app$/);
  await noFeatPage.goto('/app/improve');
  await expect(noFeatPage.getByText(/not included in your current plan/i)).toBeVisible();
  expect(noFeatFake.proposalRequests).toBe(0);
  await noFeatPage.close();

  // Supervisor cannot access /app/improve and makes zero proposals requests
  const supPage = await page.context().newPage();
  const supFake = makeFake();
  await setup(supPage, supFake, { role: 'supervisor' });
  await supPage.goto('/login');
  await signIn(supPage);
  await expect(supPage).toHaveURL(/\/app$/);
  await supPage.goto('/app/improve');
  await expect(supPage.getByText('You do not have access to this page.')).toBeVisible();
  expect(supFake.proposalRequests).toBe(0);
  expect(fake.bad).toEqual([]);
});
