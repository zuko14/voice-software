// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/billing.ts
import { z } from 'zod';
import { Id, IsoTime, Lang, Ok, Phone, page } from './common.ts';

const Count = z.number().int().min(0);
const Paise = z.number().int().min(0);
const Day = z.iso.date();

// ---------- what a client may do: copied into tenant_limits ----------
export const Feature = z.enum(['campaigns', 'inbound', 'ocr', 'whatsapp', 'sms', 'webhooks', 'self_improvement', 'api_ingest', 'automations', 'custom_actions', 'whatsapp_chat']);
export const LimitsPatch = z.object({
  max_concurrent_calls: z.number().int().min(0).max(1000), inbound_reserved_lines: Count, max_daily_calls: Count, max_agents: Count, max_users: z.number().int().min(1), max_leads: Count,
  max_call_seconds: z.number().int().min(60).max(900), languages: z.array(Lang).min(1), features: z.array(Feature), recording_retention_days: z.number().int().min(1).max(730),
}).partial();

// ---------- plans (owner) ----------
export const PlanTerms = z.object({
  monthly_price_paise: Paise, monthly_credits: Count, rollover_credits_cap: Count,
  pulse_seconds: z.union([z.literal(15), z.literal(30), z.literal(60)]), credits_per_pulse: z.number().int().min(1).max(100),
  credits_per_ocr_page: Count, credits_per_whatsapp: Count, credits_per_sms: Count, credits_per_chat_reply: Count,
});
export const PlanSave = PlanTerms.extend({ key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), name: z.string().min(2).max(60), limits: LimitsPatch,
  target_margin_pct: z.number().int().min(0).max(100), internal_note: z.string().max(1000), active: z.boolean() }); // always the whole plan, so nothing is filled in by accident
export const PlanRow = PlanSave.extend({ id: Id, clients: Count, updated_at: IsoTime, cost_per_minute_paise: z.number().nullable() }); // our measured cost of a connected minute for the clients on it, last 30 days; null before any minute
export const PlanList = z.object({ items: z.array(PlanRow) });
export const PlanOverrides = PlanTerms.partial().extend({ limits: LimitsPatch.optional() }).strict(); // "Growth, but 12 lines and 5,000 credits"
export const PlanAssign = z.object({ plan_id: Id, overrides: PlanOverrides.default({}), when: z.enum(['now', 'next_cycle']) });
export const PlanAssigned = z.object({ result: z.enum(['started', 'scheduled', 'unchanged']) });
export const SubscriptionPatch = z.object({ auto_renew: z.boolean(), inbound_zero_mode: z.enum(['grace', 'message']), inbound_grace_credits: z.number().int().min(0).max(1000), resume_after_credits: z.boolean() }).partial();
export const SubscriptionRow = PlanTerms.extend({ plan_id: Id, plan_name: z.string(), status: z.enum(['active', 'past_due', 'ended']), overrides: PlanOverrides,
  cycle_start: Day, cycle_end: Day, next_plan_id: Id.nullable(), monthly_left: Count, extra_left: z.number().int(), reserved: Count }).extend(SubscriptionPatch.required().shape);

// ---------- credits (client) ----------
export const CreditAlert = z.enum(['none', 'low', 'zero']);
export const CreditKind = z.enum(['monthly_grant', 'monthly_expire', 'topup', 'adjustment', 'refund', 'call', 'ocr', 'whatsapp', 'sms', 'chat']);
export const RequestRow = z.object({ id: Id, credits: Count.nullable(), note: z.string(), resume_campaigns: z.boolean(), status: z.enum(['open', 'approved', 'declined', 'canceled']),
  granted_credits: Count.nullable(), reply: z.string(), requested_by_name: z.string(), created_at: IsoTime, decided_at: IsoTime.nullable() });
export const CreditsSummary = z.object({ // everything the credits bar, Home and the credits page need, in one small reply
  plan_name: z.string().nullable(), status: z.enum(['active', 'past_due', 'ended', 'not_started']), monthly_price_paise: Paise.nullable(),
  monthly_credits: Count, monthly_left: Count, extra_left: z.number().int(), in_use: Count, available: z.number().int(), used_this_month: Count, // available = monthly + extra - in use
  renews_on: Day.nullable(), next_plan_name: z.string().nullable(), alert: CreditAlert,
  est_calls_left: Count.nullable(), est_minutes_left: Count, days_left: Count.nullable(),  // calls: from this client's own average; null until 20 calls are settled
  terms: PlanTerms.omit({ monthly_price_paise: true, monthly_credits: true }).nullable(), limits: LimitsPatch.required(), active_calls: Count, calls_today: Count,
  contact: z.object({ whatsapp: Phone.nullable(), phone: Phone.nullable(), email: z.string().nullable(), payment_note: z.string() }),
  packs: z.array(z.object({ credits: z.number().int().min(1), price_paise: Paise })), open_request: RequestRow.nullable(),
});
export const CreditUsageQuery = z.object({ from: Day, to: Day, by: z.enum(['agent', 'campaign', 'mission', 'channel', 'day']) });
export const CreditUsage = z.object({ total: Count, items: z.array(z.object({ key: z.string(), label: z.string(), credits: Count, calls: Count, minutes: z.number() })) }); // items add up to total, always
export const CreditHistoryQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), kind: CreditKind.optional(), from: Day.optional(), to: Day.optional() });
export const CreditHistory = page(z.object({ id: z.number(), at: IsoTime, kind: CreditKind, bucket: z.enum(['monthly', 'extra']), credits: z.number().int(), note: z.string(),
  call_id: Id.nullable(), what: z.string() })); // what = "Call with Ravi, 2 min 10 s", "Photo register.jpg", "Extra credits"
export const CreditAsk = z.object({ credits: z.number().int().min(1).max(10_000_000).nullable(), note: z.string().max(500).default(''), resume_campaigns: z.boolean().default(true) }); // null = "please contact me"

// ---------- credits (owner) ----------
export const OwnerRequestRow = RequestRow.extend({ tenant_id: Id, tenant_name: z.string(), plan_name: z.string(), credits_left: z.number().int(), used_30d: Count, suggested_price_paise: Paise.nullable(),
  contact_phone: Phone.nullable(), paused_campaigns: Count });
export const OwnerRequestPage = page(OwnerRequestRow);
const Payment = { amount_paise: Paise, gst_paise: Paise.default(0), invoice_no: z.string().max(60).nullable().default(null), payment_ref: z.string().max(80).nullable().default(null), paid: z.boolean() };
export const RequestDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), credits: z.number().int().min(1), ...Payment, reply: z.string().max(300).default('') }),
  z.object({ action: z.literal('decline'), reply: z.string().min(3).max(300) })]);
export const CreditGrant = z.object({ kind: z.enum(['topup', 'adjustment', 'refund']), credits: z.number().int(), ...Payment, amount_paise: z.number().int(), ref: z.string().min(3).max(80), note: z.string().max(300).default('') })
  .refine((g) => g.credits !== 0 || g.amount_paise !== 0, 'nothing to add');
export const GrantResult = z.object({ added: z.boolean(), credits_left: z.number().int(), resumed_campaigns: Count }); // added false = this reference was used before
export const RevenueRow = z.object({ id: z.number(), tenant_id: Id, tenant_name: z.string(), kind: z.enum(['subscription', 'topup', 'adjustment', 'refund']), amount_paise: z.number().int(), gst_paise: z.number().int(), on_date: Day,
  invoice_no: z.string().nullable(), payment_ref: z.string().nullable(), paid_at: IsoTime.nullable(), canceled_at: IsoTime.nullable(), note: z.string() });
export const RevenueQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), tenant_id: Id.optional(), unpaid: z.stringbool().default(false) });
export const RevenuePage = page(RevenueRow);
export const RevenuePatch = z.object({ invoice_no: z.string().max(60), payment_ref: z.string().max(80), paid: z.literal(true), canceled: z.literal(true), note: z.string().max(300) }).partial(); // paid and canceled only go one way
export const RevenuePatched = Ok.extend({ note: z.string() }); // cancelling an invoice never takes credits back; the note says so, and is empty for other changes
export const PlatformSettings = z.object({ contact_whatsapp: Phone.nullable(), contact_phone: Phone.nullable(), contact_email: z.email().nullable(), payment_note: z.string().max(500),
  low_credit_pct: z.number().int().min(1).max(90), credit_packs: z.array(z.object({ credits: z.number().int().min(1), price_paise: Paise })).max(6) });

// ---------- real cost (owner only) ----------
export const CostPurpose = z.enum([
  'call', 'transfer_leg', 'number_rental',                                                     // Plivo
  'stt_live', 'tts_live', 'tts_prewarm', 'voice_preview',                                      // Sarvam, Deepgram
  'voice_turn', 'voice_hedge', 'voice_speculative_wasted', 'voice_warm',                       // LLM during a call
  'call_finalize', 'llm_judge', 'cluster_embed', 'improve_propose', 'replay',                  // LLM after it
  'ocr_reader_1', 'ocr_reader_2', 'ocr_arbiter',
  'knowledge_builder', 'knowledge_enrich', 'query_embed', 'agent_draft', 'preview_chat', 'whatsapp_reply',
  'message',                                                                                   // one WhatsApp or SMS template
]);
export type CostPurpose = z.infer<typeof CostPurpose>;
export const CostEvent = z.object({
  idempotency_key: z.string().min(5).max(200),                                                 // table in docs/05 §8.3
  tenant_id: Id.nullable(), call_id: Id.nullable().default(null), campaign_id: Id.nullable().default(null), agent_id: Id.nullable().default(null),
  provider: z.enum(['plivo', 'sarvam', 'deepgram', 'openrouter', 'meta']), service: z.enum(['telephony', 'number', 'stt', 'tts', 'llm', 'embedding', 'message']),
  purpose: CostPurpose, model: z.string().default(''), quantity: z.number().min(0).default(0), tokens_in: Count.default(0), tokens_cached: Count.default(0), tokens_out: Count.default(0),
  cost_paise: z.number().min(0).nullable().default(null), usd_micros: Count.nullable().default(null), source: z.enum(['provider_reported', 'computed', 'estimated']),
  raw_amount: z.string().nullable().default(null), occurred_at: IsoTime,
}).refine((e) => (e.cost_paise === null) !== (e.usd_micros === null), 'exactly one of cost_paise and usd_micros');
export type CostEvent = z.infer<typeof CostEvent>;
export type CostEventIn = z.input<typeof CostEvent>;

export const CostQuery = z.object({ from: Day, to: Day, tenant_id: Id.optional() });            // both days included, days in India
export const Pnl = z.object({
  revenue: z.object({ subscriptions_paise: z.number(), topups_paise: z.number(), unpaid_paise: z.number(), total_paise: z.number() }),
  cost: z.object({ providers_paise: z.number(), hosting_paise: z.number(), estimated_paise: z.number(), total_paise: z.number() }),
  profit_paise: z.number(), margin_pct: z.number().nullable(), minutes: z.number(), cost_per_minute_paise: z.number().nullable(),
  providers: z.array(z.object({ provider: z.string(), service: z.string(), item: z.string(), quantity: z.number(), unit: z.string(), tokens_in: z.number(), tokens_cached: z.number(), tokens_out: z.number(),
    cost_paise: z.number(), usd_micros: z.number().nullable(), estimated_pct: z.number() })),
  purposes: z.array(z.object({ purpose: CostPurpose, cost_paise: z.number(), events: z.number() })),
  clients: z.array(z.object({ tenant_id: Id.nullable(), name: z.string(), revenue_paise: z.number(), cost_paise: z.number(), hosting_paise: z.number(), profit_paise: z.number(), margin_pct: z.number().nullable(),
    target_margin_pct: z.number().nullable(), minutes: z.number() })), // tenant_id null = "Our own tests"
  by_day: z.array(z.object({ day: Day, revenue_paise: z.number(), cost_paise: z.number() })),
});
export const CallCost = z.object({ call_id: Id, credits_used: Count.nullable(), revenue_share_paise: z.number().nullable(), total_paise: z.number(), complete: z.boolean(), // complete = no estimate left
  items: z.array(z.object({ purpose: CostPurpose, provider: z.string(), model: z.string(), events: z.number(), quantity: z.number(), unit: z.string(), tokens_in: z.number(), tokens_cached: z.number(), tokens_out: z.number(),
    cost_paise: z.number(), usd_micros: z.number().nullable(), usd_inr_rate: z.number().nullable(), source: z.string() })) });
export const RateSave = z.object({ provider: z.string(), service: CostEvent.shape.service, item: z.string().min(1), unit: z.enum(['minute', 'second', '1k_chars', 'month', 'message', '1m_tokens_in', '1m_tokens_cached', '1m_tokens_out']),
  price_paise: z.number().min(0).nullable(), price_usd_micros: Count.nullable(), effective_from: Day, source_note: z.string().min(5) }).refine((r) => (r.price_paise === null) !== (r.price_usd_micros === null), 'one price');
export const RateList = z.object({ items: z.array(z.object({ id: Id, ...RateSave.shape })), fx: z.array(z.object({ day: Day, usd_inr: z.number(), source: z.string() })) });
export const FxSave = z.object({ day: Day, usd_inr: z.number().min(40).max(400), source: z.string().min(3) });
export const InfraSave = z.object({ month: z.string().regex(/^\d{4}-\d{2}-01$/), vendor: z.string().min(2), label: z.string().default(''), amount_paise: Paise, invoice_ref: z.string().default('') });
export const InfraList = z.object({ items: z.array(InfraSave.extend({ id: Id })) });
export const BillSave = z.object({ provider: CostEvent.shape.provider, period_start: Day, period_end: Day, invoice_no: z.string().min(1), amount_paise: Paise, gst_paise: Paise.default(0), note: z.string().max(500).default('') });
export const BillRow = BillSave.extend({ id: Id, our_paise: z.number().nullable(), difference_paise: z.number().nullable(), status: z.enum(['open', 'matched', 'mismatch']) });
export const BillList = z.object({ items: z.array(BillRow) });
export const Leak = z.object({ key: z.enum(['speculation_wasted', 'silent_calls', 'long_calls', 'ocr_failures', 'negative_margin', 'below_target_margin', 'estimates_old', 'cost_without_client', 'provider_jump']),
  severity: z.enum(['watch', 'act']), tenant_id: Id.nullable(), text: z.string(), lost_paise: z.number().nullable(), calls: z.array(Id).max(20) });
export const LeakList = z.object({ items: z.array(Leak) });
