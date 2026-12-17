import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import { AuditPage, ComplianceRulePatch, MemberInvite, MemberPatch, NumberCreate, NumberPatch, NumberRow, PlatformOverview, SupportSession, SupportSessionCreate, TelephonyAccountCreate,
  TelephonyAccountRow, TenantCreate, TenantCreated, TenantDetail, TenantPage, TenantPatch } from '../../src/contracts/api.ts';
import { GrantResult, OwnerRequestPage, PlanAssign, PlanAssigned, PlanList, RequestDecision } from '../../src/contracts/billing.ts';
import { Created, Ok } from '../../src/contracts/common.ts';
import { boot, club, json, signIn, world } from './world.ts';

// The owner panel against a faked API. Every request body is checked against its contract, every reply is built to match its contract, and made-up people only.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-13T09:00:00+05:30';
const TODAY = new Date().toISOString().slice(0, 10);
const TOKEN = 'S3cretTokenValue0123456789ZZ';
const ACC = id(900), POOL140 = id(701), POOL1600 = id(702);
const DEFAULTS = { max_concurrent_calls: 2, inbound_reserved_lines: 0, max_daily_calls: 500, max_agents: 2, max_users: 3, max_leads: 10000, max_call_seconds: 300, languages: ['en-IN', 'te-IN', 'hi-IN'], features: ['campaigns', 'inbound', 'ocr'], recording_retention_days: 90 };

type Limits = z.infer<typeof TenantDetail>['limits'];
type Plan = z.infer<typeof PlanList>['items'][number];
type Num = z.infer<typeof NumberRow>;
type FakeTenant = { id: string; name: string; slug: string; industry: string; status: string; kyc_status: string; dlt: string | null; plan: Plan | null; overrides: Record<string, unknown>; limits: Limits; credits_left: number; revenue: number; cost: number; started?: string;
  users: { user_id: string; email: string; full_name: string; role: 'admin'; disabled: boolean }[] };
type Fake = {
  role: 'owner' | 'support'; tenants: FakeTenant[]; plans: Plan[]; numbers: Num[]; accounts: z.infer<typeof TelephonyAccountRow>[]; requests: z.infer<typeof OwnerRequestPage>['items']; audit: z.infer<typeof AuditPage>['items'];
  rules: Record<string, unknown>[]; log: { method: string; path: string; tenant: string | null; body: unknown }[]; bad: string[];
  delayTenants: number; failTenants: number; denyAudit: boolean; created: z.infer<typeof TenantCreate> | null;
};

const plan = (n: number, key: string, name: string, price: number, credits: number, limits: Plan['limits']): Plan => ({ id: id(n), key, name, monthly_price_paise: price, monthly_credits: credits, rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1,
  credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1, limits, target_margin_pct: 50, internal_note: '', active: true, clients: 0, updated_at: NOW, cost_per_minute_paise: null });
const GROWTH = plan(11, 'growth', 'Growth', 999_900, 4000, { max_concurrent_calls: 10, inbound_reserved_lines: 2, max_daily_calls: 2000, max_agents: 5, max_users: 10, max_leads: 50_000, features: ['campaigns', 'inbound', 'ocr', 'whatsapp', 'sms'] });
const STARTER = plan(12, 'starter', 'Starter', 299_900, 1000, { max_concurrent_calls: 2, max_daily_calls: 300, max_agents: 2, max_users: 3, max_leads: 5000, features: ['campaigns', 'inbound', 'ocr'] });
const number = (n: number, e164: string, series: Num['series'], tenant: string | null = null): Num => ({ id: id(n), telephony_account_id: ACC, tenant_id: tenant, e164, series, purpose: series === '140' ? 'promotional' : 'service', a2p_declared_at: null, carrier_dnd_scrub: false, status: 'active', inbound_agent_id: null, transfer_to_e164: null });
const existing = (): FakeTenant => ({ id: id(1), name: 'Sea View Clinic', slug: 'sea-view-clinic', industry: 'healthcare', status: 'active', kyc_status: 'verified', dlt: 'DLT100', plan: GROWTH, overrides: {}, limits: { ...DEFAULTS, ...GROWTH.limits } as Limits, credits_left: 3100,
  revenue: 12_500_000, cost: 4_000_000, users: [{ user_id: id(51), email: 'meena@example.test', full_name: 'Meena Iyer', role: 'admin', disabled: false }] });

function fake(role: 'owner' | 'support' = 'owner', o: Partial<Fake> = {}): Fake {
  return { role, tenants: [existing()], plans: [GROWTH, STARTER], numbers: [number(701, '+911401234567', '140'), number(702, '+911600123456', '1600')], requests: [], audit: [], log: [], bad: [], delayTenants: 0, failTenants: 0, denyAudit: false, created: null,
    accounts: [{ id: ACC, tenant_id: null, label: 'Plivo main', auth_id: 'MAAAAAAAAAAAAAAAAAAA', max_concurrent_calls: 50, calls_per_second: 5, series_max: { '140': 20 }, key_hint: TOKEN.slice(-4), active_calls: 0, paused_until: null, amount_currency: 'INR',
      application_urls: { answer_url: 'https://api.example.test/hooks/plivo/answer/abc', hangup_url: 'https://api.example.test/hooks/plivo/hangup/abc' } }],
    rules: [{ purpose: 'promotional', earliest: '09:00', latest: '21:00', allowed_series: ['140'], requires_a2p_declaration: true, inquiry_valid_days: 0, dnd_valid_days: 30, max_attempts_per_day: 3, source_note: 'TRAI rules, December 2025', updated_at: NOW }],
    ...o };
}

const goLive = (f: Fake, t: FakeTenant) => {
  const mine = f.numbers.filter((n) => n.tenant_id === t.id);
  const row = (key: 'kyc' | 'dlt_entity' | 'number' | 'a2p_declared' | 'credits' | 'live_agent' | 'test_call', done: boolean, hint: string) => ({ key, done, hint });
  return [row('kyc', t.kyc_status === 'verified', 'Mark identity as verified'), row('dlt_entity', !!t.dlt, 'Save the DLT entity id'), row('number', mine.some((n) => n.series === '140'), 'Assign a 140 number'),
    row('a2p_declared', mine.some((n) => n.a2p_declared_at), 'Record the date of the declaration'), row('credits', !!t.plan && t.credits_left > 0, 'Start a plan'), row('live_agent', false, 'The client publishes an agent'), row('test_call', false, 'Make a test call')];
};
const tenantRow = (f: Fake, t: FakeTenant) => ({ id: t.id, name: t.name, slug: t.slug, industry: t.industry, status: t.status, kyc_status: t.kyc_status, plan_name: t.plan?.name ?? null, credits_left: t.credits_left, credit_alert: 'none', open_request: false, active_calls: 0, minutes_30d: 120,
  created_at: NOW, money_30d: f.role === 'owner' ? { revenue_paise: t.revenue, cost_paise: t.cost, margin_pct: t.revenue ? 68 : null } : null });
const subscription = (t: FakeTenant, started: string) => t.plan && ({ plan_id: t.plan.id, plan_name: t.plan.name, status: 'active', overrides: t.overrides, cycle_start: started, cycle_end: '2027-01-12', next_plan_id: null, monthly_left: t.credits_left, extra_left: 0, reserved: 0,
  monthly_price_paise: t.plan.monthly_price_paise, monthly_credits: t.plan.monthly_credits, rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1, credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1,
  auto_renew: true, inbound_zero_mode: 'grace', inbound_grace_credits: 0, resume_after_credits: true });
const detail = (f: Fake, t: FakeTenant) => ({ tenant: tenantRow(f, t), limits: t.limits, subscription: subscription(t, t.started ?? '2026-12-01'),
  numbers: f.numbers.filter((n) => n.tenant_id === t.id), users: t.users.map((u) => ({ ...u, phone_e164: null, available_for_transfer: false })), go_live: goLive(f, t) });
const overview = (f: Fake) => ({ active_calls: 3, capacity: 60, calls_today: 210, minutes_30d: 5400, tenants_active: 4, open_requests: f.requests.filter((r) => r.status === 'open').length, low_credits: [{ tenant_id: id(1), name: 'Sea View Clinic', credits_left: 240, alert: 'low' }],
  money_month: f.role === 'owner' ? { revenue_paise: 18_400_000, cost_paise: 6_130_000, profit_paise: 12_270_000, margin_pct: 67 } : null,
  providers: [{ name: 'Sarvam', state: 'ok', p95_ms: 410, error_rate: 0 }, { name: 'Deepgram', state: 'ok', p95_ms: 220, error_rate: 0 }, { name: 'OpenRouter', state: 'degraded', p95_ms: 1900, error_rate: 0.02 }, { name: 'Plivo', state: 'ok', p95_ms: null, error_rate: 0 }],
  workers: [{ worker_id: 'w-1', service: 'voice', active_calls: 3, capacity: 30, draining: false, seen_at: NOW }],
  alerts: [{ key: 'queue:dead_jobs', severity: 'page', text: '2 dead job(s) in job_queue need attention', started_at: NOW }] });
const request = (n: number, tenant: string, name: string, credits: number): z.infer<typeof OwnerRequestPage>['items'][number] => ({ id: id(n), credits, note: 'Running low before the festival', resume_campaigns: true, status: 'open', granted_credits: null, reply: '', requested_by_name: 'Meena Iyer',
  created_at: NOW, decided_at: null, tenant_id: tenant, tenant_name: name, plan_name: 'Growth', credits_left: 40, used_30d: 3900, suggested_price_paise: 560_000, contact_phone: null, paused_campaigns: 3 });

async function install(page: Page, f: Fake) {
  await page.route('**/api/v1/owner/**', async (r) => {
    const req = r.request(), method = req.method(), path = new URL(req.url()).pathname.replace('/api/v1/owner', ''), q = new URL(req.url()).searchParams;
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, tenant: req.headers()['x-tenant-id'] ?? null, body });
    const send = <S extends z.ZodType>(s: S, data: unknown) => json(r, s.parse(data));
    const need = <S extends z.ZodType>(s: S): z.infer<S> | null => { const x = s.safeParse(body); if (!x.success) { f.bad.push(`${method} ${path}: ${x.error.message}`); return null; } return x.data; };
    const err = (status: number, code: string, message: string) => json(r, { error: { code, message, request_id: 'req-1' } }, status);
    const ownerOnly = f.role === 'owner';
    if (!ownerOnly && method !== 'GET' && !path.startsWith('/support-sessions')) return err(403, 'forbidden', 'Only the owner can do this');
    if (method === 'POST' && (path === '/tenants' || /\/plan$|\/decision$/.test(path)) && !req.headers()['idempotency-key']) f.bad.push(`${method} ${path}: no idempotency key`);
    const m = (re: RegExp) => re.exec(path);
    const tenant = (tid: string | undefined) => f.tenants.find((t) => t.id === tid);

    if (method === 'GET' && path === '/overview') return send(PlatformOverview, overview(f));
    if (method === 'GET' && path === '/tenants') {
      if (f.delayTenants) await new Promise((x) => setTimeout(x, f.delayTenants));
      if (f.failTenants > 0) { f.failTenants--; return err(500, 'internal_error', 'Something did not work'); }
      const all = f.tenants.map((t) => tenantRow(f, t)), at = Number(q.get('cursor') ?? 0), size = Number(q.get('limit') ?? 50);
      return send(TenantPage, { items: all.slice(at, at + size), next_cursor: at + size < all.length ? String(at + size) : null });
    }
    if (method === 'POST' && path === '/tenants') {
      const b = need(TenantCreate); if (!b) return err(422, 'validation_failed', 'bad');
      f.created = b;
      const p = f.plans.find((x) => x.id === b.plan_id) ?? null, ov = b.plan_overrides;
      const t: FakeTenant = { id: id(100 + f.tenants.length), name: b.name, slug: b.slug, industry: b.industry, status: 'onboarding', kyc_status: 'pending', dlt: null, plan: p, overrides: ov, limits: { ...DEFAULTS, ...p?.limits, ...ov.limits } as Limits, credits_left: p ? (ov.monthly_credits ?? p.monthly_credits) : 0,
        revenue: 0, cost: 0, users: [{ user_id: id(200 + f.tenants.length), email: b.admin.email, full_name: b.admin.full_name, role: 'admin', disabled: false }] };
      f.tenants.push(t);
      return send(TenantCreated, { tenant_id: t.id, admin_user_id: t.users[0]!.user_id, invite_sent: true });
    }
    let g;
    if (method === 'GET' && (g = m(/^\/tenants\/([^/]+)$/))) { const t = tenant(g[1]); return t ? send(TenantDetail, detail(f, t)) : err(404, 'not_found', 'Not found'); }
    if (method === 'PATCH' && (g = m(/^\/tenants\/([^/]+)$/))) {
      const b = need(TenantPatch), t = tenant(g[1]); if (!b || !t) return err(422, 'validation_failed', 'bad');
      if (b.status) t.status = b.status; if (b.kyc_status) t.kyc_status = b.kyc_status; if (b.dlt_entity_id !== undefined) t.dlt = b.dlt_entity_id;
      return send(Ok, { ok: true });
    }
    if (method === 'POST' && (g = m(/^\/tenants\/([^/]+)\/plan$/))) {
      const b = need(PlanAssign), t = tenant(g[1]); if (!b || !t) return err(422, 'validation_failed', 'bad');
      t.plan = f.plans.find((x) => x.id === b.plan_id)!; t.overrides = b.overrides; t.limits = { ...DEFAULTS, ...t.plan.limits, ...b.overrides.limits } as Limits; t.credits_left = t.plan.monthly_credits; t.started = TODAY;
      return send(PlanAssigned, { result: 'started' });
    }
    if (method === 'POST' && (g = m(/^\/tenants\/([^/]+)\/admins$/))) {
      const b = need(MemberInvite), t = tenant(g[1]); if (!b || !t) return err(422, 'validation_failed', 'bad');
      t.users.push({ user_id: id(300 + t.users.length), email: b.email, full_name: b.full_name, role: 'admin', disabled: false });
      return send(Created, { id: t.users.at(-1)!.user_id });
    }
    if (method === 'PATCH' && (g = m(/^\/tenants\/([^/]+)\/members\/([^/]+)$/))) {
      const b = need(MemberPatch), u = tenant(g[1])?.users.find((x) => x.user_id === g![2]); if (!b || !u) return err(422, 'validation_failed', 'bad');
      if (b.disabled !== undefined) u.disabled = b.disabled;
      return send(Ok, { ok: true });
    }
    if (method === 'GET' && path === '/plans') return ownerOnly ? send(PlanList, { items: f.plans }) : err(404, 'not_found', 'Not found');
    if (method === 'GET' && path === '/numbers') return json(r, z0(NumberRow, f.numbers));
    if (method === 'POST' && path === '/numbers') {
      const b = need(NumberCreate); if (!b) return err(422, 'validation_failed', 'bad');
      f.numbers.push({ ...number(710 + f.numbers.length, b.e164, b.series), purpose: b.purpose, telephony_account_id: b.telephony_account_id });
      return send(Created, { id: f.numbers.at(-1)!.id });
    }
    if (method === 'PATCH' && (g = m(/^\/numbers\/([^/]+)$/))) {
      const b = need(NumberPatch), n = f.numbers.find((x) => x.id === g![1]); if (!b || !n) return err(422, 'validation_failed', 'bad');
      Object.assign(n, b);
      return send(Ok, { ok: true });
    }
    if (method === 'GET' && path === '/telephony-accounts') return json(r, f.accounts.map((a) => TelephonyAccountRow.parse(a)));
    if (method === 'POST' && path === '/telephony-accounts') {
      const b = need(TelephonyAccountCreate); if (!b) return err(422, 'validation_failed', 'bad');
      const { auth_token, ...rest } = b;
      const row = { ...rest, id: id(910 + f.accounts.length), key_hint: auth_token.slice(-4), active_calls: 0, paused_until: null, amount_currency: null, application_urls: { answer_url: 'https://api.example.test/hooks/plivo/answer/new', hangup_url: 'https://api.example.test/hooks/plivo/hangup/new' } };
      f.accounts.push(TelephonyAccountRow.parse(row));
      return json(r, TelephonyAccountRow.parse(row));
    }
    if (method === 'POST' && path === '/support-sessions') { const b = need(SupportSessionCreate); if (!b) return err(422, 'validation_failed', 'bad'); return send(SupportSession, { id: id(800), tenant_id: b.tenant_id, expires_at: '2099-01-01T00:00:00Z' }); }
    if (method === 'DELETE' && path.startsWith('/support-sessions/')) return send(Ok, { ok: true });
    if (method === 'GET' && path === '/compliance-rules') return json(r, { items: f.rules });
    if (method === 'PATCH' && (g = m(/^\/compliance-rules\/([^/]+)$/))) {
      const b = need(ComplianceRulePatch); if (!b) return err(422, 'validation_failed', 'bad');
      Object.assign(f.rules.find((x) => x.purpose === g![1])!, b);
      return json(r, { ok: true, affected_campaigns: 3 });
    }
    if (method === 'GET' && path === '/audit') return f.denyAudit ? err(403, 'forbidden', 'You do not have access') : send(AuditPage, { items: f.audit, next_cursor: null });
    if (method === 'GET' && path === '/credit-requests') return ownerOnly ? send(OwnerRequestPage, { items: f.requests, next_cursor: null }) : err(404, 'not_found', 'Not found');
    if (method === 'POST' && (g = m(/^\/credit-requests\/([^/]+)\/decision$/))) {
      const b = need(RequestDecision), rq = f.requests.find((x) => x.id === g![1]); if (!b || !rq) return err(422, 'validation_failed', 'bad');
      rq.status = b.action === 'approve' ? 'approved' : 'declined';
      return send(GrantResult, { added: true, credits_left: 2040, resumed_campaigns: 3 });
    }
    return err(404, 'not_found', `unfaked ${method} ${path}`);
  });
}
const z0 = <S extends z.ZodType>(s: S, rows: unknown[]) => rows.map((x) => s.parse(x)); // these two lists are plain arrays in doc 06

async function ownerIn(page: Page, f: Fake, role: 'owner' | 'support' = 'owner') {
  const w = world({ platform_role: role, memberships: [], factor: true });
  await boot(page, w);
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await page.getByLabel('6-digit code').fill('123456');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page).toHaveURL(/\/owner$/);
}
const mutations = (f: Fake) => f.log.filter((l) => l.method !== 'GET');

// ---------- create a client ----------
test('creates a client on Growth with 12 lines and Telugu + Hindi, assigns a 140 number, the go-live list changes, and the new admin never sees /owner', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Clients' }).click();
  await page.getByRole('link', { name: 'New client' }).click();
  await expect(page.getByRole('heading', { name: 'New client', level: 1 })).toBeVisible();

  await page.getByLabel('Business name').fill('Lakeview Dental');
  await page.getByLabel('Industry').selectOption('healthcare');
  await page.getByLabel('Admin name').fill('Ravi Teja');
  await page.getByLabel('Admin email').fill('ravi@lakeview.example.test');
  await page.getByLabel('Admin phone').fill('+919876543210');
  await page.getByLabel('Choose a plan').selectOption(GROWTH.id);
  await expect(page.getByLabel('Lines (calls at the same time)')).toHaveValue('10');         // the plan fills the values
  await expect(page.getByText('only for this client')).toHaveCount(0);
  await page.getByLabel('Lines (calls at the same time)').fill('12');
  await page.getByLabel('Telugu').check();
  await page.getByLabel('Hindi').check();
  await page.getByLabel('English').uncheck();
  await page.getByLabel('Default language').selectOption('te-IN');
  await expect(page.getByText('only for this client')).toHaveCount(2);                          // lines and languages, nothing else
  await page.getByRole('button', { name: 'Create client' }).click();

  await expect(page.getByRole('heading', { name: 'Lakeview Dental', level: 1 })).toBeVisible();
  expect(f.created).toMatchObject({ name: 'Lakeview Dental', slug: 'lakeview-dental', plan_id: GROWTH.id, default_language: 'te-IN', plan_overrides: { limits: { max_concurrent_calls: 12, languages: ['te-IN', 'hi-IN'] } } });
  expect(Object.keys(f.created!.plan_overrides)).toEqual(['limits']);                          // only what changed is sent
  expect(Object.keys(f.created!.plan_overrides.limits!)).toEqual(['max_concurrent_calls', 'languages']);

  const step = (name: string) => page.getByRole('listitem').filter({ hasText: name });
  await expect(step('Number assigned')).toContainText('To do');
  await expect(step('Plan and credits')).toContainText('Done');
  await page.getByRole('tab', { name: 'Numbers' }).click();
  await page.getByLabel('Number from the pool').selectOption(POOL140);
  await page.getByRole('button', { name: 'Assign number' }).click();
  await page.getByRole('tab', { name: 'Summary' }).click();
  await expect(step('Number assigned')).toContainText('Done');                                 // the list changed

  await page.getByRole('tab', { name: 'Plan and limits' }).click();
  await expect(page.getByLabel('Lines (calls at the same time)')).toHaveValue('12');
  await expect(page.getByText('only for this client')).toHaveCount(2);

  await page.getByRole('tab', { name: 'Summary' }).click();                                     // DLT and identity details
  await page.getByRole('button', { name: 'Identity and DLT' }).click();
  await page.getByLabel('DLT entity id').fill('DLT4455');
  await page.getByLabel('Why are you changing this?').fill('Papers received');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(step('DLT entity id')).toContainText('Done');

  // the admin who was just invited signs in somewhere else: no /owner
  const other = await page.context().newPage();
  await boot(other, world({ email: 'ravi@lakeview.example.test', full_name: 'Ravi Teja', memberships: [club(f.tenants.at(-1)!.id, 'Lakeview Dental')] }));
  await other.goto('/login');
  await signIn(other);
  await other.goto('/owner');
  await expect(other).toHaveURL(/\/app$/);
  await expect(other.getByRole('link', { name: 'Clients' })).toHaveCount(0);
  await other.close();
  expect(f.bad).toEqual([]);
});

test('"Start later" shows the plan as not started; Start begins the month today', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.goto('/owner/clients/new');
  await page.getByLabel('Business name').fill('Harbour Realty');
  await page.getByLabel('Admin name').fill('Kiran Rao');
  await page.getByLabel('Admin email').fill('kiran@harbour.example.test');
  await page.getByLabel('Choose a plan').selectOption(STARTER.id);
  await page.getByLabel('Start later').check();
  await page.getByRole('button', { name: 'Create client' }).click();
  await expect(page.getByRole('heading', { name: 'Harbour Realty', level: 1 })).toBeVisible();
  expect(f.created?.plan_id).toBeNull();                                                        // not started: no invoice, no real calls
  await expect(page.getByText('Plan not started')).toBeVisible();
  await page.getByRole('tab', { name: 'Plan and limits' }).click();
  await expect(page.getByText('Plan not started')).toBeVisible();
  await page.getByLabel('Choose a plan').selectOption(STARTER.id);
  await page.getByRole('button', { name: 'Start plan today' }).click();
  await expect(page.getByText('Plan not started')).toHaveCount(0);
  await expect(page.getByText(`Started ${TODAY}`)).toBeVisible();
  expect(f.log.find((l) => l.path.endsWith('/plan'))?.body).toEqual({ plan_id: STARTER.id, overrides: {}, when: 'now' });
  expect(f.bad).toEqual([]);
});

// ---------- numbers ----------
test('the Plivo answer and hang-up addresses have copy buttons, and the auth token is never shown again', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = fake();
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Numbers' }).click();
  await expect(page.getByRole('heading', { name: 'Numbers', level: 1 })).toBeVisible();
  await expect(page.getByText('In the pool').first()).toBeVisible();
  await expect(page.getByText(`Token ending ${TOKEN.slice(-4)}`)).toBeVisible();
  await page.getByRole('button', { name: 'Copy answer address' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.example.test/hooks/plivo/answer/abc');
  await page.getByRole('button', { name: 'Copy hang-up address' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.example.test/hooks/plivo/hangup/abc');

  await page.getByRole('button', { name: 'Add Plivo account' }).click();
  await page.getByLabel('Label').fill('Plivo second');
  await page.getByLabel('Auth ID').fill('MBBBBBBBBBBBBBBBBBBB');
  await page.getByLabel('Auth token').fill(TOKEN);
  await page.getByLabel('Lines Plivo agreed to').fill('30');
  await page.getByLabel('Calls per second Plivo agreed to').fill('3');
  await page.getByRole('button', { name: 'Save account' }).click();
  await expect(page.getByText('Plivo second')).toBeVisible();
  await expect(page.getByText(`Token ending ${TOKEN.slice(-4)}`)).toHaveCount(2);
  expect(await page.content()).not.toContain(TOKEN);                                            // typed once, never shown or kept on the page
  await expect(page.getByLabel('Auth token')).toHaveCount(0);
  expect(f.bad).toEqual([]);
});

// ---------- support ----------
test('support sees no money and none of the owner-only actions', async ({ page }) => {
  const f = fake('support', { requests: [request(60, id(1), 'Sea View Clinic', 2000)] });
  await ownerIn(page, f, 'support');
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  await expect(page.getByText('Money this month')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Credit requests' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Plans' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Clients' }).click();
  await expect(page.getByRole('link', { name: 'Sea View Clinic' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Money (30 days)' })).toHaveCount(0);
  await expect(page.getByText('₹1,25,000')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'New client' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Sea View Clinic' }).click();
  await expect(page.getByRole('heading', { name: 'Sea View Clinic', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Money' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Suspend' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View as client' })).toBeVisible();             // support may look, with a reason
  expect(f.log.filter((l) => /credit-requests|revenue|\/plans/.test(l.path))).toEqual([]);      // it never even asks
  expect(f.bad).toEqual([]);
});

// ---------- suspend ----------
test('suspending asks for the name of the client, and a reason', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.goto(`/owner/clients/${id(1)}`);
  await page.getByRole('button', { name: 'Suspend' }).click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'Suspend client' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type the name of the client to confirm').fill('Sea View');
  await dialog.getByLabel('Why are you suspending this client?').fill('Unpaid for two months');
  await expect(confirm).toBeDisabled();                                                         // a part of the name is not enough
  await dialog.getByLabel('Type the name of the client to confirm').fill('Sea View Clinic');
  await expect(confirm).toBeEnabled();
  expect(mutations(f)).toEqual([]);
  await confirm.click();
  await expect(page.getByText('Suspended').first()).toBeVisible();
  expect(f.log.find((l) => l.method === 'PATCH')?.body).toEqual({ status: 'suspended', reason: 'Unpaid for two months' });
  expect(f.bad).toEqual([]);
});

// ---------- money words ----------
test('amounts use Indian digit groups: ₹1,84,000 in, ₹61,300 out, ₹1,22,700 left (67%)', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await expect(page.getByText('₹1,84,000 in, ₹61,300 out, ₹1,22,700 left (67%).')).toBeVisible();
  await page.getByRole('link', { name: 'Clients' }).click();
  await expect(page.getByText('₹1,25,000')).toBeVisible();
});

// ---------- overview ----------
test('Overview shows the health strip, who is low on credits, and credit requests that can be approved right there, a new one appearing without reloading', async ({ page }) => {
  const f = fake('owner', { requests: [request(61, id(1), 'Sea View Clinic', 2000)] });
  await ownerIn(page, f);
  await expect(page.getByText('3 of 60 calls running')).toBeVisible();
  await expect(page.getByText('OpenRouter')).toBeVisible();
  await expect(page.getByText('Slow')).toBeVisible();                                           // a state is a word, not a colour
  await expect(page.getByText('Urgent')).toBeVisible();
  await expect(page.getByText('2 dead job(s) in job_queue need attention')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sea View Clinic' }).first()).toBeVisible();      // in "needs attention"

  const req = page.getByRole('listitem').filter({ hasText: 'Running low before the festival' });
  await expect(req).toContainText('2,000 credits');
  await req.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Credits to give')).toHaveValue('2000');
  await expect(dialog.getByLabel('Price in rupees, before GST')).toHaveValue('5600');           // from the pack they chose
  await dialog.getByLabel('Invoice number').fill('INV-77');
  await dialog.getByLabel('Payment reference').fill('UPI-1234');
  await dialog.getByLabel('Already paid').check();
  await dialog.getByRole('button', { name: 'Give credits' }).click();
  await expect(page.getByText('Approved. 3 campaigns are running again.')).toBeVisible();
  expect(f.log.find((l) => l.path.endsWith('/decision'))?.body).toMatchObject({ action: 'approve', credits: 2000, amount_paise: 560_000, invoice_no: 'INV-77', payment_ref: 'UPI-1234', paid: true });

  f.requests.push(request(62, id(2), 'Harbour Realty', 500));
  await expect(page.getByText('Harbour Realty')).toBeVisible({ timeout: 20_000 });              // found by itself
  await expect(page.getByLabel('Sound for new requests')).toBeChecked();
  expect(f.bad).toEqual([]);
});

// ---------- compliance and audit ----------
test('compliance rows are edited with a written source, and say how many running campaigns they affect', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Compliance' }).click();
  await expect(page.getByRole('heading', { name: 'Compliance', level: 1 })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'promotional' })).toContainText('09:00');
  await page.getByRole('row').filter({ hasText: 'promotional' }).getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Latest call time').fill('20:00');
  await dialog.getByLabel('Where does this rule come from?').fill('short');
  await dialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(dialog.getByText('Write where the rule comes from, at least 10 characters.')).toBeVisible();
  expect(mutations(f)).toEqual([]);
  await dialog.getByLabel('Where does this rule come from?').fill('TRAI circular, December 2026');
  await dialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(page.getByText('Saved. This applies to 3 running campaigns.')).toBeVisible();
  expect(f.log.find((l) => l.method === 'PATCH')?.body).toMatchObject({ latest: '20:00', source_note: 'TRAI circular, December 2026', allowed_series: ['140'] });
  expect(f.bad).toEqual([]);
});

test('the audit page lists what happened and can be filtered', async ({ page }) => {
  const f = fake('owner', { audit: [
    { id: 2, tenant_id: id(1), actor_user_id: id(5), actor_kind: 'user', action: 'tenant.suspend', target: 'tenants:sea-view', detail: {}, created_at: NOW },
    { id: 1, tenant_id: null, actor_user_id: id(5), actor_kind: 'user', action: 'compliance_rule.update', target: 'compliance_rules:promotional', detail: {}, created_at: NOW }] });
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Audit' }).click();
  await expect(page.getByRole('row')).toHaveCount(3);
  await page.getByLabel('Search the audit').fill('suspend');
  await expect(page.getByRole('row')).toHaveCount(2);
  await expect(page.getByRole('cell', { name: 'tenant.suspend' })).toBeVisible();
});

// ---------- the four states of every list ----------
test('each list says when it is loading, empty, failed (with a retry) or not allowed', async ({ page }) => {
  const f = fake('owner', { tenants: [], delayTenants: 700, failTenants: 1 });
  await ownerIn(page, f);
  await page.getByRole('link', { name: 'Clients' }).click();
  await expect(page.getByRole('status')).toContainText('Loading');                              // loading
  await expect(page.getByRole('alert')).toBeVisible();                                           // error: says what to do
  await expect(page.getByRole('alert')).toContainText('Something did not work');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('No clients yet.')).toBeVisible();                                // empty, with the one thing to do
  await expect(page.getByRole('link', { name: 'Create the first client' })).toBeVisible();

  f.denyAudit = true;                                                                            // not allowed
  await page.getByRole('link', { name: 'Audit' }).click();
  await expect(page.getByText('You do not have access to this page.')).toBeVisible();
});

// ---------- view as client ----------
test('"View as client" asks for a reason, shows a banner on every page and blocks every edit', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.goto(`/owner/clients/${id(1)}`);
  await page.getByRole('button', { name: 'View as client' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Why do you need to look?').fill('abc');
  await dialog.getByRole('button', { name: 'Start viewing' }).click();
  await expect(dialog.getByText('Write a reason of at least 5 characters.')).toBeVisible();
  await dialog.getByLabel('Why do you need to look?').fill('Client reported a wrong number');
  await dialog.getByRole('button', { name: 'Start viewing' }).click();

  await expect(page).toHaveURL(/\/app$/);
  const banner = page.getByRole('status').filter({ hasText: 'Viewing Sea View Clinic' });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Nothing can be changed');
  await page.getByRole('link', { name: 'Calls' }).click();                                       // another page: still there
  await expect(banner).toBeVisible();
  await page.goto(`/owner/clients/${id(1)}`);                                                    // even the owner pages, even after a reload
  await expect(banner).toBeVisible();
  expect(f.log.some((l) => l.path === `/tenants/${id(1)}` && l.tenant === id(1))).toBe(true);                                   // the client's data is asked for as that client

  await page.getByRole('button', { name: 'Suspend' }).click();
  await page.getByLabel('Type the name of the client to confirm').fill('Sea View Clinic');
  await page.getByLabel('Why are you suspending this client?').fill('Testing the block');
  await page.getByRole('dialog').getByRole('button', { name: 'Suspend client' }).click();
  await expect(page.getByRole('alert')).toContainText('Nothing can be changed while you are viewing as a client.');
  expect(mutations(f).filter((l) => l.path.startsWith('/tenants'))).toEqual([]);                // not even sent

  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop viewing' }).click();
  await expect(banner).toHaveCount(0);
  expect(f.log.some((l) => l.method === 'DELETE' && l.path.startsWith('/support-sessions/'))).toBe(true);
  expect(f.bad).toEqual([]);
});

// ---------- users ----------
test('an admin can be added to a client and a user disabled', async ({ page }) => {
  const f = fake();
  await ownerIn(page, f);
  await page.goto(`/owner/clients/${id(1)}`);
  await page.getByRole('tab', { name: 'Users' }).click();
  await expect(page.getByText('Meena Iyer')).toBeVisible();
  await page.getByRole('button', { name: 'Add another admin' }).click();
  await page.getByLabel('Admin name').fill('Dev Anand');
  await page.getByLabel('Admin email').fill('dev@seaview.example.test');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByText('Dev Anand')).toBeVisible();
  await page.getByRole('row').filter({ hasText: 'Meena Iyer' }).getByRole('button', { name: 'Disable' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Meena Iyer' })).toContainText('Disabled');
  expect(f.bad).toEqual([]);
});
