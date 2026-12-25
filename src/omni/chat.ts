import { AgentSpec, type LocalText } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';
import { giveBack, useCredits } from '../billing/credits.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { loadBrain } from '../knowledge/brain.ts';
import { redactCards } from '../knowledge/guard.ts';
import { blockPhone } from '../leads/dnc.ts';
import { decrypt } from '../lib/crypto.ts';
import type { Deps, Msg } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log, maskPhone } from '../lib/log.ts';
import { normalizePhone } from '../lib/phone.ts';
import { detectIntent, normalize } from '../voice/lexicon/index.ts';
import { textTurn, type TextState } from '../voice/text-engine.ts';
import {
  createToolState,
  runTool,
  type ConfirmedSlotState,
  type HeldSlotState,
  type ToolCallState,
} from '../voice/tools/index.ts';
import type { ActionResult } from '../voice/tools/run-action.ts';
import { createTask } from './tasks.ts';
import { sendWhatsAppText } from './whatsapp.ts';

const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const BATCH_DELAY_MS = 3000;
const E164_RE = /^\+[1-9]\d{7,14}$/;
const EPOCH_PAST = new Date('1970-01-01T00:00:00Z');

const MEDIA_REPLIES: Partial<Record<Lang, string>> = {
  'en-IN': 'I can read text messages only, not voice notes or pictures. Would you like me to arrange a phone call instead?',
  'te-IN': 'నేను టెక్స్ట్ మెసేజ్‌లు మాత్రమే చదవగలను, వాయిస్ నోట్స్ లేదా ఫోటోలు చూడలేను. మీకు ఫోన్ కాల్ ఏర్పాటు చేయమంటారా?',
  'hi-IN': 'मैं केवल टेक्स्ट संदेश पढ़ सकता हूँ, वॉइस नोट या फोटो नहीं देख सकता। क्या मैं आपके लिए फ़ोन कॉल की व्यवस्था करूँ?',
  'ta-IN': 'என்னால் உரை செய்திகளை மட்டுமே படிக்க முடியும், குரல் பதிவுகள் அல்லது படங்களைப் பார்க்க முடியாது. உங்களுக்கு தொலைபேசி அழைப்பு ஏற்பாடு செய்யவா?',
};

const WHATSAPP_STOP_EXACT = new Set([
  'stop',
  'stopall',
  'unsubscribe',
  'optout',
  'opt out',
]);

const WHATSAPP_STOP_PHRASES = [
  'dont message me',
  'do not message me',
  'stop messaging',
  'stop texting',
  'dont text me',
  'do not text me',
  'remove me from whatsapp',
  'block my number',
];

const WHATSAPP_HUMAN_PHRASES = [
  'talk to human',
  'talk to a human',
  'speak to human',
  'speak to a human',
  'talk to person',
  'talk to a person',
  'speak to person',
  'speak to a person',
  'human agent',
  'real person',
  'customer support',
  'connect me to someone',
  'transfer to human',
];

type WhatsAppSecret = {
  phone_number_id: string;
  access_token: string;
  app_secret: string;
};

type SerializedToolState = {
  offeredSlots?: Array<[string, number[]]>;
  activeHold?: HeldSlotState | null;
  confirmedBookings?: Array<[string, ConfirmedSlotState]>;
  mission?: string;
  missionSwitches?: number;
  pendingActions?: Array<[string, { turnCount: number }]>;
  executedActions?: Array<[string, ActionResult]>;
};

type StoredChatState = {
  fields?: Record<string, string>;
  asks?: Record<string, number>;
  visited?: string[];
  unlocked?: string[];
  history?: Msg[];
  language?: Lang;
  last_replied_msg_id?: number;
  pending_media?: boolean;
  pending_dnc?: boolean;
  tool_results?: string[];
  tool_state?: SerializedToolState;
  customer_turns?: string[];
  outbox?: Outbox; // an answer WhatsApp could not take yet: it is sent again as it is
};

type Outbox = {
  sending?: boolean; // handed to WhatsApp, no answer noted yet
  replyText: string;
  nextStatus: 'agent' | 'human' | 'closed';
  nextMission: string;
  nextState: StoredChatState;
  handoffDetail?: string;
};

function normalizeWhatsAppPhone(raw: string): string | null {
  const mobile = normalizePhone(raw);
  if (mobile) return mobile;
  const cleaned = raw.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  const withPlus = cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
  return E164_RE.test(withPlus) ? withPlus : null;
}

function isWhatsAppOptOut(text: string | null, lang: Lang): boolean {
  if (!text) return false;
  const norm = normalize(text);
  if (!norm) return false;
  if (WHATSAPP_STOP_EXACT.has(norm)) return true;
  if (WHATSAPP_STOP_PHRASES.some((p) => ` ${norm} `.includes(` ${p} `))) return true;
  return detectIntent(text, lang) === 'do_not_call';
}

function isHumanRequest(text: string | null, lang: Lang): boolean {
  if (!text) return false;
  if (detectIntent(text, lang) === 'request_human') return true;
  const norm = normalize(text);
  return WHATSAPP_HUMAN_PHRASES.some((p) => ` ${norm} `.includes(` ${p} `));
}

function serializeToolState(s: ToolCallState): SerializedToolState {
  return {
    offeredSlots: [...s.offeredSlots.entries()].map(([k, set]) => [k, [...set]]),
    activeHold: s.activeHold,
    confirmedBookings: [...s.confirmedBookings.entries()],
    mission: s.mission,
    missionSwitches: s.missionSwitches,
    pendingActions: [...s.pendingActions.entries()],
    executedActions: [...s.executedActions.entries()],
  };
}

function deserializeToolState(raw: SerializedToolState | undefined, mission: string): ToolCallState {
  const s = createToolState(raw?.mission ?? mission);
  if (!raw) return s;
  for (const [k, vals] of raw.offeredSlots ?? []) {
    s.offeredSlots.set(k, new Set(vals));
  }
  s.activeHold = raw.activeHold ?? null;
  for (const [k, v] of raw.confirmedBookings ?? []) {
    s.confirmedBookings.set(k, v);
  }
  s.missionSwitches = raw.missionSwitches ?? 0;
  for (const [k, v] of raw.pendingActions ?? []) {
    s.pendingActions.set(k, v);
  }
  for (const [k, v] of raw.executedActions ?? []) {
    s.executedActions.set(k, v);
  }
  return s;
}

function lineInLang(t: LocalText | undefined, lang: Lang, fallback: string): string {
  if (!t) return fallback;
  return t[lang] ?? t['en-IN'] ?? Object.values(t)[0] ?? fallback;
}

async function chooseChatAgentAndMission(
  db: Db,
  tenantId: string,
  leadId: string,
  now: Date,
): Promise<{ agentId: string; mission: string; language: Lang } | null> {
  const [inboundNum] = await db.query<{ inbound_agent_id: string | null }>(
    `select pn.inbound_agent_id
     from public.phone_numbers pn
     join public.agents a on a.tenant_id = pn.tenant_id and a.id = pn.inbound_agent_id
     where pn.tenant_id = $1 and pn.status = 'active' and pn.inbound_agent_id is not null
       and a.status <> 'archived' and a.live_version_id is not null
     order by pn.created_at asc
     limit 1`,
    [tenantId],
  );

  let agentId = inboundNum?.inbound_agent_id ?? null;
  if (!agentId) {
    const [anyAgent] = await db.query<{ id: string }>(
      `select id from public.agents
       where tenant_id = $1 and status <> 'archived' and live_version_id is not null
       order by created_at asc limit 1`,
      [tenantId],
    );
    agentId = anyAgent?.id ?? null;
  }
  if (!agentId) return null;

  const [ver] = await db.query<{ spec: unknown }>(
    `select v.spec
     from public.agents a
     join public.agent_versions v on v.tenant_id = a.tenant_id and v.id = a.live_version_id
     where a.tenant_id = $1 and a.id = $2`,
    [tenantId, agentId],
  );
  const parsed = ver ? AgentSpec.safeParse(ver.spec) : null;
  if (!parsed?.success) return null;
  const spec = parsed.data;

  const defaultMission =
    spec.missions.find((m) => m.default_inbound)
    ?? spec.missions.find((m) => m.direction !== 'outbound')
    ?? spec.missions[0];
  if (!defaultMission) return null;

  let mission = defaultMission.id;
  const since = new Date(now.getTime() - SEVEN_DAYS_MS);
  const [recentOut] = await db.query<{ mission: string; outcome: string | null }>(
    `select mission, outcome
     from public.calls
     where tenant_id = $1 and lead_id = $2 and direction = 'outbound' and created_at >= $3
     order by created_at desc
     limit 1`,
    [tenantId, leadId, since],
  );
  if (recentOut && recentOut.outcome !== 'dnc') {
    const prevMission = spec.missions.find((m) => m.id === recentOut.mission);
    if (prevMission && prevMission.direction === 'both') {
      mission = prevMission.id;
    }
  }

  return { agentId, mission, language: spec.languages[0] ?? 'en-IN' };
}

async function loadWhatsAppCreds(deps: Deps, tenantId: string): Promise<WhatsAppSecret | null> {
  const [row] = await deps.db.query<{ ciphertext: string }>(
    `select ciphertext from public.secrets
     where tenant_id = $1 and kind = 'whatsapp_cloud'
     order by created_at desc limit 1`,
    [tenantId],
  );
  if (!row) return null;
  return JSON.parse(decrypt(row.ciphertext, deps.env.ENCRYPTION_KEY)) as WhatsAppSecret;
}

/**
 * Handles one incoming WhatsApp message from Meta:
 * deduplicates by `providerMessageId`, creates/reuses the lead and open chat,
 * enforces STOP/DNC across both channels, and queues `chat.reply` 3 s later deduped by `chat.id`.
 */
export async function onWhatsAppMessage(
  deps: Deps,
  m: { tenantId: string; from: string; text: string | null; providerMessageId: string; at: Date },
): Promise<void> {
  const phoneE164 = normalizeWhatsAppPhone(m.from);
  if (!phoneE164) {
    log.warn({ tenantId: m.tenantId, from: maskPhone(m.from) }, 'whatsapp_invalid_sender_phone');
    return;
  }

  let broadcastChatId: string | null = null;

  await deps.db.tx(async (tx) => {
    const [existingMsg] = await tx.query<{ id: number }>(
      `select id from public.chat_messages where provider_message_id = $1 limit 1`,
      [m.providerMessageId],
    );
    if (existingMsg) return;

    let leadId: string | null = null;
    const [existingLead] = await tx.query<{ id: string; deleted_at: Date | null; language: Lang | null }>(
      `select id, deleted_at, language from public.leads where tenant_id = $1 and phone_e164 = $2`,
      [m.tenantId, phoneE164],
    );
    let leadLang: Lang = existingLead?.language ?? 'en-IN';
    // STOP counts whoever is there to answer: no live agent or an erased lead must not lose it.
    if (isWhatsAppOptOut(m.text, leadLang)) await blockPhone(tx, { tenantId: m.tenantId, phone: phoneE164, reason: 'caller_request' });
    if (existingLead) {
      if (existingLead.deleted_at) return;
      leadId = existingLead.id;
    } else {
      const [insLead] = await tx.query<{ id: string }>(
        `insert into public.leads (tenant_id, phone_e164, name, consent_basis, consent_at, consent_proof)
         values ($1, $2, '', 'digital_inquiry', $3, $4)
         on conflict (tenant_id, phone_e164) do nothing
         returning id`,
        [m.tenantId, phoneE164, m.at, `whatsapp ${m.providerMessageId}`],
      );
      if (insLead) {
        leadId = insLead.id;
      } else {
        const [raced] = await tx.query<{ id: string; deleted_at: Date | null }>(
          `select id, deleted_at from public.leads where tenant_id = $1 and phone_e164 = $2`,
          [m.tenantId, phoneE164],
        );
        if (!raced || raced.deleted_at) return;
        leadId = raced.id;
      }
    }

    let [chat] = await tx.query<{ id: string; status: 'agent' | 'human' | 'closed'; state: StoredChatState }>(
      `select id, status, state
       from public.chats
       where tenant_id = $1 and lead_id = $2 and status <> 'closed'
       limit 1
       for update`,
      [m.tenantId, leadId],
    );

    if (!chat) {
      const choice = await chooseChatAgentAndMission(tx, m.tenantId, leadId, m.at);
      if (!choice) {
        log.warn({ tenantId: m.tenantId }, 'whatsapp_no_live_agent');
        return;
      }
      leadLang = choice.language;
      const initState: StoredChatState = { language: choice.language };
      const [insChat] = await tx.query<{ id: string; status: 'agent' | 'human' | 'closed'; state: StoredChatState }>(
        `insert into public.chats (tenant_id, lead_id, agent_id, mission, state, status, last_customer_at)
         values ($1, $2, $3, $4, $5::jsonb, 'agent', $6)
         on conflict (tenant_id, lead_id) where status <> 'closed' do nothing
         returning id, status, state`,
        [m.tenantId, leadId, choice.agentId, choice.mission, JSON.stringify(initState), m.at],
      );
      if (insChat) {
        chat = insChat;
      } else {
        [chat] = await tx.query<{ id: string; status: 'agent' | 'human' | 'closed'; state: StoredChatState }>(
          `select id, status, state
           from public.chats
           where tenant_id = $1 and lead_id = $2 and status <> 'closed'
           limit 1
           for update`,
          [m.tenantId, leadId],
        );
      }
    }
    if (!chat) return;

    const curState: StoredChatState = { ...(chat.state ?? {}) };
    const lang = curState.language ?? leadLang;
    if (isWhatsAppOptOut(m.text, lang)) {
      await blockPhone(tx, { tenantId: m.tenantId, phone: phoneE164, reason: 'caller_request' });
      if (chat.status === 'agent') curState.pending_dnc = true;
    }

    await tx.query(
      `update public.chats
       set last_customer_at = greatest(last_customer_at, $2::timestamptz),
           state = $3::jsonb
       where id = $1`,
      [chat.id, m.at, JSON.stringify(curState)],
    );

    const bodyText = m.text !== null ? m.text : '[media]';
    const [insMsg] = await tx.query<{ id: number }>(
      `insert into public.chat_messages (tenant_id, chat_id, role, text, provider_message_id, created_at)
       values ($1, $2, 'customer', $3, $4, $5)
       on conflict (provider_message_id) do nothing
       returning id`,
      [m.tenantId, chat.id, bodyText, m.providerMessageId, m.at],
    );
    if (!insMsg) return;

    if (chat.status === 'agent') {
      await enqueue(tx, 'chat.reply', { chat_id: chat.id }, {
        tenantId: m.tenantId,
        dedupe: chat.id,
        runAt: new Date(m.at.getTime() + BATCH_DELAY_MS),
      });
    }

    broadcastChatId = chat.id;
  });

  if (broadcastChatId) {
    deps.realtime.broadcast(`tenant:${m.tenantId}:live`, 'chat.updated', {
      type: 'chat.updated',
      chat_id: broadcastChatId,
    });
  }
}

/**
 * Opens (or reuses) a WhatsApp chat when a missed-call WhatsApp template is delivered.
 * Sets `last_customer_at` in the past when newly created so free-form text stays blocked until the customer replies.
 */
export async function openChatFromMissedCall(
  deps: Deps,
  o: { tenantId: string; leadId: string; text: string; providerMessageId: string },
): Promise<void> {
  const [feat] = await deps.db.query(
    `select 1 from public.tenant_limits where tenant_id = $1 and 'whatsapp_chat' = any(features)`,
    [o.tenantId],
  );
  if (!feat) return;

  let broadcastChatId: string | null = null;
  await deps.db.tx(async (tx) => {
    const [lead] = await tx.query<{ phone_e164: string }>(
      `select phone_e164 from public.leads where id = $1 and tenant_id = $2 and deleted_at is null`,
      [o.leadId, o.tenantId],
    );
    if (!lead) return;
    const dnc = await tx.query(
      `select 1 from public.dnc_registry
       where (tenant_id = $1 or tenant_id is null) and phone_e164 = $2
       limit 1`,
      [o.tenantId, lead.phone_e164],
    );
    if (dnc.length > 0) return;

    const [existingMsg] = await tx.query<{ id: number }>(
      `select id from public.chat_messages where provider_message_id = $1 limit 1`,
      [o.providerMessageId],
    );
    if (existingMsg) return;

    let [chat] = await tx.query<{ id: string; state: StoredChatState }>(
      `select id, state from public.chats
       where tenant_id = $1 and lead_id = $2 and status <> 'closed'
       limit 1 for update`,
      [o.tenantId, o.leadId],
    );

    if (!chat) {
      const choice = await chooseChatAgentAndMission(tx, o.tenantId, o.leadId, deps.now());
      if (!choice) return;
      const [insChat] = await tx.query<{ id: string; state: StoredChatState }>(
        `insert into public.chats (tenant_id, lead_id, agent_id, mission, state, status, last_customer_at)
         values ($1, $2, $3, $4, $5::jsonb, 'agent', $6)
         on conflict (tenant_id, lead_id) where status <> 'closed' do nothing
         returning id, state`,
        [o.tenantId, o.leadId, choice.agentId, choice.mission, JSON.stringify({ language: choice.language }), EPOCH_PAST],
      );
      if (insChat) {
        chat = insChat;
      } else {
        [chat] = await tx.query<{ id: string; state: StoredChatState }>(
          `select id, state from public.chats
           where tenant_id = $1 and lead_id = $2 and status <> 'closed'
           limit 1 for update`,
          [o.tenantId, o.leadId],
        );
      }
    }
    if (!chat) return;

    await tx.query(
      `insert into public.chat_messages (tenant_id, chat_id, role, text, provider_message_id, created_at)
       values ($1, $2, 'agent', $3, $4, $5)
       on conflict (provider_message_id) do nothing`,
      [o.tenantId, chat.id, o.text, o.providerMessageId, deps.now()],
    );
    broadcastChatId = chat.id;
  });

  if (broadcastChatId) {
    deps.realtime.broadcast(`tenant:${o.tenantId}:live`, 'chat.updated', {
      type: 'chat.updated',
      chat_id: broadcastChatId,
    });
  }
}

/**
 * Worker handler for `chat.reply`: combines all unread customer messages into one reply
 * using `textTurn` + `runTool` + the Business Brain, charges `credits_per_chat_reply`,
 * enforces the 24h window and human takeover, and sends one reply via Meta WhatsApp Cloud API.
 */
export async function replyToChat(
  deps: Deps,
  chatId: string,
  opts: { fetchFn?: typeof fetch; lastTry?: boolean } = {},
): Promise<void> {
  const [chat] = await deps.db.query<{
    id: string;
    tenant_id: string;
    lead_id: string;
    agent_id: string;
    mission: string;
    state: StoredChatState;
    status: 'agent' | 'human' | 'closed';
    last_customer_at: Date;
    timezone: string;
    live_version_id: string | null;
    lead_name: string;
    lead_phone: string;
    lead_attributes: Record<string, unknown>;
    lead_deleted_at: Date | null;
    has_whatsapp_chat: boolean;
  }>(
    `select ch.id, ch.tenant_id, ch.lead_id, ch.agent_id, ch.mission, ch.state, ch.status, ch.last_customer_at,
            t.timezone, a.live_version_id,
            l.name as lead_name, l.phone_e164 as lead_phone, l.attributes as lead_attributes, l.deleted_at as lead_deleted_at,
            ('whatsapp_chat' = any(tl.features)) as has_whatsapp_chat
     from public.chats ch
     join public.tenants t on t.id = ch.tenant_id
     join public.tenant_limits tl on tl.tenant_id = ch.tenant_id
     join public.agents a on a.tenant_id = ch.tenant_id and a.id = ch.agent_id
     join public.leads l on l.tenant_id = ch.tenant_id and l.id = ch.lead_id
     where ch.id = $1`,
    [chatId],
  );

  if (!chat || chat.status !== 'agent' || !chat.has_whatsapp_chat || !chat.live_version_id || chat.lead_deleted_at) {
    return;
  }

  const now = deps.now();
  if (now.getTime() - chat.last_customer_at.getTime() > TWENTY_FOUR_HOURS_MS) {
    return;
  }

  const { outbox, ...state }: StoredChatState = chat.state ?? {};
  const lastRepliedId = state.last_replied_msg_id ?? 0;
  const recentMsgs = await deps.db.query<{ id: number; role: 'agent' | 'customer' | 'person'; text: string }>(
    `select id, role, text from public.chat_messages
     where tenant_id = $1 and chat_id = $2 and id > $3
     order by id asc`,
    [chat.tenant_id, chat.id, lastRepliedId],
  );
  let lastNonCustomerIdx = -1;
  for (let i = 0; i < recentMsgs.length; i++) {
    if (recentMsgs[i]!.role !== 'customer') lastNonCustomerIdx = i;
  }
  const syncedMsgs = lastNonCustomerIdx >= 0 ? recentMsgs.slice(0, lastNonCustomerIdx + 1) : [];
  const unread = recentMsgs.slice(lastNonCustomerIdx + 1).filter((m) => m.role === 'customer');
  if (unread.length === 0) return;

  const syncedHistory: Msg[] = syncedMsgs.map((m) => ({
    role: m.role === 'customer' ? ('user' as const) : ('assistant' as const),
    content: m.role === 'customer' ? redactCards(m.text) : m.text,
  }));
  const syncedCustomerTurns = syncedMsgs.filter((m) => m.role === 'customer').map((m) => m.text);

  const lastMsgId = outbox?.nextState.last_replied_msg_id ?? unread.at(-1)!.id;
  const combinedText = unread.map((u) => u.text).join('\n');
  const hasMedia = unread.some((u) => u.text === '[media]');
  const onlyMedia = unread.every((u) => u.text === '[media]');
  const brain = await loadBrain(deps.db, chat.tenant_id, chat.live_version_id);
  const lang: Lang = state.language ?? brain.spec.languages[0] ?? 'en-IN';
  const waCreds = await loadWhatsAppCreds(deps, chat.tenant_id);
  if (!waCreds) {
    log.warn({ tenantId: chat.tenant_id, chatId: chat.id }, 'whatsapp_chat_no_integration');
    return;
  }

  const creditRef = `chat:${chat.id}:${lastMsgId}`;
  const chargeCredits = async (): Promise<boolean> => {
    try {
      await useCredits(deps.db, {
        tenantId: chat.tenant_id,
        kind: 'chat',
        ref: creditRef,
        agentId: chat.agent_id,
        mission: chat.mission,
      });
      return true;
    } catch (err) {
      if (err instanceof AppError && err.code === 'no_credits') {
        log.info({ tenantId: chat.tenant_id, chatId: chat.id }, 'whatsapp_chat_no_credits');
        return false;
      }
      throw err;
    }
  };

  const setOutbox = (o?: Outbox) =>
    deps.db.query(`update public.chats set state = $2::jsonb where id = $1`, [chat.id, JSON.stringify(o ? { ...state, outbox: o } : state)]);

  const deliverAndPersist = async (o: Outbox): Promise<void> => {
    // Re-check status right before sending in case a supervisor took over while processing.
    const [freshStatus] = await deps.db.query<{ status: string }>(`select status from public.chats where id = $1`, [chat.id]);
    if (!freshStatus || freshStatus.status !== 'agent') {
      await giveBack(deps.db, { tenantId: chat.tenant_id, kind: 'chat', ref: creditRef });
      if (outbox) await setOutbox();
      return;
    }

    // Noted before it leaves: a try that died in the middle may have reached the customer, and the same answer twice is what a machine does.
    const again = o.sending === true;
    if (!again) await setOutbox({ ...o, sending: true });
    const res = again ? { ok: false as const, maybeSent: true, retryable: false, error: 'an earlier try stopped in the middle' } : await sendWhatsAppText(
      {
        phoneNumberId: waCreds.phone_number_id,
        accessToken: waCreds.access_token,
        toE164: chat.lead_phone,
        text: o.replyText,
      },
      { fetchFn: opts.fetchFn },
    );

    if (!res.ok && !res.maybeSent) {
      // Keep the charge across retryable errors so retries do not send a free reply; refund only on permanent refusal.
      if (res.retryable && !opts.lastTry) {
        // The model has answered and its tools have run (a booking may be made): the next try only sends.
        await setOutbox(o);
        throw new AppError('provider_error', res.error);
      }
      await giveBack(deps.db, { tenantId: chat.tenant_id, kind: 'chat', ref: creditRef });
      await setOutbox();
      log.warn({ tenantId: chat.tenant_id, chatId: chat.id, err: res.error }, 'whatsapp_chat_send_failed');
      return;
    }

    if (!res.ok) log.warn({ tenantId: chat.tenant_id, chatId: chat.id, err: res.error }, 'whatsapp_chat_send_unconfirmed'); // kept in the conversation as said

    if (o.handoffDetail !== undefined) {
      const who = chat.lead_name.trim() || chat.lead_phone;
      await createTask(deps, {
        tenantId: chat.tenant_id,
        kind: 'hot_lead',
        title: `WhatsApp handoff: ${who}`.slice(0, 200),
        detail: o.handoffDetail.slice(0, 500),
        leadId: chat.lead_id,
        callId: null,
        urgent: true,
      });
    }

    await deps.db.tx(async (tx) => {
      await tx.query(
        `insert into public.chat_messages (tenant_id, chat_id, role, text, provider_message_id, created_at)
         values ($1, $2, 'agent', $3, $4, $5)
         on conflict (provider_message_id) do nothing`,
        [chat.tenant_id, chat.id, o.replyText, res.ok ? res.providerMessageId : null, deps.now()],
      );
      await tx.query(
        `update public.chats
         set status = $2,
             mission = $3,
             state = $4::jsonb
         where id = $1`,
        [chat.id, o.nextStatus, o.nextMission, JSON.stringify(o.nextState)],
      );
    });

    deps.realtime.broadcast(`tenant:${chat.tenant_id}:live`, 'chat.updated', {
      type: 'chat.updated',
      chat_id: chat.id,
    });

    if (o.nextStatus === 'agent') {
      const [more] = await deps.db.query<{ id: number }>(
        `select id from public.chat_messages
         where tenant_id = $1 and chat_id = $2 and role = 'customer' and id > $3
         order by id desc limit 1`,
        [chat.tenant_id, chat.id, lastMsgId],
      );
      if (more) {
        await enqueue(deps.db, 'chat.reply', { chat_id: chat.id }, {
          tenantId: chat.tenant_id,
          dedupe: `${chat.id}:${more.id}`,
          runAt: new Date(deps.now().getTime() + BATCH_DELAY_MS),
        });
      }
    }
  };

  if (outbox) return deliverAndPersist(outbox);

  // 1) Opt-out / STOP
  if (state.pending_dnc || unread.some((u) => isWhatsAppOptOut(u.text, lang))) {
    if (!(await chargeCredits())) return;
    await blockPhone(deps.db, { tenantId: chat.tenant_id, phone: chat.lead_phone, reason: 'caller_request' });
    const dncLine = lineInLang(
      brain.spec.lines.dnc?.text,
      lang,
      'Understood. We have removed your number from our list and will not message or call you again.',
    );
    const dncHistory: Msg[] = [
      ...(state.history ?? []),
      ...syncedHistory,
      { role: 'user' as const, content: redactCards(combinedText) },
      { role: 'assistant' as const, content: dncLine },
    ].slice(-40);
    await deliverAndPersist({
      replyText: dncLine,
      nextStatus: 'closed',
      nextMission: chat.mission,
      nextState: {
        ...state,
        history: dncHistory,
        last_replied_msg_id: lastMsgId,
        pending_dnc: false,
        pending_media: false,
      },
    });
    return;
  }

  // 2) Pure media message (voice notes / pictures): never invent text for them
  if (onlyMedia) {
    if (!(await chargeCredits())) return;
    const honest = MEDIA_REPLIES[lang] ?? MEDIA_REPLIES['en-IN']!;
    const mediaHistory: Msg[] = [
      ...(state.history ?? []),
      ...syncedHistory,
      { role: 'user' as const, content: '[media]' },
      { role: 'assistant' as const, content: honest },
    ].slice(-40);
    await deliverAndPersist({
      replyText: honest,
      nextStatus: 'agent',
      nextMission: chat.mission,
      nextState: {
        ...state,
        history: mediaHistory,
        last_replied_msg_id: lastMsgId,
        pending_media: false,
      },
    });
    return;
  }

  // 3) Customer asked for a person
  if (isHumanRequest(combinedText, lang)) {
    if (!(await chargeCredits())) return;
    const handoffLine = lineInLang(
      brain.spec.lines.team_callback?.text,
      lang,
      "I'm connecting you with a person from our team. They will reply here shortly.",
    );
    const handoffHistory: Msg[] = [
      ...(state.history ?? []),
      ...syncedHistory,
      { role: 'user' as const, content: redactCards(combinedText) },
      { role: 'assistant' as const, content: handoffLine },
    ].slice(-40);
    await deliverAndPersist({
      replyText: handoffLine,
      nextStatus: 'human',
      nextMission: chat.mission,
      nextState: {
        ...state,
        history: handoffHistory,
        last_replied_msg_id: lastMsgId,
        pending_media: false,
      },
      handoffDetail: combinedText,
    });
    return;
  }

  // 4) Normal AI turn (same Business Brain, flow, locks, guardrail, and tools as voice)
  if (!(await chargeCredits())) return;

  const [lastCall] = await deps.db.query<{ summary: string }>(
    `select summary from public.calls
     where tenant_id = $1 and lead_id = $2 and summary is not null and summary <> ''
     order by created_at desc limit 1`,
    [chat.tenant_id, chat.lead_id],
  );

  const leadAttrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(chat.lead_attributes ?? {})) {
    if (v !== undefined && v !== null) leadAttrs[k] = String(v);
  }

  const utterance = hasMedia
    ? unread.filter((u) => u.text !== '[media]').map((u) => u.text).join('\n')
    : combinedText;

  const toolState = deserializeToolState(state.tool_state, chat.mission);
  const customerTurns = [...(state.customer_turns ?? []), ...syncedCustomerTurns, utterance];
  const toolResults = [...(state.tool_results ?? [])];
  const baseHistory = [...(state.history ?? []), ...syncedHistory];

  let textState: TextState = {
    brain,
    mission: chat.mission,
    fields: { ...(state.fields ?? {}) },
    asks: { ...(state.asks ?? {}) },
    visited: [...(state.visited ?? [])],
    unlocked: [...(state.unlocked ?? [])],
    history: baseHistory,
    language: lang,
    lead: { name: chat.lead_name, attributes: leadAttrs },
    previous: lastCall?.summary ?? null,
    tz: chat.timezone,
    direction: 'inbound',
    toolResults,
  };

  const cost = { purpose: 'whatsapp_reply' as const, tenantId: chat.tenant_id, agentId: chat.agent_id };
  const initialAsks = { ...(state.asks ?? {}) };
  const initialVisited = [...(state.visited ?? [])];

  let res = await textTurn(deps, textState, utterance, cost);
  textState = res.state;

  let nextStatus: 'agent' | 'human' | 'closed' = 'agent';
  let handoffDetail: string | undefined;
  let workingHistory = [...baseHistory, { role: 'user' as const, content: redactCards(utterance) }, { role: 'assistant' as const, content: res.say }];

  for (let round = 0; round < 4 && res.tool; round++) {
    if (res.tool.name === 'transfer_to_human') {
      handoffDetail = utterance;
      nextStatus = 'human';
      break;
    }

    const toolOut = await runTool(res.tool, {
      tenantId: chat.tenant_id,
      callId: null,
      leadId: chat.lead_id,
      committed: true,
      deps,
      spec: brain.spec,
      phone: chat.lead_phone,
      direction: 'inbound',
      tz: chat.timezone,
      mission: textState.mission,
      missionSwitches: toolState.missionSwitches,
      fields: { ...textState.fields },
      customerTurns,
      state: toolState,
    });
    toolResults.push(toolOut.text);

    if (res.tool.name === 'switch_mission') {
      if (toolOut.ok && toolState.mission) {
        textState = { ...textState, mission: toolState.mission };
        if (res.say.trim()) break;
      } else {
        // Revert speculative mission switch in textState if tool check refused (e.g. >2 switches)
        textState = { ...textState, mission: toolState.mission ?? chat.mission };
      }
    }

    workingHistory = [
      ...workingHistory,
      { role: 'assistant' as const, content: `[tool result] ${JSON.stringify({ ok: toolOut.ok, text: toolOut.text })}` },
    ];
    // Keep the current flow node active across internal tool rounds for one customer turn.
    const withToolHistory: TextState = {
      ...textState,
      asks: initialAsks,
      visited: initialVisited,
      toolResults,
      history: workingHistory,
    };
    res = await textTurn(deps, withToolHistory, utterance, cost);
    textState = res.state;
  }

  let replyText = res.say.trim()
    || (nextStatus === 'human'
      ? lineInLang(brain.spec.lines.team_callback?.text, textState.language, "I'm connecting you with a person from our team. They will reply here shortly.")
      : lineInLang(brain.spec.lines.ask_repeat?.text, textState.language, 'Could you please repeat that?'));
  if (hasMedia) {
    const mediaNote = MEDIA_REPLIES[textState.language] ?? MEDIA_REPLIES['en-IN']!;
    replyText = `${mediaNote} ${replyText}`;
  }

  if (res.outcome === 'dnc') {
    await blockPhone(deps.db, { tenantId: chat.tenant_id, phone: chat.lead_phone, reason: 'caller_request' });
    nextStatus = 'closed';
  }

  const finalHistory: Msg[] = [
    ...baseHistory,
    { role: 'user' as const, content: redactCards(utterance) },
    { role: 'assistant' as const, content: replyText },
  ].slice(-40);

  const nextState: StoredChatState = {
    fields: textState.fields,
    asks: textState.asks,
    visited: textState.visited,
    unlocked: textState.unlocked,
    history: finalHistory,
    language: textState.language,
    last_replied_msg_id: lastMsgId,
    pending_media: false,
    pending_dnc: false,
    tool_results: toolResults.slice(-20),
    tool_state: serializeToolState(toolState),
    customer_turns: customerTurns.slice(-40),
  };

  await deliverAndPersist({
    replyText,
    nextStatus,
    nextMission: textState.mission,
    nextState,
    handoffDetail,
  });
}
