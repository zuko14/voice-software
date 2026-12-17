import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  CallDetail,
  CallPage,
  PlatformOverview,
  TenantDetail,
} from '../../src/contracts/api.ts';
import {
  BillList,
  BillRow,
  BillSave,
  CallCost,
  FxSave,
  InfraList,
  InfraSave,
  LeakList,
  Pnl,
  RateList,
  RateSave,
} from '../../src/contracts/billing.ts';
import { Created, Ok } from '../../src/contracts/common.ts';
import { ENOUGH } from './live.ts';
import { boot, club, json, signIn, T1, T2, world } from './world.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-15T09:00:00+05:30';
const CALL_LEAK = id(401);
const CALL_TWO = id(402);

type FakeState = {
  role: 'owner' | 'support' | null;
  pnl: z.infer<typeof Pnl>;
  pnlPrev: z.infer<typeof Pnl>;
  clientPnl: z.infer<typeof Pnl>;
  leaks: z.infer<typeof LeakList>['items'];
  rates: z.infer<typeof RateList>;
  infra: z.infer<typeof InfraList>['items'];
  bills: z.infer<typeof BillList>['items'];
  callCost: z.infer<typeof CallCost>;
  log: Array<{ method: string; path: string; query: string; body: unknown }>;
  bad: string[];
};

function makeFake(role: 'owner' | 'support' | null = 'owner'): FakeState {
  const providers: z.infer<typeof Pnl>['providers'] = [
    {
      provider: 'plivo',
      service: 'telephony',
      item: 'calls',
      quantity: 320,
      unit: 'second',
      tokens_in: 0,
      tokens_cached: 0,
      tokens_out: 0,
      cost_paise: 1_204_00,
      usd_micros: null,
      estimated_pct: 34,
    },
    {
      provider: 'openrouter',
      service: 'llm',
      item: 'google/gemini-2.5-flash',
      quantity: 0,
      unit: 'tokens',
      tokens_in: 120_000,
      tokens_cached: 80_000,
      tokens_out: 15_000,
      cost_paise: 61_200,
      usd_micros: 7_200_000,
      estimated_pct: 0,
    },
    {
      provider: 'sarvam',
      service: 'stt',
      item: 'saarika',
      quantity: 320,
      unit: 'second',
      tokens_in: 0,
      tokens_cached: 0,
      tokens_out: 0,
      cost_paise: 231_000,
      usd_micros: null,
      estimated_pct: 0,
    },
    {
      provider: 'meta',
      service: 'message',
      item: 'marketing',
      quantity: 44,
      unit: 'message',
      tokens_in: 0,
      tokens_cached: 0,
      tokens_out: 0,
      cost_paise: 8_800,
      usd_micros: null,
      estimated_pct: 0,
    },
  ];

  const purposes: z.infer<typeof Pnl>['purposes'] = [
    { purpose: 'stt_live', cost_paise: 231_000, events: 18 },
    { purpose: 'call', cost_paise: 120_400, events: 18 },
    { purpose: 'voice_turn', cost_paise: 38_000, events: 64 },
    { purpose: 'voice_speculative_wasted', cost_paise: 14_200, events: 22 },
    { purpose: 'call_finalize', cost_paise: 9_000, events: 18 },
    { purpose: 'message', cost_paise: 8_800, events: 44 },
  ];

  const pnl: z.infer<typeof Pnl> = {
    revenue: {
      subscriptions_paise: 12_800_000,
      topups_paise: 5_600_000,
      unpaid_paise: 999_900,
      total_paise: 18_400_000,
    },
    cost: {
      providers_paise: 5_720_000,
      hosting_paise: 410_000,
      estimated_paise: 41_200,
      total_paise: 6_130_000,
    },
    profit_paise: 12_270_000,
    margin_pct: 67,
    minutes: 540,
    cost_per_minute_paise: 1135.19,
    providers,
    purposes,
    clients: [
      {
        tenant_id: T2,
        name: 'Harbour Realty',
        revenue_paise: 299_900,
        cost_paise: 549_900,
        hosting_paise: 50_000,
        profit_paise: -250_000,
        margin_pct: -83.4,
        target_margin_pct: 50,
        minutes: 180,
      },
      {
        tenant_id: T1,
        name: 'Sea View Clinic',
        revenue_paise: 1_559_900,
        cost_paise: 967_138,
        hosting_paise: 41_000,
        profit_paise: 592_762,
        margin_pct: 38,
        target_margin_pct: 50,
        minutes: 340,
      },
      {
        tenant_id: null,
        name: 'Our own tests',
        revenue_paise: 0,
        cost_paise: 18_500,
        hosting_paise: 0,
        profit_paise: -18_500,
        margin_pct: null,
        target_margin_pct: null,
        minutes: 20,
      },
    ],
    by_day: [
      { day: '2026-12-09', revenue_paise: 999_900, cost_paise: 220_000 },
      { day: '2026-12-10', revenue_paise: 560_000, cost_paise: 310_000 },
    ],
  };

  const pnlPrev: z.infer<typeof Pnl> = {
    ...pnl,
    revenue: { subscriptions_paise: 9_000_000, topups_paise: 0, unpaid_paise: 0, total_paise: 9_000_000 },
    cost: { providers_paise: 3_000_000, hosting_paise: 400_000, estimated_paise: 0, total_paise: 3_400_000 },
    profit_paise: 5_600_000,
    margin_pct: 62.2,
    minutes: 310,
    cost_per_minute_paise: 1096.77,
  };

  const clientPnl: z.infer<typeof Pnl> = {
    revenue: {
      subscriptions_paise: 999_900,
      topups_paise: 560_000,
      unpaid_paise: 0,
      total_paise: 1_559_900,
    },
    cost: {
      providers_paise: 926_138,
      hosting_paise: 41_000,
      estimated_paise: 41_200,
      total_paise: 967_138,
    },
    profit_paise: 592_762,
    margin_pct: 38,
    minutes: 340,
    cost_per_minute_paise: 284.45,
    providers,
    purposes,
    clients: [pnl.clients[1]!],
    by_day: pnl.by_day,
  };

  return {
    role,
    pnl,
    pnlPrev,
    clientPnl,
    leaks: [
      {
        key: 'silent_calls',
        severity: 'act',
        tenant_id: T1,
        text: '5 calls were paid for silence',
        lost_paise: 45_000,
        calls: [CALL_LEAK, CALL_TWO],
      },
      {
        key: 'negative_margin',
        severity: 'act',
        tenant_id: T2,
        text: 'Harbour Realty costs more than it pays',
        lost_paise: 250_000,
        calls: [],
      },
    ],
    rates: {
      items: [
        {
          id: id(801),
          provider: 'plivo',
          service: 'telephony',
          item: 'outbound',
          unit: 'minute',
          price_paise: 40,
          price_usd_micros: null,
          effective_from: '2026-12-01',
          source_note: 'Plivo India standard rate card',
        },
      ],
      fx: [{ day: '2026-12-01', usd_inr: 85.25, source: 'HDFC card statement' }],
    },
    infra: [
      {
        id: id(851),
        month: '2026-12-01',
        vendor: 'Render',
        label: 'Singapore workers',
        amount_paise: 250_000,
        invoice_ref: 'RND-2026-12',
      },
    ],
    bills: [],
    callCost: {
      call_id: CALL_LEAK,
      credits_used: 3,
      revenue_share_paise: 750,
      total_paise: 412,
      complete: false,
      items: [
        {
          purpose: 'call',
          provider: 'plivo',
          model: '',
          events: 1,
          quantity: 74,
          unit: 'second',
          tokens_in: 0,
          tokens_cached: 0,
          tokens_out: 0,
          cost_paise: 120,
          usd_micros: null,
          usd_inr_rate: null,
          source: 'estimated',
        },
        {
          purpose: 'stt_live',
          provider: 'sarvam',
          model: 'saarika',
          events: 1,
          quantity: 74,
          unit: 'second',
          tokens_in: 0,
          tokens_cached: 0,
          tokens_out: 0,
          cost_paise: 90,
          usd_micros: null,
          usd_inr_rate: null,
          source: 'computed',
        },
        {
          purpose: 'tts_live',
          provider: 'sarvam',
          model: 'bulbul',
          events: 1,
          quantity: 420,
          unit: 'chars',
          tokens_in: 0,
          tokens_cached: 0,
          tokens_out: 0,
          cost_paise: 62,
          usd_micros: null,
          usd_inr_rate: null,
          source: 'computed',
        },
        {
          purpose: 'voice_turn',
          provider: 'openrouter',
          model: 'google/gemini-2.5-flash',
          events: 4,
          quantity: 0,
          unit: 'tokens',
          tokens_in: 12_000,
          tokens_cached: 8_000,
          tokens_out: 800,
          cost_paise: 68,
          usd_micros: 8_000,
          usd_inr_rate: 85,
          source: 'provider_reported',
        },
        {
          purpose: 'voice_hedge',
          provider: 'openrouter',
          model: 'openai/gpt-4o-mini',
          events: 1,
          quantity: 0,
          unit: 'tokens',
          tokens_in: 2_000,
          tokens_cached: 0,
          tokens_out: 120,
          cost_paise: 24,
          usd_micros: 2_824,
          usd_inr_rate: 85,
          source: 'provider_reported',
        },
        {
          purpose: 'voice_speculative_wasted',
          provider: 'openrouter',
          model: 'google/gemini-2.5-flash',
          events: 2,
          quantity: 0,
          unit: 'tokens',
          tokens_in: 4_000,
          tokens_cached: 2_000,
          tokens_out: 200,
          cost_paise: 18,
          usd_micros: 2_118,
          usd_inr_rate: 85,
          source: 'provider_reported',
        },
        {
          purpose: 'call_finalize',
          provider: 'openrouter',
          model: 'google/gemini-2.5-flash',
          events: 1,
          quantity: 0,
          unit: 'tokens',
          tokens_in: 1_500,
          tokens_cached: 0,
          tokens_out: 150,
          cost_paise: 15,
          usd_micros: 1_765,
          usd_inr_rate: 85,
          source: 'provider_reported',
        },
        {
          purpose: 'llm_judge',
          provider: 'openrouter',
          model: 'google/gemini-2.5-flash',
          events: 1,
          quantity: 0,
          unit: 'tokens',
          tokens_in: 1_400,
          tokens_cached: 0,
          tokens_out: 140,
          cost_paise: 15,
          usd_micros: 1_765,
          usd_inr_rate: 85,
          source: 'provider_reported',
        },
      ],
    },
    log: [],
    bad: [],
  };
}

function makeCallDetail(callId: string): z.infer<typeof CallDetail> {
  const row: z.infer<typeof CallPage>['items'][number] = {
    id: callId,
    direction: 'outbound',
    customer_phone: '+919876543210',
    lead_name: 'Lakshmi Devi',
    status: 'completed',
    outcome: 'booked_visit',
    language: 'en-IN',
    intent: 'question',
    interest_score: 88,
    summary: 'Confirmed Saturday clinic visit.',
    duration_sec: 74,
    quality: 90,
    agent_name: 'Ananya',
    mission: 'invite_visit',
    campaign_name: 'December Admissions',
    created_at: NOW,
  };
  return {
    call: row,
    fields: { visit_day: 'Saturday' },
    unsure_fields: [],
    turns: [
      {
        seq: 1,
        role: 'agent',
        text: 'Hello, calling from Sea View Clinic.',
        language: 'en-IN',
        node_id: 'greet',
        interrupted: false,
        guardrail_hits: [],
        facts: [],
        latency: null,
        started_ms: 400,
      },
      {
        seq: 2,
        role: 'customer',
        text: 'Yes, Saturday works for me.',
        language: 'en-IN',
        node_id: 'book',
        interrupted: false,
        guardrail_hits: [],
        facts: [],
        latency: null,
        started_ms: 2800,
      },
    ],
    recording_url: null,
    quality: {
      turns: 2,
      first_audio_p50: 320,
      first_audio_p95: 400,
      content_p50: 320,
      content_p95: 400,
      barge_ins: 0,
      false_barge_ins: 0,
      guardrail_hits: 0,
      agent_talk_ms: 2100,
      customer_talk_ms: 1900,
    },
    peaks: null,
    credits_used: 3,
    evaluation: null,
    error: null,
  };
}

function makeTenantDetail(): z.infer<typeof TenantDetail> {
  return {
    tenant: {
      id: T1,
      name: 'Sea View Clinic',
      slug: 'sea-view-clinic',
      industry: 'healthcare',
      status: 'active',
      kyc_status: 'verified',
      plan_name: 'Growth',
      credits_left: 3100,
      credit_alert: 'none',
      open_request: false,
      active_calls: 0,
      minutes_30d: 340,
      created_at: NOW,
      money_30d: { revenue_paise: 1_559_900, cost_paise: 967_138, margin_pct: 38 },
    },
    limits: {
      max_concurrent_calls: 10,
      inbound_reserved_lines: 2,
      max_daily_calls: 2000,
      max_agents: 5,
      max_users: 10,
      max_leads: 50_000,
      max_call_seconds: 300,
      languages: ['en-IN', 'te-IN'],
      features: ['campaigns', 'inbound'],
      recording_retention_days: 90,
    },
    subscription: {
      plan_id: id(11),
      plan_name: 'Growth',
      status: 'active',
      overrides: {},
      cycle_start: '2026-12-01',
      cycle_end: '2027-01-01',
      next_plan_id: null,
      monthly_left: 3100,
      extra_left: 0,
      reserved: 0,
      monthly_price_paise: 999_900,
      monthly_credits: 4000,
      rollover_credits_cap: 0,
      pulse_seconds: 30,
      credits_per_pulse: 1,
      credits_per_ocr_page: 3,
      credits_per_whatsapp: 1,
      credits_per_sms: 1,
      credits_per_chat_reply: 1,
      auto_renew: true,
      inbound_zero_mode: 'grace',
      inbound_grace_credits: 0,
      resume_after_credits: true,
    },
    numbers: [],
    users: [{ user_id: id(51), email: 'meena@example.test', full_name: 'Meena Iyer', role: 'admin', phone_e164: null, available_for_transfer: false, disabled: false }],
    go_live: [{ key: 'kyc', done: true, hint: 'Verified' }],
  };
}

async function install(page: Page, f: FakeState) {
  await page.route('**/api/v1/**', async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const path = u.pathname;
    const method = req.method();
    const rawBody = req.postData();
    const body: unknown = rawBody ? req.postDataJSON() : undefined;
    f.log.push({ method, path, query: u.search, body });

    const err = (status: number, code: string, message: string) =>
      json(r, { error: { code, message, request_id: 'req-cost' } }, status);
    const send = <S extends z.ZodType>(s: S, data: unknown) => json(r, s.parse(data));
    const need = <S extends z.ZodType>(s: S): z.infer<S> | null => {
      const parsed = s.safeParse(body);
      if (!parsed.success) {
        f.bad.push(`${method} ${path}: ${parsed.error.message}`);
        return null;
      }
      return parsed.data;
    };

    if (path === '/api/v1/credits') return json(r, ENOUGH);

    if (path.startsWith('/api/v1/owner/')) {
      if (f.role !== 'owner') {
        if (path === '/api/v1/owner/overview') {
          return send(PlatformOverview, {
            active_calls: 0,
            capacity: 20,
            calls_today: 0,
            minutes_30d: 0,
            tenants_active: 1,
            open_requests: 0,
            low_credits: [],
            money_month: null,
            providers: [{ name: 'Plivo', state: 'ok', p95_ms: null, error_rate: 0 }],
            workers: [],
          });
        }
        return err(404, 'not_found', 'Not found');
      }

      if (method === 'GET' && path === '/api/v1/owner/overview') {
        return send(PlatformOverview, {
          active_calls: 2,
          capacity: 60,
          calls_today: 120,
          minutes_30d: 540,
          tenants_active: 2,
          open_requests: 0,
          low_credits: [],
          money_month: {
            revenue_paise: f.pnl.revenue.total_paise,
            cost_paise: f.pnl.cost.total_paise,
            profit_paise: f.pnl.profit_paise,
            margin_pct: f.pnl.margin_pct,
          },
          providers: [{ name: 'Plivo', state: 'ok', p95_ms: null, error_rate: 0 }],
          workers: [{ worker_id: 'w-1', service: 'voice', active_calls: 2, capacity: 30, draining: false, seen_at: NOW }],
        });
      }
      if (method === 'GET' && path === '/api/v1/owner/credit-requests') {
        return json(r, { items: [], next_cursor: null });
      }
      if (method === 'GET' && path === '/api/v1/owner/tenants/' + T1) {
        return send(TenantDetail, makeTenantDetail());
      }
      if (method === 'GET' && path === '/api/v1/owner/costs') {
        const tid = u.searchParams.get('tenant_id');
        if (tid === T1) return send(Pnl, f.clientPnl);
        const from = u.searchParams.get('from') ?? '';
        if (from.includes('-11-')) return send(Pnl, f.pnlPrev);
        return send(Pnl, f.pnl);
      }
      if (method === 'GET' && path === '/api/v1/owner/costs.csv') {
        return r.fulfill({
          status: 200,
          contentType: 'text/csv; charset=utf-8',
          headers: { 'content-disposition': 'attachment; filename="costs.csv"' },
          body: '\uFEFFOccurred At (IST),Key,Tenant,Provider,Service,Purpose,Model,Quantity,Tokens In,Tokens Cached,Tokens Out,USD,USD-INR Rate,Rupees,Paise,Source,Raw Amount\r\n',
        });
      }
      if (method === 'GET' && path === '/api/v1/owner/costs/leaks') {
        const tid = u.searchParams.get('tenant_id');
        const items = tid ? f.leaks.filter((x) => x.tenant_id === tid) : f.leaks;
        return send(LeakList, { items });
      }
      if (method === 'GET' && path === `/api/v1/owner/calls/${CALL_LEAK}/cost`) {
        return send(CallCost, f.callCost);
      }
      if (method === 'GET' && path === '/api/v1/owner/rates') {
        return send(RateList, f.rates);
      }
      if (method === 'POST' && path === '/api/v1/owner/rates') {
        const b = need(RateSave);
        if (!b) return err(422, 'validation_failed', 'bad rate');
        const createdId = id(810 + f.rates.items.length);
        f.rates.items.unshift({ id: createdId, ...b });
        return send(Created, { id: createdId });
      }
      if (method === 'POST' && path === '/api/v1/owner/fx') {
        const b = need(FxSave);
        if (!b) return err(422, 'validation_failed', 'bad fx');
        f.rates.fx = [b, ...f.rates.fx.filter((x) => x.day !== b.day)];
        return send(Ok, { ok: true });
      }
      if (method === 'GET' && path === '/api/v1/owner/infra') {
        return send(InfraList, { items: f.infra });
      }
      if (method === 'POST' && path === '/api/v1/owner/infra') {
        const b = need(InfraSave);
        if (!b) return err(422, 'validation_failed', 'bad infra');
        f.infra.push({ id: id(860 + f.infra.length), ...b });
        return send(Ok, { ok: true });
      }
      if (method === 'GET' && path === '/api/v1/owner/bills') {
        return send(BillList, { items: f.bills });
      }
      if (method === 'POST' && path === '/api/v1/owner/bills') {
        const b = need(BillSave);
        if (!b) return err(422, 'validation_failed', 'bad bill');
        const ourPaise = 120_400;
        const diff = b.amount_paise - ourPaise;
        const limit = Math.max(5000, b.amount_paise * 0.01);
        const row: z.infer<typeof BillRow> = {
          id: id(880 + f.bills.length),
          ...b,
          our_paise: ourPaise,
          difference_paise: diff,
          status: Math.abs(diff) <= limit ? 'matched' : 'mismatch',
        };
        f.bills.unshift(row);
        return send(BillRow, row);
      }
      return err(404, 'not_found', `unfaked owner ${method} ${path}`);
    }

    if (method === 'GET' && path === `/api/v1/calls/${CALL_LEAK}`) {
      return send(CallDetail, makeCallDetail(CALL_LEAK));
    }

    return r.fallback();
  });
}

async function signInAs(page: Page, role: 'owner' | 'support' | null, f: FakeState) {
  const w = world({
    platform_role: role,
    memberships: role ? [] : [club(T1, 'Sea View Clinic', 'admin')],
    factor: role !== null,
  });
  await boot(page, w);
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  if (role !== null) {
    await page.getByLabel('6-digit code').fill('123456');
    await page.getByRole('button', { name: 'Check code' }).click();
    await expect(page).toHaveURL(/\/owner$/);
  } else {
    await expect(page).toHaveURL(/\/app$/);
  }
}

test('costs page opens with current month sentence, estimates with ≈ and word, expandable provider purposes, URL dates, CSV export, and bill check at once', async ({ page }) => {
  const f = makeFake('owner');
  await signInAs(page, 'owner', f);

  await page.getByRole('link', { name: 'Costs' }).click();
  await expect(page).toHaveURL(/\/owner\/costs/);
  await expect(page.getByRole('heading', { name: 'Costs and profit', level: 1 })).toBeVisible();

  // Opening sentence for the current month + estimate & unpaid lines
  await expect(page.getByText(/December so far:.*₹1,84,000 revenue, ₹61,300 real cost, ₹1,22,700 net profit, 67% margin\./)).toBeVisible();
  await expect(page.getByText(/≈ ₹412\.00 of the cost is still an estimate\./)).toBeVisible();
  await expect(page.getByText(/₹9,999 is not paid yet\./)).toBeVisible();

  // Estimates in provider table show ≈ + word; USD-billed rows show small $ beside rupees
  const providersSection = page.getByRole('region', { name: 'Providers' });
  await expect(providersSection).toContainText('≈');
  await expect(providersSection).toContainText(/estimate/i);
  await expect(providersSection).toContainText('$7.20');

  // Expanding a provider row opens into purposes
  await providersSection.getByRole('button', { name: /OpenRouter/i }).click();
  await expect(providersSection.getByText('Thinking — answers')).toBeVisible();
  await expect(providersSection.getByText('Thinking — thrown away')).toBeVisible();
  await expect(providersSection.getByText('Summary')).toBeVisible();

  // Dates live in the address
  await page.getByLabel('From', { exact: true }).fill('2026-11-01');
  await page.getByLabel('To', { exact: true }).fill('2026-11-30');
  await expect(page).toHaveURL(/from=2026-11-01.*to=2026-11-30/);
  await expect(page.getByText(/₹90,000 revenue, ₹34,000 real cost, ₹56,000 net profit/)).toBeVisible();

  // CSV export triggers /api/v1/owner/costs.csv
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect.poll(() => f.log.some((l) => l.path === '/api/v1/owner/costs.csv' && l.query.includes('from=2026-11-01'))).toBe(true);

  // Check a bill gives its answer at once (mismatch then match)
  const billSection = page.getByRole('region', { name: 'Check a bill' });
  await billSection.getByLabel('Provider').selectOption('plivo');
  await billSection.getByLabel('Invoice number').fill('PLV-101');
  await billSection.getByLabel('Amount before GST (₹)').fill('2044');
  await billSection.getByLabel('Note').fill('9 and 10 December');
  await billSection.getByRole('button', { name: 'Check bill' }).click();
  await expect(billSection.getByRole('status')).toContainText('Mismatch');
  await expect(billSection.getByRole('status')).toContainText('Their bill is ₹840.00 higher');

  await billSection.getByLabel('Invoice number').fill('PLV-102');
  await billSection.getByLabel('Amount before GST (₹)').fill('1215');
  await billSection.getByLabel('Note').fill('');
  await billSection.getByRole('button', { name: 'Check bill' }).click();
  await expect(billSection.getByRole('status')).toContainText('Matches');
  await expect(billSection.getByRole('status')).toContainText('₹11.00 apart');

  // Prices we pay: FX + hosting + provider rate
  const pricesSection = page.getByRole('region', { name: 'Prices we pay' });
  await pricesSection.getByLabel('Dollar rate (₹ per $1)').fill('86.50');
  await pricesSection.getByLabel('Rate source').fill('SBI card statement');
  await pricesSection.getByRole('button', { name: 'Save dollar rate' }).click();
  await expect(pricesSection).toContainText('86.5');

  await pricesSection.getByLabel('Vendor').fill('Supabase');
  await pricesSection.getByLabel('Hosting amount (₹)').fill('1600');
  await pricesSection.getByLabel('Hosting invoice ref').fill('SB-DEC');
  await pricesSection.getByRole('button', { name: 'Save hosting invoice' }).click();
  await expect(pricesSection).toContainText('Supabase');

  await pricesSection.getByLabel('Item').fill('inbound');
  await pricesSection.getByLabel('Unit price').fill('0.35');
  await pricesSection.getByLabel('Price source').fill('Plivo revised rate card');
  await pricesSection.getByRole('button', { name: 'Add price' }).click();
  await expect(pricesSection).toContainText('inbound');

  expect(f.bad).toEqual([]);
});

test('clients table marks a loss with a word and leaks open the calls they name', async ({ page }) => {
  const f = makeFake('owner');
  await signInAs(page, 'owner', f);

  await page.goto('/owner/costs?from=2026-12-01&to=2026-12-15');

  // Client with negative profit is marked with the word "Loss", not only a colour
  const clientsSection = page.getByRole('region', { name: 'Clients' });
  const lossRow = clientsSection.getByRole('row').filter({ hasText: 'Harbour Realty' });
  await expect(lossRow).toContainText('Loss');
  await expect(clientsSection).toContainText('Our own tests');

  // Leak opens the call it names
  const leaksSection = page.getByRole('region', { name: 'Leaks' });
  await expect(leaksSection).toContainText('5 calls were paid for silence');
  await expect(leaksSection).toContainText('₹450.00');
  await leaksSection.getByRole('link', { name: new RegExp(CALL_LEAK.slice(-4)) }).click();
  await expect(page).toHaveURL(new RegExp(`/app/calls/${CALL_LEAK}$`));
  await expect(page.getByRole('heading', { name: 'Lakshmi Devi', level: 1 })).toBeVisible();
  expect(f.bad).toEqual([]);
});

test('client Money tab shows In, Out, Left, cost per minute, purposes, and target margin gap in words', async ({ page }) => {
  const f = makeFake('owner');
  await signInAs(page, 'owner', f);

  await page.goto(`/owner/clients/${T1}`);
  await page.getByRole('tab', { name: 'Money' }).click();

  const panel = page.getByRole('tabpanel');
  await expect(panel).toContainText('In');
  await expect(panel).toContainText('Out');
  await expect(panel).toContainText('Left');
  await expect(panel).toContainText('₹9,999.00');
  await expect(panel).toContainText('₹5,600.00');
  await expect(panel).toContainText('₹410.00');
  await expect(panel).toContainText('38%');
  await expect(panel).toContainText('12 points under the 50% you planned.');
  await expect(panel).toContainText('Cost per connected minute');
  await expect(panel).toContainText('₹2.84');
  await expect(panel).toContainText('Listening (STT)');
  await expect(panel).toContainText('Thinking — thrown away');
  expect(f.bad).toEqual([]);
});

test('owner sees "What this call cost us" drawer on a call page; client admin has no drawer, makes no owner request, and does not download cost code', async ({ page }) => {
  // 1. Owner opens call page -> drawer works and shows all cost parts & estimates
  const ownerFake = makeFake('owner');
  await signInAs(page, 'owner', ownerFake);
  await page.goto(`/app/calls/${CALL_LEAK}`);
  await expect(page.getByRole('heading', { name: 'Lakshmi Devi', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'What this call cost us' }).click();
  const drawer = page.getByRole('dialog', { name: 'What this call cost us' });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('≈ ₹4.12');
  await expect(drawer).toContainText(/estimate/i);
  await expect(drawer).toContainText('74 second');
  await expect(drawer).toContainText('Listening (STT)');
  await expect(drawer).toContainText('Speaking (TTS)');
  await expect(drawer).toContainText('Thinking — answers');
  await expect(drawer).toContainText('Thinking — hedges');
  await expect(drawer).toContainText('Thinking — thrown away');
  await expect(drawer).toContainText('Summary');
  await expect(drawer).toContainText('Judge');
  await expect(drawer).toContainText('3 credits');
  await expect(drawer).toContainText('₹7.50');
  expect(ownerFake.bad).toEqual([]);

  // 2. Client admin opens the exact same call page in a clean context
  const clientContext = await page.context().browser()!.newContext();
  const clientPage = await clientContext.newPage();
  const downloadedJsUrls = new Set<string>();
  clientPage.on('response', (res) => {
    if (res.url().endsWith('.js') && res.status() === 200) {
      downloadedJsUrls.add(new URL(res.url()).pathname);
    }
  });

  const clientFake = makeFake(null);
  await signInAs(clientPage, null, clientFake);
  await clientPage.goto(`/app/calls/${CALL_LEAK}`);
  await expect(clientPage.getByRole('heading', { name: 'Lakshmi Devi', level: 1 })).toBeVisible();

  await expect(clientPage.getByRole('button', { name: 'What this call cost us' })).toHaveCount(0);
  await expect(clientPage.getByText('What this call cost us')).toHaveCount(0);
  expect(clientFake.log.filter((l) => l.path.startsWith('/api/v1/owner/'))).toEqual([]);
  expect(downloadedJsUrls.size).toBeGreaterThan(0);
  const distRoot = new URL('../../web/dist', import.meta.url).pathname;
  for (const jsPath of downloadedJsUrls) {
    const code = readFileSync(`${distRoot}${jsPath}`, 'utf8');
    expect(code).not.toContain('What this call cost us');
    expect(code).not.toContain('/api/v1/owner/calls/');
    expect(code).not.toContain('/api/v1/owner/costs');
  }

  await clientContext.close();
});

test('support staff see no Costs nav link, get no access on /owner/costs, and see no call cost drawer', async ({ page }) => {
  const f = makeFake('support');
  await signInAs(page, 'support', f);

  await expect(page.getByRole('link', { name: 'Costs' })).toHaveCount(0);
  await page.goto('/owner/costs');
  await expect(page.getByText('You do not have access to this page.')).toBeVisible();
  await page.goto(`/app/calls/${CALL_LEAK}`);
  await expect(page.getByRole('heading', { name: 'Lakshmi Devi', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'What this call cost us' })).toHaveCount(0);
  expect(f.log.filter((l) => /\/owner\/(costs|bills|rates|infra|fx|calls)/.test(l.path))).toEqual([]);
});
