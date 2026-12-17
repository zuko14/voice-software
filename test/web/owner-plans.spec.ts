import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import { PlatformOverview, TenantDetail } from '../../src/contracts/api.ts';
import { CreditGrant, CreditHistory, CreditsSummary, GrantResult, OwnerRequestPage, PlanList, PlanSave, PlatformSettings, RequestDecision, RevenuePage, RevenuePatch, RevenuePatched, SubscriptionPatch, CreditAsk }
  from '../../src/contracts/billing.ts';
import { Ok } from '../../src/contracts/common.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

// Plans, credit requests and a client's credits tab, against a faked API shared by an owner browser and a client browser.
// The client's red and green band is the screen of P0-19; here the client's side is checked as what its API says.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-13T09:00:00+05:30';

type Plan = z.infer<typeof PlanList>['items'][number];
type Req = z.infer<typeof OwnerRequestPage>['items'][number];
type Rev = z.infer<typeof RevenuePage>['items'][number];
type Settings = z.infer<typeof PlatformSettings>;

const plan = (n: number, key: string, name: string, price: number, credits: number, clients: number, cost: number | null): Plan => ({ id: id(n), key, name, monthly_price_paise: price, monthly_credits: credits, rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1,
  credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1, limits: { max_concurrent_calls: 10, features: ['campaigns', 'inbound'] }, target_margin_pct: 50, internal_note: '', active: true, clients, updated_at: NOW, cost_per_minute_paise: cost });
const GROWTH = plan(11, 'growth', 'Growth', 999_900, 4000, 14, null);   // nothing measured yet
const STARTER = plan(12, 'starter', 'Starter', 299_900, 1000, 3, 250);   // measured: ₹2.50 a connected minute

type Fake = {
  role: 'owner' | 'support'; plans: Plan[]; requests: Req[]; revenue: Rev[]; settings: Settings; log: { method: string; path: string; key: string | null; body: unknown }[]; bad: string[];
  credits: { monthly_left: number; extra_left: number; alert: 'none' | 'low' | 'zero' }; pausedCampaigns: number; sub: z.infer<typeof SubscriptionPatch>;
};
const request = (n: number, credits: number, name = 'Sea View Clinic', tenant = T1): Req => ({ id: id(n), credits, note: 'Running low before the festival', resume_campaigns: true, status: 'open', granted_credits: null, reply: '', requested_by_name: 'Meena Iyer',
  created_at: NOW, decided_at: null, tenant_id: tenant, tenant_name: name, plan_name: 'Growth', credits_left: 0, used_30d: 3900, suggested_price_paise: 560_000, contact_phone: null, paused_campaigns: 3 });
const invoice = (n: number, over: Partial<Rev> = {}): Rev => ({ id: n, tenant_id: T1, tenant_name: 'Sea View Clinic', kind: 'topup', amount_paise: 560_000, gst_paise: 100_800, on_date: '2026-12-10', invoice_no: `INV-${n}`, payment_ref: null, paid_at: null, canceled_at: null, note: '', ...over });

function fake(role: 'owner' | 'support' = 'owner', o: Partial<Fake> = {}): Fake {
  return { role, plans: [GROWTH, STARTER], requests: [], revenue: [invoice(5), invoice(4, { amount_paise: 299_900, gst_paise: 53_982, paid_at: '2026-12-02T10:00:00+05:30', payment_ref: 'UPI-9', kind: 'subscription', invoice_no: 'INV-4' })],
    settings: { contact_whatsapp: '+919876500000', contact_phone: null, contact_email: 'help@example.test', payment_note: 'Pay by UPI to the number above', low_credit_pct: 15, credit_packs: [{ credits: 500, price_paise: 150_000 }, { credits: 2000, price_paise: 560_000 }] },
    log: [], bad: [], credits: { monthly_left: 0, extra_left: 0, alert: 'zero' }, pausedCampaigns: 3, sub: { auto_renew: true, inbound_zero_mode: 'grace', inbound_grace_credits: 20, resume_after_credits: true }, ...o };
}

const detail = (f: Fake) => ({
  tenant: { id: T1, name: 'Sea View Clinic', slug: 'sea-view-clinic', industry: 'healthcare', status: 'active', kyc_status: 'verified', plan_name: 'Growth', credits_left: f.credits.monthly_left + f.credits.extra_left, credit_alert: f.credits.alert, open_request: false, active_calls: 0, minutes_30d: 120, created_at: NOW,
    money_30d: f.role === 'owner' ? { revenue_paise: 1_000_000, cost_paise: 300_000, margin_pct: 70 } : null },
  limits: { max_concurrent_calls: 10, inbound_reserved_lines: 2, max_daily_calls: 2000, max_agents: 5, max_users: 10, max_leads: 50_000, max_call_seconds: 300, languages: ['en-IN'], features: ['campaigns'], recording_retention_days: 90 },
  subscription: { plan_id: GROWTH.id, plan_name: 'Growth', status: 'active', overrides: {}, cycle_start: '2026-12-01', cycle_end: '2027-01-01', next_plan_id: null, monthly_left: f.credits.monthly_left, extra_left: f.credits.extra_left, reserved: 0,
    monthly_price_paise: 999_900, monthly_credits: 4000, rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1, credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1, ...f.sub },
  numbers: [], users: [], go_live: [] });
const summary = (f: Fake) => ({ plan_name: 'Growth', status: 'active', monthly_price_paise: 999_900, monthly_credits: 4000, monthly_left: f.credits.monthly_left, extra_left: f.credits.extra_left, in_use: 0, available: f.credits.monthly_left + f.credits.extra_left, used_this_month: 4000,
  renews_on: '2027-01-01', next_plan_name: null, alert: f.credits.alert, est_calls_left: null, est_minutes_left: 0, days_left: null,
  terms: { rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1, credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1 },
  limits: detail(f).limits, active_calls: 0, calls_today: 0, contact: { whatsapp: f.settings.contact_whatsapp, phone: f.settings.contact_phone, email: f.settings.contact_email, payment_note: f.settings.payment_note }, packs: f.settings.credit_packs,
  open_request: f.requests.find((r) => r.status === 'open') ?? null });

async function install(page: Page, f: Fake) {
  const send = <S extends z.ZodType>(r: Parameters<typeof json>[0], s: S, data: unknown) => json(r, s.parse(data));
  const handle = async (r: Parameters<typeof json>[0], base: string) => {
    const req = r.request(), method = req.method(), path = new URL(req.url()).pathname.replace(base, ''), q = new URL(req.url()).searchParams;
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, key: req.headers()['idempotency-key'] ?? null, body });
    const need = <S extends z.ZodType>(s: S): z.infer<S> | null => { const x = s.safeParse(body); if (!x.success) { f.bad.push(`${method} ${path}: ${x.error.message}`); return null; } return x.data; };
    const err = (status: number, code: string, message: string) => json(r, { error: { code, message, request_id: 'req-1' } }, status);
    const owner = f.role === 'owner';
    let g;
    const m = (re: RegExp) => re.exec(path);
    if (base === '/api/v1') { // the client's side
      if (method === 'GET' && path === '/credits') return send(r, CreditsSummary, summary(f));
      if (method === 'POST' && path === '/credits/requests') { const b = need(CreditAsk); if (!b) return err(422, 'validation_failed', 'bad'); f.requests.push(request(70 + f.requests.length, b.credits ?? 0)); return json(r, f.requests.at(-1)); }
      return err(404, 'not_found', 'unfaked');
    }
    if (method === 'POST' && /\/plan$|\/decision$|\/credits$/.test(path) && !req.headers()['idempotency-key']) f.bad.push(`${method} ${path}: no idempotency key`);
    if (method === 'GET' && path === '/overview') return send(r, PlatformOverview, { active_calls: 0, capacity: 60, calls_today: 0, minutes_30d: 0, tenants_active: 2, open_requests: f.requests.filter((x) => x.status === 'open').length, low_credits: [], money_month: owner ? { revenue_paise: 1, cost_paise: 1, profit_paise: 0, margin_pct: null } : null, providers: [], workers: [] });
    if (method === 'GET' && path === '/credit-requests') return owner ? send(r, OwnerRequestPage, { items: f.requests, next_cursor: null }) : err(404, 'not_found', 'Not found');
    if (method === 'POST' && (g = m(/^\/credit-requests\/([^/]+)\/decision$/))) {
      const b = need(RequestDecision), rq = f.requests.find((x) => x.id === g![1]); if (!b || !rq) return err(422, 'validation_failed', 'bad');
      if (rq.status !== 'open') return send(r, GrantResult, { added: false, credits_left: f.credits.extra_left, resumed_campaigns: 0 });
      rq.status = b.action === 'approve' ? 'approved' : 'declined';
      if (b.action === 'decline') return send(r, GrantResult, { added: false, credits_left: 0, resumed_campaigns: 0 });
      f.credits = { monthly_left: 0, extra_left: b.credits, alert: 'none' };
      const resumed = f.pausedCampaigns; f.pausedCampaigns = 0;
      return send(r, GrantResult, { added: true, credits_left: b.credits, resumed_campaigns: resumed });
    }
    if (method === 'GET' && path === '/plans') return owner ? send(r, PlanList, { items: f.plans }) : err(404, 'not_found', 'Not found');
    if (method === 'PATCH' && (g = m(/^\/plans\/([^/]+)$/))) {
      const b = need(PlanSave), p = f.plans.find((x) => x.id === g![1]); if (!b || !p) return err(422, 'validation_failed', 'bad');
      Object.assign(p, b);
      return send(r, Ok, { ok: true });
    }
    if (method === 'GET' && path === '/settings') return send(r, PlatformSettings, f.settings);
    if (method === 'PATCH' && path === '/settings') { const b = need(PlatformSettings); if (!b) return err(422, 'validation_failed', 'bad'); f.settings = b; return send(r, Ok, { ok: true }); }
    if (method === 'GET' && (g = m(/^\/tenants\/([^/]+)$/))) return send(r, TenantDetail, detail(f));
    if (method === 'GET' && path === `/tenants/${T1}/credits`) {
      return send(r, CreditHistory, { items: [{ id: 3, at: NOW, kind: 'call', bucket: 'monthly', credits: -3, note: '', call_id: id(900), what: 'Call with Ravi, 2 min 10 s' }, { id: 2, at: NOW, kind: 'monthly_grant', bucket: 'monthly', credits: 4000, note: '', call_id: null, what: 'Monthly credits' }], next_cursor: null });
    }
    if (method === 'POST' && path === `/tenants/${T1}/credits`) {
      const b = need(CreditGrant); if (!b) return err(422, 'validation_failed', 'bad');
      f.credits.extra_left += b.credits;
      return send(r, GrantResult, { added: true, credits_left: f.credits.monthly_left + f.credits.extra_left, resumed_campaigns: 0 });
    }
    if (method === 'PATCH' && path === `/tenants/${T1}/subscription`) { const b = need(SubscriptionPatch); if (!b) return err(422, 'validation_failed', 'bad'); Object.assign(f.sub, b); return send(r, Ok, { ok: true }); }
    if (method === 'GET' && path === '/revenue') return owner ? send(r, RevenuePage, { items: f.revenue.filter((x) => !q.get('tenant_id') || x.tenant_id === q.get('tenant_id')), next_cursor: null }) : err(404, 'not_found', 'Not found');
    if (method === 'PATCH' && (g = m(/^\/revenue\/(\d+)$/))) {
      const b = need(RevenuePatch), row = f.revenue.find((x) => x.id === Number(g![1])); if (!b || !row) return err(422, 'validation_failed', 'bad');
      if (b.paid) row.paid_at = NOW;
      if (b.canceled) { row.canceled_at = NOW; row.note = b.note ?? ''; }
      return send(r, RevenuePatched, { ok: true, note: b.canceled ? 'The credits stay with the client. Cancelling an invoice never takes them back.' : '' });
    }
    return err(404, 'not_found', `unfaked ${method} ${path}`);
  };
  await page.route('**/api/v1/owner/**', (r) => handle(r, '/api/v1/owner'));
  await page.route('**/api/v1/credits**', (r) => handle(r, '/api/v1'));
}

async function ownerIn(page: Page, f: Fake, role: 'owner' | 'support' = 'owner') {
  await boot(page, world({ platform_role: role, memberships: [], factor: true }));
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await page.getByLabel('6-digit code').fill('123456');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page).toHaveURL(/\/owner$/);
}
const posts = (f: Fake, re: RegExp) => f.log.filter((l) => l.method !== 'GET' && re.test(l.path));

// ---------- requests: two browsers ----------
test('a client asks, the owner sees it in under 3 s without reloading, one click approves once, and the client is out of the red', async ({ page, browser, baseURL }) => {
  const f = fake();
  await ownerIn(page, f);
  await expect(page.getByText('No one is waiting for credits.')).toBeVisible();

  const ctx = await browser.newContext({ baseURL: baseURL!, locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
  const client = await ctx.newPage();
  await boot(client, world({ memberships: [club(T1, 'Sea View Clinic')] }));
  await install(client, f);
  await client.goto('/login');
  await signIn(client);
  await expect(client).toHaveURL(/\/app$/);
  expect((await client.evaluate(() => fetch('/api/v1/credits').then((r) => r.json()))).alert).toBe('zero');   // red

  const asked = Date.now();
  await client.evaluate(() => fetch('/api/v1/credits/requests', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credits: 2000, note: 'Running low', resume_campaigns: true }) }));
  await expect(page.getByRole('link', { name: 'Sea View Clinic' })).toBeVisible({ timeout: 3000 });
  expect(Date.now() - asked).toBeLessThan(3000);

  await page.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Credits to give')).toHaveValue('2000');
  await expect(dialog.getByLabel('Price in rupees, before GST')).toHaveValue('5600');           // from the pack they chose
  await expect(dialog.getByLabel('GST in rupees')).toHaveValue('1008');                         // 18% filled in
  await dialog.getByLabel('Price in rupees, before GST').fill('5000');
  await expect(dialog.getByLabel('GST in rupees')).toHaveValue('900');                          // follows the price until it is changed by hand
  await dialog.getByLabel('GST in rupees').fill('800');
  await dialog.getByLabel('Price in rupees, before GST').fill('5600');
  await expect(dialog.getByLabel('GST in rupees')).toHaveValue('800');
  await dialog.getByLabel('Payment reference').fill('UPI-1234');
  await dialog.getByRole('button', { name: 'Give credits' }).dblclick();                        // pressed twice, fast
  await expect(page.getByText('Approved. 3 campaigns are running again.')).toBeVisible();
  expect(posts(f, /decision$/)).toHaveLength(1);
  expect(posts(f, /decision$/)[0]).toMatchObject({ body: { action: 'approve', credits: 2000, amount_paise: 560_000, gst_paise: 80_000, payment_ref: 'UPI-1234' } });

  const after = await client.evaluate(() => fetch('/api/v1/credits').then((r) => r.json()));
  expect(after.alert).toBe('none');                                                              // green
  expect(f.pausedCampaigns).toBe(0);
  await expect(page.getByText('No one is waiting for credits.')).toBeVisible();
  expect(f.bad).toEqual([]);
  await ctx.close();
});

// ---------- plans ----------
test('Plans: requests on top, one card per plan, the editor shows price per minute, our cost and margin while typing, and saving says who keeps old terms', async ({ page }) => {
  const f = fake('owner', { requests: [request(60, 2000)] });
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Plans' }).click();
  await expect(page.getByRole('heading', { name: 'Plans', level: 1 })).toBeVisible();
  const heads = await page.getByRole('heading').allTextContents();
  expect(heads.indexOf('Credit requests')).toBeGreaterThan(-1);
  expect(heads.indexOf('Credit requests')).toBeLessThan(heads.indexOf('Growth'));                // requests above the plans

  const growth = page.getByRole('listitem').filter({ hasText: 'Growth' });
  await expect(growth).toContainText('₹9,999 a month');
  await expect(growth).toContainText('4,000 credits a month');
  await expect(growth).toContainText('One credit buys 30 seconds');
  await expect(growth).toContainText('10 lines');
  await expect(growth).toContainText('14 clients have this plan');

  await growth.getByRole('button', { name: 'Edit plan' }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Client pays ₹5.00 a minute')).toBeVisible();                     // 9,999 ÷ 4,000 credits × 2 credits a minute
  await expect(dialog.getByText('No measured cost yet. This uses the planning estimate of ₹1.61 a minute.')).toBeVisible();
  await expect(dialog.getByText('We keep 68% if every credit is used')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('listitem').filter({ hasText: 'Starter' }).getByRole('button', { name: 'Edit plan' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Our cost ₹2.50 a minute, measured over the last 30 days')).toBeVisible();
  await expect(dialog.getByText('We keep 58% if every credit is used')).toBeVisible();
  await expect(dialog.getByText(/You planned/)).toHaveCount(0);                                   // above the target, no warning
  await dialog.getByLabel('Monthly price (₹)').fill('2000');
  await expect(dialog.getByText('Client pays ₹4.00 a minute')).toBeVisible();
  await expect(dialog.getByText('At this price you keep 38%. You planned 50%.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save plan' }).click();
  await expect(page.getByText('Saved. 3 clients keep their old price and credits until you change them.')).toBeVisible();
  expect(posts(f, /^\/plans\//)[0]).toMatchObject({ body: { key: 'starter', name: 'Starter', monthly_price_paise: 200_000, monthly_credits: 1000, target_margin_pct: 50, limits: { max_concurrent_calls: 10 } } });
  expect(f.bad).toEqual([]);
});

test('Plans: settings change the packs, the contact details clients see, the payment note and the low limit', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Plans' }).click();
  await expect(page.getByLabel('Pack 2 credits')).toHaveValue('2000');
  await expect(page.getByLabel('Pack 2 price (₹)')).toHaveValue('5600');
  await page.getByLabel('Warn clients when credits fall below (% of the month)').fill('20');
  await page.getByLabel('Pack 3 credits').fill('5000');
  await page.getByLabel('Pack 3 price (₹)').fill('12500');
  await page.getByLabel('Email clients see').fill('');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  expect(posts(f, /^\/settings$/)[0]!.body).toMatchObject({ low_credit_pct: 20, contact_email: null, contact_whatsapp: '+919876500000', credit_packs: [{ credits: 500, price_paise: 150_000 }, { credits: 2000, price_paise: 560_000 }, { credits: 5000, price_paise: 1_250_000 }] });
  expect(f.bad).toEqual([]);
});

// ---------- one client's credits ----------
test('Client credits tab: balance, history, invoices (mark as paid, cancel with a reason), giving credits and the rules', async ({ page }) => {
  const f = fake('owner', { credits: { monthly_left: 1200, extra_left: 300, alert: 'low' } });
  await ownerIn(page, f);
  await page.goto(`/owner/clients/${T1}`);
  await page.getByRole('tab', { name: 'Credits' }).click();
  await expect(page.getByText('1,200 monthly credits left of 4,000. 300 extra credits left.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Call with Ravi, 2 min 10 s' })).toContainText('−3');

  const unpaid = page.getByRole('row').filter({ hasText: 'INV-5' });
  await expect(unpaid).toContainText('Not paid');
  await expect(page.getByRole('row').filter({ hasText: 'INV-4' })).toContainText('Paid');
  await unpaid.getByRole('button', { name: 'Mark as paid' }).click();
  await expect(unpaid).toContainText('Paid');
  expect(posts(f, /^\/revenue\/5$/)[0]!.body).toEqual({ paid: true });

  await unpaid.getByRole('button', { name: 'Cancel invoice' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Cancel invoice' }).click();                            // no reason yet
  await expect(dialog.getByText('Write a reason of at least 5 characters.')).toBeVisible();
  expect(posts(f, /^\/revenue\/5$/)).toHaveLength(1);
  await dialog.getByLabel('Why is it canceled?').fill('Sent twice by mistake');
  await dialog.getByRole('button', { name: 'Cancel invoice' }).click();
  await expect(page.getByText('The credits stay with the client. Cancelling an invoice never takes them back.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'INV-5' })).toContainText('Canceled');
  expect(posts(f, /^\/revenue\/5$/)[1]!.body).toEqual({ canceled: true, note: 'Sent twice by mistake' });

  await page.getByRole('button', { name: 'Give credits' }).click();
  const give = page.getByRole('dialog');
  await give.getByLabel('Credits').fill('500');
  await give.getByLabel('Price in rupees, before GST').fill('2800');
  await expect(give.getByLabel('GST in rupees')).toHaveValue('504');
  await give.getByRole('button', { name: 'Give credits' }).click();
  await expect(give.getByText('A purchase needs an invoice number or a payment reference.')).toBeVisible();
  expect(posts(f, /credits$/)).toHaveLength(0);
  await give.getByLabel('Invoice number').fill('INV-9');
  await give.getByRole('button', { name: 'Give credits' }).dblclick();
  await expect(page.getByText('Added. 2,000 credits left now.')).toBeVisible();
  expect(posts(f, /credits$/)).toHaveLength(1);
  expect(posts(f, /credits$/)[0]!.body).toMatchObject({ kind: 'topup', credits: 500, amount_paise: 280_000, gst_paise: 50_400, invoice_no: 'INV-9', paid: false });

  await page.getByLabel('Renew every month by itself').uncheck();
  await page.getByLabel('When credits run out, play the message').check();
  await page.getByLabel('Restart paused campaigns when credits are added').uncheck();
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Rules saved.')).toBeVisible();
  expect(posts(f, /subscription$/)[0]!.body).toEqual({ auto_renew: false, inbound_zero_mode: 'message', inbound_grace_credits: 20, resume_after_credits: false });
  expect(f.bad).toEqual([]);
});

test('Client credits tab: support sees the balance and history, but no invoices, no giving and no rules', async ({ page }) => {
  const f = fake('support', { credits: { monthly_left: 1200, extra_left: 300, alert: 'low' } });
  await ownerIn(page, f, 'support');
  await page.goto(`/owner/clients/${T1}`);
  await page.getByRole('tab', { name: 'Credits' }).click();
  await expect(page.getByText('1,200 monthly credits left of 4,000. 300 extra credits left.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Call with Ravi, 2 min 10 s' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Give credits' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save rules' })).toHaveCount(0);
  await expect(page.getByText('INV-5')).toHaveCount(0);
  expect(f.log.filter((l) => /revenue|\/plans|settings/.test(l.path))).toEqual([]);
  expect(f.bad).toEqual([]);
});
