import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  ActionTest,
  ActionTestResult,
  AgentList,
  AutomationList,
  AutomationPreview,
  AutomationSave,
  CampaignPage,
  CustomActionList,
  CustomActionSave,
  ItemList,
} from '../../src/contracts/api.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, json, signIn, T1, world, type Membership } from './world.ts';

const NOW = '2026-12-16T06:00:00.000Z';
const AGENT_ID = randomUUID();
const CAMP_REMINDER_ID = randomUUID();
const CAL_1_ID = randomUUID();
const AUTO_1_ID = randomUUID();
const ACT_1_ID = randomUUID();

type Fake = {
  automations: z.infer<typeof AutomationList>['items'];
  actions: z.infer<typeof CustomActionList>['items'];
  actionSecrets: Record<string, { header: string; value: string }>;
  previewCount: number;
  previewCalls: Array<z.infer<typeof AutomationSave>>;
  actionTests: Array<{ id: string; body: z.infer<typeof ActionTest> }>;
  actionPatches: Array<{ id: string; body: z.infer<typeof CustomActionSave> }>;
  bad: string[];
};

function makeFake(): Fake {
  return {
    automations: [
      {
        id: AUTO_1_ID,
        name: 'Booking reminder',
        config: { trigger: 'before_booking', minutes: 1440, calendar_ids: [] },
        campaign_id: CAMP_REMINDER_ID,
        enabled: true,
        added_7d: 18,
        last_run_at: NOW,
      },
    ],
    actions: [],
    actionSecrets: {},
    previewCount: 14,
    previewCalls: [],
    actionTests: [],
    actionPatches: [],
    bad: [],
  };
}

async function install(
  page: Page,
  f: Fake,
  o: { role?: Membership['role']; features?: string[] } = {},
) {
  const role = o.role ?? 'admin';
  const features = o.features ?? ['campaigns', 'inbound', 'automations', 'custom_actions'];
  await boot(
    page,
    world({
      memberships: [{ tenant_id: T1, tenant_name: 'Pace Creators', role, status: 'active', features }],
    }),
  );
  await realtime(page);

  await page.route('**/api/v1/credits', (r) =>
    json(r, { ...ENOUGH, limits: { ...ENOUGH.limits, features } }),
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
            missions: [
              { id: 'reminder', label: 'Reminder', direction: 'outbound', purpose: 'service' },
            ],
            calls_7d: 20,
            win_rate_7d: null,
            quality_7d: null,
            updated_at: NOW,
          },
        ],
      }),
    ),
  );

  await page.route('**/api/v1/campaigns*', (r) =>
    json(
      r,
      CampaignPage.parse({
        items: [
          {
            id: CAMP_REMINDER_ID,
            name: 'Visit Reminders',
            kind: 'trigger',
            mission: 'reminder',
            purpose: 'service',
            status: 'running',
            pause_reason: null,
            agent_id: AGENT_ID,
            total: 40,
            pending: 5,
            active: 0,
            done: 35,
            blocked: 0,
            wins: 22,
            connect_rate: 0.7,
            eta_at: null,
            created_at: NOW,
          },
        ],
        next_cursor: null,
      }),
    ),
  );

  await page.route('**/api/v1/calendars', (r) =>
    json(
      r,
      ItemList.parse({
        items: [
          {
            id: CAL_1_ID,
            name: 'Kukatpally',
            timezone: 'Asia/Kolkata',
            slot_minutes: 60,
            capacity: 4,
            weekly_hours: { '1': [['10:00', '18:00']] },
            closed_dates: [],
            created_at: NOW,
          },
        ],
      }),
    ),
  );

  await page.route(/\/api\/v1\/automations(\/|$)/, async (r) => {
    const u = new URL(r.request().url());
    const method = r.request().method();
    const path = u.pathname.replace('/api/v1/automations', '');
    const body: unknown = r.request().postData() ? r.request().postDataJSON() : undefined;

    if (method === 'GET' && path === '') {
      return json(r, AutomationList.parse({ items: f.automations }));
    }

    if (method === 'POST' && path === '/preview') {
      const parsed = AutomationSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`auto preview: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      f.previewCalls.push(parsed.data);
      return json(
        r,
        AutomationPreview.parse({
          next_7_days: f.previewCount,
          sample: [
            { name: 'Lakshmi K', at: '2026-12-17T04:30:00.000Z', because: 'Booking at 10:00 am' },
            { name: 'Ravi Kumar', at: '2026-12-18T05:30:00.000Z', because: 'Booking at 11:00 am' },
          ],
        }),
      );
    }

    if (method === 'POST' && path === '') {
      const parsed = AutomationSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`auto create: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const id = randomUUID();
      f.automations.unshift({ ...parsed.data, id, added_7d: 0, last_run_at: null });
      return json(r, { id }, 201);
    }

    const idMatch = path.match(/^\/([^/]+)$/);
    if (method === 'PATCH' && idMatch) {
      const parsed = AutomationSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`auto patch: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const idx = f.automations.findIndex((x) => x.id === idMatch[1]);
      if (idx === -1) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.automations[idx] = { ...f.automations[idx]!, ...parsed.data };
      return json(r, { ok: true });
    }

    if (method === 'DELETE' && idMatch) {
      f.automations = f.automations.filter((x) => x.id !== idMatch[1]);
      return json(r, { ok: true });
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
  });

  await page.route(/\/api\/v1\/actions(\/|$)/, async (r) => {
    const u = new URL(r.request().url());
    const method = r.request().method();
    const path = u.pathname.replace('/api/v1/actions', '');
    const body: unknown = r.request().postData() ? r.request().postDataJSON() : undefined;

    if (method === 'GET' && path === '') {
      return json(r, CustomActionList.parse({ items: f.actions }));
    }

    if (method === 'POST' && path === '') {
      const parsed = CustomActionSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`action create: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const id = ACT_1_ID;
      if (parsed.data.auth) f.actionSecrets[id] = parsed.data.auth;
      const { auth: _auth, ...rest } = parsed.data;
      f.actions.push({ ...rest, id, has_auth: Boolean(parsed.data.auth), last_error: null });
      return json(r, { id }, 201);
    }

    const testMatch = path.match(/^\/([^/]+)\/test$/);
    if (method === 'POST' && testMatch) {
      const parsed = ActionTest.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`action test: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      f.actionTests.push({ id: testMatch[1]!, body: parsed.data });
      if (parsed.data.values.order_id === 'BAD') {
        return json(
          r,
          ActionTestResult.parse({
            ok: false,
            took_ms: 2500,
            http_status: null,
            seen_by_agent: {},
            error: 'That server took too long to answer.',
          }),
        );
      }
      return json(
        r,
        ActionTestResult.parse({
          ok: true,
          took_ms: 142,
          http_status: 200,
          seen_by_agent: {
            order_status: `Order ${parsed.data.values.order_id ?? ''} is out for delivery`,
            eta: 'Today 6 pm',
          },
          error: null,
        }),
      );
    }

    const idMatch = path.match(/^\/([^/]+)$/);
    if (method === 'PATCH' && idMatch) {
      const parsed = CustomActionSave.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`action patch: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'bad', request_id: 'r1' } }, 422);
      }
      const idx = f.actions.findIndex((x) => x.id === idMatch[1]);
      if (idx === -1) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
      f.actionPatches.push({ id: idMatch[1]!, body: parsed.data });
      if (parsed.data.auth) f.actionSecrets[idMatch[1]!] = parsed.data.auth;
      const { auth: _auth, ...rest } = parsed.data;
      f.actions[idx] = { ...f.actions[idx]!, ...rest, has_auth: Boolean(f.actionSecrets[idMatch[1]!]) };
      return json(r, { ok: true });
    }

    if (method === 'DELETE' && idMatch) {
      f.actions = f.actions.filter((x) => x.id !== idMatch[1]);
      return json(r, { ok: true });
    }

    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r1' } }, 404);
  });
}

test('automations read as one sentence and show the people of the next 7 days before switching on', async ({ page }) => {
  const f = makeFake();
  await install(page, f);

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Campaigns' }).click();
  await page.getByRole('link', { name: 'Automations' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns\/automations$/);

  await expect(page.getByText('One day before a booking, call with the job Reminder.')).toBeVisible();

  // Create a paused automation: builder shows live 7-day preview first
  await page.getByRole('button', { name: 'New automation' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  expect(await page.locator('.pane .pane, .pane-real .pane').count()).toBe(0);
  await dlg.getByRole('button', { name: 'Booking reminder' }).click();
  await dlg.getByLabel('Name').fill('Kukatpally reminder');
  await expect(dlg.getByText('One day before a booking, call with the job Reminder.')).toBeVisible();
  await expect.poll(() => f.previewCalls.length).toBeGreaterThan(0);
  await expect(dlg.getByText(/14 people in the next 7 days/i)).toBeVisible();
  await expect(dlg.getByText('Lakshmi K')).toBeVisible();

  // Invalid date_field key clears stale preview and shows field-specific validation error
  await dlg.getByLabel('When this happens').selectOption('date_field');
  await dlg.getByLabel('Lead date field key').fill('Bad Key!');
  await expect(dlg.getByText(/14 people in the next 7 days/i)).toHaveCount(0);
  await dlg.getByRole('button', { name: 'Save automation' }).click();
  await expect(dlg.getByRole('alert')).toContainText('lowercase');
  await dlg.getByRole('button', { name: 'Booking reminder' }).click();
  await expect.poll(() => dlg.getByText(/14 people in the next 7 days/i).isVisible()).toBe(true);

  // Save paused first, then switch on from the list -> shows 7-day preview before switching on
  await dlg.getByLabel('Switch on right away').uncheck();
  await dlg.getByRole('button', { name: 'Save automation' }).click();
  await expect(page.getByText('Kukatpally reminder')).toBeVisible();

  const row = page.locator('li', { hasText: 'Kukatpally reminder' });
  await row.getByRole('button', { name: 'Switch on' }).click();
  const confirmDlg = page.getByRole('dialog');
  await expect(confirmDlg.getByText(/14 people in the next 7 days/i)).toBeVisible();
  await expect(confirmDlg.getByText('Lakshmi K')).toBeVisible();
  await confirmDlg.getByRole('button', { name: 'Confirm and switch on' }).click();
  await expect(row.getByText('On', { exact: true })).toBeVisible();

  // Also test no-show preset, edit, delete, and 360 px mobile cleanly
  await page.getByRole('button', { name: 'New automation' }).click();
  const dlg2 = page.getByRole('dialog');
  await dlg2.getByRole('button', { name: 'No-show follow-up' }).click();
  await expect(dlg2.getByText('One hour after a missed booking, call with the job Reminder.')).toBeVisible();
  await dlg2.getByRole('button', { name: 'Cancel' }).click();

  await row.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('Kukatpally reminder')).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(f.bad).toEqual([]);
});

test('supervisor views automations read-only without edit controls', async ({ page }) => {
  const f = makeFake();
  await install(page, f, { role: 'supervisor' });

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Campaigns' }).click();
  await page.getByRole('link', { name: 'Automations' }).click();
  await expect(page.getByText('One day before a booking, call with the job Reminder.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New automation' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Switch off' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
});

test('custom actions are configured with secret-once auth and tested with real values showing exact agent output', async ({ page }) => {
  const f = makeFake();
  await install(page, f);

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Connect your system' }).click();
  await expect(page).toHaveURL(/\/app\/settings\/actions$/);
  await expect(page.getByRole('heading', { name: 'Connect your system', level: 2 })).toBeVisible();

  await page.getByRole('button', { name: 'Add connection' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  expect(await page.locator('.pane .pane, .pane-real .pane').count()).toBe(0);
  await dlg.getByLabel('Name key').fill('check_order');
  await dlg.getByLabel('When should the agent use this?').fill('When someone asks where is my order, look up the order.');
  await dlg.getByLabel('Web address').fill('https://shop.example.test/orders/{order_id}');
  await dlg.getByLabel('Auth header').fill('X-Api-Key');
  await dlg.getByLabel('Auth secret').fill('sk_live_secret_123');
  await dlg.getByLabel('Param key 1').fill('order_id');
  await dlg.getByLabel('Param label 1').fill('Order number');
  await dlg.getByRole('button', { name: 'Add parameter' }).click();
  await dlg.getByLabel('Param key 2').fill('cust_ref');
  await dlg.getByLabel('Param label 2').fill('Customer code');
  await dlg.getByLabel('Where param 2 comes from').selectOption('field');
  await dlg.getByLabel('Already noted field key 2').fill('crm_customer_id');
  await dlg.getByLabel('Reply name 1').fill('order_status');
  await dlg.getByLabel('Reply path 1').fill('data.status');
  await dlg.getByRole('button', { name: 'Add reply field' }).click();
  await dlg.getByLabel('Reply name 2').fill('eta');
  await dlg.getByLabel('Reply path 2').fill('data.delivery_date');
  await dlg.getByRole('button', { name: 'Save connection' }).click();

  await expect(page.getByText('check_order')).toBeVisible();
  await expect(page.getByText('Secret saved')).toBeVisible();
  await expect(page.getByText('sk_live_secret_123')).toHaveCount(0);
  expect(await page.locator('.pane .pane, .pane-real .pane').count()).toBe(0);

  // Edit without retyping secret keeps existing secret
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('Auth secret')).toHaveValue('');
  await page.getByRole('dialog').getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => f.actionPatches.length).toBe(1);
  expect(f.actionPatches[0]?.body.auth).toBeNull();
  expect(f.actionSecrets[ACT_1_ID]?.value).toBe('sk_live_secret_123');

  // Test with real values and see exact values the agent would receive (including field-keyed param)
  await page.getByLabel('Order number').fill('ORD-4281');
  await page.getByLabel('Customer code').fill('CUST-99');
  await page.getByRole('button', { name: 'Try it' }).click();
  await expect.poll(() => f.actionTests.length).toBe(1);
  expect(f.actionTests[0]?.body.values).toEqual({ order_id: 'ORD-4281', crm_customer_id: 'CUST-99' });
  await expect(page.getByText('HTTP 200 · 142 ms')).toBeVisible();
  await expect(page.getByText('order_status')).toBeVisible();
  await expect(page.getByText('Order ORD-4281 is out for delivery')).toBeVisible();
  await expect(page.getByText('eta')).toBeVisible();
  await expect(page.getByText('Today 6 pm')).toBeVisible();
  await expect(page.getByText('Nothing else from the reply is used.', { exact: true })).toBeVisible();

  // Failure response shows clear error
  await page.getByLabel('Order number').fill('BAD');
  await page.getByRole('button', { name: 'Try it' }).click();
  await expect(page.getByText('That server took too long to answer.')).toBeVisible();

  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(f.bad).toEqual([]);
});
