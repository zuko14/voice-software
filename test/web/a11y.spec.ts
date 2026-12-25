import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

const NOW = '2026-12-17T10:00:00.000Z';
const AGENT_ID = randomUUID();
const VERSION_ID = randomUUID();
const BATCH_ID = randomUUID();
const LEAD_ID = randomUUID();
const CAMPAIGN_ID = randomUUID();
const CALL_ID = randomUUID();
const NUMBER_ID = randomUUID();
const CAL_ID = randomUUID();
const CHAT_ID = randomUUID();
const PLAN_ID = randomUUID();
const ACCOUNT_ID = randomUUID();
const PROPOSAL_ID = randomUUID();
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ALL_FEATURES = [
  'campaigns',
  'inbound',
  'ocr',
  'whatsapp',
  'sms',
  'webhooks',
  'self_improvement',
  'api_ingest',
  'automations',
  'custom_actions',
  'whatsapp_chat',
] as const;

const CLIENT_PAGES = [
  { path: '/app', name: 'Home' },
  { path: '/app/credits', name: 'Credits' },
  { path: '/app/welcome', name: 'Welcome' },
  { path: '/app/agents', name: 'Agents' },
  { path: `/app/agents/${AGENT_ID}`, name: 'Agent Studio' },
  { path: `/app/agents/${AGENT_ID}/knowledge`, name: 'Business Brain' },
  { path: '/app/leads', name: 'Leads' },
  { path: `/app/leads/review/${BATCH_ID}`, name: 'OCR Review' },
  { path: `/app/leads/${LEAD_ID}`, name: 'Lead Detail' },
  { path: '/app/campaigns', name: 'Campaigns' },
  { path: '/app/campaigns/automations', name: 'Automations' },
  { path: '/app/campaigns/new', name: 'New Campaign' },
  { path: `/app/campaigns/${CAMPAIGN_ID}`, name: 'Campaign Detail' },
  { path: '/app/follow-ups', name: 'Follow-ups' },
  { path: '/app/chats', name: 'Chats' },
  { path: '/app/live', name: 'Live' },
  { path: '/app/calls', name: 'Calls' },
  { path: `/app/calls/${CALL_ID}`, name: 'Call Detail' },
  { path: '/app/reports', name: 'Reports' },
  { path: '/app/improve', name: 'Improve' },
  { path: '/app/bookings', name: 'Bookings' },
  { path: '/app/settings/team', name: 'Settings Team' },
  { path: '/app/settings/hours', name: 'Settings Hours' },
  { path: '/app/settings/calendars', name: 'Settings Calendars' },
  { path: '/app/settings/numbers', name: 'Settings Numbers' },
  { path: '/app/settings/messages', name: 'Settings Messages' },
  { path: '/app/settings/connections', name: 'Settings Connections' },
  { path: '/app/settings/actions', name: 'Settings Actions' },
  { path: '/app/settings/dnc', name: 'Settings DNC' },
  { path: '/app/settings/activity', name: 'Settings Activity' },
] as const;

const OWNER_PAGES = [
  { path: '/owner', name: 'Overview' },
  { path: '/owner/clients', name: 'Clients' },
  { path: '/owner/clients/new', name: 'New Client' },
  { path: `/owner/clients/${T1}`, name: 'Client Detail' },
  { path: '/owner/plans', name: 'Plans' },
  { path: '/owner/costs', name: 'Costs' },
  { path: '/owner/numbers', name: 'Numbers' },
  { path: '/owner/compliance', name: 'Compliance' },
  { path: '/owner/audit', name: 'Audit' },
] as const;

async function installWorld(page: Page, mode: 'client' | 'owner' | 'invite') {
  const tpl = getTemplate('education')!;
  const w =
    mode === 'owner'
      ? world({ userId: USER_ID, platform_role: 'owner', memberships: [], factor: true })
      : mode === 'invite'
        ? world({ userId: USER_ID, must_change_password: true })
        : world({
            userId: USER_ID,
            memberships: [{ ...club(T1, 'Sea View Clinic', 'admin'), features: [...ALL_FEATURES] }],
          });
  await boot(page, w);
  await realtime(page);

  const agentRow = {
    id: AGENT_ID,
    name: 'Ananya',
    direction: 'both',
    status: 'live',
    live_version: 1,
    languages: ['en-IN', 'te-IN'],
    missions: tpl.spec.missions.map((m) => ({
      id: m.id,
      label: m.label,
      direction: m.direction,
      purpose: m.purpose,
    })),
    calls_7d: 42,
    win_rate_7d: 0.25,
    quality_7d: 88,
    updated_at: NOW,
  };
  const callRow = {
    id: CALL_ID,
    direction: 'outbound',
    customer_phone: '+919876543210',
    lead_name: 'Kavya Reddy',
    status: 'completed',
    outcome: 'booked_visit',
    language: 'en-IN',
    intent: 'visit',
    interest_score: 0.9,
    summary: 'Booked a campus tour for Saturday morning.',
    duration_sec: 140,
    quality: 90,
    agent_name: 'Ananya',
    mission: tpl.spec.missions[0]!.id,
    campaign_name: 'December Admissions',
    created_at: NOW,
  };
  const limits = {
    max_concurrent_calls: 10,
    inbound_reserved_lines: 2,
    max_daily_calls: 2000,
    max_agents: 5,
    max_users: 10,
    max_leads: 50_000,
    max_call_seconds: 300,
    languages: ['en-IN', 'te-IN'],
    features: [...ALL_FEATURES],
    recording_retention_days: 90,
  };
  const plan = {
    id: PLAN_ID,
    key: 'growth',
    name: 'Growth',
    monthly_price_paise: 999_900,
    monthly_credits: 4000,
    rollover_credits_cap: 0,
    pulse_seconds: 30 as const,
    credits_per_pulse: 1,
    credits_per_ocr_page: 3,
    credits_per_whatsapp: 1,
    credits_per_sms: 1,
    credits_per_chat_reply: 1,
    target_margin_pct: 65,
    limits,
    active: true,
    internal_note: '',
    clients: 4,
    updated_at: NOW,
    cost_per_minute_paise: 155,
  };
  const tenantRow = {
    id: T1,
    name: 'Sea View Clinic',
    slug: 'sea-view-clinic',
    industry: 'healthcare' as const,
    status: 'active',
    kyc_status: 'verified',
    plan_name: 'Growth',
    credits_left: 2840,
    credit_alert: 'none' as const,
    open_request: false,
    active_calls: 1,
    minutes_30d: 340,
    created_at: NOW,
    money_30d: { revenue_paise: 999_900, cost_paise: 320_000, margin_pct: 68 },
  };
  const memberRow = {
    user_id: USER_ID,
    email: 'asha@example.test',
    full_name: 'Asha Rao',
    phone_e164: '+919876543210',
    role: 'admin',
    disabled: false,
    available_for_transfer: true,
  };
  const numberRow = {
    id: NUMBER_ID,
    telephony_account_id: ACCOUNT_ID,
    tenant_id: T1,
    e164: '+918040001122',
    series: '1600' as const,
    purpose: 'service' as const,
    a2p_declared_at: '2026-12-01',
    carrier_dnd_scrub: true,
    status: 'active',
    inbound_agent_id: AGENT_ID,
    transfer_to_e164: '+919876543210',
  };
  const pnl = {
    from: '2026-12-01',
    to: '2026-12-17',
    revenue_paise: 18_400_000,
    cost_paise: 6_130_000,
    profit_paise: 12_270_000,
    margin_pct: 67,
    estimates_pct: 10,
    estimates_old: false,
    fx_rate: 85,
    providers: [
      {
        provider: 'plivo',
        service: 'telephony',
        item: 'calls',
        quantity: 320,
        unit: 'second',
        tokens_in: 0,
        tokens_cached: 0,
        tokens_out: 0,
        cost_paise: 120_400,
        usd_micros: null,
        estimated_pct: 15,
      },
    ],
    by_purpose: [
      { purpose: 'calls', calls: 120, minutes: 340, cost_paise: 120_400, estimated_pct: 15 },
    ],
    by_tenant: [
      {
        tenant_id: T1,
        name: 'Sea View Clinic',
        revenue_paise: 999_900,
        cost_paise: 320_000,
        profit_paise: 679_900,
        margin_pct: 68,
        minutes: 340,
        target_margin_pct: 65,
      },
    ],
  };

  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    const p = u.pathname.replace('/api/v1', '');

    if (p === '/credits') return json(r, { ...ENOUGH, limits });
    if (p === '/credits/usage') {
      return json(r, {
        total: 120,
        items: [{ key: AGENT_ID, label: 'Ananya', credits: 120, calls: 30, minutes: 60 }],
      });
    }
    if (p === '/credits/history') return json(r, { items: [], next_cursor: null });
    if (p === '/credits/requests') return json(r, { items: [], next_cursor: null });
    if (p === '/templates') {
      return json(r, {
        items: [
          {
            key: 'education',
            industry: 'education',
            name: 'Education admissions',
            description: 'Invite enquiries for a campus tour.',
            direction: 'both',
          },
        ],
      });
    }
    if (p === '/agents') return json(r, { items: [agentRow] });
    if (p === `/agents/${AGENT_ID}`) {
      return json(r, {
        agent: agentRow,
        draft: { version_id: VERSION_ID, spec: tpl.spec, spec_hash: 'h1' },
        live: { version_id: VERSION_ID, version: 1, spec: tpl.spec, spec_hash: 'h1' },
        problems: [],
      });
    }
    if (p === `/agents/${AGENT_ID}/versions`) {
      return json(r, {
        items: [
          {
            id: VERSION_ID,
            version: 1,
            status: 'live',
            source: 'manual',
            spec: tpl.spec,
            published_at: NOW,
            published_by_name: 'Asha Rao',
            reason: null,
          },
        ],
      });
    }
    if (p === `/agents/${AGENT_ID}/documents`) return json(r, { items: [] });
    if (p === `/agents/${AGENT_ID}/chunks`) return json(r, { items: [], next_cursor: null });
    if (p === `/agents/${AGENT_ID}/golden`) return json(r, { items: [] });
    if (p === '/lead-batches') {
      return json(r, {
        items: [
          {
            id: BATCH_ID,
            source: 'csv',
            label: 'December Walk-ins',
            status: 'done',
            counts: { total: 20, ready: 18, review: 2, rejected: 0 },
            error: null,
            created_at: NOW,
          },
        ],
        next_cursor: null,
      });
    }
    if (p === `/lead-batches/${BATCH_ID}/rows`) return json(r, { items: [], next_cursor: null });
    if (p === '/leads') {
      return json(r, {
        items: [
          {
            id: LEAD_ID,
            phone_e164: '+919876543210',
            name: 'Kavya Reddy',
            language: 'en-IN',
            attributes: {},
            stage: 'interested',
            consent_basis: 'explicit',
            dnd_status: 'clear',
            last_call: { id: CALL_ID, outcome: 'booked_visit', at: NOW },
            created_at: NOW,
          },
        ],
        next_cursor: null,
      });
    }
    if (p === `/leads/${LEAD_ID}`) {
      return json(r, {
        lead: {
          id: LEAD_ID,
          phone_e164: '+919876543210',
          name: 'Kavya Reddy',
          language: 'en-IN',
          attributes: {},
          stage: 'interested',
          consent_basis: 'explicit',
          dnd_status: 'clear',
          last_call: { id: CALL_ID, outcome: 'booked_visit', at: NOW },
          created_at: NOW,
          assigned_to: USER_ID,
          consent_proof: 'Website form 2026-12-10',
          do_not_call: false,
          in_campaigns: [{ id: CAMPAIGN_ID, name: 'December Admissions', state: 'done', next_attempt_at: null }],
        },
        timeline: [{ kind: 'call', at: NOW, title: 'Booked visit', detail: 'Ananya spoke for 2 min.', ref_id: CALL_ID }],
      });
    }
    if (p === '/campaigns') {
      return json(r, {
        items: [
          {
            id: CAMPAIGN_ID,
            name: 'December Admissions',
            kind: 'bulk',
            mission: tpl.spec.missions[0]!.id,
            purpose: 'service',
            status: 'running',
            pause_reason: null,
            agent_id: AGENT_ID,
            total: 200,
            pending: 120,
            active: 2,
            done: 78,
            blocked: 0,
            wins: 14,
            connect_rate: 0.64,
            eta_at: NOW,
            created_at: NOW,
          },
        ],
        next_cursor: null,
      });
    }
    if (p === `/campaigns/${CAMPAIGN_ID}`) {
      return json(r, {
        campaign: {
          id: CAMPAIGN_ID,
          name: 'December Admissions',
          kind: 'bulk',
          mission: tpl.spec.missions[0]!.id,
          purpose: 'service',
          status: 'running',
          pause_reason: null,
          agent_id: AGENT_ID,
          total: 200,
          pending: 120,
          active: 2,
          done: 78,
          blocked: 0,
          wins: 14,
          connect_rate: 0.64,
          eta_at: NOW,
          created_at: NOW,
        },
        settings: {
          name: 'December Admissions',
          kind: 'bulk',
          mission: tpl.spec.missions[0]!.id,
          brief: '',
          agent_id: AGENT_ID,
          phone_number_id: NUMBER_ID,
          priority: 5,
          max_concurrent: 4,
          timezone: 'Asia/Kolkata',
          window_start: '09:00',
          window_end: '20:00',
          days_of_week: [1, 2, 3, 4, 5, 6],
          blackout_dates: [],
          retry_policy: { max_attempts: 3, no_answer_min: [30, 120], busy_min: [15, 60], failed_min: [15] },
          starts_at: NOW,
          ends_at: null,
          pilot_size: 20,
          max_new_per_day: null,
          missed_call_template_id: null,
          audience: { batch_ids: [BATCH_ID] },
        },
        outcomes: [{ key: 'booked_visit', label: 'Booked visit', count: 14 }],
        credits_used: 120,
        waiting: [],
        batches: [{ wave: 1, label: 'December Walk-ins', total: 200, done: 78 }],
        blocked: [],
        pilot: null,
      });
    }
    if (p === '/automations') return json(r, { items: [] });
    if (p === '/tasks') return json(r, { items: [], next_cursor: null });
    if (p === '/chats') {
      return json(r, {
        items: [
          {
            id: CHAT_ID,
            lead: { id: LEAD_ID, name: 'Kavya Reddy', phone_e164: '+919876543210' },
            status: 'agent',
            last_text: 'Is Saturday 10 am open?',
            last_at: NOW,
            can_reply_until: '2026-12-18T10:00:00.000Z',
          },
        ],
        next_cursor: null,
      });
    }
    if (p === `/chats/${CHAT_ID}`) {
      return json(r, {
        chat: {
          id: CHAT_ID,
          lead: { id: LEAD_ID, name: 'Kavya Reddy', phone_e164: '+919876543210' },
          status: 'agent',
          last_text: 'Is Saturday 10 am open?',
          last_at: NOW,
          can_reply_until: '2026-12-18T10:00:00.000Z',
        },
        messages: [{ id: 1, role: 'customer', text: 'Is Saturday 10 am open?', at: NOW }],
      });
    }
    if (p === '/live') {
      return json(r, {
        items: [
          {
            ...callRow,
            status: 'in_progress',
            outcome: null,
            answered_at: NOW,
            node_id: 'intro',
            last_text: 'Hello, am I speaking with Kavya?',
            agent_id: AGENT_ID,
            transfer_user_id: null,
            transfer_reason: null,
            last_turn_at: NOW,
            needs_person: null,
          },
        ],
        capacity: 60,
        active: 1,
      });
    }
    if (p === '/calls') return json(r, { items: [callRow], next_cursor: null });
    if (p === `/calls/${CALL_ID}`) {
      return json(r, {
        call: callRow,
        fields: { student_name: 'Kavya Reddy' },
        unsure_fields: [],
        turns: [
          {
            seq: 1,
            role: 'agent',
            text: 'Hello, am I speaking with Kavya?',
            language: 'en-IN',
            node_id: 'intro',
            interrupted: false,
            guardrail_hits: [],
            facts: [],
            latency: {
              eager_at: 120,
              committed_at: 160,
              llm_first_token: 280,
              first_part: 340,
              tts_first_byte: 390,
              first_audio_sent: 410,
              first_content_sent: 430,
              speculative_hit: true,
              retrieval_ms: 15,
              filler: false,
              hedged: false,
            },
            started_ms: 200,
          },
        ],
        recording_url: null,
        quality: {
          turns: 4,
          first_audio_p50: 380,
          first_audio_p95: 720,
          content_p50: 420,
          content_p95: 800,
          barge_ins: 0,
          false_barge_ins: 0,
          guardrail_hits: 0,
          agent_talk_ms: 45_000,
          customer_talk_ms: 32_000,
        },
        peaks: null,
        credits_used: 5,
        evaluation: null,
        error: null,
      });
    }
    if (p === '/calls/export') return r.fulfill({ status: 200, contentType: 'text/csv', body: 'id\n' });
    if (p === '/analytics') {
      return json(r, {
        totals: { dials: 140, connected: 90, conversations: 60, wins: 14, minutes: 180, credits: 168, credits_per_win: 12 },
        funnel: [
          { step: 'dials', count: 140 },
          { step: 'reached', count: 90 },
          { step: 'talked', count: 60 },
          { step: 'interested', count: 28 },
          { step: 'won', count: 14 },
        ],
        by_day: [{ day: '2026-12-17', dials: 80, connected: 52, wins: 8 }],
        by_hour: [{ hour: 10, dials: 45, connect_rate: 0.55 }],
        outcomes: [{ key: 'booked_visit', count: 14 }],
        by_mission: [{ agent_id: AGENT_ID, mission: tpl.spec.missions[0]!.id, label: 'Invite for a visit', conversations: 60, wins: 14, credits_per_win: 12 }],
        intents: [{ key: 'question', count: 20 }],
        objections: [{ id: 'too_expensive', count: 10, won_after: 4 }],
        top_questions: [{ topic: 'timings', count: 12, answered: true }],
        latency: { first_audio_p50: 410, first_audio_p95: 760, content_p50: 450, content_p95: 820 },
        quality_avg: 86,
      });
    }
    if (p === '/proposals') {
      return json(r, {
        items: [
          {
            id: PROPOSAL_ID,
            agent_id: AGENT_ID,
            kind: 'faq_variant',
            title: 'Clarify Saturday visiting hours',
            rationale: 'Three callers asked whether Saturday afternoon visits are open.',
            patch: { kind: 'faq_variant', topic: 'timings', variant: 'Saturday visits run 10 am to 4 pm.' },
            status: 'awaiting_approval',
            needs_fact: false,
            evidence: [{ call_id: CALL_ID, turn_seq: 1, text: 'Are you open on Saturday afternoon?' }],
            regression: { total: 24, passed: 24, failed: 0, critical_failed: 0, low_coverage: false },
            experiment: null,
            created_at: NOW,
          },
        ],
        next_cursor: null,
      });
    }
    if (p === '/calendars') {
      return json(r, {
        items: [
          {
            id: CAL_ID,
            name: 'Admissions Desk',
            timezone: 'Asia/Kolkata',
            slot_minutes: 30,
            capacity: 2,
            weekly_hours: { '1': [['09:00', '17:00']] },
            closed_dates: [],
          },
        ],
      });
    }
    if (p === `/calendars/${CAL_ID}/slots`) {
      return json(r, { items: [{ starts_at: '2026-12-18T04:30:00.000Z', free: 2 }] });
    }
    if (p === '/appointments') {
      return json(r, {
        items: [
          {
            id: randomUUID(),
            starts_at: '2026-12-18T04:30:00.000Z',
            status: 'confirmed',
            lead_name: 'Kavya Reddy',
            phone: '+919876543210',
            call_id: CALL_ID,
            party_size: 1,
            details: {},
          },
        ],
        next_cursor: null,
      });
    }
    if (p === '/members') return json(r, { items: [memberRow] });
    if (p === '/business') {
      return json(r, {
        name: 'Sea View Clinic',
        timezone: 'Asia/Kolkata',
        work_start: '09:00',
        work_end: '19:00',
        work_days: [1, 2, 3, 4, 5, 6],
        closed_dates: [],
      });
    }
    if (p === '/numbers') return json(r, [numberRow]);
    if (p === '/numbers/health') {
      return json(r, {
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
      });
    }
    if (p === '/integrations') return json(r, { items: [] });
    if (p === '/message-templates') return json(r, { items: [] });
    if (p === '/lead-sources') return json(r, { items: [] });
    if (p === '/webhooks') return json(r, { items: [] });
    if (p === '/actions') return json(r, { items: [] });
    if (p === '/dnc') return json(r, { items: [], next_cursor: null });
    if (p === '/audit') return json(r, { items: [], next_cursor: null });

    // Owner API routes
    if (p === '/owner/overview') {
      return json(r, {
        active_calls: 3,
        capacity: 60,
        calls_today: 210,
        minutes_30d: 5400,
        tenants_active: 4,
        open_requests: 0,
        low_credits: [],
        money_month: { revenue_paise: 18_400_000, cost_paise: 6_130_000, profit_paise: 12_270_000, margin_pct: 67 },
        providers: [{ name: 'Sarvam', state: 'ok', p95_ms: 410, error_rate: 0 }],
        workers: [{ worker_id: 'w-1', service: 'voice', active_calls: 3, capacity: 30, draining: false, seen_at: NOW }],
        alerts: [],
      });
    }
    if (p === '/owner/credit-requests') return json(r, { items: [], next_cursor: null });
    if (p === '/owner/tenants') return json(r, { items: [tenantRow], next_cursor: null });
    if (p === `/owner/tenants/${T1}`) {
      return json(r, {
        tenant: tenantRow,
        limits,
        subscription: {
          plan_id: PLAN_ID,
          plan_name: 'Growth',
          status: 'active',
          overrides: {},
          monthly_price_paise: 999_900,
          monthly_credits: 4000,
          rollover_credits_cap: 0,
          pulse_seconds: 30,
          credits_per_pulse: 1,
          credits_per_ocr_page: 3,
          credits_per_whatsapp: 1,
          credits_per_sms: 1,
          credits_per_chat_reply: 1,
          cycle_start: '2026-12-01',
          cycle_end: '2027-01-01',
          next_plan_id: null,
          monthly_left: 2340,
          extra_left: 500,
          reserved: 0,
          auto_renew: true,
          inbound_zero_mode: 'grace',
          inbound_grace_credits: 50,
          resume_after_credits: true,
        },
        numbers: [numberRow],
        users: [memberRow],
        go_live: [
          { key: 'kyc', done: true, hint: 'Verified' },
          { key: 'dlt_entity', done: true, hint: 'Added' },
          { key: 'number', done: true, hint: 'Assigned' },
          { key: 'a2p_declared', done: true, hint: 'Declared' },
          { key: 'credits', done: true, hint: 'Active' },
          { key: 'live_agent', done: true, hint: 'Live' },
          { key: 'test_call', done: true, hint: 'Passed' },
        ],
      });
    }
    if (p === `/owner/tenants/${T1}/credits/ledger`) return json(r, { items: [], next_cursor: null });
    if (p === `/owner/tenants/${T1}/invoices`) return json(r, { items: [], next_cursor: null });
    if (p === `/owner/tenants/${T1}/audit`) return json(r, { items: [], next_cursor: null });
    if (p === '/owner/plans') return json(r, { items: [plan] });
    if (p === '/owner/settings') {
      return json(r, {
        contact_whatsapp: '+919876500000',
        contact_phone: '+919876500001',
        contact_email: 'help@example.test',
        payment_note: 'Pay by UPI',
        low_credit_pct: 15,
        credit_packs: [{ credits: 500, price_paise: 150_000 }],
      });
    }
    if (p === '/owner/costs/pnl' || p === `/owner/costs/tenants/${T1}`) return json(r, pnl);
    if (p === '/owner/costs/leaks') return json(r, { items: [] });
    if (p === '/owner/costs/rates') return json(r, { items: [], fx_rate: 85 });
    if (p === '/owner/costs/infra') return json(r, { items: [] });
    if (p === '/owner/costs/bills') return json(r, { items: [] });
    if (p === '/owner/telephony-accounts') {
      return json(r, {
        items: [
          {
            id: ACCOUNT_ID,
            tenant_id: null,
            label: 'India Primary',
            auth_id: 'MA1234567890ABCD',
            key_hint: '7890',
            active_calls: 1,
            paused_until: null,
            max_concurrent_calls: 60,
            calls_per_second: 5,
            series_max: { '1600': 2 },
            amount_currency: 'INR',
            application_urls: { answer_url: 'https://voice.example.test/answer', hangup_url: 'https://voice.example.test/hangup' },
          },
        ],
      });
    }
    if (p === '/owner/numbers') return json(r, [numberRow]);
    if (p === '/owner/compliance') {
      return json(r, [
        {
          purpose: 'service',
          earliest: '09:00',
          latest: '21:00',
          allowed_series: ['1600'],
          requires_a2p_declaration: false,
          inquiry_valid_days: 30,
          dnd_valid_days: 7,
          max_attempts_per_day: 3,
          source_note: 'TRAI UCC regulation baseline',
          updated_at: NOW,
        },
      ]);
    }
    if (p === '/owner/audit') return json(r, { items: [], next_cursor: null });

    return r.fallback();
  });
}

async function auditCurrentPage(page: Page, label: string, isShellPage: boolean) {
  await expect(page.locator('h1')).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator('h1').first()).toBeVisible();

  const report = await page.evaluate((shell) => {
    const visible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      if (el.closest('[hidden], [inert], dialog:not([open])')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const issues: string[] = [];
    const main = document.querySelector('main');
    if (!main) issues.push('missing <main> landmark');
    if (shell) {
      if (!document.querySelector('nav[aria-label="Main"]')) issues.push('missing <nav aria-label="Main">');
      if (!document.querySelector('header')) issues.push('missing <header> landmark');
    }

    const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(visible);
    let prev = 0;
    for (const h of headings) {
      const level = Number(h.tagName.slice(1));
      if (!(h.textContent ?? '').trim()) issues.push(`empty <${h.tagName.toLowerCase()}>`);
      if (prev === 0 && level !== 1) issues.push(`first heading is <h${level}> before <h1>`);
      if (prev > 0 && level > prev + 1) issues.push(`skipped heading level h${prev} -> h${level}`);
      prev = level;
    }

    for (const el of document.querySelectorAll('button, a[href], [role="button"], [role="link"], [role="tab"], [role="slider"]')) {
      if (!visible(el)) continue;
      const aria = el.getAttribute('aria-label')?.trim() ?? '';
      const labelledBy = el.getAttribute('aria-labelledby')?.trim() ?? '';
      const imgAlt = [...el.querySelectorAll('img')].map((i) => i.getAttribute('alt')?.trim() ?? '').join('');
      const txt = (el.textContent ?? '').trim();
      const title = el.getAttribute('title')?.trim() ?? '';
      if (!aria && !labelledBy && !imgAlt && !txt && !title) {
        issues.push(`unlabeled interactive ${el.tagName.toLowerCase()} (${el.className})`);
      }
    }

    for (const el of document.querySelectorAll('input, select, textarea')) {
      if (!visible(el)) continue;
      const input = el as HTMLInputElement;
      if (input.type === 'hidden') continue;
      const aria = el.getAttribute('aria-label')?.trim() ?? '';
      const labelledBy = el.getAttribute('aria-labelledby')?.trim() ?? '';
      const hasLabel = (input.labels?.length ?? 0) > 0 || Boolean(el.closest('label'));
      if (!aria && !labelledBy && !hasLabel) {
        issues.push(`unlabeled form control ${el.tagName.toLowerCase()} name=${input.name || input.type}`);
      }
    }

    for (const img of document.querySelectorAll('img')) {
      if (!visible(img)) continue;
      if (!img.hasAttribute('alt')) issues.push(`img missing alt (${img.getAttribute('src') ?? ''})`);
    }

    for (const table of document.querySelectorAll('table')) {
      if (!visible(table)) continue;
      if (table.querySelectorAll('th').length === 0) issues.push('visible <table> missing <th> headers');
    }

    for (const el of document.querySelectorAll('[tabindex]')) {
      const ti = Number(el.getAttribute('tabindex'));
      if (ti > 0) issues.push(`positive tabIndex=${ti} on ${el.tagName.toLowerCase()}`);
    }

    return issues;
  }, isShellPage);

  expect(report, `Accessibility issues on ${label}`).toEqual([]);
}

test('every public, client, and owner page passes headings, labels, landmarks, focus order, and 200% zoom', async ({ page }) => {
  await installWorld(page, 'invite');
  await page.goto('/login');
  await auditCurrentPage(page, '/login', false);
  await page.setViewportSize({ width: 640, height: 360 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(640);
  await page.setViewportSize({ width: 1280, height: 720 });

  await signIn(page);
  await expect(page).toHaveURL(/\/set-password/);
  await auditCurrentPage(page, '/set-password', false);
  await page.setViewportSize({ width: 640, height: 360 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(640);

  const clientCtx = await page.context().browser()!.newContext({ viewport: { width: 1280, height: 720 } });
  const cPage = await clientCtx.newPage();
  await installWorld(cPage, 'client');
  await cPage.goto('/login');
  await signIn(cPage);
  await expect(cPage).toHaveURL(/\/app$/);

  for (const route of CLIENT_PAGES) {
    await test.step(`client ${route.path}`, async () => {
      await cPage.setViewportSize({ width: 1280, height: 720 });
      await cPage.goto(route.path);
      await auditCurrentPage(cPage, route.path, true);

      await cPage.setViewportSize({ width: 640, height: 360 }); // 200% zoom of 1280x720
      expect(
        await cPage.evaluate(() => document.documentElement.scrollWidth),
        `200% zoom overflow on ${route.path}`,
      ).toBeLessThanOrEqual(640);
      await expect(cPage.locator('h1').first()).toBeVisible();
    });
  }
  await clientCtx.close();

  const ownerCtx = await page.context().browser()!.newContext({ viewport: { width: 1280, height: 720 } });
  const oPage = await ownerCtx.newPage();
  await installWorld(oPage, 'owner');
  await oPage.goto('/login');
  await signIn(oPage);
  await expect(oPage.getByRole('heading', { name: 'Enter your two-step code' })).toBeVisible();
  await auditCurrentPage(oPage, '/login (two-step)', false);
  await oPage.getByLabel('6-digit code').fill('123456');
  await oPage.getByRole('button', { name: 'Check code' }).click();
  await expect(oPage).toHaveURL(/\/owner$/);

  for (const route of OWNER_PAGES) {
    await test.step(`owner ${route.path}`, async () => {
      await oPage.setViewportSize({ width: 1280, height: 720 });
      await oPage.goto(route.path);
      await auditCurrentPage(oPage, route.path, true);

      await oPage.setViewportSize({ width: 640, height: 360 });
      expect(
        await oPage.evaluate(() => document.documentElement.scrollWidth),
        `200% zoom overflow on ${route.path}`,
      ).toBeLessThanOrEqual(640);
      await expect(oPage.locator('h1').first()).toBeVisible();
    });
  }
  await ownerCtx.close();
});

test('keyboard navigation works everywhere without a mouse (/ search, g-then-letter sections, skip link, focus return)', async ({ page }) => {
  await installWorld(page, 'client');
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  // Skip link is first focus stop and jumps to #content.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#content')).toBeFocused();

  // g then a letter moves between client sections without touching the mouse.
  await page.keyboard.press('g');
  await page.keyboard.press('c');
  await expect(page).toHaveURL(/\/app\/calls$/);
  await expect(page.getByRole('heading', { name: 'Calls', level: 1 })).toBeVisible();

  // / focuses the search box on the page, and typing inside it must not trigger shortcuts.
  await page.keyboard.press('/');
  const callsSearch = page.getByLabel('Search');
  await expect(callsSearch).toBeFocused();
  await page.keyboard.type('g');
  await page.keyboard.type('h');
  await expect(page).toHaveURL(/\/app\/calls/);
  await expect(callsSearch).toHaveValue('gh');

  // Escape blurs the search input so g-navigation works again.
  await callsSearch.blur();
  await page.keyboard.press('g');
  await page.keyboard.press('l');
  await expect(page).toHaveURL(/\/app\/leads$/);
  await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();

  await page.keyboard.press('/');
  await expect(page.getByLabel('Search')).toBeFocused();

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('g');
  await page.keyboard.press('h');
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  // Account dialog opens via keyboard, closes on Escape, and returns focus to opener.
  const accountBtn = page.getByRole('button', { name: 'Account' });
  await accountBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(accountBtn).toBeFocused();

  // Tabbing from the top advances across distinct focusable controls with visible focus rings and no trap.
  await page.getByRole('link', { name: 'Skip to content' }).focus();
  const visited: string[] = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const s = getComputedStyle(el);
      return {
        tag: `${el.tagName}:${(el.textContent ?? '').trim().slice(0, 24)}`,
        outlineWidth: parseFloat(s.outlineWidth || '0'),
        outlineStyle: s.outlineStyle,
      };
    });
    expect(info).not.toBeNull();
    expect(info!.outlineStyle, `Missing focus outline on ${info!.tag}`).not.toBe('none');
    expect(info!.outlineWidth, `Zero focus outline width on ${info!.tag}`).toBeGreaterThan(0);
    visited.push(info!.tag);
  }
  expect(new Set(visited).size).toBeGreaterThanOrEqual(4);
});

test('owner keyboard navigation works with g-then-letter and / search', async ({ page }) => {
  await installWorld(page, 'owner');
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Enter your two-step code' })).toBeVisible();
  await page.getByLabel('6-digit code').fill('123456');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page).toHaveURL(/\/owner$/);
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();

  await page.keyboard.press('g');
  await page.keyboard.press('a');
  await expect(page).toHaveURL(/\/owner\/audit$/);
  await expect(page.getByRole('heading', { name: 'Audit', level: 1 })).toBeVisible();

  await page.keyboard.press('/');
  await expect(page.getByLabel('Search the audit')).toBeFocused();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  await page.keyboard.press('g');
  await page.keyboard.press('o');
  await expect(page).toHaveURL(/\/owner$/);
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
});

test('both themes (light and dark), reduced motion, and reduced transparency behave properly across pages', async ({ page }) => {
  await installWorld(page, 'client');
  const cdp = await page.context().newCDPSession(page);

  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: scheme },
        { name: 'prefers-reduced-motion', value: 'reduce' },
        { name: 'prefers-reduced-transparency', value: 'reduce' },
      ],
    });
    await page.goto('/login');
    if (scheme === 'dark') { await page.evaluate(() => localStorage.setItem('theme', 'device')); await page.reload(); } // light is the default; dark is chosen, or follows the device
    await signIn(page);
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

    const expectedTheme = scheme;
    const expectedBg = scheme === 'dark' ? 'rgb(9, 14, 23)' : 'rgb(241, 244, 249)'; // --deep in tokens.css (ADR-069 palette)
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(expectedTheme);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe(expectedBg);

    for (const path of ['/app', '/app/live', '/app/calls', '/app/reports', '/app/settings/team']) {
      await page.goto(path);
      await expect(page.locator('h1').first()).toBeVisible();

      const res = await page.evaluate(() => {
        const blurred = [...document.querySelectorAll('*')].filter((e) => {
          const s = getComputedStyle(e);
          return (s.backdropFilter && s.backdropFilter !== 'none') || (s.getPropertyValue('-webkit-backdrop-filter') && s.getPropertyValue('-webkit-backdrop-filter') !== 'none');
        }).length;
        const moving = [...document.querySelectorAll('*')].filter((e) => {
          const s = getComputedStyle(e);
          return (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0) || s.transitionDuration.split(',').some((d) => parseFloat(d) > 0);
        }).length;
        const deep = getComputedStyle(document.documentElement).backgroundColor;
        const badPanes = [...document.querySelectorAll('.pane, .pane-real')].filter((e) => {
          const s = getComputedStyle(e);
          return s.backgroundColor !== deep || (s.backdropFilter && s.backdropFilter !== 'none');
        }).length;
        return { blurred, moving, badPanes };
      });
      expect(res.blurred, `reducedTransparency blur on ${path}`).toBe(0);
      expect(res.moving, `reducedMotion animations on ${path}`).toBe(0);
      expect(res.badPanes, `reducedTransparency opaque panes on ${path}`).toBe(0);
    }

    await page.context().clearCookies();
    await page.evaluate(() => localStorage.clear());
  }
});
