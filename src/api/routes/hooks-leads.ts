import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/client.ts';
import { upsertLeads, type LeadInput } from '../../leads/dedupe.ts';
import { extractMetaLeadgenIds, fetchMetaFields, parseLead, type LeadSourceKind, type MetaFetchFn } from '../../leads/sources.ts';
import { hmacHex, safeEqual, sha256Hex } from '../../lib/crypto.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { normalizePhone } from '../../lib/phone.ts';
import { nextAllowed, type CallWindow } from '../../lib/time.ts';
import { loadSecret } from '../../telephony/accounts.ts';

const HOOK_LIMIT = 600; // requests per minute per token (06 §3)
const tokenHits = new Map<string, { n: number; resetAt: number }>();

type ParsedEnvelope = { raw: Buffer; parsed: unknown };

type SourceDb = {
  id: string;
  tenant_id: string;
  kind: LeadSourceKind;
  secret_id: string | null;
  campaign_id: string | null;
  field_map: Record<string, string>;
  enabled: boolean;
};

type SourceSecret = {
  app_secret?: string;
  page_access_token?: string;
};

type CampaignWindowDb = {
  timezone: string;
  window_start: string;
  window_end: string;
  days_of_week: number[];
  blackout_dates: string[];
  earliest: string;
  latest: string;
};

function checkTokenLimit(tokenHash: string, nowMs: number, reply: FastifyReply): void {
  // The count comes before the token is known to be real, so made-up tokens must not fill the memory.
  if (tokenHits.size > 10_000) for (const [k, v] of tokenHits) if (v.resetAt <= nowMs) tokenHits.delete(k);
  let h = tokenHits.get(tokenHash);
  if (!h || h.resetAt <= nowMs) tokenHits.set(tokenHash, (h = { n: 0, resetAt: nowMs + 60_000 }));
  if (++h.n > HOOK_LIMIT) {
    reply.header('retry-after', String(Math.max(1, Math.ceil((h.resetAt - nowMs) / 1000))));
    throw new AppError('rate_limited', 'Too many requests. Wait a moment and try again');
  }
}

function clampWindow(c: CampaignWindowDb): CallWindow {
  const start = c.window_start.slice(0, 5) > c.earliest.slice(0, 5) ? c.window_start.slice(0, 5) : c.earliest.slice(0, 5);
  const end = c.window_end.slice(0, 5) < c.latest.slice(0, 5) ? c.window_end.slice(0, 5) : c.latest.slice(0, 5);
  return {
    timezone: c.timezone || 'Asia/Kolkata',
    start: start < end ? start : c.earliest.slice(0, 5),
    end: start < end ? end : c.latest.slice(0, 5),
    days: c.days_of_week?.length ? c.days_of_week : [1, 2, 3, 4, 5, 6, 7],
    blackout: c.blackout_dates ?? [],
  };
}

async function incrementCounts(
  tx: Db,
  sourceId: string,
  now: Date,
  delta: { found?: number; accepted?: number; duplicate?: number; invalid?: number },
): Promise<void> {
  await tx.query(
    `update public.lead_sources
     set counts = jsonb_build_object(
           'found', coalesce((counts->>'found')::int, 0) + $2,
           'accepted', coalesce((counts->>'accepted')::int, 0) + $3,
           'duplicate', coalesce((counts->>'duplicate')::int, 0) + $4,
           'invalid', coalesce((counts->>'invalid')::int, 0) + $5
         ),
         last_received_at = $6
     where id = $1`,
    [sourceId, delta.found ?? 0, delta.accepted ?? 0, delta.duplicate ?? 0, delta.invalid ?? 0, now],
  );
}

async function ingestSingleLead(
  deps: Deps,
  source: SourceDb,
  lead: LeadInput & { external_id: string },
): Promise<void> {
  const now = deps.now();
  await deps.db.tx(async (tx) => {
    // Atomic deduplication by (lead_source_id, external_id) when external_id is supplied
    if (lead.external_id) {
      const claimed = await tx.query(
        `insert into public.lead_source_events (lead_source_id, tenant_id, external_id, status)
         values ($1, $2, $3, 'invalid')
         on conflict (lead_source_id, external_id) do nothing
         returning 1`,
        [source.id, source.tenant_id, lead.external_id],
      );
      if (claimed.length === 0) return;
    }

    const phoneE164 = normalizePhone(lead.phone);
    if (!phoneE164) {
      await incrementCounts(tx, source.id, now, { found: 1, invalid: 1 });
      return;
    }

    const res = await upsertLeads(tx, {
      tenantId: source.tenant_id,
      batchId: null,
      consent: { basis: 'digital_inquiry', at: now, proof: `lead_source:${source.kind}:${source.id}` },
      rows: [{ ...lead, phone: phoneE164 }],
    });

    const [leadRow] = await tx.query<{ id: string }>(
      `select id from public.leads where tenant_id = $1 and phone_e164 = $2 and deleted_at is null`,
      [source.tenant_id, phoneE164],
    );

    const status = res.created > 0 ? 'accepted' : 'duplicate';
    if (lead.external_id) {
      await tx.query(
        `update public.lead_source_events
         set status = $3, lead_id = $4
         where lead_source_id = $1 and external_id = $2`,
        [source.id, lead.external_id, status, leadRow?.id ?? null],
      );
    }

    await incrementCounts(tx, source.id, now, {
      found: 1,
      accepted: res.created > 0 ? 1 : 0,
      duplicate: res.created > 0 ? 0 : 1,
    });

    if (source.campaign_id && leadRow) {
      // Without api_ingest feature, store the lead but call nobody (06 §2)
      const [hasFeat] = await tx.query(
        `select 1 from public.tenant_limits where tenant_id = $1 and 'api_ingest' = any(features)`,
        [source.tenant_id],
      );
      if (hasFeat) {
        const [camp] = await tx.query<CampaignWindowDb>(
          `select c.timezone, c.window_start::text, c.window_end::text, c.days_of_week,
                  array(select to_char(d, 'YYYY-MM-DD') from unnest(c.blackout_dates) as d) as blackout_dates,
                  r.earliest::text, r.latest::text
           from public.campaigns c
           join public.compliance_rules r on r.purpose = c.purpose
           where c.tenant_id = $1 and c.id = $2 and c.status in ('running', 'scheduled')`,
          [source.tenant_id, source.campaign_id],
        );
        if (camp) {
          const nextAt = nextAllowed(now, clampWindow(camp));
          await tx.query(
            `select app.add_campaign_lead($1, $2, $3, $4::timestamptz, 1, $5::jsonb, true)`,
            [
              source.tenant_id,
              source.campaign_id,
              leadRow.id,
              nextAt.toISOString(),
              JSON.stringify({ lead_source_id: source.id, external_id: lead.external_id }),
            ],
          );
        }
      }
    }
  });
}

export function leadHookRoutes(app: FastifyInstance, o: { metaFetch?: MetaFetchFn } = {}): void {
  const Params = z.object({ token: z.string().min(16).max(200) });

  void app.register(async (hooks) => {
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      try {
        const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        done(null, { raw, parsed } satisfies ParsedEnvelope);
      } catch {
        done(new AppError('validation_failed', 'The request body could not be read'));
      }
    });

    hooks.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer' }, (_req, body, done) => {
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      const parsed = Object.fromEntries(new URLSearchParams(raw.toString('utf8')).entries());
      done(null, { raw, parsed } satisfies ParsedEnvelope);
    });

    hooks.get('/hooks/leads/:token', async (req, reply) => {
      const p = Params.safeParse(req.params);
      if (!p.success) throw new AppError('not_found', 'Not found');
      const token = p.data.token;
      const hash = sha256Hex(token);
      const { deps } = hooks.api;
      checkTokenLimit(hash, deps.now().getTime(), reply);

      const [source] = await deps.db.query<{ kind: string; enabled: boolean }>(
        `select kind, enabled from public.lead_sources where token_hash = $1`,
        [hash],
      );
      if (!source || !source.enabled || source.kind !== 'meta_lead_ads') {
        throw new AppError('not_found', 'Not found');
      }

      const q = (req.query ?? {}) as Record<string, unknown>;
      const mode = typeof q['hub.mode'] === 'string' ? q['hub.mode'] : '';
      const verifyToken = typeof q['hub.verify_token'] === 'string' ? q['hub.verify_token'] : '';
      const challenge = typeof q['hub.challenge'] === 'string' ? q['hub.challenge'] : '';

      if (mode !== 'subscribe' || !challenge || !safeEqual(verifyToken, token)) {
        throw new AppError('forbidden', 'Invalid verification request');
      }
      return reply.type('text/plain; charset=utf-8').send(challenge);
    });

    hooks.post('/hooks/leads/:token', async (req, reply) => {
      const p = Params.safeParse(req.params);
      if (!p.success) throw new AppError('not_found', 'Not found');
      const token = p.data.token;
      const hash = sha256Hex(token);
      const { deps } = hooks.api;
      checkTokenLimit(hash, deps.now().getTime(), reply);

      const [source] = await deps.db.query<SourceDb>(
        `select id, tenant_id, kind, secret_id, campaign_id, field_map, enabled
         from public.lead_sources
         where token_hash = $1`,
        [hash],
      );
      if (!source || !source.enabled) throw new AppError('not_found', 'Not found');

      const envelope = (req.body && typeof req.body === 'object' && 'raw' in req.body && 'parsed' in req.body)
        ? (req.body as ParsedEnvelope)
        : { raw: Buffer.from(JSON.stringify(req.body ?? {})), parsed: req.body ?? {} };

      let secret: SourceSecret = {};
      if (source.secret_id) {
        secret = await loadSecret<SourceSecret>(deps, source.secret_id);
      }

      if (source.kind === 'meta_lead_ads') {
        const sigHeader = typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : '';
        if (!secret.app_secret || !sigHeader) {
          throw new AppError('signature_invalid', 'Invalid signature');
        }
        const expected = `sha256=${hmacHex(secret.app_secret, envelope.raw.toString('utf8'))}`;
        if (!safeEqual(sigHeader.toLowerCase(), expected.toLowerCase())) {
          throw new AppError('signature_invalid', 'Invalid signature');
        }

        const leadgenIds = extractMetaLeadgenIds(envelope.parsed);
        for (const leadgenId of leadgenIds) {
          // Skip Graph API fetch if this leadgen_id was already recorded
          const seen = await deps.db.query(
            `select 1 from public.lead_source_events where lead_source_id = $1 and external_id = $2`,
            [source.id, leadgenId],
          );
          if (seen.length > 0) continue;

          if (!secret.page_access_token) {
            throw new AppError('provider_error', 'Missing Meta page access token');
          }
          const lead = await parseLead('meta_lead_ads', { leadgen_id: leadgenId }, source.field_map ?? {}, {
            fetchMeta: (id) => fetchMetaFields(id, secret.page_access_token!, o.metaFetch),
          });
          await ingestSingleLead(deps, source, lead);
        }
        return { ok: true as const };
      }

      if (source.kind === 'google_ads') {
        const rawKey = (envelope.parsed && typeof envelope.parsed === 'object' && 'google_key' in envelope.parsed)
          ? String((envelope.parsed as Record<string, unknown>).google_key ?? '')
          : '';
        if (!secret.app_secret || !rawKey || !safeEqual(rawKey, secret.app_secret)) {
          throw new AppError('signature_invalid', 'Invalid google_key');
        }
      }

      const lead = await parseLead(source.kind, envelope.parsed, source.field_map ?? {}, {
        fetchMeta: async () => ({}),
      });
      await ingestSingleLead(deps, source, lead);
      return { ok: true as const };
    });
  });
}
