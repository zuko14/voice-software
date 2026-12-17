import { randomUUID } from 'node:crypto';
import { AgentSpec } from '../contracts/agent-spec.ts';
import type { PlivoCallback } from '../contracts/plivo.ts';
import type { Deps } from '../lib/deps.ts';
import { normalizePhone } from '../lib/phone.ts';
import { createTask } from '../omni/tasks.ts';

export type InboundBusy = 'capacity' | 'credits' | 'suspended' | 'no_agent';

export type InboundResolution = {
  callId: string;
  mission: string;
  maxSeconds: number;
  busy: InboundBusy | null;
};

const E164_RE = /^\+[1-9]\d{7,14}$/;
const BUSY_CAP_SECONDS = 10;
const SEVEN_DAYS_MS = 7 * 86_400_000;

function normalizeToE164(raw: string): string {
  const cleaned = raw.replace(/[\s\-().]/g, '');
  if (!cleaned) return '';
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

function normalizeCallerPhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^(anonymous|restricted|private|unavailable|unknown)$/i.test(trimmed)) {
    return 'anonymous';
  }
  const mobile = normalizePhone(trimmed);
  if (mobile) return mobile;
  const cleaned = trimmed.replace(/[\s\-().]/g, '');
  const withPlus = cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
  return E164_RE.test(withPlus) ? withPlus : 'anonymous';
}

function isBusyReason(v: unknown): v is InboundBusy {
  return v === 'capacity' || v === 'credits' || v === 'suspended' || v === 'no_agent';
}

/** Resolves an inbound Plivo answer callback to a call row (or busy fallback + callback task). */
export async function resolveInbound(deps: Deps, accountId: string, q: PlivoCallback): Promise<InboundResolution> {
  return deps.db.tx(async (tx) => {
    if (q.CallUUID) {
      const [existing] = await tx.query<{
        id: string;
        mission: string;
        max_seconds: number | null;
        busy_reason: string | null;
      }>(
        `select id, mission, max_seconds, metrics->>'busy_reason' as busy_reason
         from public.calls
         where telephony_account_id = $1 and provider_call_uuid = $2
         limit 1`,
        [accountId, q.CallUUID],
      );
      if (existing) {
        return {
          callId: existing.id,
          mission: existing.mission,
          maxSeconds: existing.max_seconds ?? BUSY_CAP_SECONDS,
          busy: isBusyReason(existing.busy_reason) ? existing.busy_reason : null,
        };
      }
    }

    const toE164 = normalizeToE164(q.To);
    const [num] = toE164
      ? await tx.query<{
          number_id: string;
          tenant_id: string;
          inbound_agent_id: string | null;
          tenant_status: string;
          max_concurrent_calls: number;
          features: string[];
        }>(
          `select pn.id as number_id, pn.tenant_id, pn.inbound_agent_id,
                  t.status as tenant_status, tl.max_concurrent_calls, tl.features
           from public.phone_numbers pn
           join public.tenants t on t.id = pn.tenant_id
           join public.tenant_limits tl on tl.tenant_id = pn.tenant_id
           where pn.telephony_account_id = $1 and pn.e164 = $2 and pn.status = 'active'
           for update of t`,
          [accountId, toE164],
        )
      : [];

    if (!num) {
      return { callId: '', mission: '', maxSeconds: BUSY_CAP_SECONDS, busy: 'no_agent' };
    }

    const callId = randomUUID();
    const callerPhone = normalizeCallerPhone(q.From);
    let leadId: string | null = null;
    let leadName = '';

    if (callerPhone !== 'anonymous') {
      const [existingLead] = await tx.query<{ id: string; name: string; deleted_at: Date | null }>(
        `select id, name, deleted_at from public.leads where tenant_id = $1 and phone_e164 = $2`,
        [num.tenant_id, callerPhone],
      );
      if (existingLead) {
        if (!existingLead.deleted_at) {
          leadId = existingLead.id;
          leadName = existingLead.name;
        }
      } else {
        const [insertedLead] = await tx.query<{ id: string }>(
          `insert into public.leads (tenant_id, phone_e164, name, consent_basis, consent_at, consent_proof)
           values ($1, $2, '', 'digital_inquiry', $3, $4)
           on conflict (tenant_id, phone_e164) do nothing
           returning id`,
          [num.tenant_id, callerPhone, deps.now(), `inbound call ${callId}`],
        );
        if (insertedLead) {
          leadId = insertedLead.id;
        } else {
          const [racedLead] = await tx.query<{ id: string; name: string; deleted_at: Date | null }>(
            `select id, name, deleted_at from public.leads where tenant_id = $1 and phone_e164 = $2`,
            [num.tenant_id, callerPhone],
          );
          if (racedLead && !racedLead.deleted_at) {
            leadId = racedLead.id;
            leadName = racedLead.name;
          }
        }
      }
    }

    const hasInboundFeature = num.features.includes('inbound');
    let noAgent = !hasInboundFeature || !num.inbound_agent_id;
    let agentId: string | null = null;
    let versionId: string | null = null;
    let spec: AgentSpec | null = null;
    let experimentId: string | null = null;
    let chosenArm: 'control' | 'candidate' | null = null;

    if (num.inbound_agent_id) {
      const [ag] = await tx.query<{ id: string; status: string; live_version_id: string | null }>(
        `select id, status, live_version_id from public.agents where tenant_id = $1 and id = $2`,
        [num.tenant_id, num.inbound_agent_id],
      );
      if (!ag || ag.status === 'archived' || !ag.live_version_id) {
        noAgent = true;
      } else {
        let targetVersionId = ag.live_version_id;
        const [exp] = await tx.query<{
          id: string;
          control_version_id: string;
          candidate_version_id: string;
          candidate_share: number;
        }>(
          `select id, control_version_id, candidate_version_id, candidate_share
             from public.experiments
            where tenant_id = $1 and agent_id = $2 and status = 'running'`,
          [num.tenant_id, ag.id],
        );
        if (exp) {
          let arm: 'control' | 'candidate' | null = null;
          if (leadId) {
            const [prev] = await tx.query<{ arm: 'control' | 'candidate' }>(
              `select arm from public.calls
                where tenant_id = $1 and experiment_id = $2 and lead_id = $3 and arm is not null
                order by created_at desc limit 1`,
              [num.tenant_id, exp.id, leadId],
            );
            if (prev) arm = prev.arm;
          }
          if (!arm) {
            const stickyKey = leadId ?? (callerPhone === 'anonymous' ? callId : callerPhone);
            const [armRow] = await tx.query<{ pick: boolean }>(
              `select ((('x' || substr(md5($1::text || $2::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0 < $3) as pick`,
              [stickyKey, exp.id, exp.candidate_share],
            );
            arm = armRow?.pick ? 'candidate' : 'control';
          }
          experimentId = exp.id;
          chosenArm = arm;
          targetVersionId = arm === 'candidate' ? exp.candidate_version_id : exp.control_version_id;
        }

        const [ver] = await tx.query<{ spec: unknown }>(
          `select spec from public.agent_versions where tenant_id = $1 and id = $2`,
          [num.tenant_id, targetVersionId],
        );
        const parsed = ver ? AgentSpec.safeParse(ver.spec) : null;
        if (!parsed?.success) {
          noAgent = true;
          experimentId = null;
          chosenArm = null;
        } else {
          agentId = ag.id;
          versionId = targetVersionId;
          spec = parsed.data;
        }
      }
    }

    // Even when no_agent (e.g. plan lacks inbound or number has no agent), locate a tenant agent version if any exists so calls row + lines_busy still run cleanly.
    if (!versionId) {
      const [fallback] = await tx.query<{ agent_id: string; version_id: string | null; spec: unknown }>(
        `select a.id as agent_id, v.id as version_id, v.spec
         from public.agents a
         join public.agent_versions v on v.tenant_id = a.tenant_id and v.agent_id = a.id
         where a.tenant_id = $1 and a.status <> 'archived'
         order by (a.id = $2) desc, (v.id = a.live_version_id) desc, v.version desc
         limit 1`,
        [num.tenant_id, num.inbound_agent_id],
      );
      if (fallback?.version_id) {
        const parsed = AgentSpec.safeParse(fallback.spec);
        if (parsed.success) {
          agentId = fallback.agent_id;
          versionId = fallback.version_id;
          spec = parsed.data;
        }
      }
    }

    let mission = '';
    if (spec) {
      const defaultMission =
        spec.missions.find((m) => m.default_inbound)
        ?? spec.missions.find((m) => m.direction !== 'outbound')
        ?? spec.missions[0];
      mission = defaultMission?.id ?? '';

      if (leadId) {
        const since = new Date(deps.now().getTime() - SEVEN_DAYS_MS);
        const [recentOut] = await tx.query<{ mission: string; outcome: string | null }>(
          `select mission, outcome
           from public.calls
           where tenant_id = $1 and lead_id = $2 and direction = 'outbound' and created_at >= $3
           order by created_at desc
           limit 1`,
          [num.tenant_id, leadId, since],
        );
        if (recentOut && recentOut.outcome !== 'dnc') {
          const prevMission = spec.missions.find((m) => m.id === recentOut.mission);
          if (prevMission && prevMission.direction === 'both') {
            mission = prevMission.id;
          }
        }
      }
    }

    let busy: InboundBusy | null = null;
    if (num.tenant_status === 'suspended' || num.tenant_status === 'closed') {
      busy = 'suspended';
    } else if (noAgent || !mission || !agentId || !versionId) {
      busy = 'no_agent';
    } else {
      const [active] = await tx.query<{ n: number }>(
        `select count(*)::int as n from public.calls
         where tenant_id = $1 and status in ('dialing','ringing','in_progress','transferring')`,
        [num.tenant_id],
      );
      if ((active?.n ?? 0) >= num.max_concurrent_calls) {
        busy = 'capacity';
      }
    }

    let insertedCallId: string | null = null;
    let maxSeconds = BUSY_CAP_SECONDS;

    if (agentId && versionId) {
      const [inserted] = await tx.query<{ id: string }>(
        `insert into public.calls (
           id, tenant_id, direction, lead_id, agent_id, agent_version_id,
           phone_number_id, telephony_account_id, mission, customer_phone,
           provider_call_uuid, status, outcome, max_seconds, metrics, experiment_id, arm
         ) values ($1, $2, 'inbound', $3, $4, $5, $6, $7, $8, $9, $10, 'ringing', $11, $12, $13::jsonb, $14, $15)
         on conflict (provider_call_uuid) do nothing
         returning id`,
        [
          callId,
          num.tenant_id,
          leadId,
          agentId,
          versionId,
          num.number_id,
          accountId,
          mission || 'inbound',
          callerPhone,
          q.CallUUID || null,
          busy ? 'callback' : null,
          busy ? BUSY_CAP_SECONDS : null,
          JSON.stringify(busy ? { busy_reason: busy } : {}),
          experimentId,
          chosenArm,
        ],
      );

      if (!inserted && q.CallUUID) {
        const [raced] = await tx.query<{ id: string; mission: string; max_seconds: number | null; busy_reason: string | null }>(
          `select id, mission, max_seconds, metrics->>'busy_reason' as busy_reason
           from public.calls where telephony_account_id = $1 and provider_call_uuid = $2 limit 1`,
          [accountId, q.CallUUID],
        );
        if (raced) {
          return {
            callId: raced.id,
            mission: raced.mission,
            maxSeconds: raced.max_seconds ?? BUSY_CAP_SECONDS,
            busy: isBusyReason(raced.busy_reason) ? raced.busy_reason : null,
          };
        }
      }

      insertedCallId = callId;

      if (!busy) {
        const [res] = await tx.query<{ secs: number | null }>(`select app.reserve_call($1) as secs`, [callId]);
        if (res?.secs === null || res?.secs === undefined) {
          busy = 'credits';
          await tx.query(
            `update public.calls
             set outcome = 'callback', max_seconds = $2, metrics = jsonb_set(metrics, '{busy_reason}', '"credits"'::jsonb)
             where id = $1`,
            [callId, BUSY_CAP_SECONDS],
          );
        } else {
          maxSeconds = res.secs;
        }
      }

      if (busy) {
        await tx.query(`select app.settle_call($1, 0)`, [callId]);
      }
    }

    if (busy) {
      const who = leadName || (callerPhone === 'anonymous' ? 'inbound caller' : callerPhone);
      const title = `Call back ${who}`.slice(0, 200);
      await createTask({ ...deps, db: tx }, {
        tenantId: num.tenant_id,
        kind: 'callback',
        title,
        detail: `Inbound call missed (${busy})`,
        leadId,
        callId: insertedCallId,
        dueAt: deps.now(),
      });
    }

    return {
      callId: insertedCallId ?? '',
      mission,
      maxSeconds: busy ? BUSY_CAP_SECONDS : maxSeconds,
      busy,
    };
  });
}
