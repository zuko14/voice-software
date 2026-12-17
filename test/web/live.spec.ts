import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  AgentDetail,
  AgentList,
  CallCommand,
  CallCommandList,
  CallCommandReply,
  CallDetail,
  LiveCalls,
  MemberList,
  MemberPatch,
} from '../../src/contracts/api.ts';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, json, signIn, T1, world, type Membership } from './world.ts';

const NOW = '2026-12-16T10:00:00.000Z';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TELE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_TELE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VIEWER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AGENT_ID = randomUUID();

type LiveItem = z.infer<typeof LiveCalls>['items'][number];
type CmdRow = z.infer<typeof CallCommandList>['items'][number];

type Fake = {
  items: LiveItem[];
  capacity: number;
  details: Record<string, z.infer<typeof CallDetail>>;
  commands: Record<string, CmdRow[]>;
  sentCommands: Array<{ callId: string; body: z.infer<typeof CallCommand> }>;
  nextCmdSeq: number;
  availableByUser: Record<string, boolean>;
  memberPatches: Array<{ userId: string; body: z.infer<typeof MemberPatch> }>;
  bad: string[];
};

function makeCallItem(over: Partial<LiveItem> = {}): LiveItem {
  const id = over.id ?? randomUUID();
  return {
    id,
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
    created_at: NOW,
    answered_at: NOW,
    node_id: 'intro',
    last_text: 'Hello, am I speaking with Kavya?',
    agent_id: AGENT_ID,
    transfer_user_id: null,
    transfer_reason: null,
    last_turn_at: NOW,
    needs_person: null,
    ...over,
  };
}

function makeFake(): Fake {
  return {
    items: [],
    capacity: 60,
    details: {},
    commands: {},
    sentCommands: [],
    nextCmdSeq: 1,
    availableByUser: { [ADMIN_ID]: true, [TELE_ID]: true, [OTHER_TELE_ID]: true },
    memberPatches: [],
    bad: [],
  };
}

function makePcmB64(amp = 12000): string {
  const buf = Buffer.alloc(3200);
  for (let i = 0; i < 3200; i += 2) {
    buf.writeInt16LE(i % 4 === 0 ? amp : -amp, i);
  }
  return buf.toString('base64');
}

async function install(
  page: Page,
  f: Fake,
  o: { role?: Membership['role']; userId?: string } = {},
) {
  const role = o.role ?? 'supervisor';
  const userId =
    o.userId
    ?? (role === 'telecaller' ? TELE_ID : role === 'viewer' ? VIEWER_ID : ADMIN_ID);
  const features = ['campaigns', 'inbound', 'whatsapp', 'whatsapp_chat'];
  await boot(
    page,
    world({
      userId,
      memberships: [{ tenant_id: T1, tenant_name: 'Pace Creators', role, status: 'active', features }],
    }),
  );
  const rt = await realtime(page);
  const tpl = getTemplate('education')!;
  const spec = {
    ...tpl.spec,
    lines: {
      ...tpl.spec.lines,
      hold_on: { text: { 'en-IN': 'Please stay on the line for one moment.' }, who: 'engine' as const },
      fee_note: { text: { 'en-IN': 'Let me have a counsellor explain the fee plan.' }, who: 'model' as const },
    },
  };

  await page.route('**/api/v1/credits', (r) =>
    json(r, { ...ENOUGH, limits: { ...ENOUGH.limits, features } }),
  );

  await page.route('**/api/v1/members', (r) =>
    json(
      r,
      MemberList.parse({
        items: [
          {
            user_id: ADMIN_ID,
            email: 'asha@example.test',
            full_name: 'Asha Rao',
            phone_e164: '+919876500001',
            role: 'admin',
            disabled: false,
            available_for_transfer: f.availableByUser[ADMIN_ID] ?? true,
          },
          {
            user_id: TELE_ID,
            email: 'divya@example.test',
            full_name: 'Divya Nair',
            phone_e164: '+919876500002',
            role: 'telecaller',
            disabled: false,
            available_for_transfer: f.availableByUser[TELE_ID] ?? true,
          },
          {
            user_id: OTHER_TELE_ID,
            email: 'ravi@example.test',
            full_name: 'Ravi Verma',
            phone_e164: '+919876500003',
            role: 'telecaller',
            disabled: false,
            available_for_transfer: f.availableByUser[OTHER_TELE_ID] ?? true,
          },
        ],
      }),
    ),
  );

  await page.route('**/api/v1/members/*', async (r) => {
    if (r.request().method() !== 'PATCH') return r.fallback();
    const uid = new URL(r.request().url()).pathname.split('/').pop()!;
    const parsed = MemberPatch.safeParse(r.request().postDataJSON());
    if (!parsed.success) {
      f.bad.push(`member patch: ${parsed.error.message}`);
      return json(r, { error: { code: 'validation_failed', message: 'Invalid member update', request_id: 'r1' } }, 422);
    }
    f.memberPatches.push({ userId: uid, body: parsed.data });
    if (parsed.data.available_for_transfer !== undefined) {
      f.availableByUser[uid] = parsed.data.available_for_transfer;
    }
    return json(r, { ok: true });
  });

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
            live_version: 1,
            languages: ['en-IN', 'te-IN'],
            missions: [{ id: 'invite_visit', label: 'Invite to visit', direction: 'outbound', purpose: 'promotional' }],
            calls_7d: 25,
            win_rate_7d: null,
            quality_7d: null,
            updated_at: NOW,
          },
        ],
      }),
    ),
  );

  await page.route(`**/api/v1/agents/${AGENT_ID}`, (r) =>
    json(
      r,
      AgentDetail.parse({
        agent: {
          id: AGENT_ID,
          name: 'Ananya',
          direction: 'both',
          status: 'active',
          live_version: 1,
          languages: ['en-IN', 'te-IN'],
          missions: [{ id: 'invite_visit', label: 'Invite to visit', direction: 'outbound', purpose: 'promotional' }],
          calls_7d: 25,
          win_rate_7d: null,
          quality_7d: null,
          updated_at: NOW,
        },
        draft: null,
        live: { version_id: randomUUID(), version: 1, spec, spec_hash: 'h1' },
        problems: [],
      }),
    ),
  );

  await page.route('**/api/v1/live', (r) => {
    const hideSensitive = role === 'viewer' || role === 'telecaller';
    const items = f.items.map((it) => ({
      ...it,
      customer_phone: hideSensitive ? '+91******3210' : it.customer_phone,
      last_text: hideSensitive ? null : it.last_text,
    }));
    return json(r, LiveCalls.parse({ items, capacity: f.capacity, active: items.length }));
  });

  await page.route('**/api/v1/calls/*', (r) => {
    const u = new URL(r.request().url());
    const callId = u.pathname.split('/').pop()!;
    const item = f.items.find((x) => x.id === callId);
    if (!item) {
      return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r404' } }, 404);
    }
    const detail = f.details[callId] ?? {
      call: {
        id: item.id,
        direction: item.direction,
        customer_phone: item.customer_phone,
        lead_name: item.lead_name,
        status: item.status,
        outcome: item.outcome,
        language: item.language,
        intent: item.intent,
        interest_score: item.interest_score,
        summary: item.summary,
        duration_sec: item.duration_sec,
        quality: item.quality,
        agent_name: item.agent_name,
        mission: item.mission,
        campaign_name: item.campaign_name,
        created_at: item.created_at,
      },
      fields: {},
      unsure_fields: [],
      turns: [
        {
          seq: 1,
          role: 'agent',
          text: 'Hello! Am I speaking with you about the Saturday trial class?',
          language: item.language,
          node_id: 'intro',
          interrupted: false,
          guardrail_hits: [],
          facts: [],
          latency: null,
          started_ms: 200,
        },
      ],
      recording_url: null,
      quality: null,
      peaks: null,
      credits_used: null,
      evaluation: null,
      error: null,
    };
    return json(r, CallDetail.parse(detail));
  });

  await page.route('**/api/v1/calls/*/commands', async (r) => {
    const parts = new URL(r.request().url()).pathname.split('/');
    const callId = parts[parts.length - 2]!;
    if (r.request().method() === 'GET') {
      const list = f.commands[callId] ?? [];
      return json(r, CallCommandList.parse({ items: [...list].reverse() }));
    }
    if (r.request().method() === 'POST') {
      const parsed = CallCommand.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        f.bad.push(`command: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid command', request_id: 'rcmd' } }, 422);
      }
      f.sentCommands.push({ callId, body: parsed.data });
      const id = String(f.nextCmdSeq++);
      const row: CmdRow = {
        id,
        command: parsed.data.command,
        args: parsed.data,
        handled_at: null,
        result: null,
        created_at: new Date().toISOString(),
      };
      f.commands[callId] = [...(f.commands[callId] ?? []), row];
      return json(r, CallCommandReply.parse({ ok: true, id, handled_at: null, result: null }));
    }
    return r.fallback();
  });

  return { rt };
}

test('calls that need a person rise to the top with the reason in words, and live transcript + VoiceLine update', async ({ page }) => {
  const f = makeFake();
  const cNormal = makeCallItem({ id: randomUUID(), lead_name: 'Normal Caller', customer_phone: '+919876540001', last_turn_at: new Date().toISOString() });
  const cHuman = makeCallItem({ id: randomUUID(), lead_name: 'Lakshmi K', customer_phone: '+919876540002', outcome: 'asked_for_person', intent: 'asked_for_human', needs_person: 'asked_for_human', last_turn_at: new Date().toISOString() });
  const cUpset = makeCallItem({ id: randomUUID(), lead_name: 'Ramesh S', customer_phone: '+919876540003', intent: 'upset', needs_person: 'upset', last_turn_at: new Date().toISOString() });
  const cStuck = makeCallItem({ id: randomUUID(), lead_name: 'Priya M', customer_phone: '+919876540004', needs_person: 'agent_stuck', last_turn_at: new Date().toISOString() });
  const cSilent = makeCallItem({
    id: randomUUID(),
    lead_name: 'Arun T',
    customer_phone: '+919876540005',
    answered_at: new Date(Date.now() - 35_000).toISOString(),
    last_turn_at: new Date(Date.now() - 35_000).toISOString(),
  });
  f.items = [cNormal, cHuman, cUpset, cStuck, cSilent];

  const { rt } = await install(page, f, { role: 'supervisor' });
  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Live', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/live$/);

  const lanes = page.getByTestId('live-lane');
  await expect(lanes).toHaveCount(5);

  // VoiceLine sliders must never be nested inside a <button>
  const nestedInteractive = await page.evaluate(() =>
    [...document.querySelectorAll('button [role="slider"], button [tabindex="0"]')].length,
  );
  expect(nestedInteractive).toBe(0);

  // Session call.state transitions ('listening') show plain-English label and still detect long silence
  rt.push(`tenant:${T1}:live`, 'call.state', {
    type: 'call.state',
    call_id: cNormal.id,
    status: 'listening',
    outcome: null,
    at: new Date().toISOString(),
  });
  await expect(lanes.filter({ hasText: 'Normal Caller' })).toContainText('Listening');
  rt.push(`tenant:${T1}:live`, 'call.state', {
    type: 'call.state',
    call_id: cSilent.id,
    status: 'listening',
    outcome: null,
    at: new Date().toISOString(),
  });
  await expect(lanes.filter({ hasText: 'Arun T' })).toContainText('Long silence');

  // Flagged lanes sit above Normal Caller, each with a plain-word reason
  const firstFourText = await Promise.all([0, 1, 2, 3].map((i) => lanes.nth(i).innerText()));
  expect(firstFourText.join('\n')).not.toContain('Normal Caller');
  await expect(lanes.nth(4)).toContainText('Normal Caller');
  await expect(lanes.getByText('Asked for a person')).toBeVisible();
  await expect(lanes.getByText('Customer sounds upset')).toBeVisible();
  await expect(lanes.getByText('Agent stuck')).toBeVisible();
  await expect(lanes.getByText('Long silence')).toBeVisible();

  // Open Lakshmi K lane -> CallPanel shows historical + live Realtime transcript and VoiceLine slider
  await lanes.filter({ hasText: 'Lakshmi K' }).getByRole('button').first().click();
  const panel = page.getByRole('region', { name: /Call details/i });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Saturday trial class');

  rt.push(`tenant:${T1}:monitor`, 'call.turn', {
    type: 'call.turn',
    call_id: cHuman.id,
    seq: 2,
    role: 'customer',
    text: 'Can I speak to your coordinator please?',
    node_id: 'transfer_offer',
    at: new Date().toISOString(),
  });
  await expect(panel).toContainText('Can I speak to your coordinator please?');

  // VoiceLine contract: role="slider" and arrow keys move 5 s (5000 ms)
  const slider = panel.getByRole('slider').first();
  await expect(slider).toBeVisible();
  await slider.focus();
  await page.keyboard.press('Home');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveAttribute('aria-valuenow', '5000');
  await page.keyboard.press('ArrowLeft');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  expect(f.bad).toEqual([]);
});

test('listening starts in under 2 s and stops immediately when the panel closes', async ({ page }) => {
  const f = makeFake();
  const c1 = makeCallItem({ id: randomUUID(), lead_name: 'Kavya Reddy' });
  f.items = [c1];

  const { rt } = await install(page, f, { role: 'supervisor' });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/live');

  const opener = page.getByTestId('live-lane').first().getByRole('button').first();
  await opener.click();
  const panel = page.getByRole('region', { name: /Call details/i });
  await expect(panel).toBeVisible();

  const t0 = Date.now();
  await panel.getByRole('button', { name: /^Listen$/i }).click();
  await expect.poll(() => f.sentCommands.some((c) => c.callId === c1.id && c.body.command === 'monitor_start')).toBe(true);
  await expect.poll(() => rt.joined.some((j) => j.topic.includes(`call:${T1}:${c1.id}:audio`))).toBe(true);
  rt.push(`call:${T1}:${c1.id}:audio`, 'audio', { seq: 1, pcm8k_b64: makePcmB64() });
  await expect(panel.getByRole('button', { name: /Stop listening/i })).toBeVisible();
  expect(Date.now() - t0).toBeLessThan(2000);

  // Close the panel -> monitor_stop sent and focus returns to opener
  await panel.getByRole('button', { name: /Close/i }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => f.sentCommands.some((c) => c.callId === c1.id && c.body.command === 'monitor_stop')).toBe(true);
  await expect(opener).toBeFocused();
  expect(f.bad).toEqual([]);
});

test('every command shows sent, then done or why not', async ({ page }) => {
  const f = makeFake();
  const c1 = makeCallItem({ id: randomUUID(), lead_name: 'Sita Devi' });
  f.items = [c1];

  await install(page, f, { role: 'supervisor' });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/live');

  await page.getByTestId('live-lane').first().getByRole('button').first().click();
  const panel = page.getByRole('region', { name: /Call details/i });

  // 1. Whisper: shows Sent, then transitions to Done when worker handles it
  await panel.getByLabel(/Whisper to the agent/i).fill('Offer Saturday morning slot');
  await panel.getByRole('button', { name: /Send whisper/i }).click();
  await expect(panel.getByTestId('command-feed')).toContainText('Sent');
  f.commands[c1.id]![0]!.handled_at = new Date().toISOString();
  f.commands[c1.id]![0]!.result = 'ok';
  await expect(panel.getByTestId('command-feed')).toContainText('Done');

  // 2. Say a prepared line -> worker returns unknown_line -> shows plain-word reason
  await panel.getByLabel(/Prepared line/i).selectOption('hold_on');
  await panel.getByRole('button', { name: /Say line/i }).click();
  await expect(panel.getByTestId('command-feed')).toContainText('Sent');
  f.commands[c1.id]![1]!.handled_at = new Date().toISOString();
  f.commands[c1.id]![1]!.result = 'unknown_line';
  await expect(panel.getByTestId('command-feed')).toContainText(/not on this agent/i);

  // 3. Transfer -> already_transferring -> shows plain-word reason
  await panel.getByRole('button', { name: /^Transfer$/i }).click();
  f.commands[c1.id]![2]!.handled_at = new Date().toISOString();
  f.commands[c1.id]![2]!.result = 'already_transferring';
  await expect(panel.getByTestId('command-feed')).toContainText(/already handing over/i);

  // 4. Transfer validation & End call -> call_ended -> shows plain-word reason
  await panel.getByLabel(/Transfer to number/i).fill('12345');
  await panel.getByRole('button', { name: /^Transfer$/i }).click();
  await expect(panel.getByText(/valid phone number with country code/i)).toBeVisible();
  await panel.getByLabel(/Transfer to number/i).fill('9876543219');
  await panel.getByRole('button', { name: /^Transfer$/i }).click();
  await expect.poll(() => f.sentCommands.some((c) => c.body.command === 'transfer' && c.body.to === '+919876543219')).toBe(true);

  await panel.getByRole('button', { name: /End call/i }).click();
  f.commands[c1.id]![4]!.handled_at = new Date().toISOString();
  f.commands[c1.id]![4]!.result = 'call_ended';
  await expect(panel.getByTestId('command-feed')).toContainText(/already ended/i);

  // 5. Listen on a call that already ended fails honestly rather than showing "Listening live"
  f.commands[c1.id] = [];
  await page.route(`**/api/v1/calls/${c1.id}/commands`, async (r) => {
    if (r.request().method() === 'POST') {
      const parsed = CallCommand.parse(r.request().postDataJSON());
      if (parsed.command === 'monitor_start') {
        return json(r, CallCommandReply.parse({ ok: true, id: '999', handled_at: new Date().toISOString(), result: 'call_ended' }));
      }
    }
    return r.fallback();
  });
  await panel.getByRole('button', { name: /^Listen$/i }).click();
  await expect(panel.getByRole('alert')).toContainText(/already ended/i);
  await expect(panel.getByText('Listening live')).toHaveCount(0);

  expect(f.bad).toEqual([]);
});

test('50 lanes scroll at >= 50 frames a second with at most 3 blurred elements', async ({ page }) => {
  const f = makeFake();
  const nowIso = new Date().toISOString();
  f.items = Array.from({ length: 50 }, (_, i) =>
    makeCallItem({
      id: randomUUID(),
      lead_name: `Caller ${i + 1}`,
      customer_phone: `+91987654${String(1000 + i)}`,
      last_turn_at: nowIso,
      answered_at: nowIso,
    }),
  );

  const { rt } = await install(page, f, { role: 'supervisor' });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/live');
  await expect(page.getByTestId('live-lane')).toHaveCount(50);

  // Enforce doc 08 glass limit (<= 3 backdrop-filter elements)
  const blurredCount = await page.evaluate(() =>
    [...document.querySelectorAll('*')].filter((e) => {
      const s = getComputedStyle(e);
      return (s.backdropFilter && s.backdropFilter !== 'none') || (s.getPropertyValue('-webkit-backdrop-filter') && s.getPropertyValue('-webkit-backdrop-filter') !== 'none');
    }).length,
  );
  expect(blurredCount).toBeLessThanOrEqual(3);

  // Push live turns while scrolling smoothly across 50 lanes and measure frame rate
  const pushTimer = setInterval(() => {
    const pick = f.items[Math.floor(Math.random() * f.items.length)]!;
    rt.push(`tenant:${T1}:monitor`, 'call.turn', {
      type: 'call.turn',
      call_id: pick.id,
      seq: Math.floor(Math.random() * 100) + 10,
      role: 'customer',
      text: 'Okay, tell me the address',
      node_id: 'address',
      at: new Date().toISOString(),
    });
  }, 50);

  const fps = await page.evaluate(async () => {
    const maxY = Math.max(600, document.documentElement.scrollHeight - window.innerHeight);
    let frames = 0;
    const start = performance.now();
    await new Promise<void>((resolve) => {
      function step(now: number) {
        frames++;
        const elapsed = now - start;
        const progress = Math.min(1, elapsed / 750);
        window.scrollTo(0, progress * maxY);
        if (elapsed < 750) {
          requestAnimationFrame(step);
        } else {
          resolve();
        }
      }
      requestAnimationFrame(step);
    });
    const totalSec = (performance.now() - start) / 1000;
    return frames / totalSec;
  });
  clearInterval(pushTimer);

  expect(fps).toBeGreaterThanOrEqual(50);
});

test('screen readers hear at most one update every 5 s', async ({ page }) => {
  const f = makeFake();
  const c1 = makeCallItem({ id: randomUUID(), lead_name: 'Meena R' });
  const c2 = makeCallItem({ id: randomUUID(), lead_name: 'Suresh B' });
  f.items = [c1, c2];

  const { rt } = await install(page, f, { role: 'supervisor' });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/live');
  await expect(page.getByTestId('live-lane')).toHaveCount(2);

  // Observe every text mutation inside aria-live="polite" regions over 1.2 s of rapid bursts
  await page.evaluate(() => {
    (window as unknown as { __srChanges: number[] }).__srChanges = [];
    const obs = new MutationObserver(() => {
      (window as unknown as { __srChanges: number[] }).__srChanges.push(performance.now());
    });
    for (const el of document.querySelectorAll('[aria-live]')) {
      obs.observe(el, { childList: true, characterData: true, subtree: true });
    }
  });

  for (let i = 0; i < 8; i++) {
    rt.push(`tenant:${T1}:live`, 'call.state', {
      type: 'call.state',
      call_id: i % 2 === 0 ? c1.id : c2.id,
      status: i % 2 === 0 ? 'transferring' : 'in_progress',
      outcome: i % 2 === 0 ? 'asked_for_person' : null,
      at: new Date().toISOString(),
    });
    rt.push(`tenant:${T1}:monitor`, 'call.turn', {
      type: 'call.turn',
      call_id: i % 2 === 0 ? c1.id : c2.id,
      seq: i + 1,
      role: i % 2 === 0 ? 'customer' : 'agent',
      text: `Turn ${i + 1}`,
      node_id: 'intro',
      at: new Date().toISOString(),
    });
    await page.waitForTimeout(150);
  }

  const timestamps = await page.evaluate(() => (window as unknown as { __srChanges: number[] }).__srChanges);
  expect(timestamps.length).toBeLessThanOrEqual(1);
});

test('telecallers see only their available-for-calls switch and their transfers; viewer sees no access', async ({ page }) => {
  const f = makeFake();
  const cMine = makeCallItem({
    id: randomUUID(),
    lead_name: 'Lakshmi K',
    status: 'transferring',
    transfer_user_id: TELE_ID,
    transfer_reason: 'Asked for fee instalment plan',
    summary: 'Lakshmi K (Admissions) — Asked for fee instalment plan — batch=Saturday',
  });
  const cOtherTx = makeCallItem({
    id: randomUUID(),
    lead_name: 'Ravi Verma Call',
    status: 'transferring',
    transfer_user_id: OTHER_TELE_ID,
    summary: 'Private transfer to Ravi',
  });
  const cActive = makeCallItem({
    id: randomUUID(),
    lead_name: 'Secret Supervisor Call',
    status: 'in_progress',
    last_text: 'Supervisor-only words',
  });
  f.items = [cMine, cOtherTx, cActive];

  // Telecaller on 360 px mobile viewport
  await page.setViewportSize({ width: 360, height: 740 });
  await install(page, f, { role: 'telecaller', userId: TELE_ID });
  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Live', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/live$/);

  const toggle = page.getByRole('checkbox', { name: /Available for calls/i });
  await expect(toggle).toBeChecked();
  await expect(page.getByTestId('live-lane')).toHaveCount(1);
  await expect(page.getByText('Lakshmi K', { exact: true })).toBeVisible();
  await expect(page.getByText('Asked for fee instalment plan')).toBeVisible();
  await expect(page.getByText('Ravi Verma Call')).toHaveCount(0);
  await expect(page.getByText('Secret Supervisor Call')).toHaveCount(0);
  await expect(page.getByText('Supervisor-only words')).toHaveCount(0);

  // No supervisor controls visible for telecaller
  await page.getByTestId('live-lane').first().getByRole('button').first().click();
  await expect(page.getByRole('button', { name: /^Listen$/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Send whisper/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /End call/i })).toHaveCount(0);

  // Toggling Available for calls patches own member row
  await toggle.click();
  await expect.poll(() => f.memberPatches.some((p) => p.userId === TELE_ID && p.body.available_for_transfer === false)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Viewer sees no access
  const viewerPage = await page.context().newPage();
  await install(viewerPage, f, { role: 'viewer', userId: VIEWER_ID });
  await viewerPage.goto('/login');
  await signIn(viewerPage);
  await viewerPage.goto('/app/live');
  await expect(viewerPage.getByText('You do not have access to this page.')).toBeVisible();
  expect(f.bad).toEqual([]);
});
