import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  AgentList,
  CallPage,
  ChatDetail,
  ChatPage,
  ChatPatch,
  ChatSend,
  ChunkSave,
  ItemList,
  MemberList,
  TaskPage,
  TaskPatch,
} from '../../src/contracts/api.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, json, signIn, T1, world, type Membership } from './world.ts';

// Relative to the wall clock: the app compares can_reply_until with the browser's Date.now().
const H = 3_600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const NOW = at(-H);
const FUTURE = at(23 * H);
const PAST = at(-49 * H);

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TELE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGENT_ID = randomUUID();
const LEAD_1_ID = randomUUID();
const LEAD_2_ID = randomUUID();
const CALL_1_ID = randomUUID();
const TASK_1_ID = randomUUID();
const TASK_2_ID = randomUUID();
const CHAT_1_ID = randomUUID();
const CHAT_2_ID = randomUUID();

type Fake = {
  tasks: z.infer<typeof TaskPage>['items'];
  chats: Array<{
    chat: z.infer<typeof ChatPage>['items'][number];
    messages: z.infer<typeof ChatDetail>['messages'];
  }>;
  calls: z.infer<typeof CallPage>['items'];
  chunksSaved: Array<z.infer<typeof ChunkSave>>;
  taskPatches: Array<{ id: string; body: z.infer<typeof TaskPatch> }>;
  chatPatches: Array<{ id: string; body: z.infer<typeof ChatPatch> }>;
  chatSends: Array<{ id: string; body: z.infer<typeof ChatSend>; idempotencyKey: string | undefined }>;
  bad: string[];
};

function makeFake(): Fake {
  return {
    tasks: [
      {
        id: TASK_1_ID,
        kind: 'hot_lead',
        title: 'Lakshmi K, wants to join the Saturday class.',
        detail: '"Can I pay in two parts?" Telugu. Asked for a person.',
        urgent: true,
        status: 'open',
        lead: { id: LEAD_1_ID, name: 'Lakshmi K', phone_e164: '+919876543210' },
        call_id: CALL_1_ID,
        assigned_to: TELE_ID,
        due_at: NOW,
        created_at: NOW,
      },
      {
        id: TASK_2_ID,
        kind: 'question',
        title: 'Question without an answer: weekend batch timings',
        detail: '"Do you offer weekend classes?"',
        urgent: false,
        status: 'open',
        lead: { id: LEAD_2_ID, name: 'Ravi Kumar', phone_e164: '+919876543211' },
        call_id: CALL_1_ID,
        assigned_to: TELE_ID,
        due_at: NOW,
        created_at: NOW,
      },
    ],
    chats: [
      {
        chat: {
          id: CHAT_1_ID,
          lead: { id: LEAD_1_ID, name: 'Lakshmi K', phone_e164: '+919876543210' },
          status: 'agent',
          last_text: 'Can I pay in two parts?',
          last_at: NOW,
          can_reply_until: FUTURE,
        },
        messages: [
          { id: 1, role: 'agent', text: 'Hello Lakshmi, sorry we missed your call. How can we help?', at: NOW },
          { id: 2, role: 'customer', text: 'Can I pay in two parts?', at: NOW },
        ],
      },
      {
        chat: {
          id: CHAT_2_ID,
          lead: { id: LEAD_2_ID, name: 'Ravi Kumar', phone_e164: '+919876543211' },
          status: 'human',
          last_text: 'Thanks, let me know.',
          last_at: PAST,
          can_reply_until: PAST,
        },
        messages: [
          { id: 10, role: 'customer', text: 'Thanks, let me know.', at: PAST },
        ],
      },
    ],
    calls: [
      {
        id: CALL_1_ID,
        direction: 'outbound',
        customer_phone: '+919876543210',
        lead_name: 'Lakshmi K',
        status: 'completed',
        outcome: 'asked_for_person',
        language: 'te-IN',
        intent: 'fees',
        interest_score: 4,
        summary: 'Asked about Saturday batch and paying in two parts.',
        duration_sec: 95,
        quality: 88,
        agent_name: 'Ananya',
        mission: 'admissions',
        campaign_name: 'January Admissions',
        created_at: NOW,
      },
    ],
    chunksSaved: [],
    taskPatches: [],
    chatPatches: [],
    chatSends: [],
    bad: [],
  };
}

async function install(
  page: Page,
  f: Fake,
  o: { role?: Membership['role']; userId?: string; features?: string[] } = {},
) {
  const role = o.role ?? 'telecaller';
  const userId = o.userId ?? (role === 'telecaller' ? TELE_ID : ADMIN_ID);
  const features = o.features ?? ['campaigns', 'inbound', 'whatsapp', 'whatsapp_chat', 'automations', 'custom_actions'];
  await boot(
    page,
    world({
      userId,
      memberships: [{ tenant_id: T1, tenant_name: 'Pace Creators', role, status: 'active', features }],
    }),
  );
  const rt = await realtime(page);

  await page.route('**/api/v1/credits', (r) =>
    json(r, { ...ENOUGH, limits: { ...ENOUGH.limits, features } }),
  );

  await page.route('**/api/v1/members', (r) =>
    json(
      r,
      MemberList.parse({
        items: [
          { user_id: ADMIN_ID, email: 'asha@example.test', full_name: 'Asha Rao', phone_e164: '+919876500001', role: 'admin', disabled: false, available_for_transfer: true },
          { user_id: TELE_ID, email: 'divya@example.test', full_name: 'Divya Nair', phone_e164: '+919876500002', role: 'telecaller', disabled: false, available_for_transfer: true },
        ],
      }),
    ),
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
            live_version: 1,
            languages: ['en-IN', 'te-IN'],
            missions: [{ id: 'admissions', label: 'Admissions', direction: 'outbound', purpose: 'promotional' }],
            calls_7d: 12,
            win_rate_7d: null,
            quality_7d: null,
            updated_at: NOW,
          },
        ],
      }),
    ),
  );

  await page.route(`**/api/v1/agents/${AGENT_ID}/chunks`, async (r) => {
    if (r.request().method() === 'POST') {
      const parsed = ChunkSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        f.bad.push(`chunk: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad chunk', request_id: 'r1' } }, 422);
      }
      f.chunksSaved.push(parsed.data);
      return json(r, { id: randomUUID() }, 201);
    }
    return json(r, { items: [], next_cursor: null });
  });

  await page.route('**/api/v1/message-templates', (r) =>
    json(
      r,
      ItemList.parse({
        items: [
          {
            id: randomUUID(),
            channel: 'whatsapp',
            name: 'follow_up_checkin',
            language: 'en-IN',
            body: 'Hi {{1}}, following up on your enquiry.',
            variables: ['name'],
            dlt_template_id: null,
            enabled: true,
            created_at: NOW,
          },
        ],
      }),
    ),
  );

  await page.route(/\/api\/v1\/calls(\/|\?|$)/, (r) => {
    const u = new URL(r.request().url());
    const leadId = u.searchParams.get('lead_id');
    const items = leadId ? f.calls.filter((c) => (leadId === LEAD_1_ID ? c.id === CALL_1_ID : false)) : f.calls;
    return json(r, CallPage.parse({ items, next_cursor: null }));
  });

  await page.route(/\/api\/v1\/tasks(\/|$|\?)/, async (r) => {
    if (role === 'viewer') {
      return json(r, { error: { code: 'forbidden', message: 'You do not have access to this page.', request_id: 'r1' } }, 403);
    }
    const u = new URL(r.request().url());
    const method = r.request().method();
    const path = u.pathname.replace('/api/v1/tasks', '');

    if (method === 'GET' && path === '') {
      const status = u.searchParams.get('status') ?? 'open';
      const kind = u.searchParams.get('kind');
      const items = f.tasks.filter((x) => x.status === status && (!kind || x.kind === kind));
      return json(r, TaskPage.parse({ items, next_cursor: null }));
    }

    const m = path.match(/^\/([^/]+)$/);
    if (method === 'PATCH' && m) {
      const parsed = TaskPatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        f.bad.push(`task patch: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const task = f.tasks.find((x) => x.id === m[1]);
      if (!task) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.taskPatches.push({ id: task.id, body: parsed.data });
      if (parsed.data.status !== undefined) task.status = parsed.data.status;
      if (parsed.data.assigned_to !== undefined) task.assigned_to = parsed.data.assigned_to;
      if (parsed.data.due_at !== undefined) task.due_at = parsed.data.due_at;
      return json(r, { ok: true });
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
  });

  await page.route(/\/api\/v1\/chats(\/|$|\?)/, async (r) => {
    if (role === 'viewer') {
      return json(r, { error: { code: 'forbidden', message: 'You do not have access to this page.', request_id: 'r1' } }, 403);
    }
    const u = new URL(r.request().url());
    const method = r.request().method();
    const path = u.pathname.replace('/api/v1/chats', '');

    if (method === 'GET' && path === '') {
      return json(r, ChatPage.parse({ items: f.chats.map((x) => x.chat), next_cursor: null }));
    }

    const msgMatch = path.match(/^\/([^/]+)\/messages$/);
    if (method === 'POST' && msgMatch) {
      const parsed = ChatSend.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        f.bad.push(`chat send: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const entry = f.chats.find((x) => x.chat.id === msgMatch[1]);
      if (!entry) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.chatSends.push({
        id: entry.chat.id,
        body: parsed.data,
        idempotencyKey: r.request().headers()['idempotency-key'],
      });
      const sentAt = at(-H + 5 * 60_000);
      entry.messages.push({ id: entry.messages.length + 1, role: 'person', text: parsed.data.text, at: sentAt });
      entry.chat.last_text = parsed.data.text;
      entry.chat.last_at = sentAt;
      if (entry.chat.status === 'agent') entry.chat.status = 'human';
      return json(r, { ok: true });
    }

    const idMatch = path.match(/^\/([^/]+)$/);
    if (method === 'GET' && idMatch) {
      const entry = f.chats.find((x) => x.chat.id === idMatch[1]);
      if (!entry) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      return json(r, ChatDetail.parse(entry));
    }

    if (method === 'PATCH' && idMatch) {
      const parsed = ChatPatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        f.bad.push(`chat patch: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const entry = f.chats.find((x) => x.chat.id === idMatch[1]);
      if (!entry) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.chatPatches.push({ id: entry.chat.id, body: parsed.data });
      entry.chat.status = parsed.data.status;
      return json(r, { ok: true });
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
  });

  return rt;
}

test('telecaller signs in on a 360 px phone, lands on follow-ups in thumb reach, and can undo Done for 10 s', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const f = makeFake();
  await install(page, f, { role: 'telecaller' });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app\/follow-ups$/);
  await expect(page.getByRole('heading', { name: 'Follow-ups', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // First card: next person, why, what was said, Call & Done all fit inside 360x740 with >= 44px touch targets
  const nextCard = page.getByRole('region', { name: 'Next follow-up' });
  await expect(nextCard).toBeVisible();
  await expect(nextCard).toContainText('Lakshmi K');
  await expect(nextCard).toContainText('Hot lead');
  await expect(nextCard).toContainText('Can I pay in two parts?');

  const callLink = nextCard.getByRole('link', { name: 'Call', exact: true });
  const waLink = nextCard.getByRole('link', { name: 'WhatsApp' });
  const doneBtn = nextCard.getByRole('button', { name: 'Done' });
  await expect(callLink).toHaveAttribute('href', 'tel:+919876543210');
  await expect(waLink).toHaveAttribute('href', /wa\.me\/919876543210/);

  const navBox = (await page.getByRole('navigation', { name: 'Main' }).boundingBox())!;
  for (const el of [callLink, waLink, doneBtn]) {
    const box = (await el.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.y + box.height).toBeLessThanOrEqual(navBox.y);
  }
  expect(await page.locator('.pane .pane, .pane-real .pane').count()).toBe(0);

  // Done + Undo within 10 s
  await doneBtn.click();
  await expect.poll(() => f.taskPatches.at(-1)).toEqual({ id: TASK_1_ID, body: { status: 'done' } });
  const undoBtn = page.getByRole('button', { name: 'Undo' });
  await expect(undoBtn).toBeVisible();
  await expect(nextCard).not.toContainText('Lakshmi K');

  await undoBtn.click();
  await expect.poll(() => f.taskPatches.at(-1)).toEqual({ id: TASK_1_ID, body: { status: 'open' } });
  await expect(nextCard).toContainText('Lakshmi K');
  await expect(page.getByLabel('Assigned to')).toHaveCount(0);
  expect(f.bad).toEqual([]);
});

test('10-second Undo banner dismisses automatically and Done task can be reopened from Done filter', async ({ page }) => {
  await page.clock.install();
  const f = makeFake();
  await install(page, f, { role: 'telecaller' });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app\/follow-ups$/);

  const nextCard = page.getByRole('region', { name: 'Next follow-up' });
  await nextCard.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();

  await page.clock.runFor(10_500);
  await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0);

  await page.getByLabel('Status').selectOption('done');
  await expect(page.getByText('Lakshmi K', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect.poll(() => f.taskPatches.at(-1)).toEqual({ id: TASK_1_ID, body: { status: 'open' } });
  expect(f.bad).toEqual([]);
});

test('question follow-up offers "Teach the agent this" fact editor and updates live on Realtime task.created', async ({ page }) => {
  const f = makeFake();
  const rt = await install(page, f, { role: 'admin' });

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Follow-ups' }).click();
  await expect(page).toHaveURL(/\/app\/follow-ups$/);

  await page.getByRole('button', { name: 'Teach the agent this' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  expect(await page.locator('.pane .pane, .pane-real .pane').count()).toBe(0);
  await dlg.getByLabel('What should the agent say?').fill('Weekend classes run Saturdays 10 am to 1 pm.');
  await dlg.getByLabel('Where it belongs').selectOption('conditional');
  await dlg.getByLabel('Ask phrases').fill('weekend, saturday');
  await dlg.getByRole('button', { name: 'Save and approve' }).click();

  await expect.poll(() => f.chunksSaved.length).toBe(1);
  expect(f.chunksSaved[0]).toMatchObject({
    class: 'conditional',
    content: 'Weekend classes run Saturdays 10 am to 1 pm.',
    triggers: ['weekend', 'saturday'],
    approve: true,
  });

  // Admin can reassign a follow-up
  await page.getByLabel('Assigned to').first().selectOption(ADMIN_ID);
  await expect.poll(() => f.taskPatches.at(-1)).toEqual({ id: TASK_1_ID, body: { assigned_to: ADMIN_ID } });

  // Realtime task.created refreshes list
  await expect.poll(() => rt.connected()).toBe(true);
  f.tasks.unshift({
    id: randomUUID(),
    kind: 'complaint',
    title: 'Meera S asked for a callback immediately.',
    detail: '"Nobody answered my second call."',
    urgent: true,
    status: 'open',
    lead: { id: randomUUID(), name: 'Meera S', phone_e164: '+919876543299' },
    call_id: null,
    assigned_to: TELE_ID,
    due_at: NOW,
    created_at: NOW,
  });
  rt.push(`tenant:${T1}:live`, 'task.created', { type: 'task.created', task_id: f.tasks[0]!.id, kind: 'complaint', urgent: true, assigned_to: TELE_ID });
  await expect(page.getByText('Meera S', { exact: true })).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('chats show recent calls above messages, take over stops the agent, and enforce 24h free-text window', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const f = makeFake();
  const rt = await install(page, f, { role: 'telecaller' });

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Chats' }).click();
  await expect(page).toHaveURL(/\/app\/chats$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Open Lakshmi K's active chat (within 24h window, agent answering)
  await page.getByRole('button', { name: /Lakshmi K/ }).click();
  const thread = page.getByRole('region', { name: 'Conversation' });
  await expect(thread.getByText('Asked about Saturday batch and paying in two parts.')).toBeVisible();
  await expect(thread.getByText('Agent answering')).toBeVisible();
  await expect(thread.getByText(/Free text allowed until/i)).toBeVisible();

  // Take over stops the agent
  await thread.getByRole('button', { name: "I'll take over" }).click();
  await expect.poll(() => f.chatPatches.at(-1)).toEqual({ id: CHAT_1_ID, body: { status: 'human' } });
  await expect(thread.getByText('You have this chat')).toBeVisible();
  await expect(thread.getByRole('button', { name: 'Give back' })).toBeVisible();

  // Send a reply
  await thread.getByLabel('Reply').fill('Yes, you can pay in two parts.');
  await thread.getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => f.chatSends.length).toBe(1);
  expect(f.chatSends[0]?.body.text).toBe('Yes, you can pay in two parts.');
  expect(f.chatSends[0]?.idempotencyKey).toBeTruthy();
  await expect(thread.getByText('Yes, you can pay in two parts.')).toBeVisible();

  // Realtime chat.updated reloads messages
  await expect.poll(() => rt.connected()).toBe(true);
  f.chats[0]!.messages.push({ id: 99, role: 'customer', text: 'Thank you, that works!', at: at(-H + 6 * 60_000) });
  rt.push(`tenant:${T1}:live`, 'chat.updated', { type: 'chat.updated', chat_id: CHAT_1_ID });
  await expect(thread.getByText('Thank you, that works!')).toBeVisible();

  // Give back to agent
  await thread.getByRole('button', { name: 'Give back' }).click();
  await expect.poll(() => f.chatPatches.at(-1)).toEqual({ id: CHAT_1_ID, body: { status: 'agent' } });

  // Open Ravi Kumar's expired >24h chat: free-text reply box is hidden and templates are listed
  await thread.getByRole('button', { name: 'All chats' }).click();
  await page.getByRole('button', { name: /Ravi Kumar/ }).click();
  await expect(thread.getByText(/24-hour window has ended/i)).toBeVisible();
  await expect(thread.getByLabel('Reply')).toHaveCount(0);
  await expect(thread.getByText('follow_up_checkin')).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('viewer is refused access on follow-ups and chats; telecaller sees no reassign dropdown', async ({ page }) => {
  const f = makeFake();
  await install(page, f, { role: 'viewer' });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('link', { name: 'Follow-ups' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Chats' })).toHaveCount(0);

  await page.goto('/app/follow-ups');
  await expect(page.getByText('You do not have access to this page.')).toBeVisible();

  await page.goto('/app/chats');
  await expect(page.getByText('You do not have access to this page.')).toBeVisible();
});
