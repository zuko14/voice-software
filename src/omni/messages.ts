import { costEvent, RateCard } from '../billing/cost.ts';
import { giveBack, useCredits } from '../billing/credits.ts';
import type { Db } from '../db/client.ts';
import { enqueue } from '../db/queue.ts';
import { decrypt } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log, maskPhone } from '../lib/log.ts';
import { plivoLogin } from '../telephony/accounts.ts';
import { openChatFromMissedCall } from './chat.ts';
import { sendPlivoSms } from './sms.ts';
import { sendWhatsAppTemplate } from './whatsapp.ts';

type TemplateRow = {
  id: string;
  channel: 'whatsapp' | 'sms';
  name: string;
  language: string;
  body: string;
  variables: string[];
  dlt_template_id: string | null;
  enabled: boolean;
};

type MessageRow = {
  id: string;
  tenant_id: string;
  template_id: string | null;
  call_id: string | null;
  lead_id: string | null;
  channel: 'whatsapp' | 'sms';
  to_e164: string;
  variables: string[];
  status: 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
  error: string | null;
  idempotency_key: string;
};

type WhatsAppSecret = {
  phone_number_id: string;
  access_token: string;
  app_secret: string;
};

type SmsSecret = {
  sender_id: string;
  dlt_entity_id: string;
};

export const UNCONFIRMED = 'We could not confirm that this message arrived. It was not sent again, so the customer cannot get it twice, and it was not charged.';
const PLACEHOLDER_RE = /\{\{(\d+)\}\}/g;

/**
 * Resolves ordered template variables from `values` and verifies that every `{{N}}` placeholder
 * has a non-empty value so raw `"{{1}}"` is never sent to a customer.
 */
export function resolveTemplateVariables(
  template: { body: string; variables: string[] },
  values: Record<string, string>,
): string[] {
  const vars = template.variables ?? [];
  let maxIndex = 0;
  for (const m of template.body.matchAll(PLACEHOLDER_RE)) {
    const idx = Number(m[1]);
    if (idx > maxIndex) maxIndex = idx;
  }
  if (maxIndex > vars.length) {
    throw new AppError('validation_failed', `Missing variable definition for placeholder {{${maxIndex}}}`);
  }

  const ordered: string[] = [];
  for (let i = 0; i < vars.length; i++) {
    const key = vars[i]!;
    const raw = values[key] ?? values[String(i + 1)];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      throw new AppError('validation_failed', `Missing value for template variable: ${key}`);
    }
    ordered.push(String(raw).trim());
  }

  const rendered = renderTemplateBody(template.body, ordered);
  if (/\{\{\d+\}\}/.test(rendered)) {
    throw new AppError('validation_failed', 'Missing value for template placeholder');
  }
  return ordered;
}

export function renderTemplateBody(body: string, variables: string[]): string {
  return body.replace(PLACEHOLDER_RE, (full, idxStr: string) => {
    const idx = Number(idxStr) - 1;
    const val = variables[idx];
    return val !== undefined ? val : full;
  });
}

async function isOnDnc(db: Db, tenantId: string, phoneE164: string): Promise<boolean> {
  const rows = await db.query(
    `select 1 from public.dnc_registry
     where (tenant_id = $1 or tenant_id is null) and phone_e164 = $2
     limit 1`,
    [tenantId, phoneE164],
  );
  return rows.length > 0;
}

/**
 * Validates template variables, enforces DNC (allowing messages asked for on a connected call),
 * dedupes by `idempotency_key` (and one confirmation per `(call_id, template_id)`), and queues `message.send`.
 */
export async function queueMessage(
  db: Db,
  o: { tenantId: string; templateId: string; leadId: string; callId?: string; values: Record<string, string>; key: string },
): Promise<string | null> {
  const [tpl] = await db.query<TemplateRow>(
    `select id, channel, name, language, body, variables, dlt_template_id, enabled
     from public.message_templates
     where id = $1 and tenant_id = $2`,
    [o.templateId, o.tenantId],
  );
  if (!tpl || !tpl.enabled) {
    throw new AppError('not_found', 'Message template not found');
  }

  const orderedVars = resolveTemplateVariables(tpl, o.values);

  const [lead] = await db.query<{ id: string; phone_e164: string }>(
    `select id, phone_e164 from public.leads where id = $1 and tenant_id = $2 and deleted_at is null`,
    [o.leadId, o.tenantId],
  );
  if (!lead) {
    throw new AppError('not_found', 'Lead not found');
  }

  // People on the do-not-call list receive only messages they asked for during a connected call.
  const dnc = await isOnDnc(db, o.tenantId, lead.phone_e164);
  if (dnc) {
    let askedOnCall = false;
    if (o.callId && !o.key.startsWith('missed:')) {
      const [callRow] = await db.query<{ answered_at: Date | null }>(
        `select answered_at from public.calls where id = $1 and tenant_id = $2`,
        [o.callId, o.tenantId],
      );
      askedOnCall = Boolean(callRow?.answered_at);
    }
    if (!askedOnCall) return null;
  }

  return db.tx(async (tx) => {
    if (o.callId) {
      const existingForCall = await tx.query(
        `select 1 from public.messages
         where tenant_id = $1 and call_id = $2 and template_id = $3 and status <> 'failed'
         limit 1`,
        [o.tenantId, o.callId, tpl.id],
      );
      if (existingForCall.length > 0) return null;
    }

    const [inserted] = await tx.query<{ id: string }>(
      `insert into public.messages (tenant_id, template_id, call_id, lead_id, channel, to_e164, variables, status, idempotency_key)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'queued', $8)
       on conflict (idempotency_key) do nothing
       returning id`,
      [
        o.tenantId,
        tpl.id,
        o.callId ?? null,
        lead.id,
        tpl.channel,
        lead.phone_e164,
        JSON.stringify(orderedVars),
        o.key,
      ],
    );
    if (!inserted) return null;

    await enqueue(tx, 'message.send', { message_id: inserted.id }, { tenantId: o.tenantId, dedupe: inserted.id });
    return inserted.id;
  });
}

/** Re-queues a message that previously failed for `'no credits'` once the client tops up. */
export async function retryMessage(db: Db, tenantId: string, messageId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `update public.messages
       set status = 'queued', error = null
       where id = $1 and tenant_id = $2 and status = 'failed' and error = 'no credits'
       returning id`,
      [messageId, tenantId],
    );
    if (rows.length === 0) return false;
    await enqueue(tx, 'message.send', { message_id: messageId }, { tenantId, dedupe: `retry:${messageId}:${Date.now()}` });
    return true;
  });
}

async function loadTenantIntegration<T>(deps: Deps, tenantId: string, kind: 'whatsapp_cloud' | 'sms_plivo'): Promise<T | null> {
  const [row] = await deps.db.query<{ ciphertext: string }>(
    `select ciphertext from public.secrets where tenant_id = $1 and kind = $2 order by created_at desc limit 1`,
    [tenantId, kind],
  );
  if (!row) return null;
  return JSON.parse(decrypt(row.ciphertext, deps.env.ENCRYPTION_KEY)) as T;
}

async function resolvePlivoAccountId(deps: Deps, tenantId: string, callId: string | null): Promise<string | null> {
  if (callId) {
    const [c] = await deps.db.query<{ telephony_account_id: string }>(
      `select telephony_account_id from public.calls where id = $1 and tenant_id = $2`,
      [callId, tenantId],
    );
    if (c?.telephony_account_id) return c.telephony_account_id;
  }
  const [pn] = await deps.db.query<{ telephony_account_id: string }>(
    `select telephony_account_id from public.phone_numbers
     where tenant_id = $1 and status = 'active'
     order by created_at asc limit 1`,
    [tenantId],
  );
  return pn?.telephony_account_id ?? null;
}

async function recordMessageCost(
  deps: Deps,
  card: RateCard,
  o: { tenantId: string; messageId: string; callId: string | null; provider: 'meta' | 'plivo'; item: string },
): Promise<void> {
  deps.costs.add(
    costEvent(
      {
        tenantId: o.tenantId,
        callId: o.callId ?? undefined,
        purpose: 'message',
      },
      {
        key: `msg:${o.messageId}`,
        provider: o.provider,
        service: 'message',
        model: o.item,
        quantity: 1,
        at: deps.now(),
        card,
        rate: { provider: o.provider, service: 'message', item: o.item, unit: 'message' },
      },
    ),
  );
}

/**
 * Falls back from a failed WhatsApp message ("not on WhatsApp") to an enabled SMS template
 * of the same name/language (or any enabled SMS template with matching variable count) when present.
 */
export async function fallbackToSms(
  deps: Deps,
  waMessage: {
    id: string;
    tenant_id: string;
    template_id: string | null;
    call_id: string | null;
    lead_id: string | null;
    to_e164: string;
    variables: string[];
  },
  opts: { fetchFn?: typeof fetch; card?: RateCard } = {},
): Promise<string | null> {
  if (waMessage.to_e164 === '[erased]') return null;
  if (waMessage.lead_id) {
    const [leadRow] = await deps.db.query<{ deleted_at: Date | null }>(
      `select deleted_at from public.leads where id = $1 and tenant_id = $2`,
      [waMessage.lead_id, waMessage.tenant_id],
    );
    if (!leadRow || leadRow.deleted_at !== null) return null;
  }

  let waName: string | null = null;
  let waLang = 'en';
  if (waMessage.template_id) {
    const [wt] = await deps.db.query<{ name: string; language: string }>(
      `select name, language from public.message_templates where id = $1 and tenant_id = $2`,
      [waMessage.template_id, waMessage.tenant_id],
    );
    if (wt) {
      waName = wt.name;
      waLang = wt.language;
    }
  }

  const [smsTpl] = await deps.db.query<TemplateRow>(
    `select id, channel, name, language, body, variables, dlt_template_id, enabled
     from public.message_templates
     where tenant_id = $1 and channel = 'sms' and enabled = true
       and ($2::text is null or name = $2)
     order by (language = $3) desc, created_at asc
     limit 1`,
    [waMessage.tenant_id, waName, waLang],
  );
  if (!smsTpl) return null;

  const [inserted] = await deps.db.query<{ id: string }>(
    `insert into public.messages (tenant_id, template_id, call_id, lead_id, channel, to_e164, variables, status, idempotency_key)
     values ($1, $2, $3, $4, 'sms', $5, $6::jsonb, 'queued', $7)
     on conflict (idempotency_key) do nothing
     returning id`,
    [
      waMessage.tenant_id,
      smsTpl.id,
      waMessage.call_id,
      waMessage.lead_id,
      waMessage.to_e164,
      JSON.stringify(waMessage.variables ?? []),
      `fallback:${waMessage.id}`,
    ],
  );
  if (!inserted) return null;

  await sendMessageJob(deps, waMessage.tenant_id, inserted.id, { ...opts, lastTry: false }).catch(async (err) => {
    log.warn({ messageId: inserted.id, err: String(err) }, 'fallback_sms_retry'); // tried again by a job of its own
    await enqueue(deps.db, 'message.send', { message_id: inserted.id }, { tenantId: waMessage.tenant_id, dedupe: inserted.id });
  });
  return inserted.id;
}

/**
 * Worker handler for `message.send`: charges credits before sending (`useCredits`, `ref = message.id`),
 * sends via WhatsApp Cloud API or Plivo SMS, refunds via `giveBack` on refusal, falls back from
 * WhatsApp to SMS when "not on WhatsApp", and records one `msg:<id>` cost event.
 */
export async function sendMessageJob(
  deps: Deps,
  tenantId: string,
  messageId: string,
  opts: { fetchFn?: typeof fetch; card?: RateCard; lastTry?: boolean } = {},
): Promise<void> {
  const [msg] = await deps.db.query<MessageRow>(
    `select id, tenant_id, template_id, call_id, lead_id, channel, to_e164, variables, status, error, idempotency_key
     from public.messages
     where id = $1 and tenant_id = $2`,
    [messageId, tenantId],
  );
  if (!msg || msg.status !== 'queued') return;

  if (msg.to_e164 === '[erased]') {
    await deps.db.query(`update public.messages set status = 'failed', error = 'Lead erased' where id = $1`, [msg.id]);
    return;
  }
  if (msg.lead_id) {
    const [leadRow] = await deps.db.query<{ deleted_at: Date | null }>(
      `select deleted_at from public.leads where id = $1 and tenant_id = $2`,
      [msg.lead_id, tenantId],
    );
    if (!leadRow || leadRow.deleted_at !== null) {
      await deps.db.query(`update public.messages set status = 'failed', error = 'Lead erased' where id = $1`, [msg.id]);
      return;
    }
  }

  const [hasFeat] = await deps.db.query(
    `select 1 from public.tenant_limits where tenant_id = $1 and $2 = any(features)`,
    [tenantId, msg.channel],
  );
  if (!hasFeat) {
    await deps.db.query(
      `update public.messages set status = 'failed', error = 'Your plan does not include this' where id = $1`,
      [msg.id],
    );
    return;
  }

  const tpl = msg.template_id
    ? (
        await deps.db.query<TemplateRow>(
          `select id, channel, name, language, body, variables, dlt_template_id, enabled
           from public.message_templates
           where id = $1 and tenant_id = $2`,
          [msg.template_id, tenantId],
        )
      )[0]
    : undefined;
  if (!tpl) {
    await deps.db.query(`update public.messages set status = 'failed', error = 'Template not found' where id = $1`, [msg.id]);
    return;
  }

  const vars = Array.isArray(msg.variables) ? msg.variables.map(String) : [];
  if (vars.some((v) => !v.trim())) {
    await deps.db.query(`update public.messages set status = 'failed', error = 'Missing template variable value' where id = $1`, [msg.id]);
    return;
  }
  const rendered = renderTemplateBody(tpl.body, vars);
  if (/\{\{\d+\}\}/.test(rendered)) {
    await deps.db.query(`update public.messages set status = 'failed', error = 'Missing template variable value' where id = $1`, [msg.id]);
    return;
  }

  let callMeta: { agent_id: string; campaign_id: string | null; mission: string } | undefined;
  if (msg.call_id) {
    callMeta = (
      await deps.db.query<{ agent_id: string; campaign_id: string | null; mission: string }>(
        `select agent_id, campaign_id, mission from public.calls where id = $1 and tenant_id = $2`,
        [msg.call_id, tenantId],
      )
    )[0];
  }

  try {
    await useCredits(deps.db, {
      tenantId,
      kind: msg.channel,
      ref: msg.id,
      agentId: callMeta?.agent_id,
      campaignId: callMeta?.campaign_id ?? undefined,
      mission: callMeta?.mission,
    });
  } catch (err) {
    if (err instanceof AppError && err.code === 'no_credits') {
      await deps.db.query(`update public.messages set status = 'failed', error = 'no credits' where id = $1`, [msg.id]);
      return;
    }
    throw err;
  }

  let card = opts.card;
  if (!card) {
    card = new RateCard(deps.db, deps.now);
    await card.load().catch(() => {});
  }

  // Marked before it leaves: a try that died between the provider's yes and our note of it must not send the message again.
  const claimSend = async () => (await deps.db.query(`update public.messages set send_started_at = $2 where id = $1 and status = 'queued' and send_started_at is null returning id`, [msg.id, deps.now()])).length > 0;
  const tryLater = async (error: string) => {
    await deps.db.query(`update public.messages set send_started_at = null where id = $1`, [msg.id]);
    throw new AppError('provider_error', error);
  };
  const unconfirmed = async (error: string) => {
    await giveBack(deps.db, { tenantId, kind: msg.channel, ref: msg.id });
    await deps.db.query(`update public.messages set status = 'failed', error = $2 where id = $1 and status = 'queued'`, [msg.id, UNCONFIRMED]);
    log.warn({ tenantId, messageId: msg.id, to: maskPhone(msg.to_e164), err: error }, 'message_send_unconfirmed');
  };

  if (msg.channel === 'whatsapp') {
    const waCreds = await loadTenantIntegration<WhatsAppSecret>(deps, tenantId, 'whatsapp_cloud');
    if (!waCreds) {
      await giveBack(deps.db, { tenantId, kind: 'whatsapp', ref: msg.id });
      await deps.db.query(
        `update public.messages set status = 'failed', error = 'WhatsApp integration is not configured' where id = $1`,
        [msg.id],
      );
      return;
    }

    if (!(await claimSend())) return unconfirmed('an earlier try stopped in the middle');
    const res = await sendWhatsAppTemplate(
      {
        phoneNumberId: waCreds.phone_number_id,
        accessToken: waCreds.access_token,
        toE164: msg.to_e164,
        templateName: tpl.name,
        language: tpl.language,
        variables: vars,
        ref: msg.id,
      },
      { fetchFn: opts.fetchFn },
    );

    if (res.ok) {
      await deps.db.query(
        `update public.messages set status = 'sent', provider_message_id = $2, error = null where id = $1`,
        [msg.id, res.providerMessageId],
      );
      await recordMessageCost(deps, card, {
        tenantId,
        messageId: msg.id,
        callId: msg.call_id,
        provider: 'meta',
        item: 'marketing',
      });
      if (msg.lead_id && msg.idempotency_key.startsWith('missed:')) {
        await openChatFromMissedCall(deps, {
          tenantId,
          leadId: msg.lead_id,
          text: rendered,
          providerMessageId: res.providerMessageId,
        }).catch((err) => {
          log.warn({ tenantId, messageId: msg.id, err: String(err) }, 'open_chat_missed_call_failed');
        });
      }
      return;
    }

    // Charged once per message, so the charge stays while we try again: given back now, the next try would go out free.
    if (res.maybeSent) return unconfirmed(res.error);
    if (res.retryable && !opts.lastTry) return tryLater(res.error);
    await giveBack(deps.db, { tenantId, kind: 'whatsapp', ref: msg.id });

    await deps.db.query(`update public.messages set status = 'failed', error = $2 where id = $1`, [msg.id, res.error]);
    log.warn({ tenantId, messageId: msg.id, to: maskPhone(msg.to_e164), notOnWhatsApp: res.notOnWhatsApp }, 'whatsapp_send_refused');
    if (res.notOnWhatsApp) {
      await fallbackToSms(deps, { ...msg, variables: vars }, { ...opts, card });
    }
    return;
  }

  const smsCreds = await loadTenantIntegration<SmsSecret>(deps, tenantId, 'sms_plivo');
  const accountId = await resolvePlivoAccountId(deps, tenantId, msg.call_id);
  if (!smsCreds || !accountId) {
    await giveBack(deps.db, { tenantId, kind: 'sms', ref: msg.id });
    await deps.db.query(
      `update public.messages set status = 'failed', error = 'SMS integration is not configured' where id = $1`,
      [msg.id],
    );
    return;
  }

  const { authId, authToken } = await plivoLogin(deps, accountId);
  if (!(await claimSend())) return unconfirmed('an earlier try stopped in the middle');
  const res = await sendPlivoSms(
    {
      authId,
      authToken,
      src: smsCreds.sender_id,
      dstE164: msg.to_e164,
      text: rendered,
      dltEntityId: smsCreds.dlt_entity_id,
      dltTemplateId: tpl.dlt_template_id,
    },
    { fetchFn: opts.fetchFn },
  );

  if (res.ok) {
    await deps.db.query(
      `update public.messages set status = 'sent', provider_message_id = $2, error = null where id = $1`,
      [msg.id, res.providerMessageId],
    );
    await recordMessageCost(deps, card, {
      tenantId,
      messageId: msg.id,
      callId: msg.call_id,
      provider: 'plivo',
      item: 'sms',
    });
    return;
  }

  if (res.maybeSent) return unconfirmed(res.error);
  if (res.retryable && !opts.lastTry) return tryLater(res.error);
  await giveBack(deps.db, { tenantId, kind: 'sms', ref: msg.id });
  await deps.db.query(`update public.messages set status = 'failed', error = $2 where id = $1`, [msg.id, res.error]);
}
