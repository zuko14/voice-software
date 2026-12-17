// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/api.ts
import { z } from 'zod';
import { BlockReason, HourMin, Id, IsoTime, Key, Lang, PageQuery, Phone, TenantRole, page } from './common.ts';
import { AgentSpec, FieldDef, LocalText, Mission } from './agent-spec.ts';
import { GoldenExpectation, GoldenScript, ProposalPatch } from './improve.ts';
import { CallMetrics, TurnLatency } from './turn.ts';
import { CreditAlert, Feature, LimitsPatch, PlanOverrides, SubscriptionRow } from './billing.ts';

// ---------- session ----------
export const Me = z.object({
  user_id: Id, email: z.string(), full_name: z.string(), must_change_password: z.boolean(), platform_role: z.enum(['owner', 'support']).nullable(),
  memberships: z.array(z.object({ tenant_id: Id, tenant_name: z.string(), role: TenantRole, status: z.string(), features: z.array(z.string()) })),
});
export const PasswordSet = z.object({ new_password: z.string().min(12).max(128) }); // clears must_change_password
export const PublicConfig = z.object({ supabase_url: z.string(), supabase_anon_key: z.string(), version: z.string() });

// ---------- owner panel ----------
export const Industry = z.enum(['education', 'healthcare', 'restaurant', 'real_estate', 'd2c', 'automotive', 'home_services', 'collections', 'b2b_saas', 'travel', 'other']);
export const TenantCreate = z.object({
  name: z.string().min(2).max(120), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/), industry: Industry, timezone: z.string().default('Asia/Kolkata'),
  default_language: Lang, admin: z.object({ email: z.email(), full_name: z.string().min(1), phone_e164: Phone.optional() }),
  plan_id: Id.nullable(), plan_overrides: PlanOverrides.default({}), template_key: z.string().nullable().default(null),
});
// plan_id null = "start the plan later": numbers and papers can take two weeks, and the client should not pay for them. Everything can be set up; calls need a plan.
export const TenantCreated = z.object({ tenant_id: Id, admin_user_id: Id, invite_sent: z.boolean() });
export const TenantPatch = z.object({ name: z.string().min(2), status: z.enum(['onboarding', 'active', 'suspended', 'closed']), industry: Industry,
  dlt_entity_id: z.string().nullable(), kyc_status: z.enum(['pending', 'verified', 'rejected']), reason: z.string().min(5) }).partial({
  name: true, status: true, industry: true, dlt_entity_id: true, kyc_status: true });
export const TenantRow = z.object({ id: Id, name: z.string(), slug: z.string(), industry: Industry, status: z.string(), kyc_status: z.string(), plan_name: z.string().nullable(),
  credits_left: z.number().int(), credit_alert: CreditAlert, open_request: z.boolean(), active_calls: z.number().int(), minutes_30d: z.number(), created_at: IsoTime,
  money_30d: z.object({ revenue_paise: z.number(), cost_paise: z.number(), margin_pct: z.number().nullable() }).nullable() }); // null for the `support` role
export const TenantPage = page(TenantRow);
export const TenantDetail = z.object({ tenant: TenantRow, limits: LimitsPatch.required(), subscription: SubscriptionRow.nullable(), numbers: z.array(z.lazy(() => NumberRow)), users: z.array(z.lazy(() => MemberRow)),
  go_live: z.array(z.object({ key: z.enum(['kyc', 'dlt_entity', 'number', 'a2p_declared', 'credits', 'live_agent', 'test_call']), done: z.boolean(), hint: z.string() })) });
export const TelephonyAccountCreate = z.object({ tenant_id: Id.nullable(), label: z.string().min(1), auth_id: z.string().regex(/^[A-Z0-9]{10,40}$/), auth_token: z.string().min(20),
  max_concurrent_calls: z.number().int().min(1).max(5000), calls_per_second: z.number().min(0.1).max(50),          // what Plivo confirmed for this account
  series_max: z.partialRecord(z.enum(['140', '1600', '1601']), z.number().int().min(0)) });
export const TelephonyAccountRow = TelephonyAccountCreate.omit({ auth_token: true }).extend({ id: Id, key_hint: z.string(), active_calls: z.number(), paused_until: IsoTime.nullable(),
  amount_currency: z.enum(['INR', 'USD']).nullable(), application_urls: z.object({ answer_url: z.string(), hangup_url: z.string() }) }); // pasted once into the Plivo console, for incoming calls
export const TelephonyAccountPatch = z.object({ label: z.string().min(1), auth_token: z.string().min(20), max_concurrent_calls: z.number().int().min(0).max(5000), calls_per_second: z.number().min(0.1).max(50),
  series_max: TelephonyAccountCreate.shape.series_max, amount_currency: z.enum(['INR', 'USD']) }).partial(); // a new token replaces the old secret
export const NumberCreate = z.object({ telephony_account_id: Id, tenant_id: Id.nullable(), e164: z.string().regex(/^\+[1-9]\d{3,14}$/),
  series: z.enum(['140', '1600', '1601', 'landline', 'mobile', 'tollfree']), purpose: z.enum(['promotional', 'service', 'transactional', 'inbound']),
  a2p_declared_at: z.iso.date().nullable(), carrier_dnd_scrub: z.boolean().default(false) });
// A patch schema must not inherit a .default(): Zod would fill it in and quietly overwrite the stored value.
export const NumberPatch = NumberCreate.omit({ e164: true, telephony_account_id: true }).extend({ carrier_dnd_scrub: z.boolean(), status: z.enum(['active', 'paused', 'released']) }).partial();
export const NumberRow = NumberCreate.extend({ id: Id, status: z.string(), inbound_agent_id: Id.nullable(), transfer_to_e164: Phone.nullable() });
export const NumberRouting = z.object({ inbound_agent_id: Id.nullable(), transfer_to_e164: Phone.nullable() }); // what a client admin may change
export const NumberHealth = z.object({ items: z.array(z.object({ number_id: Id, e164: z.string(), dials_7d: z.number(), answer_rate_7d: z.number().nullable(), answer_rate_prev_7d: z.number().nullable(),
  dnc_rate_7d: z.number().nullable(), short_call_rate_7d: z.number().nullable(), state: z.enum(['good', 'watch', 'tired', 'too_few_calls']), advice: z.string() })) });
export const SupportSessionCreate = z.object({ tenant_id: Id, reason: z.string().min(5) });
export const SupportSession = z.object({ id: Id, tenant_id: Id, expires_at: IsoTime });
export const PlatformOverview = z.object({ active_calls: z.number(), capacity: z.number(), calls_today: z.number(), minutes_30d: z.number(), tenants_active: z.number(),
  open_requests: z.number().int(), low_credits: z.array(z.object({ tenant_id: Id, name: z.string(), credits_left: z.number().int(), alert: CreditAlert })),
  money_month: z.object({ revenue_paise: z.number(), cost_paise: z.number(), profit_paise: z.number(), margin_pct: z.number().nullable() }).nullable(), // null for the `support` role
  providers: z.array(z.object({ name: z.string(), state: z.enum(['ok', 'degraded', 'down']), p95_ms: z.number().nullable(), error_rate: z.number() })),
  workers: z.array(z.object({ worker_id: z.string(), service: z.string(), active_calls: z.number(), capacity: z.number(), draining: z.boolean(), seen_at: IsoTime })),
  alerts: z.array(z.object({ key: z.string(), severity: z.enum(['warn', 'page']), text: z.string(), started_at: IsoTime })).default([]) });
export const ComplianceRulePatch = z.object({ earliest: HourMin, latest: HourMin, allowed_series: z.array(z.string()).min(1), requires_a2p_declaration: z.boolean(),
  inquiry_valid_days: z.number().int().min(0), dnd_valid_days: z.number().int().min(1), max_attempts_per_day: z.number().int().min(1), source_note: z.string().min(10) });
export const AuditPage = page(z.object({ id: z.number(), tenant_id: Id.nullable(), actor_user_id: Id.nullable(), actor_kind: z.string(), action: z.string(), target: z.string().nullable(), detail: z.unknown(), created_at: IsoTime }));

// ---------- team ----------
export const MemberInvite = z.object({ email: z.email(), full_name: z.string().min(1), phone_e164: Phone.optional(), role: TenantRole });
export const MemberPatch = z.object({ role: TenantRole, disabled: z.boolean(), available_for_transfer: z.boolean() }).partial();
export const MemberRow = z.object({ user_id: Id, email: z.string(), full_name: z.string(), phone_e164: Phone.nullable(), role: TenantRole, disabled: z.boolean(), available_for_transfer: z.boolean() });
export const MemberList = z.object({ items: z.array(MemberRow) });

// ---------- working hours ----------
export const Business = z.object({ name: z.string(), timezone: z.string(), work_start: HourMin, work_end: HourMin, work_days: z.array(z.number().int().min(1).max(7)).min(1), closed_dates: z.array(z.iso.date()) });
export const BusinessPatch = Business.pick({ work_start: true, work_end: true, work_days: true, closed_dates: true }).partial();

// ---------- agents ----------
export const AgentCreate = z.object({ name: z.string().min(1).max(60), direction: z.enum(['outbound', 'inbound', 'both']), template_key: z.string().nullable().default(null),
  prompt: z.string().max(20_000).nullable().default(null) }); // a natural-language brief or a pasted script such as intent.md
export const AgentRow = z.object({ id: Id, name: z.string(), direction: z.string(), status: z.string(), live_version: z.number().int().nullable(), languages: z.array(Lang),
  missions: z.array(Mission.pick({ id: true, label: true, direction: true, purpose: true })),
  calls_7d: z.number(), win_rate_7d: z.number().nullable(), quality_7d: z.number().nullable(), updated_at: IsoTime });
export const AgentList = z.object({ items: z.array(AgentRow) });
export const AgentDetail = z.object({ agent: AgentRow, draft: z.object({ version_id: Id, spec: AgentSpec, spec_hash: z.string() }).nullable(), live: z.object({ version_id: Id, version: z.number().int(), spec: AgentSpec, spec_hash: z.string() }).nullable(),
  problems: z.array(z.object({ path: z.string(), message: z.string() })) });
export const DraftSave = z.object({ spec: AgentSpec, base_hash: z.string() }); // base_hash = the `spec_hash` the editor started from; 409 conflict when the draft changed underneath
export const PublishResult = z.object({ version_id: Id, version: z.number().int(), prewarm_lines: z.number().int() });
// History for the Versions tab, newest first. `reason`: why this version was made live again (the text given to a rollback), null otherwise. `published_by_name`: a person, null for a draft or a removed user.
export const VersionRow = z.object({ id: Id, version: z.number().int(), status: z.string(), source: z.string(), spec: AgentSpec, published_at: IsoTime.nullable(), published_by_name: z.string().nullable(), reason: z.string().nullable() });
export const VersionList = z.object({ items: z.array(VersionRow) });
export const RollbackBody = z.object({ version_id: Id, reason: z.string().min(5) });
export const AgentPatch = z.object({ name: z.string().min(1).max(60), archived: z.boolean() }).partial(); // archiving is refused while a campaign or number uses it
// "Add a job" and "draft the translation" in the studio. Nothing is saved: the screen puts the answer into the draft, where a person checks it.
export const DraftHelp = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('job'), text: z.string().min(5).max(2000) }),                                                    // "remind parents three days before the fee is due"
  z.object({ kind: z.literal('translate'), from: Lang, to: Lang, texts: z.record(z.string(), z.string().max(600)).refine((m) => Object.keys(m).length <= 60) })]);
export const DraftHelpReply = z.object({ mission: Mission.nullable(), new_fields: z.array(FieldDef), texts: z.record(z.string(), z.string()), questions: z.array(z.string()) }); // texts: for `job`, new lines keyed `lines.<key>.text.<lang>`; for `translate`, the keys that were sent (a key that cannot be translated safely is left out and a question names it)
export const PreviewTurn = z.object({ version_id: Id, mission: Key, history: z.array(z.object({ role: z.enum(['agent', 'customer']), text: z.string() })).max(60), utterance: z.string().max(500), language: Lang, fields: z.record(z.string(), z.string()) });
export const PreviewTurnReply = z.object({ say: z.string(), node_id: z.string(), fields: z.record(z.string(), z.string()), outcome: z.string().nullable(), end_call: z.boolean(),
  facts: z.array(z.object({ chunk_id: Id, topic: z.string(), class: z.string() })), guardrail_hits: z.array(z.string()) });
export const WebCallCreate = z.object({ version_id: Id, mission: Key, language: Lang });   // talk to the agent from the browser, no phone number needed
export const WebCallTicket = z.object({ url: z.string().startsWith('wss://'), expires_at: IsoTime });
export const VoicePreview = z.object({ language: Lang, provider: z.enum(['sarvam', 'deepgram']), model: z.string(), voice: z.string(), pace: z.number(), text: z.string().max(300) });
export const TemplateList = z.object({ items: z.array(z.object({ key: z.string(), industry: Industry, name: z.string(), description: z.string(), direction: z.string() })) });

// ---------- knowledge ----------
export const DocumentCreate = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), title: z.string(), url: z.url({ protocol: /^https?$/ }), max_pages: z.number().int().min(1).max(30).default(10) }),
  z.object({ kind: z.literal('text'), title: z.string(), text: z.string().min(1).max(100_000) }),
  z.object({ kind: z.literal('faq'), title: z.string(), items: z.array(z.object({ question: z.string(), answer: z.string() })).min(1).max(500) }),
  z.object({ kind: z.literal('pdf'), title: z.string(), storage_path: z.string() }),
]);
export const DocumentList = z.object({ items: z.array(z.object({ id: Id, kind: z.string(), title: z.string(), status: z.string(), error: z.string().nullable(), chunks: z.number(), pending_review: z.number(), created_at: IsoTime })) });
export const ChunkSave = z.object({ class: z.enum(['verified', 'conditional', 'forbidden']), topic: Key, question: z.string().default(''), content: z.string().min(1).max(1200),
  spoken: LocalText.default({}), triggers: z.array(z.string()).default([]), approve: z.boolean() });
export const ChunkRow = ChunkSave.omit({ approve: true }).extend({ id: Id, document_id: Id.nullable(), source_quote: z.string(), approved_at: IsoTime.nullable(), variants: z.array(z.string()) });
export const ChunkPage = page(ChunkRow);
export const KnowledgeSearch = z.object({ q: z.string().min(1).max(300), language: Lang });
export const KnowledgeHits = z.object({ items: z.array(z.object({ chunk: ChunkRow, score: z.number(), locked: z.boolean() })), took_ms: z.number() });

// ---------- leads ----------
export const UploadRequest = z.object({ purpose: z.enum(['knowledge', 'lead-uploads']), files: z.array(z.object({ name: z.string(), size: z.number().int().max(25_000_000), mime: z.string() })).min(1).max(20) });
export const UploadTicket = z.object({ uploads: z.array(z.object({ path: z.string(), signed_url: z.string(), expires_at: IsoTime })) });
export const BatchCreate = z.object({ source: z.enum(['photo', 'csv', 'xlsx', 'manual']), label: z.string().default(''), storage_paths: z.array(z.string()).max(20).default([]),
  rows: z.array(z.object({ phone: z.string(), name: z.string().default(''), attributes: z.record(z.string(), z.string()).default({}) })).max(500).optional(),
  column_map: z.record(z.string(), z.string()).optional(), consent_basis: z.enum(['none', 'digital_inquiry', 'explicit', 'existing_customer']), consent_note: z.string().max(500) });
export const BatchRow = z.object({ id: Id, source: z.string(), label: z.string(), status: z.string(), counts: z.record(z.string(), z.number()), error: z.string().nullable(), created_at: IsoTime });
export const BatchPage = page(BatchRow);
export const CsvPreview = z.object({ columns: z.array(z.string()), sample: z.array(z.array(z.string())).max(10), guess: z.record(z.string(), z.string()) });
export const OcrRow = z.object({ id: Id, image_url: z.string(), bbox: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable(), raw_text: z.string(), phone_candidate: z.string().nullable(),
  phone_e164: Phone.nullable(), name: z.string(), attributes: z.record(z.string(), z.string()), digit_confidence: z.array(z.number()), confidence: z.number(), status: z.string() });
export const OcrRowPage = page(OcrRow);
export const OcrDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept'), phone: z.string(), name: z.string().default('') }), z.object({ action: z.literal('reject') })]);
export const LeadQuery = PageQuery.extend({ stage: z.string().optional(), batch_id: Id.optional(), q: z.string().max(80).optional() });
export const LeadRow = z.object({ id: Id, phone_e164: z.string(), name: z.string(), language: Lang.nullable(), attributes: z.record(z.string(), z.unknown()), stage: z.string(), consent_basis: z.string(), dnd_status: z.string(),
  last_call: z.object({ id: Id, outcome: z.string().nullable(), at: IsoTime }).nullable(), created_at: IsoTime });
export const LeadPage = page(LeadRow);
export const TimelineItem = z.object({ kind: z.enum(['created', 'call', 'message', 'booking', 'task', 'chat', 'do_not_call']), at: IsoTime, title: z.string(), detail: z.string(), ref_id: z.string().nullable() });
export const LeadDetail = z.object({ lead: LeadRow.extend({ assigned_to: Id.nullable(), consent_proof: z.string(), do_not_call: z.boolean(), in_campaigns: z.array(z.object({ id: Id, name: z.string(), state: z.string(), next_attempt_at: IsoTime.nullable() })) }),
  timeline: z.array(TimelineItem).max(200) });
export const LeadPatch = z.object({ name: z.string(), language: Lang.nullable(), stage: z.enum(['new', 'contacted', 'interested', 'booked', 'converted', 'lost', 'invalid']), attributes: z.record(z.string(), z.string()), assigned_to: Id.nullable() }).partial();
export const DncAdd = z.object({ phones: z.array(z.string()).min(1).max(5000), reason: z.enum(['caller_request', 'complaint', 'admin', 'import']) });
export const DncPage = page(z.object({ phone_e164: z.string(), reason: z.string(), created_at: IsoTime }));
export const DndImport = z.object({ rows: z.array(z.object({ phone: z.string(), blocked: z.boolean() })).min(1).max(50_000), checked_at: IsoTime });
export const DndImportResult = z.object({ ok: z.literal(true), updated: z.number().int(), ignored: z.number().int() });
export const LeadSourceCreate = z.object({ kind: z.enum(['generic', 'meta_lead_ads', 'google_ads', 'website_form']), label: z.string(), campaign_id: Id.nullable(), field_map: z.record(z.string(), z.string()), app_secret: z.string().optional(),
  page_access_token: z.string().optional() }); // meta_lead_ads needs both: its webhook carries only a leadgen_id, the answers are fetched
export const LeadSourceCreated = z.object({ id: Id, ingest_url: z.string() }); // the token is shown once
export const LeadSourcePatch = z.object({ label: z.string(), campaign_id: Id.nullable(), field_map: z.record(z.string(), z.string()), enabled: z.boolean(), new_token: z.literal(true) }).partial(); // new_token: the old address stops working
export const GenericLead = z.object({ external_id: z.string().max(200).optional(), phone: z.string(), name: z.string().default(''), language: Lang.optional(), submitted_at: IsoTime.optional(), attributes: z.record(z.string(), z.string()).default({}) });

// ---------- campaigns ----------
export const CampaignSave = z.object({
  name: z.string().min(1).max(120), kind: z.enum(['bulk', 'instant', 'automation']).default('bulk'), mission: Key, // the server copies `purpose` from the mission
  brief: z.string().max(4000).default(''),
  agent_id: Id, phone_number_id: Id, priority: z.number().int().min(1).max(9).default(5), max_concurrent: z.number().int().min(1), timezone: z.string().default('Asia/Kolkata'),
  window_start: HourMin, window_end: HourMin, days_of_week: z.array(z.number().int().min(1).max(7)).min(1), blackout_dates: z.array(z.iso.date()).default([]),
  retry_policy: z.object({ max_attempts: z.number().int().min(1).max(8), no_answer_min: z.array(z.number().int().min(5)), busy_min: z.array(z.number().int().min(5)), failed_min: z.array(z.number().int().min(5)) }),
  starts_at: IsoTime.nullable(), ends_at: IsoTime.nullable(),
  pilot_size: z.number().int().min(1).max(500).nullable().default(20),      // "Try with 20 people first": pauses until someone presses Continue
  max_new_per_day: z.number().int().min(1).nullable().default(null),        // no more new people a day than the team can follow up
  missed_call_template_id: Id.nullable().default(null),
  // Lists are called in the order given: the first list is batch 1 (campaign_leads.wave = 1), the second is batch 2, and so on.
  audience: z.object({ batch_ids: z.array(Id).max(50), stages: z.array(z.string()), lead_ids: z.array(Id).max(5000) }).partial(),
});
export const CampaignWindow = z.object({ start: HourMin, end: HourMin, clamped: z.boolean() });
export const CampaignCreated = z.object({ id: Id, window: CampaignWindow });
export const CampaignUpdated = z.object({ ok: z.literal(true), window: CampaignWindow });
export const CampaignPreview = z.object({ total: z.number(), callable_now: z.number(), blocked: z.array(z.object({ reason: BlockReason, count: z.number() })),
  window: CampaignWindow,
  eta: z.object({ throughput_per_min: z.number(), first_pass_minutes: z.number(), finishes_at: IsoTime.nullable(), limited_by: z.enum(['concurrency', 'rate', 'window', 'credits']) }),
  credits: z.object({ low: z.number().int(), high: z.number().int(), available: z.number().int(), enough: z.boolean() }) }); // enough = available >= high
export const CampaignRow = z.object({ id: Id, name: z.string(), kind: z.string(), mission: Key, purpose: z.string(), status: z.string(), pause_reason: z.string().nullable(), agent_id: Id, total: z.number(), pending: z.number(), active: z.number(), done: z.number(), blocked: z.number(), wins: z.number(), connect_rate: z.number().nullable(), eta_at: IsoTime.nullable(), created_at: IsoTime });
export const CampaignPage = page(CampaignRow);
export const CampaignDetail = z.object({ campaign: CampaignRow, settings: CampaignSave, outcomes: z.array(z.object({ key: z.string(), label: z.string(), count: z.number() })),
  credits_used: z.number().int(),
  waiting: z.array(z.object({ reason: z.enum(['first_call', 'no_answer', 'busy', 'failed', 'callback', 'line_dropped']), count: z.number(), next_at: IsoTime.nullable() })), // the retry breakdown
  batches: z.array(z.object({ wave: z.number().int(), label: z.string(), total: z.number(), done: z.number() })), blocked: z.array(z.object({ reason: z.string(), count: z.number() })),
  pilot: z.object({ size: z.number().int(), called: z.number().int(), answered: z.number().int(), wins: z.number().int(), to_listen: z.array(Id).max(5) }).nullable() });
export const CampaignAction = z.object({ action: z.enum(['launch', 'pause', 'resume', 'cancel']) });

// ---------- calls ----------
export const CallNow = z.object({ agent_id: Id, mission: Key, phone_number_id: Id, phone: z.string(), name: z.string().default(''), consent_basis: z.enum(['digital_inquiry', 'explicit', 'existing_customer']), consent_note: z.string().min(3) });
export const CallQuery = PageQuery.extend({ lead_id: Id.optional(), campaign_id: Id.optional(), agent_id: Id.optional(), outcome: z.string().optional(), status: z.string().optional(), from: IsoTime.optional(), to: IsoTime.optional(), q: z.string().optional() });
export const CallRow = z.object({ id: Id, direction: z.string(), customer_phone: z.string(), lead_name: z.string().nullable(), status: z.string(), outcome: z.string().nullable(), language: Lang.nullable(), intent: z.string().nullable(),
  interest_score: z.number().nullable(), summary: z.string().nullable(), duration_sec: z.number().nullable(), quality: z.number().nullable(), agent_name: z.string(), mission: z.string(), campaign_name: z.string().nullable(), created_at: IsoTime });
export const CallPage = page(CallRow);
export const TurnRow = z.object({ seq: z.number(), role: z.string(), text: z.string(), language: z.string().nullable(), node_id: z.string().nullable(), interrupted: z.boolean(), guardrail_hits: z.array(z.string()),
  facts: z.array(z.object({ chunk_id: Id, topic: z.string() })), latency: TurnLatency.nullable(), started_ms: z.number() });
// How well the call went. Token counts, provider names and prices stay inside.
export const CallQuality = CallMetrics.pick({ turns: true, first_audio_p50: true, first_audio_p95: true, content_p50: true, content_p95: true, barge_ins: true, false_barge_ins: true,
  guardrail_hits: true, agent_talk_ms: true, customer_talk_ms: true });
export const CallDetail = z.object({ call: CallRow, fields: z.record(z.string(), z.unknown()), unsure_fields: z.array(z.string()), turns: z.array(TurnRow), recording_url: z.string().nullable(), quality: CallQuality.nullable(), peaks: z.unknown().nullable(), credits_used: z.number().int().nullable(), evaluation: z.unknown().nullable(), error: z.string().nullable() }); // error: plain words for a person, never a provider's text
export const CallFieldsFix = z.object({ fields: z.record(Key, z.string()) }); // a person corrects what was noted; clears those keys from unsure_fields
export const CallCommand = z.discriminatedUnion('command', [
  z.object({ command: z.literal('hangup') }), z.object({ command: z.literal('transfer'), to: Phone.optional() }), z.object({ command: z.literal('whisper'), text: z.string().min(1).max(300) }),
  z.object({ command: z.literal('say_line'), line: Key }), z.object({ command: z.literal('monitor_start') }), z.object({ command: z.literal('monitor_stop') })]);
export const CallCommandRow = z.object({ id: z.string(), command: z.string(), args: z.record(z.string(), z.unknown()), handled_at: IsoTime.nullable(), result: z.string().nullable(), created_at: IsoTime });
export const CallCommandReply = z.object({ ok: z.literal(true), id: z.string(), handled_at: IsoTime.nullable(), result: z.string().nullable() });
export const CallCommandList = z.object({ items: z.array(CallCommandRow) });
// last_text is null for telecallers and viewers: words of a live call are for admins and supervisors (ADR-028).
export const LiveCalls = z.object({ items: z.array(CallRow.extend({ answered_at: IsoTime.nullable(), node_id: z.string().nullable(), last_text: z.string().nullable(),
  agent_id: Id.optional(), transfer_user_id: Id.nullable().optional(), transfer_reason: z.string().nullable().optional(), last_turn_at: IsoTime.nullable().optional(), needs_person: z.string().nullable().optional() })), capacity: z.number(), active: z.number() });

// ---------- calendar, messages, webhooks ----------
export const CalendarSave = z.object({ name: z.string(), timezone: z.string(), slot_minutes: z.number().int().min(5).max(480), capacity: z.number().int().min(1), weekly_hours: z.record(z.string().regex(/^[1-7]$/), z.array(z.tuple([HourMin, HourMin]))), closed_dates: z.array(z.iso.date()) });
export const SlotQuery = z.object({ from: IsoTime, to: IsoTime });
export const SlotList = z.object({ items: z.array(z.object({ starts_at: IsoTime, free: z.number().int() })) });
export const AppointmentPage = page(z.object({ id: Id, starts_at: IsoTime, status: z.string(), lead_name: z.string().nullable(), phone: z.string().nullable(), call_id: Id.nullable(), party_size: z.number(), details: z.unknown() }));
export const AppointmentSave = z.object({ calendar_id: Id, starts_at: IsoTime, party_size: z.number().int().min(1).max(500).default(1), phone: z.string(), name: z.string().default(''), note: z.string().max(500).default('') });
export const AppointmentPatch = z.object({ status: z.enum(['confirmed', 'canceled', 'no_show', 'completed']), starts_at: IsoTime }).partial(); // a move checks for room like a new booking
export const MessageTemplateSave = z.object({ channel: z.enum(['whatsapp', 'sms']), name: z.string(), language: z.string(), body: z.string().max(1024), variables: z.array(Key), dlt_template_id: z.string().nullable() });
export const WebhookSave = z.object({ url: z.url({ protocol: /^https$/ }), events: z.array(z.enum(['call.completed', 'booking.created', 'lead.updated', 'campaign.completed', 'call.transferred', 'task.created'])).min(1), enabled: z.boolean() });
export const WebhookCreated = z.object({ id: Id, signing_secret: z.string() });
export const DeliveryPage = page(z.object({ id: Id, event: z.string(), status: z.string(), attempts: z.number(), response_status: z.number().nullable(), response_body: z.string().nullable(), created_at: IsoTime }));
export const IntegrationList = z.object({ items: z.array(z.object({ kind: z.string(), hint: z.string(), connected_at: IsoTime })) }); // never the secret itself
export const IntegrationSave = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('whatsapp_cloud'), phone_number_id: z.string(), access_token: z.string(), app_secret: z.string() }),
  z.object({ kind: z.literal('sms_plivo'), sender_id: z.string(), dlt_entity_id: z.string() })]);
export const ItemList = z.object({ items: z.array(z.unknown()) });

// ---------- follow-up list ----------
export const TaskKind = z.enum(['hot_lead', 'callback', 'question', 'complaint', 'ticket', 'check_result']);
export const TaskQuery = PageQuery.extend({ status: z.enum(['open', 'done', 'dismissed']).default('open'), mine: z.stringbool().default(false), kind: TaskKind.optional() });
export const TaskRow = z.object({ id: Id, kind: TaskKind, title: z.string(), detail: z.string(), urgent: z.boolean(), status: z.string(), lead: z.object({ id: Id, name: z.string(), phone_e164: z.string() }).nullable(),
  call_id: Id.nullable(), assigned_to: Id.nullable(), due_at: IsoTime, created_at: IsoTime });
export const TaskPage = page(TaskRow);
export const TaskPatch = z.object({ status: z.enum(['open', 'done', 'dismissed']), assigned_to: Id.nullable(), due_at: IsoTime }).partial();

// ---------- custom actions: the client's own system, during a call ----------
export const ActionParam = z.object({ key: Key, label: z.string().min(1).max(120), from: z.enum(['customer', 'caller_phone', 'field']), field: Key.nullable().default(null), required: z.boolean().default(true) });
export const CustomActionSave = z.object({
  key: Key, description: z.string().min(5).max(300), method: z.enum(['GET', 'POST']), url: z.url({ protocol: /^https$/ }), // {param} placeholders are URL-encoded
  auth: z.object({ header: z.string().regex(/^[A-Za-z0-9-]{1,60}$/), value: z.string().min(1) }).nullable(),               // stored encrypted, never returned
  params: z.array(ActionParam).max(6), reply_map: z.record(Key, z.string().regex(/^[A-Za-z0-9_.[\]]{1,120}$/)).refine((m) => Object.keys(m).length >= 1 && Object.keys(m).length <= 8),
  changes_data: z.boolean(), enabled: z.boolean(),
});
export const CustomActionList = z.object({ items: z.array(CustomActionSave.omit({ auth: true }).extend({ id: Id, has_auth: z.boolean(), last_error: z.string().nullable() })) });
export const ActionTest = z.object({ values: z.record(Key, z.string()) });
export const ActionTestResult = z.object({ ok: z.boolean(), took_ms: z.number(), http_status: z.number().nullable(), seen_by_agent: z.record(z.string(), z.string()), error: z.string().nullable() });

// ---------- automations: "when this happens, call them" ----------
const Minutes = z.number().int().min(5).max(60 * 24 * 60);
export const AutomationConfig = z.discriminatedUnion('trigger', [
  z.object({ trigger: z.literal('before_booking'), minutes: Minutes, calendar_ids: z.array(Id).default([]) }),             // empty = every calendar
  z.object({ trigger: z.literal('after_booking'), minutes: Minutes, calendar_ids: z.array(Id).default([]) }),              // feedback call
  z.object({ trigger: z.literal('booking_no_show'), minutes: Minutes }),
  z.object({ trigger: z.literal('date_field'), field: Key, days: z.number().int().min(-60).max(60), at: HourMin }),        // fee due, renewal, service due. Negative = after the date
  z.object({ trigger: z.literal('stage_reached'), stage: z.enum(['contacted', 'interested', 'booked', 'converted', 'lost']), minutes: Minutes }),
]);
export const AutomationSave = z.object({ name: z.string().min(1).max(120), config: AutomationConfig, campaign_id: Id, enabled: z.boolean() });
export const AutomationList = z.object({ items: z.array(AutomationSave.extend({ id: Id, added_7d: z.number(), last_run_at: IsoTime.nullable() })) });
export const AutomationPreview = z.object({ next_7_days: z.number(), sample: z.array(z.object({ name: z.string(), at: IsoTime, because: z.string() })).max(5) });

// ---------- WhatsApp conversations ----------
export const ChatRow = z.object({ id: Id, lead: z.object({ id: Id, name: z.string(), phone_e164: z.string() }), status: z.enum(['agent', 'human', 'closed']), last_text: z.string(), last_at: IsoTime, can_reply_until: IsoTime });
export const ChatPage = page(ChatRow);
export const ChatDetail = z.object({ chat: ChatRow, messages: z.array(z.object({ id: z.number(), role: z.enum(['agent', 'customer', 'person']), text: z.string(), at: IsoTime })) });
export const ChatPatch = z.object({ status: z.enum(['agent', 'human', 'closed']) }); // "I'll take over" / "Give back to the agent"
export const ChatSend = z.object({ text: z.string().min(1).max(1000) });             // only within 24 hours of the customer's last message

// ---------- analytics and improvement ----------
export const AnalyticsQuery = z.object({ from: z.iso.date(), to: z.iso.date(), agent_id: Id.optional(), campaign_id: Id.optional() });
export const Analytics = z.object({
  totals: z.object({ dials: z.number(), connected: z.number(), conversations: z.number(), wins: z.number(), minutes: z.number(), credits: z.number().int(), credits_per_win: z.number().nullable() }),
  funnel: z.array(z.object({ step: z.string(), count: z.number() })), by_day: z.array(z.object({ day: z.string(), dials: z.number(), connected: z.number(), wins: z.number() })),
  by_hour: z.array(z.object({ hour: z.number(), dials: z.number(), connect_rate: z.number() })), outcomes: z.array(z.object({ key: z.string(), count: z.number() })),
  by_mission: z.array(z.object({ agent_id: Id, mission: z.string(), label: z.string(), conversations: z.number(), wins: z.number(), credits_per_win: z.number().nullable() })),
  intents: z.array(z.object({ key: z.string(), count: z.number() })), objections: z.array(z.object({ id: z.string(), count: z.number(), won_after: z.number() })), top_questions: z.array(z.object({ topic: z.string(), count: z.number(), answered: z.boolean() })),
  latency: z.object({ first_audio_p50: z.number().nullable(), first_audio_p95: z.number().nullable(), content_p50: z.number().nullable(), content_p95: z.number().nullable() }), quality_avg: z.number().nullable(),
});
export const ProposalRow = z.object({ id: Id, agent_id: Id, kind: z.string(), title: z.string(), rationale: z.string(), patch: ProposalPatch, status: z.string(), needs_fact: z.boolean(),
  evidence: z.array(z.object({ call_id: Id, turn_seq: z.number(), text: z.string() })), regression: z.unknown().nullable(), experiment: z.unknown().nullable(), created_at: IsoTime });
export const ProposalPage = page(ProposalRow);
export const ProposalDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('answer_fact'), answer: z.string().min(1).max(1200), class: z.enum(['verified', 'conditional', 'forbidden']), triggers: z.array(z.string()).default([]) }),
  z.object({ action: z.literal('approve'), rollout: z.enum(['canary', 'full']) }), z.object({ action: z.literal('reject'), reason: z.string().min(3) }), z.object({ action: z.literal('rollback'), reason: z.string().min(3) })]);
export const EvaluationVerdict = z.object({ verdict: z.enum(['agree', 'disagree']), note: z.string().max(1000).default('') });
export const GoldenSave = z.object({ name: z.string().min(1), mode: z.enum(['scripted', 'persona']), language: Lang, script: GoldenScript, expectations: z.array(GoldenExpectation).min(1), critical: z.boolean(), enabled: z.boolean() });
export const GoldenFromCall = z.object({ call_id: Id, name: z.string().min(1) }); // fills a scripted test from a real call, with names and numbers replaced
