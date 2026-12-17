import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import {
  ActionTestResult,
  AppointmentPage,
  AppointmentPatch,
  AppointmentSave,
  AuditPage,
  Business,
  BusinessPatch,
  CalendarSave,
  CampaignPage,
  DeliveryPage,
  DncAdd,
  DncPage,
  DndImport,
  IntegrationList,
  IntegrationSave,
  LeadSourceCreate,
  LeadSourcePatch,
  MemberInvite,
  MemberList,
  MemberPatch,
  MessageTemplateSave,
  NumberHealth,
  SlotList,
  WebhookSave,
} from '../../src/contracts/api.ts';
import { ENOUGH } from './live.ts';
import { boot, json, signIn, T1, world } from './world.ts';

const NOW = '2026-12-16T06:00:00.000Z';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SUPPORT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CAL_1 = randomUUID();
const APPT_HELD = randomUUID();
const APPT_CONF = randomUUID();
const SRC_1 = randomUUID();
const WH_1 = randomUUID();
const DEL_1 = randomUUID();
const TPL_1 = randomUUID();
const CAMP_1 = randomUUID();

type FakeState = {
  calendars: Array<{
    id: string;
    name: string;
    timezone: string;
    slot_minutes: number;
    capacity: number;
    weekly_hours: Record<string, Array<[string, string]>>;
    closed_dates: string[];
    created_at: string;
  }>;
  appointments: z.infer<typeof AppointmentPage>['items'];
  members: z.infer<typeof MemberList>['items'];
  business: z.infer<typeof Business>;
  integrations: z.infer<typeof IntegrationList>['items'];
  templates: Array<{
    id: string;
    channel: 'whatsapp' | 'sms';
    name: string;
    language: string;
    body: string;
    variables: string[];
    dlt_template_id: string | null;
    enabled: boolean;
    created_at: string;
  }>;
  leadSources: Array<{
    id: string;
    kind: 'generic' | 'meta_lead_ads' | 'google_ads' | 'website_form';
    label: string;
    campaign_id: string | null;
    field_map: Record<string, string>;
    enabled: boolean;
    has_secret: boolean;
    counts: Record<string, number>;
    last_received_at: string | null;
    created_at: string;
  }>;
  webhooks: Array<{
    id: string;
    url: string;
    events: string[];
    enabled: boolean;
    consecutive_failures: number;
    created_at: string;
  }>;
  deliveries: Record<string, z.infer<typeof DeliveryPage>['items']>;
  dnc: z.infer<typeof DncPage>['items'];
  audit: z.infer<typeof AuditPage>['items'];
  numberHealth: z.infer<typeof NumberHealth>['items'];
  numberHealthHits: number;
  bad: string[];
};

function makeState(): FakeState {
  return {
    calendars: [
      {
        id: CAL_1,
        name: 'Kukatpally Branch',
        timezone: 'Asia/Kolkata',
        slot_minutes: 60,
        capacity: 3,
        weekly_hours: { '1': [['10:00', '13:00']], '2': [['10:00', '13:00']], '3': [['10:00', '13:00']], '4': [['10:00', '13:00']], '5': [['10:00', '13:00']], '6': [['10:00', '13:00']] },
        closed_dates: [],
        created_at: NOW,
      },
    ],
    appointments: [
      {
        id: APPT_HELD,
        starts_at: '2026-12-16T04:30:00.000Z', // 10:00 IST
        status: 'held',
        lead_name: 'Lakshmi Devi',
        phone: '+919876543210',
        call_id: null,
        party_size: 1,
        details: { calendar_id: CAL_1, note: 'Interested in piano' },
      },
      {
        id: APPT_CONF,
        starts_at: '2026-12-16T05:30:00.000Z', // 11:00 IST
        status: 'confirmed',
        lead_name: 'Ravi Kumar',
        phone: '+919876543211',
        call_id: null,
        party_size: 2,
        details: { calendar_id: CAL_1, note: 'Trial class' },
      },
    ],
    members: [
      {
        user_id: ADMIN_ID,
        email: 'asha@example.test',
        full_name: 'Asha Rao',
        phone_e164: '+919876500001',
        role: 'admin',
        disabled: false,
        available_for_transfer: true,
      },
      {
        user_id: SUP_ID,
        email: 'kiran@example.test',
        full_name: 'Kiran Nair',
        phone_e164: '+919876500002',
        role: 'supervisor',
        disabled: false,
        available_for_transfer: false,
      },
    ],
    business: {
      name: 'Pace Creators',
      timezone: 'Asia/Kolkata',
      work_start: '09:30',
      work_end: '18:30',
      work_days: [1, 2, 3, 4, 5, 6],
      closed_dates: ['2026-12-25'],
    },
    integrations: [
      { kind: 'whatsapp_cloud', hint: '8899', connected_at: NOW },
    ],
    templates: [
      {
        id: TPL_1,
        channel: 'whatsapp',
        name: 'booking_confirm',
        language: 'en-IN',
        body: 'Hi {{1}}, your visit at {{2}} is confirmed.',
        variables: ['name', 'time'],
        dlt_template_id: null,
        enabled: true,
        created_at: NOW,
      },
    ],
    leadSources: [
      {
        id: SRC_1,
        kind: 'website_form',
        label: 'Website Enquiry',
        campaign_id: CAMP_1,
        field_map: { phone: 'mobile', name: 'full_name' },
        enabled: true,
        has_secret: false,
        counts: { found: 0, accepted: 0, duplicate: 0, invalid: 0 },
        last_received_at: null,
        created_at: NOW,
      },
    ],
    webhooks: [
      {
        id: WH_1,
        url: 'https://crm.example.test/hooks/voice',
        events: ['call.completed', 'booking.created'],
        enabled: true,
        consecutive_failures: 0,
        created_at: NOW,
      },
    ],
    deliveries: {
      [WH_1]: [
        {
          id: DEL_1,
          event: 'call.completed',
          status: 'failed',
          attempts: 8,
          response_status: 502,
          response_body: 'Bad Gateway from CRM upstream',
          created_at: NOW,
        },
      ],
    },
    dnc: [
      { phone_e164: '+919111122223', reason: 'caller_request', created_at: NOW },
    ],
    audit: [
      {
        id: 3,
        tenant_id: T1,
        actor_user_id: SUPPORT_ID,
        actor_kind: 'platform_admin',
        action: 'support.start',
        target: 'support_sessions:s1',
        detail: { old: null, new: null, reason: 'Checking campaign window' },
        created_at: '2026-12-16T05:30:00.000Z',
      },
      {
        id: 2,
        tenant_id: T1,
        actor_user_id: ADMIN_ID,
        actor_kind: 'user',
        action: 'business.update',
        target: `tenants:${T1}`,
        detail: { old: { work_end: '18:30' }, new: { work_end: '19:00' } },
        created_at: '2026-12-16T04:00:00.000Z',
      },
      {
        id: 1,
        tenant_id: T1,
        actor_user_id: SUP_ID,
        actor_kind: 'user',
        action: 'dnc.add',
        target: T1,
        detail: { added: 1 },
        created_at: '2026-12-15T12:00:00.000Z',
      },
    ],
    numberHealth: [
      {
        number_id: randomUUID(),
        e164: '+911409990001',
        dials_7d: 180,
        answer_rate_7d: 0.25,
        answer_rate_prev_7d: 0.5,
        dnc_rate_7d: 0.06,
        short_call_rate_7d: 0.1,
        state: 'tired',
        advice: 'Stop promotional calls from this number for 7 days; check whether phones show it as spam',
      },
      {
        number_id: randomUUID(),
        e164: '+911409990002',
        dials_7d: 140,
        answer_rate_7d: 0.35,
        answer_rate_prev_7d: 0.45,
        dnc_rate_7d: 0.02,
        short_call_rate_7d: 0.45,
        state: 'watch',
        advice: 'Use fewer calls a day; listen to three short calls',
      },
      {
        number_id: randomUUID(),
        e164: '+911409990003',
        dials_7d: 120,
        answer_rate_7d: 0.48,
        answer_rate_prev_7d: 0.49,
        dnc_rate_7d: 0.01,
        short_call_rate_7d: 0.12,
        state: 'good',
        advice: '',
      },
      {
        number_id: randomUUID(),
        e164: '+911409990004',
        dials_7d: 25,
        answer_rate_7d: 0.4,
        answer_rate_prev_7d: null,
        dnc_rate_7d: null,
        short_call_rate_7d: 0.2,
        state: 'too_few_calls',
        advice: 'Too few calls in the last 7 days to check health yet.',
      },
    ],
    numberHealthHits: 0,
    bad: [],
  };
}

async function install(
  page: Page,
  st: FakeState,
  o: { role?: 'admin' | 'supervisor' | 'telecaller' | 'viewer'; features?: string[] } = {},
) {
  const role = o.role ?? 'admin';
  const features = o.features ?? ['campaigns', 'inbound', 'whatsapp', 'sms', 'webhooks', 'api_ingest'];
  const userId = role === 'supervisor' ? SUP_ID : ADMIN_ID;

  await boot(
    page,
    world({
      userId,
      full_name: role === 'supervisor' ? 'Kiran Nair' : 'Asha Rao',
      memberships: [{ tenant_id: T1, tenant_name: 'Pace Creators', role, status: 'active', features }],
    }),
  );

  await page.route('**/api/v1/credits', (r) =>
    json(r, { ...ENOUGH, limits: { ...ENOUGH.limits, features } }),
  );
  await page.route('**/api/v1/campaigns*', (r) =>
    json(r, {
      items: [
        {
          id: CAMP_1,
          name: 'Website Instant Follow-up',
          kind: 'instant',
          mission: 'qualify',
          purpose: 'service',
          status: 'running',
          pause_reason: null,
          agent_id: randomUUID(),
          total: 10,
          pending: 0,
          active: 0,
          done: 10,
          blocked: 0,
          wins: 4,
          connect_rate: 0.5,
          eta_at: null,
          created_at: NOW,
        },
      ],
      next_cursor: null,
    } satisfies z.infer<typeof CampaignPage>),
  );

  // Calendars & slots
  await page.route('**/api/v1/calendars', async (r) => {
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.calendars });
    if (m === 'POST') {
      const parsed = CalendarSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /calendars: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid calendar', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.calendars.push({ id, ...parsed.data, created_at: NOW });
      return json(r, { id });
    }
    return json(r, { error: { code: 'method_not_allowed', message: 'Nope', request_id: 'r' } }, 405);
  });

  await page.route('**/api/v1/calendars/*/slots*', (r) => {
    const u = new URL(r.request().url());
    const calId = u.pathname.split('/')[4]!;
    const cal = st.calendars.find((c) => c.id === calId);
    const cap = cal?.capacity ?? 3;
    return json(r, {
      items: [
        { starts_at: '2026-12-16T04:30:00.000Z', free: Math.max(0, cap - 1) }, // 10:00 IST
        { starts_at: '2026-12-16T05:30:00.000Z', free: Math.max(0, cap - 2) }, // 11:00 IST
        { starts_at: '2026-12-16T06:30:00.000Z', free: cap },                   // 12:00 IST
        { starts_at: '2026-12-17T04:30:00.000Z', free: cap },                   // next day 10:00 IST
      ],
    } satisfies z.infer<typeof SlotList>);
  });

  await page.route('**/api/v1/calendars/*', async (r) => {
    if (r.request().method() !== 'PATCH') return json(r, {}, 405);
    const calId = new URL(r.request().url()).pathname.split('/').pop()!;
    const parsed = CalendarSave.safeParse(r.request().postDataJSON());
    if (!parsed.success) {
      st.bad.push(`PATCH /calendars/${calId}: ${parsed.error.message}`);
      return json(r, { error: { code: 'validation_failed', message: 'Invalid calendar', request_id: 'r' } }, 422);
    }
    const cal = st.calendars.find((c) => c.id === calId);
    if (!cal) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
    Object.assign(cal, parsed.data);
    return json(r, { ok: true });
  });

  // Appointments
  await page.route(/\/api\/v1\/appointments(?:\/[^/]+)?(?:\?.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const m = r.request().method();
    if (m === 'GET') {
      const items = role === 'viewer'
        ? st.appointments.map((a) => ({ ...a, phone: a.phone ? '+91 ••••• •3210' : null }))
        : st.appointments;
      return json(r, { items, next_cursor: null } satisfies z.infer<typeof AppointmentPage>);
    }
    if (m === 'POST') {
      const parsed = AppointmentSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /appointments: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid booking', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.appointments.push({
        id,
        starts_at: parsed.data.starts_at,
        status: 'confirmed',
        lead_name: parsed.data.name || null,
        phone: parsed.data.phone,
        call_id: null,
        party_size: parsed.data.party_size,
        details: { calendar_id: parsed.data.calendar_id, note: parsed.data.note },
      });
      return json(r, { id });
    }
    if (m === 'PATCH') {
      const apptId = u.pathname.split('/').pop()!;
      const parsed = AppointmentPatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`PATCH /appointments/${apptId}: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid update', request_id: 'r' } }, 422);
      }
      const a = st.appointments.find((x) => x.id === apptId);
      if (!a) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
      if (parsed.data.status) a.status = parsed.data.status;
      if (parsed.data.starts_at) a.starts_at = parsed.data.starts_at;
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  // Team members
  await page.route(/\/api\/v1\/members(?:\/[^/]+)?(?:\?.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.members } satisfies z.infer<typeof MemberList>);
    if (m === 'POST') {
      const parsed = MemberInvite.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /members: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid invite', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.members.push({
        user_id: id,
        email: parsed.data.email,
        full_name: parsed.data.full_name,
        phone_e164: parsed.data.phone_e164 ?? null,
        role: parsed.data.role,
        disabled: false,
        available_for_transfer: false,
      });
      return json(r, { id });
    }
    if (m === 'PATCH') {
      const uid = u.pathname.split('/').pop()!;
      const parsed = MemberPatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`PATCH /members/${uid}: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid patch', request_id: 'r' } }, 422);
      }
      const cur = st.members.find((x) => x.user_id === uid);
      if (!cur) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
      const activeAdmins = st.members.filter((x) => x.role === 'admin' && !x.disabled);
      const nextRole = parsed.data.role ?? cur.role;
      const nextDis = parsed.data.disabled ?? cur.disabled;
      if (cur.role === 'admin' && !cur.disabled && (nextRole !== 'admin' || nextDis) && activeAdmins.length < 2) {
        return json(
          r,
          { error: { code: 'conflict', message: 'A client needs at least one admin. Make someone else an admin first', request_id: 'r' } },
          409,
        );
      }
      if (parsed.data.role !== undefined) cur.role = parsed.data.role;
      if (parsed.data.disabled !== undefined) cur.disabled = parsed.data.disabled;
      if (parsed.data.available_for_transfer !== undefined) cur.available_for_transfer = parsed.data.available_for_transfer;
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  // Business hours
  await page.route('**/api/v1/business', async (r) => {
    const m = r.request().method();
    if (m === 'GET') return json(r, st.business);
    if (m === 'PATCH') {
      const parsed = BusinessPatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`PATCH /business: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid hours', request_id: 'r' } }, 422);
      }
      const next = { ...st.business, ...parsed.data };
      if (next.work_start >= next.work_end) {
        return json(r, { error: { code: 'validation_failed', message: 'Opening time must be before closing time', request_id: 'r' } }, 422);
      }
      st.business = next;
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  // Integrations & message templates
  await page.route('**/api/v1/integrations', async (r) => {
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.integrations } satisfies z.infer<typeof IntegrationList>);
    if (m === 'POST') {
      const parsed = IntegrationSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /integrations: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid credentials', request_id: 'r' } }, 422);
      }
      const hint = parsed.data.kind === 'whatsapp_cloud'
        ? parsed.data.phone_number_id.slice(-4)
        : parsed.data.sender_id.slice(-4);
      const existing = st.integrations.find((x) => x.kind === parsed.data.kind);
      if (existing) {
        existing.hint = hint;
        existing.connected_at = NOW;
      } else {
        st.integrations.push({ kind: parsed.data.kind, hint, connected_at: NOW });
      }
      return json(r, { id: randomUUID() });
    }
    return json(r, {}, 405);
  });

  await page.route(/\/api\/v1\/message-templates(?:\/[^/]+)?(?:\?.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.templates });
    if (m === 'POST') {
      const parsed = MessageTemplateSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /message-templates: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid template', request_id: 'r' } }, 422);
      }
      if (parsed.data.channel === 'sms' && !parsed.data.dlt_template_id?.trim()) {
        return json(r, { error: { code: 'validation_failed', message: 'DLT template ID is required for SMS templates', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.templates.push({ id, ...parsed.data, enabled: true, created_at: NOW });
      return json(r, { id });
    }
    if (m === 'PATCH') {
      const tid = u.pathname.split('/').pop()!;
      const parsed = MessageTemplateSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) return json(r, { error: { code: 'validation_failed', message: 'Invalid template', request_id: 'r' } }, 422);
      const row = st.templates.find((x) => x.id === tid);
      if (!row) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
      Object.assign(row, parsed.data);
      return json(r, { ok: true });
    }
    if (m === 'DELETE') {
      const tid = u.pathname.split('/').pop()!;
      st.templates = st.templates.filter((x) => x.id !== tid);
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  // Lead sources
  await page.route(/\/api\/v1\/lead-sources(?:\/[^/]+)?(?:\?.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.leadSources });
    if (m === 'POST') {
      const parsed = LeadSourceCreate.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /lead-sources: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid lead source', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.leadSources.unshift({
        id,
        kind: parsed.data.kind,
        label: parsed.data.label,
        campaign_id: parsed.data.campaign_id,
        field_map: parsed.data.field_map,
        enabled: true,
        has_secret: Boolean(parsed.data.app_secret || parsed.data.page_access_token),
        counts: { found: 0, accepted: 0, duplicate: 0, invalid: 0 },
        last_received_at: null,
        created_at: NOW,
      });
      return json(r, { id, ingest_url: 'https://app.example.test/hooks/leads/tok_secret_once' });
    }
    if (m === 'PATCH') {
      const sid = u.pathname.split('/').pop()!;
      const parsed = LeadSourcePatch.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`PATCH /lead-sources/${sid}: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid update', request_id: 'r' } }, 422);
      }
      const src = st.leadSources.find((x) => x.id === sid);
      if (!src) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
      if (parsed.data.label !== undefined) src.label = parsed.data.label;
      if (parsed.data.campaign_id !== undefined) src.campaign_id = parsed.data.campaign_id;
      if (parsed.data.field_map !== undefined) src.field_map = parsed.data.field_map;
      if (parsed.data.enabled !== undefined) src.enabled = parsed.data.enabled;
      return json(r, { id: sid, ingest_url: parsed.data.new_token ? 'https://app.example.test/hooks/leads/tok_rotated_once' : '' });
    }
    return json(r, {}, 405);
  });

  // Webhooks
  await page.route('**/api/v1/webhooks/*/deliveries*', (r) => {
    const wid = new URL(r.request().url()).pathname.split('/')[4]!;
    return json(r, { items: st.deliveries[wid] ?? [], next_cursor: null } satisfies z.infer<typeof DeliveryPage>);
  });

  await page.route('**/api/v1/webhooks/*/test', (r) => {
    const wid = new URL(r.request().url()).pathname.split('/')[4]!;
    const ep = st.webhooks.find((x) => x.id === wid);
    if (!ep) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
    return json(r, {
      ok: true,
      took_ms: 37,
      http_status: 202,
      seen_by_agent: { response: '{"received":true,"queue":"crm-intake"}' },
      error: null,
    } satisfies z.infer<typeof ActionTestResult>);
  });

  await page.route('**/api/v1/webhook-deliveries/*/resend', (r) => {
    const did = new URL(r.request().url()).pathname.split('/')[4]!;
    for (const list of Object.values(st.deliveries)) {
      const item = list.find((d) => d.id === did);
      if (item) {
        item.status = 'pending';
        item.response_status = null;
        item.response_body = null;
      }
    }
    return json(r, { ok: true });
  });

  await page.route(/\/api\/v1\/webhooks(?:\/[^/]+)?(?:\?.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.webhooks });
    if (m === 'POST') {
      const parsed = WebhookSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /webhooks: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid webhook', request_id: 'r' } }, 422);
      }
      const id = randomUUID();
      st.webhooks.unshift({ id, ...parsed.data, consecutive_failures: 0, created_at: NOW });
      return json(r, { id, signing_secret: 'whsec_test_secret_once_1234' });
    }
    if (m === 'PATCH') {
      const wid = u.pathname.split('/').pop()!;
      const parsed = WebhookSave.safeParse(r.request().postDataJSON());
      if (!parsed.success) return json(r, { error: { code: 'validation_failed', message: 'Invalid webhook', request_id: 'r' } }, 422);
      const ep = st.webhooks.find((x) => x.id === wid);
      if (!ep) return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r' } }, 404);
      Object.assign(ep, parsed.data);
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  // DNC
  await page.route('**/api/v1/dnc*', async (r) => {
    const m = r.request().method();
    if (m === 'GET') return json(r, { items: st.dnc, next_cursor: null } satisfies z.infer<typeof DncPage>);
    if (m === 'POST') {
      const parsed = DncAdd.safeParse(r.request().postDataJSON());
      if (!parsed.success) {
        st.bad.push(`POST /dnc: ${parsed.error.message}`);
        return json(r, { error: { code: 'validation_failed', message: 'Invalid numbers', request_id: 'r' } }, 422);
      }
      for (const p of parsed.data.phones) {
        const clean = p.replace(/\s+/g, '');
        const e164 = clean.startsWith('+') ? clean : `+91${clean.slice(-10)}`;
        if (!st.dnc.some((x) => x.phone_e164 === e164)) {
          st.dnc.unshift({ phone_e164: e164, reason: parsed.data.reason, created_at: NOW });
        }
      }
      return json(r, { ok: true });
    }
    return json(r, {}, 405);
  });

  await page.route('**/api/v1/dnd-import', (r) => {
    const parsed = DndImport.safeParse(r.request().postDataJSON());
    if (!parsed.success) return json(r, { error: { code: 'validation_failed', message: 'Invalid import', request_id: 'r' } }, 422);
    return json(r, { ok: true, updated: parsed.data.rows.length, ignored: 0 });
  });

  // Audit
  await page.route('**/api/v1/audit*', (r) => {
    if (role !== 'admin') {
      return json(r, { error: { code: 'forbidden', message: 'You do not have access to this', request_id: 'r' } }, 403);
    }
    return json(r, { items: st.audit, next_cursor: null } satisfies z.infer<typeof AuditPage>);
  });

  // Number health (P5-09)
  await page.route('**/api/v1/numbers/health', (r) => {
    st.numberHealthHits += 1;
    if (role !== 'supervisor' && role !== 'admin') {
      return json(r, { error: { code: 'forbidden', message: 'You do not have access to this', request_id: 'r' } }, 403);
    }
    return json(r, { items: st.numberHealth } satisfies z.infer<typeof NumberHealth>);
  });
}

test('bookings screen supports day and week views, capacity, add by hand, confirm, move, arrived, not arrived, cancel, and viewer masking', async ({ page }) => {
  const st = makeState();
  await install(page, st, { role: 'supervisor' });

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Bookings' }).click();
  await expect(page).toHaveURL(/\/app\/bookings$/);
  await expect(page.getByRole('heading', { name: 'Bookings', level: 1 })).toBeVisible();

  await page.getByLabel('Date').fill('2026-12-16');
  await expect(page.getByText('Lakshmi Devi')).toBeVisible();
  await expect(page.getByText('Ravi Kumar')).toBeVisible();
  await expect(page.getByText(/2 of 3 free/i)).toBeVisible();

  // Week view shows multiple days
  await page.getByRole('button', { name: 'Week' }).click();
  await expect(page.getByText('17 Dec')).toBeVisible();
  await page.getByRole('button', { name: 'Day', exact: true }).click();

  // Confirm held booking
  const lakshmiCard = page.locator('li', { hasText: 'Lakshmi Devi' });
  await lakshmiCard.getByRole('button', { name: 'Confirm' }).click();
  await expect(lakshmiCard.getByText('Confirmed')).toBeVisible();

  // Mark Lakshmi as arrived
  await lakshmiCard.getByRole('button', { name: 'Arrived', exact: true }).click();
  await expect(lakshmiCard.getByText('Arrived', { exact: true })).toBeVisible();

  // Mark Ravi as not arrived
  const raviCard = page.locator('li', { hasText: 'Ravi Kumar' });
  await raviCard.getByRole('button', { name: 'Not arrived' }).click();
  await expect(raviCard.getByText('Not arrived')).toBeVisible();

  // Add a booking by hand
  await page.getByRole('button', { name: 'Add booking' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Phone').fill('+919876543299');
  await dlg.getByLabel('Name').fill('Meena Iyer');
  await dlg.getByLabel('Party size').fill('2');
  await dlg.getByLabel('Note').fill('Weekend batch');
  await dlg.getByRole('button', { name: 'Save booking' }).click();
  await expect(page.getByText('Meena Iyer')).toBeVisible();

  // Move Meena's booking
  const meenaCard = page.locator('li', { hasText: 'Meena Iyer' });
  await meenaCard.getByRole('button', { name: 'Move' }).click();
  const moveDlg = page.getByRole('dialog');
  await moveDlg.getByLabel('New time').selectOption('2026-12-16T06:30:00.000Z');
  await moveDlg.getByRole('button', { name: 'Move booking' }).click();
  await expect(moveDlg).toHaveCount(0);

  // Cancel Meena's booking
  await meenaCard.getByRole('button', { name: 'Cancel' }).click();
  await expect(meenaCard.getByText('Canceled')).toBeVisible();
  expect(st.bad).toEqual([]);

  // Viewer sees masked phone and no action buttons
  const viewerPage = await page.context().newPage();
  await install(viewerPage, st, { role: 'viewer' });
  await viewerPage.goto('/login');
  await signIn(viewerPage);
  await expect(viewerPage).toHaveURL(/\/app$/);
  await viewerPage.goto('/app/bookings');
  await viewerPage.getByLabel('Date').fill('2026-12-16');
  await expect(viewerPage.getByText('+91 ••••• •3210').first()).toBeVisible();
  await expect(viewerPage.getByRole('button', { name: 'Add booking' })).toHaveCount(0);
  await expect(viewerPage.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
});

test('settings team, hours, calendars, dnc, activity filters, and plan-and-credits link work with role enforcement', async ({ page }) => {
  const st = makeState();
  await install(page, st, { role: 'admin' });

  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/app\/settings/);

  // Plan and credits links to /app/credits
  const creditsLink = page.getByRole('link', { name: 'Plan and credits' });
  await expect(creditsLink).toHaveAttribute('href', '/app/credits');

  // Team: each role explained in one sentence, last admin cannot be removed
  await expect(page.getByText(/Can change agents, team, billing, and all settings/i)).toBeVisible();
  await expect(page.getByText(/Can watch live calls/i)).toBeVisible();
  await expect(page.getByText(/Can take transferred calls/i)).toBeVisible();
  await expect(page.getByText(/Can view reports and bookings/i)).toBeVisible();

  const ashaRow = page.locator('tr', { hasText: 'Asha Rao' });
  await expect(ashaRow.getByRole('button', { name: 'Disable' })).toBeDisabled();

  // Invite a person
  await page.getByRole('button', { name: 'Invite person' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Full name').fill('Deepa Menon');
  await dlg.getByLabel('Email').fill('deepa@example.test');
  await dlg.getByLabel('Role').selectOption('telecaller');
  await dlg.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByText('Deepa Menon')).toBeVisible();

  // Change role & disable person
  const deepaRow = page.locator('tr', { hasText: 'Deepa Menon' });
  await deepaRow.getByLabel('Role for Deepa Menon').selectOption('supervisor');
  await deepaRow.getByRole('button', { name: 'Disable' }).click();
  await expect(deepaRow.getByText('Disabled')).toBeVisible();

  // Working hours
  await page.getByRole('tab', { name: 'Hours' }).click();
  await expect(page).toHaveURL(/\/app\/settings\/hours/);
  await page.getByLabel('Closing time').fill('19:00');
  await page.getByLabel('Sunday').check();
  await page.getByLabel('Add closed date').fill('2026-12-31');
  await page.getByRole('button', { name: 'Add date' }).click();
  await page.getByRole('button', { name: 'Save hours' }).click();
  await expect(page.getByText('Hours saved.')).toBeVisible();
  expect(st.business.work_end).toBe('19:00');
  expect(st.business.closed_dates).toContain('2026-12-31');

  // Calendars
  await page.getByRole('tab', { name: 'Calendars' }).click();
  await page.getByRole('button', { name: 'Add calendar' }).click();
  const calDlg = page.getByRole('dialog');
  await calDlg.getByLabel('Calendar name').fill('Dr. Rao Clinic');
  await calDlg.getByLabel('Slot length (minutes)').fill('30');
  await calDlg.getByLabel('Seats per slot').fill('2');
  await calDlg.getByRole('button', { name: 'Save calendar' }).click();
  await expect(page.getByText('Dr. Rao Clinic')).toBeVisible();

  // Do Not Call
  await page.getByRole('tab', { name: 'Do not call' }).click();
  await page.getByLabel('Phone numbers').fill('+919876543001\n+919876543002');
  await page.getByRole('button', { name: 'Add to do-not-call' }).click();
  await expect(page.getByText('+91 98765 43001')).toBeVisible();

  // Activity log (admin only): filter by person & kind, shows support visits
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByRole('cell', { name: 'Platform support' })).toBeVisible();
  await expect(page.getByText('Checking campaign window')).toBeVisible();
  await page.getByLabel('Kind').selectOption('support');
  await expect(page.getByRole('cell', { name: 'Platform support' })).toBeVisible();
  await expect(page.getByText('business.update')).toHaveCount(0);
  await page.getByLabel('Kind').selectOption('');
  await page.getByLabel('Person').selectOption(ADMIN_ID);
  await expect(page.getByText('business.update')).toBeVisible();
  await expect(page.getByText('work_end: 18:30 -> 19:00')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Platform support' })).toHaveCount(0);
  await page.getByLabel('Person').selectOption('__platform__');
  await expect(page.getByRole('cell', { name: 'Platform support' })).toBeVisible();

  // Supervisor cannot access Activity tab
  const supPage = await page.context().newPage();
  await install(supPage, st, { role: 'supervisor' });
  await supPage.goto('/login');
  await signIn(supPage);
  await expect(supPage).toHaveURL(/\/app$/);
  await supPage.goto('/app/settings');
  await expect(supPage.getByRole('tab', { name: 'Activity' })).toHaveCount(0);
  await supPage.goto('/app/settings/activity');
  await expect(supPage.getByText('You do not have access to this page.')).toBeVisible();
  expect(st.bad).toEqual([]);
});

test('messages and connections hide secrets after save, test webhooks with real reply, turn ad form green on lead, and hide unpurchased plan features', async ({ page }) => {
  const st = makeState();
  await install(page, st, { role: 'admin', features: ['campaigns', 'whatsapp', 'sms', 'webhooks', 'api_ingest'] });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/settings/messages');

  // Existing WhatsApp integration shows only hint, never secret
  await expect(page.getByText(/ending in 8899/i)).toBeVisible();

  // Save SMS Plivo integration
  await page.getByLabel('Sender ID').fill('PACECR');
  await page.getByLabel('DLT entity ID').fill('1101999990001');
  await page.getByRole('button', { name: 'Save SMS settings' }).click();
  await expect(page.getByText(/ending in CECR/i)).toBeVisible();

  // Add WhatsApp template
  await page.getByRole('button', { name: 'Add template' }).click();
  const tplDlg = page.getByRole('dialog');
  await tplDlg.getByLabel('Name').fill('fee_reminder');
  await tplDlg.getByLabel('Message text').fill('Hello {{1}}, reminder for {{2}}.');
  await tplDlg.getByLabel('Variables (comma separated)').fill('name, course');
  await tplDlg.getByRole('button', { name: 'Save template' }).click();
  await expect(page.getByText('fee_reminder')).toBeVisible();

  // Connections: ad forms & webhooks
  await page.getByRole('tab', { name: 'Connections' }).click();
  await expect(page.getByText('Waiting for first lead')).toBeVisible();

  // Simulate first lead arriving -> turns green
  st.leadSources[0]!.last_received_at = '2026-12-16T06:15:00.000Z';
  st.leadSources[0]!.counts = { found: 1, accepted: 1, duplicate: 0, invalid: 0 };

  // Create a new Meta Lead Ads source -> shows one-time ingest_url with copy button, secret never shown again
  await page.getByRole('button', { name: 'Add ad form' }).click();
  const srcDlg = page.getByRole('dialog');
  await srcDlg.getByLabel('Source type').selectOption('meta_lead_ads');
  await srcDlg.getByLabel('Label').fill('Instagram Admissions');
  await srcDlg.getByLabel('App secret').fill('meta-super-secret-xyz');
  await srcDlg.getByLabel('Page access token').fill('EAAB-secret-token-xyz');
  await srcDlg.getByRole('button', { name: 'Create connection' }).click();
  await expect(page.getByText('https://app.example.test/hooks/leads/tok_secret_once')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy address' })).toBeVisible();
  await expect(page.getByText('meta-super-secret-xyz')).toHaveCount(0);
  await expect(page.getByText('EAAB-secret-token-xyz')).toHaveCount(0);
  await expect(page.locator('.status-ok', { hasText: 'Receiving leads' })).toBeVisible();

  // Webhook: send a test shows real reply; deliveries & resend; create shows one-time secret
  const whCard = page.locator('li', { hasText: 'https://crm.example.test/hooks/voice' });
  await whCard.getByRole('button', { name: 'Send a test' }).click();
  await expect(whCard.getByText(/HTTP 202/)).toBeVisible();
  await expect(whCard.getByText('{"received":true,"queue":"crm-intake"}')).toBeVisible();

  await whCard.getByRole('button', { name: 'Deliveries' }).click();
  await expect(whCard.getByText('Bad Gateway from CRM upstream')).toBeVisible();
  await whCard.getByRole('button', { name: 'Resend' }).click();
  await expect(whCard.getByText('Pending')).toBeVisible();

  await page.getByRole('button', { name: 'Add webhook' }).click();
  const whDlg = page.getByRole('dialog');
  await whDlg.getByLabel('Endpoint URL').fill('https://crm2.example.test/hook');
  await whDlg.getByRole('button', { name: 'Create webhook' }).click();
  await expect(page.getByText('whsec_test_secret_once_1234')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy secret' })).toBeVisible();

  // Plan without whatsapp, sms, webhooks, api_ingest hides Messages and Connections tabs
  const starterPage = await page.context().newPage();
  await install(starterPage, st, { role: 'admin', features: ['campaigns', 'inbound'] });
  await starterPage.goto('/login');
  await signIn(starterPage);
  await expect(starterPage).toHaveURL(/\/app$/);
  await starterPage.goto('/app/settings');
  await expect(starterPage.getByRole('tab', { name: 'Team' })).toBeVisible();
  await expect(starterPage.getByRole('tab', { name: 'WhatsApp & SMS' })).toHaveCount(0);
  await expect(starterPage.getByRole('tab', { name: 'Connections' })).toHaveCount(0);
  expect(st.bad).toEqual([]);
});

test('bookings and settings fit inside a 360 px mobile screen without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const st = makeState();
  await install(page, st, { role: 'admin' });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);

  await page.goto('/app/bookings');
  await expect(page.getByRole('heading', { name: 'Bookings', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await page.goto('/app/settings/connections');
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('bookings respect calendar timezone from US browser, calendar multi-range hours survive edit, and ad-form edit/polling work', async ({ browser }) => {
  const st = makeState();
  const cal2Id = randomUUID();
  st.calendars.push({
    id: cal2Id,
    name: 'Morning Split Clinic',
    timezone: 'Asia/Kolkata',
    slot_minutes: 60,
    capacity: 1,
    weekly_hours: { '1': [['09:00', '12:00'], ['15:00', '18:00']] },
    closed_dates: [],
    created_at: NOW,
  });

  // Open browser in America/Los_Angeles to verify Asia/Kolkata bookings still render on 2026-12-16 at 10:00 am
  const ctx = await browser.newContext({ timezoneId: 'America/Los_Angeles' });
  const page = await ctx.newPage();
  await install(page, st, { role: 'admin' });

  await page.route(`**/api/v1/calendars/${cal2Id}/slots*`, (r) =>
    json(r, {
      items: [{ starts_at: '2026-12-16T03:30:00.000Z', free: 0 }], // all slots full -> forces custom date/time fallback
    } satisfies z.infer<typeof SlotList>),
  );

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/app/bookings');
  await page.getByLabel('Date').fill('2026-12-16');
  await expect(page.getByText('Lakshmi Devi')).toBeVisible();
  await expect(page.getByText('10:00 am').first()).toBeVisible();

  // Switching calendar in Add booking loads that calendar's slots (and falls back to date/time when all full)
  await page.getByRole('button', { name: 'Add booking' }).click();
  const addDlg = page.getByRole('dialog');
  await addDlg.getByLabel('Calendar').selectOption(cal2Id);
  await expect(addDlg.getByText('No open slots in this range. Choose a date and time below.')).toBeVisible();
  await addDlg.getByRole('button', { name: 'Cancel' }).click();

  // Editing Morning Split Clinic preserves both Monday intervals and rejects invalid range
  await page.goto('/app/settings/calendars');
  const splitRow = page.locator('li', { hasText: 'Morning Split Clinic' });
  await splitRow.getByRole('button', { name: 'Edit' }).click();
  const calDlg = page.getByRole('dialog');
  await expect(calDlg.getByLabel('Monday From 2')).toHaveValue('15:00');
  await expect(calDlg.getByLabel('Monday To 2')).toHaveValue('18:00');
  await calDlg.getByLabel('Monday From 2').fill('19:00');
  await calDlg.getByRole('button', { name: 'Save calendar' }).click();
  await expect(calDlg.getByText('Each opening range must end after it starts.')).toBeVisible();
  await calDlg.getByLabel('Monday From 2').fill('15:00');
  await calDlg.getByRole('button', { name: 'Save calendar' }).click();
  await expect(calDlg).toHaveCount(0);
  expect(st.calendars.find((c) => c.id === cal2Id)?.weekly_hours['1']).toEqual([
    ['09:00', '12:00'],
    ['15:00', '18:00'],
  ]);

  // Ad-form edit & automatic polling turning green when first lead arrives
  await page.goto('/app/settings/connections');
  const srcCard = page.locator('li', { hasText: 'Website Enquiry' });
  await expect(srcCard.getByText('Waiting for first lead')).toBeVisible();
  await srcCard.getByRole('button', { name: 'Edit' }).click();
  const srcEditDlg = page.getByRole('dialog');
  await srcEditDlg.getByLabel('Label').fill('Updated Website Form');
  await srcEditDlg.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByText('Updated Website Form')).toBeVisible();
  st.leadSources[0]!.last_received_at = '2026-12-16T06:20:00.000Z';
  await expect(page.locator('.status-ok', { hasText: 'Receiving leads' })).toBeVisible({ timeout: 8000 });

  // Scrub empty error renders inside scrub form
  await page.goto('/app/settings/dnc');
  await page.getByRole('button', { name: 'Import scrub' }).click();
  await expect(page.getByText('Paste at least one phone,blocked line.')).toBeVisible();

  expect(st.bad).toEqual([]);
  await ctx.close();
});

test('your numbers tab renders all health states, plain-English tired advice, role gating, and 360 px mobile layout', async ({ page }) => {
  const st = makeState();
  await install(page, st, { role: 'supervisor' });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);

  await page.goto('/app/settings');
  await page.getByRole('tab', { name: 'Your numbers' }).click();
  await expect(page).toHaveURL(/\/app\/settings\/numbers$/);

  await expect(page.getByRole('heading', { name: 'Your numbers' })).toBeVisible();
  const tiredRow = page.locator('tr', { hasText: '+91 14099 90001' });
  await expect(tiredRow.getByText('Tired')).toBeVisible();
  await expect(tiredRow.getByText('25%')).toBeVisible();
  await expect(tiredRow.getByText('50%')).toBeVisible();
  await expect(tiredRow.getByText(/Fewer people pick up calls from this number\. Rest it for a week\./)).toBeVisible();
  await expect(tiredRow.getByText(/Stop promotional calls from this number for 7 days/)).toBeVisible();

  const watchRow = page.locator('tr', { hasText: '+91 14099 90002' });
  await expect(watchRow.getByText('Watch')).toBeVisible();
  await expect(watchRow.getByText(/Use fewer calls a day/)).toBeVisible();

  const goodRow = page.locator('tr', { hasText: '+91 14099 90003' });
  await expect(goodRow.getByText('Good')).toBeVisible();

  const fewRow = page.locator('tr', { hasText: '+91 14099 90004' });
  await expect(fewRow.getByText('Too few calls', { exact: true })).toBeVisible();
  await expect(fewRow.getByText(/Too few calls in the last 7 days to check health yet\./)).toBeVisible();

  // 360 px mobile layout fits without horizontal overflow
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Viewer cannot see the tab or call GET /api/v1/numbers/health
  const hitsBeforeViewer = st.numberHealthHits;
  const viewerPage = await page.context().newPage();
  await install(viewerPage, st, { role: 'viewer' });
  await viewerPage.goto('/login');
  await signIn(viewerPage);
  await expect(viewerPage).toHaveURL(/\/app$/);
  await viewerPage.goto('/app/settings');
  await expect(viewerPage.getByRole('tab', { name: 'Your numbers' })).toHaveCount(0);
  await viewerPage.goto('/app/settings/numbers');
  await expect(viewerPage.getByText('You do not have access to this page.')).toBeVisible();
  expect(st.numberHealthHits).toBe(hitsBeforeViewer);
  expect(st.bad).toEqual([]);
});
