import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AgentSpec } from '../contracts/agent-spec.ts';
import { PlivoCallback, PlivoDialDone } from '../contracts/plivo.ts';
import { handleCallEnded } from '../dialer/retry.ts';
import type { Deps } from '../lib/deps.ts';
import type { log } from '../lib/log.ts';
import { emit } from '../omni/webhooks.ts';
import { dialXml, HANGUP_XML, streamXml } from '../telephony/plivo-xml.ts';
import { signStream } from '../telephony/stream-token.ts';
import { LiveFeed } from './live.ts';
import { chooseTarget } from './tools/transfer.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);
const DIAL_TIMEOUT_SEC = 25;

export type TransferRouteHelpers = {
  verifySignedPlivo(req: FastifyRequest, reply: FastifyReply, accountId: string): Promise<Record<string, string | string[]> | null>;
  sendXml(reply: FastifyReply, xml: string): FastifyReply;
  logger: typeof log;
};

type TransferCallRow = {
  id: string;
  tenant_id: string;
  telephony_account_id: string;
  phone_number_id: string;
  agent_version_id: string;
  mission: string;
  status: string;
  transfer_to_e164: string | null;
  max_seconds: number | null;
  answered_at: string | Date | null;
  created_at: string | Date;
  caller_id_e164: string;
};

type DialDoneCallRow = {
  id: string;
  tenant_id: string;
  telephony_account_id: string;
  lead_id: string | null;
  campaign_id: string | null;
  campaign_lead_id: string | null;
  agent_id: string;
  mission: string;
  customer_phone: string;
  status: string;
  transfer_to_e164: string | null;
  transfer_reason: string | null;
};

export function registerTransferRoutes(app: FastifyInstance, deps: Deps, h: TransferRouteHelpers): void {
  app.post('/plivo/:account/transfer', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await h.verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    PlivoCallback.parse(rawParams);
    const q = req.query as { c?: string };
    const callId = typeof q.c === 'string' && UUID_RE.test(q.c) ? q.c : null;
    if (!callId) return h.sendXml(reply, HANGUP_XML);

    const [call] = await deps.db.query<TransferCallRow>(
      `select c.id, c.tenant_id, c.telephony_account_id, c.phone_number_id, c.agent_version_id,
              c.mission, c.status, c.transfer_to_e164, c.max_seconds, c.answered_at, c.created_at,
              pn.e164 as caller_id_e164
       from public.calls c
       join public.phone_numbers pn on pn.id = c.phone_number_id
       where c.id = $1`,
      [callId],
    );
    if (!call || call.telephony_account_id !== account || TERMINAL_STATUSES.has(call.status)) {
      return h.sendXml(reply, HANGUP_XML);
    }

    let to = call.transfer_to_e164;
    if (!to) {
      const [ver] = await deps.db.query<{ spec: unknown }>(
        `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
        [call.tenant_id, call.agent_version_id],
      );
      if (ver) {
        const spec = AgentSpec.parse(ver.spec);
        const picked = await chooseTarget(deps.db, {
          tenantId: call.tenant_id,
          spec,
          phoneNumberId: call.phone_number_id,
        });
        to = picked?.to ?? null;
      }
    }
    if (!to) return h.sendXml(reply, HANGUP_XML);

    const startAt = call.answered_at ? new Date(call.answered_at) : new Date(call.created_at);
    const elapsedSec = Math.max(0, Math.round((deps.now().getTime() - startAt.getTime()) / 1000));
    const limitSec = Math.max(60, (call.max_seconds ?? 1800) - elapsedSec);

    const actionUrlObj = new URL(`/plivo/${account}/dial-done`, deps.env.PUBLIC_VOICE_URL);
    actionUrlObj.searchParams.set('c', call.id);

    // Caller ID of the second leg is always our Plivo number, never the customer's.
    return h.sendXml(reply, dialXml({
      to,
      callerId: call.caller_id_e164,
      actionUrl: actionUrlObj.href,
      timeoutSec: DIAL_TIMEOUT_SEC,
      limitSec,
    }));
  });

  app.post('/plivo/:account/dial-done', async (req, reply) => {
    const { account } = req.params as { account: string };
    const rawParams = await h.verifySignedPlivo(req, reply, account);
    if (!rawParams) return;

    const cb = PlivoDialDone.parse(rawParams);
    const q = req.query as { c?: string };
    const callId = typeof q.c === 'string' && UUID_RE.test(q.c) ? q.c : null;
    if (!callId) return h.sendXml(reply, HANGUP_XML);

    const [call] = await deps.db.query<DialDoneCallRow>(
      `select id, tenant_id, telephony_account_id, lead_id, campaign_id, campaign_lead_id, agent_id,
              mission, customer_phone, status, transfer_to_e164, transfer_reason
       from public.calls
       where id = $1`,
      [callId],
    );
    if (!call || call.telephony_account_id !== account) {
      return h.sendXml(reply, HANGUP_XML);
    }

    if (cb.DialBLegUUID) {
      await deps.db.query(
        `update public.calls
         set metrics = coalesce(metrics, '{}'::jsonb) || jsonb_build_object('dial_b_leg_uuid', $2::text)
         where id = $1`,
        [call.id, cb.DialBLegUUID],
      );
    }

    const now = deps.now();
    const dialStatus = cb.DialStatus.toLowerCase();

    if (dialStatus === 'completed') {
      const updated = await deps.db.query<{ id: string }>(
        `update public.calls
         set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else 'completed' end,
             outcome = 'transferred',
             ended_at = coalesce(ended_at, $2::timestamptz),
             ended_by = coalesce(ended_by, 'agent'),
             metrics = coalesce(metrics, '{}'::jsonb) || jsonb_build_object('dial_done_status', 'completed', 'transfer_webhook_sent', true)
         where id = $1
           and coalesce(metrics->>'transfer_webhook_sent', 'false') <> 'true'
         returning id`,
        [call.id, now],
      );
      if (updated.length > 0) {
        if (!TERMINAL_STATUSES.has(call.status)) {
          new LiveFeed(deps.realtime, call.tenant_id, call.id).state('completed', 'transferred');
        }
        await emit(deps.db, call.tenant_id, 'call.transferred', {
          call_id: call.id,
          lead_id: call.lead_id,
          campaign_id: call.campaign_id,
          agent_id: call.agent_id,
          mission: call.mission,
          transfer_to: call.transfer_to_e164,
          reason: call.transfer_reason,
          dial_b_leg_uuid: cb.DialBLegUUID ?? null,
        }, now).catch((err) => {
          h.logger.warn({ callId: call.id, err: String(err) }, 'transfer_webhook_emit_failed');
        });
        if (!TERMINAL_STATUSES.has(call.status)) {
          await handleCallEnded(deps, call.id, { saidGoodbye: true }).catch((err) => {
            h.logger.warn({ callId: call.id, err: String(err) }, 'dial_done_complete_advance_failed');
          });
        } else if (call.campaign_lead_id) {
          await deps.db.query(
            `update public.campaign_leads
             set state = 'done',
                 outcome = 'transferred'
             where id = $1 and tenant_id = $2 and last_call_id = $3 and state <> 'done'`,
            [call.campaign_lead_id, call.tenant_id, call.id],
          ).catch(() => {});
        }
      }
      return h.sendXml(reply, HANGUP_XML);
    }

    if (TERMINAL_STATUSES.has(call.status)) {
      return h.sendXml(reply, HANGUP_XML);
    }

    const callerHungUp = dialStatus === 'cancel'
      || Boolean(cb.CallStatus && /^(completed|hangup|canceled)$/i.test(cb.CallStatus));

    if (callerHungUp) {
      const nextStatus = dialStatus === 'cancel' ? 'canceled' : 'completed';
      const updated = await deps.db.query<{ id: string }>(
        `update public.calls
         set status = $2,
             ended_at = coalesce(ended_at, $3::timestamptz),
             ended_by = coalesce(ended_by, 'customer'),
             outcome = case when outcome = 'transferred' then 'incomplete' else coalesce(outcome, 'incomplete') end,
             metrics = coalesce(metrics, '{}'::jsonb) || jsonb_build_object('dial_done_status', $4::text)
         where id = $1 and status not in ('completed','failed','busy','no_answer','canceled')
         returning id`,
        [call.id, nextStatus, now, dialStatus],
      );
      if (updated.length > 0) {
        new LiveFeed(deps.realtime, call.tenant_id, call.id).state(nextStatus, null);
        await handleCallEnded(deps, call.id).catch((err) => {
          h.logger.warn({ callId: call.id, err: String(err) }, 'dial_done_cancel_advance_failed');
        });
      }
      return h.sendXml(reply, HANGUP_XML);
    }

    // Nobody answered (no-answer, busy, timeout, failed): reset stream_id and resume conversation with team_callback opening.
    const reopened = await deps.db.query<{ id: string }>(
      `update public.calls
       set stream_id = null,
           status = 'in_progress',
           outcome = 'callback',
           transfer_to_e164 = null,
           transfer_reason = 'no_agent_available',
           metrics = coalesce(metrics, '{}'::jsonb)
             || jsonb_build_object('transfer_resume', true, 'transfer_unavailable', true, 'transfer_dial_status', $2::text, 'dial_done_status', $2::text)
       where id = $1
         and status not in ('completed','failed','busy','no_answer','canceled')
         and (status = 'transferring' or stream_id is null)
       returning id`,
      [call.id, dialStatus],
    );
    if (reopened.length === 0) {
      return h.sendXml(reply, HANGUP_XML);
    }

    new LiveFeed(deps.realtime, call.tenant_id, call.id).state('in_progress', null);

    const token = signStream(deps.env.STREAM_SIGNING_KEY, call.id, now);
    const wssBase = deps.env.PUBLIC_VOICE_URL.replace(/^http/, 'ws').replace(/\/$/, '');
    const wss = `${wssBase}/media/${token}`;
    const statusUrlObj = new URL(`/plivo/${account}/stream-status`, deps.env.PUBLIC_VOICE_URL);
    statusUrlObj.searchParams.set('c', call.id);
    return h.sendXml(reply, streamXml({ wss, statusUrl: statusUrlObj.href }));
  });
}
