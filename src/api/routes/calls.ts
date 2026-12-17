import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encodeCursor } from '../../billing/credits.ts';
import {
  CallDetail,
  CallFieldsFix,
  CallPage,
  CallQuality,
  CallQuery,
} from '../../contracts/api.ts';
import { Id, IsoTime, LANGS, Ok, type Lang } from '../../contracts/common.ts';
import { TurnLatency } from '../../contracts/turn.ts';
import { AppError } from '../../lib/errors.ts';
import { maskPhone } from '../../lib/log.ts';
import { route } from '../route.ts';

const RECORDING_TTL_SEC = 600;
const EXPORT_BATCH_SIZE = 500;
const VALID_LANGS = new Set<string>(LANGS);
const CursorTuple = z.tuple([IsoTime, Id]);

function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const r = CursorTuple.safeParse(parsed);
    if (r.success) return r.data;
  } catch {
    // fall through
  }
  throw new AppError('validation_failed', 'Invalid pagination cursor');
}

function asLang(v: string | null): Lang | null {
  return v && VALID_LANGS.has(v) ? (v as Lang) : null;
}

function maskCustomerPhone(phone: string, mask: boolean): string {
  if (!mask || phone === 'anonymous') return phone;
  return maskPhone(phone);
}

/** Maps internal/provider call error strings into safe, plain sentences without provider names or prices. */
export function plainCallError(err: string | null): string | null {
  if (!err || !err.trim()) return null;
  const s = err.trim();
  if (/no_credits|out of credits|credits/i.test(s)) return 'Credits ran out during the call.';
  if (/capacity|lines_busy|all lines/i.test(s)) return 'All lines were busy.';
  if (/dnc|do not call/i.test(s)) return 'This person asked not to be called.';
  if (/invalid_number|bad number|unallocated|unreachable/i.test(s)) return 'The phone number could not be reached.';
  if (/reaped.*heartbeat|worker offline/i.test(s)) return 'The call was disconnected unexpectedly.';
  if (/reaped.*no progress/i.test(s)) return 'The call did not connect in time.';
  if (/reconcile|missing provider_call_uuid/i.test(s)) return 'The call could not be placed.';
  if (/stt|tts|audio/i.test(s)) return 'The call ended because of an audio issue.';
  if (/timeout|timed out|network|socket|econn|upstream|plivo|openrouter|sarvam|deepgram|rate limit|http \d{3}|\b[45]\d\d\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|usd|paise|token/i.test(s)) {
    return 'The call ended because of a network or provider issue.';
  }
  return 'The call could not be completed due to a technical issue.';
}

function csvCell(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

type CallListDbRow = {
  id: string;
  direction: string;
  customer_phone: string;
  lead_name: string | null;
  status: string;
  outcome: string | null;
  language: string | null;
  intent: string | null;
  interest_score: number | null;
  summary: string | null;
  duration_sec: number | null;
  quality: number | null;
  agent_name: string;
  mission: string;
  campaign_name: string | null;
  credits_used: number | null;
  error: string | null;
  created_at: Date;
  cursor_at: string;
};

function toCallRow(r: CallListDbRow, mask: boolean) {
  return {
    id: r.id,
    direction: r.direction,
    customer_phone: maskCustomerPhone(r.customer_phone, mask),
    lead_name: r.lead_name,
    status: r.status,
    outcome: r.outcome,
    language: asLang(r.language),
    intent: r.intent,
    interest_score: r.interest_score,
    summary: r.summary,
    duration_sec: r.duration_sec,
    quality: r.quality,
    agent_name: r.agent_name,
    mission: r.mission,
    campaign_name: r.campaign_name,
    created_at: r.created_at.toISOString(),
  };
}

function buildFilterSql(
  tenantId: string,
  q: z.infer<typeof CallQuery>,
  onlyAssignedTo: string | null,
  cursor: [string, string] | null,
  limit: number,
): { sql: string; args: unknown[] } {
  const args: unknown[] = [tenantId];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where = ['c.tenant_id = $1'];

  if (q.lead_id) where.push(`c.lead_id = ${arg(q.lead_id)}`);
  if (q.campaign_id) where.push(`c.campaign_id = ${arg(q.campaign_id)}`);
  if (q.agent_id) where.push(`c.agent_id = ${arg(q.agent_id)}`);
  if (q.outcome) where.push(`c.outcome = ${arg(q.outcome)}`);
  if (q.status) where.push(`c.status = ${arg(q.status)}`);
  if (q.from) where.push(`c.created_at >= ${arg(q.from)}::timestamptz`);
  if (q.to) where.push(`c.created_at <= ${arg(q.to)}::timestamptz`);
  if (cursor) {
    const pAt = arg(cursor[0]);
    const pId = arg(cursor[1]);
    where.push(`c.created_at <= ${pAt}::timestamptz and (c.created_at, c.id) < (${pAt}::timestamptz, ${pId}::uuid)`);
  }

  const needsLeadJoin = Boolean(onlyAssignedTo || q.q?.trim());
  if (onlyAssignedTo) {
    where.push(`l.assigned_to = ${arg(onlyAssignedTo)}`);
  }
  if (q.q?.trim()) {
    const pSearch = arg(`%${q.q.trim()}%`);
    where.push(`(l.name ilike ${pSearch} or c.customer_phone ilike ${pSearch} or c.summary ilike ${pSearch})`);
  }

  const pLimit = arg(limit);

  // When no lead-table filter is active, page public.calls via (tenant_id, created_at desc) first, then join metadata for <=101 rows.
  const sql = needsLeadJoin
    ? `select c.id, c.direction, c.customer_phone, l.name as lead_name,
              c.status, c.outcome, c.language, c.intent, c.interest_score,
              c.summary, c.duration_sec, ev.overall as quality,
              coalesce(a.name, '') as agent_name, c.mission, ca.name as campaign_name,
              c.credits_used, c.error, c.created_at,
              to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
       from public.calls c
       left join public.leads l on l.tenant_id = c.tenant_id and l.id = c.lead_id and l.deleted_at is null
       left join public.agents a on a.tenant_id = c.tenant_id and a.id = c.agent_id
       left join public.campaigns ca on ca.tenant_id = c.tenant_id and ca.id = c.campaign_id
       left join public.call_evaluations ev on ev.tenant_id = c.tenant_id and ev.call_id = c.id
       where ${where.join(' and ')}
       order by c.created_at desc, c.id desc
       limit ${pLimit}`
    : `with page as (
         select c.id, c.tenant_id, c.lead_id, c.agent_id, c.campaign_id,
                c.direction, c.customer_phone, c.status, c.outcome, c.language,
                c.intent, c.interest_score, c.summary, c.duration_sec,
                c.mission, c.credits_used, c.error, c.created_at,
                to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
         from public.calls c
         where ${where.join(' and ')}
         order by c.created_at desc, c.id desc
         limit ${pLimit}
       )
       select p.id, p.direction, p.customer_phone, l.name as lead_name,
              p.status, p.outcome, p.language, p.intent, p.interest_score,
              p.summary, p.duration_sec, ev.overall as quality,
              coalesce(a.name, '') as agent_name, p.mission, ca.name as campaign_name,
              p.credits_used, p.error, p.created_at, p.cursor_at
       from page p
       left join public.leads l on l.tenant_id = p.tenant_id and l.id = p.lead_id and l.deleted_at is null
       left join public.agents a on a.tenant_id = p.tenant_id and a.id = p.agent_id
       left join public.campaigns ca on ca.tenant_id = p.tenant_id and ca.id = p.campaign_id
       left join public.call_evaluations ev on ev.tenant_id = p.tenant_id and ev.call_id = p.id
       order by p.created_at desc, p.id desc`;

  return { sql, args };
}

export function callRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'GET',
    url: '/api/v1/calls',
    auth: 'viewer',
    query: CallQuery,
    reply: CallPage,
    handler: async (c) => {
      const q = c.query;
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const onlyAssignedTo = c.role === 'telecaller' ? c.userId : null;
      const mask = c.role === 'viewer';

      const { sql, args } = buildFilterSql(c.tenantId, q, onlyAssignedTo, cursor, q.limit + 1);
      const rows = await c.db.query<CallListDbRow>(sql, args);

      const more = rows.length > q.limit;
      const slice = rows.slice(0, q.limit);
      const last = slice.at(-1);

      return {
        items: slice.map((r) => toCallRow(r, mask)),
        next_cursor: more && last ? encodeCursor([last.cursor_at, last.id]) : null,
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/calls/export',
    auth: 'supervisor',
    query: CallQuery,
    csv: 'calls',
    slow: true,
    handler: async (c) => {
      const q = c.query;
      const db = c.db;
      const tenantId = c.tenantId;
      const initialCursor = q.cursor ? decodeCursor(q.cursor) : null;

      async function* streamCsv(): AsyncGenerator<string> {
        yield '\uFEFF';
        yield 'Call ID,Date,Direction,Phone,Lead Name,Agent,Mission,Campaign,Status,Outcome,Language,Intent,Interest Score,Duration (s),Credits Used,Summary,Error\r\n';
        let cursor = initialCursor;

        while (true) {
          const { sql, args } = buildFilterSql(tenantId, q, null, cursor, EXPORT_BATCH_SIZE + 1);
          const rows = await db.query<CallListDbRow>(sql, args);
          const more = rows.length > EXPORT_BATCH_SIZE;
          const slice = rows.slice(0, EXPORT_BATCH_SIZE);

          for (const r of slice) {
            const line = [
              r.id,
              r.created_at.toISOString(),
              r.direction,
              r.customer_phone,
              r.lead_name ?? '',
              r.agent_name,
              r.mission,
              r.campaign_name ?? '',
              r.status,
              r.outcome ?? '',
              r.language ?? '',
              r.intent ?? '',
              r.interest_score ?? '',
              r.duration_sec ?? '',
              r.credits_used ?? '',
              r.summary ?? '',
              plainCallError(r.error) ?? '',
            ].map(csvCell).join(',') + '\r\n';
            yield line;
          }

          if (!more || slice.length === 0) break;
          const last = slice.at(-1)!;
          cursor = [last.cursor_at, last.id];
        }
      }

      return Readable.from(streamCsv());
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/calls/:id',
    auth: 'viewer',
    params: z.object({ id: Id }),
    reply: CallDetail,
    slow: true,
    handler: async (c) => {
      const [row] = await c.db.query<
        CallListDbRow & {
          fields: Record<string, unknown> | null;
          unsure_fields: string[] | null;
          recording_path: string | null;
          metrics: Record<string, unknown> | null;
          lead_assigned_to: string | null;
          ev_overall: number | null;
          ev_goal_met: boolean | null;
          ev_scores: unknown;
          ev_policy_violations: unknown;
          ev_failures: unknown;
          ev_human_verdict: string | null;
          ev_human_note: string | null;
          ev_rubric_version: number | null;
          ev_created_at: Date | null;
        }
      >(
        `select c.id, c.direction, c.customer_phone, l.name as lead_name, l.assigned_to as lead_assigned_to,
                c.status, c.outcome, c.language, c.intent, c.interest_score,
                c.summary, c.duration_sec, ev.overall as quality,
                coalesce(a.name, '') as agent_name, c.mission, ca.name as campaign_name,
                c.fields, c.unsure_fields, c.recording_path, c.metrics, c.credits_used, c.error, c.created_at,
                ev.overall as ev_overall, ev.goal_met as ev_goal_met, ev.scores as ev_scores,
                ev.policy_violations as ev_policy_violations, ev.failures as ev_failures,
                ev.human_verdict as ev_human_verdict, ev.human_note as ev_human_note,
                ev.rubric_version as ev_rubric_version, ev.created_at as ev_created_at
         from public.calls c
         left join public.leads l on l.tenant_id = c.tenant_id and l.id = c.lead_id and l.deleted_at is null
         left join public.agents a on a.tenant_id = c.tenant_id and a.id = c.agent_id
         left join public.campaigns ca on ca.tenant_id = c.tenant_id and ca.id = c.campaign_id
         left join public.call_evaluations ev on ev.tenant_id = c.tenant_id and ev.call_id = c.id
         where c.tenant_id = $1 and c.id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!row) throw new AppError('not_found', 'Not found');
      if (c.role === 'telecaller' && row.lead_assigned_to !== c.userId) {
        throw new AppError('forbidden', 'You can only open calls for leads assigned to you');
      }

      const turnRows = await c.db.query<{
        seq: number;
        role: string;
        text: string;
        language: string | null;
        node_id: string | null;
        chunk_ids: string[] | null;
        interrupted: boolean;
        guardrail_hits: string[] | null;
        latency: unknown;
        started_ms: number;
      }>(
        `select seq, role, text, language, node_id, chunk_ids, interrupted, guardrail_hits, latency, started_ms
         from public.call_turns
         where tenant_id = $1 and call_id = $2
         order by seq asc`,
        [c.tenantId, row.id],
      );

      const allChunkIds = [...new Set(turnRows.flatMap((t) => t.chunk_ids ?? []))];
      const topicByChunkId = new Map<string, string>();
      if (allChunkIds.length > 0) {
        const chunks = await c.db.query<{ id: string; topic: string }>(
          `select id, topic from public.knowledge_chunks where tenant_id = $1 and id = any($2::uuid[])`,
          [c.tenantId, allChunkIds],
        );
        for (const ch of chunks) topicByChunkId.set(ch.id, ch.topic);
      }

      const mask = c.role === 'viewer';
      const canListen = c.role === 'admin' || c.role === 'supervisor';
      let recordingUrl: string | null = null;
      if (row.recording_path && canListen) {
        recordingUrl = await c.deps.storage.signDownload('recordings', row.recording_path, RECORDING_TTL_SEC);
        await c.audit('call.recording.access', `calls:${row.id}`, { recording_path: row.recording_path });
      }

      const parsedQuality = row.metrics ? CallQuality.safeParse(row.metrics) : null;
      const quality = parsedQuality?.success ? parsedQuality.data : null;
      const peaks = row.metrics && Object.hasOwn(row.metrics, 'peaks') ? row.metrics.peaks : null;

      const evaluation =
        row.ev_overall !== null
          ? {
              overall: row.ev_overall,
              goal_met: row.ev_goal_met,
              scores: row.ev_scores,
              policy_violations: row.ev_policy_violations,
              failures: row.ev_failures,
              human_verdict: row.ev_human_verdict,
              human_note: row.ev_human_note,
              rubric_version: row.ev_rubric_version,
              created_at: row.ev_created_at?.toISOString() ?? null,
            }
          : null;

      return {
        call: toCallRow(row, mask),
        fields: row.fields ?? {},
        unsure_fields: row.unsure_fields ?? [],
        turns: turnRows.map((t) => {
          const parsedLat = t.latency ? TurnLatency.safeParse(t.latency) : null;
          return {
            seq: t.seq,
            role: t.role,
            text: t.text,
            language: t.language,
            node_id: t.node_id,
            interrupted: t.interrupted,
            guardrail_hits: t.guardrail_hits ?? [],
            facts: (t.chunk_ids ?? [])
              .filter((id) => topicByChunkId.has(id))
              .map((id) => ({ chunk_id: id, topic: topicByChunkId.get(id)! })),
            latency: parsedLat?.success ? parsedLat.data : null,
            started_ms: t.started_ms,
          };
        }),
        recording_url: recordingUrl,
        quality,
        peaks,
        credits_used: row.credits_used,
        evaluation,
        error: plainCallError(row.error),
      };
    },
  });

  // calls is read-only to `authenticated` under RLS (04 §1), so field corrections write via c.deps.db.tx after supervisor check.
  route(app, {
    method: 'PATCH',
    url: '/api/v1/calls/:id/fields',
    auth: 'supervisor',
    slow: true,
    params: z.object({ id: Id }),
    body: CallFieldsFix,
    reply: Ok,
    handler: async (c) => {
      const fixEntries = Object.entries(c.body.fields);
      if (fixEntries.length === 0) {
        const [exists] = await c.db.query<{ id: string }>(
          `select id from public.calls where tenant_id = $1 and id = $2`,
          [c.tenantId, c.params.id],
        );
        if (!exists) throw new AppError('not_found', 'Not found');
        return { ok: true as const };
      }

      await c.deps.db.tx(async (tx) => {
        const [call] = await tx.query<{
          id: string;
          lead_id: string | null;
          fields: Record<string, unknown> | null;
          unsure_fields: string[] | null;
        }>(
          `select id, lead_id, fields, unsure_fields
           from public.calls
           where tenant_id = $1 and id = $2
           for update`,
          [c.tenantId, c.params.id],
        );
        if (!call) throw new AppError('not_found', 'Not found');

        const existingFields = call.fields ?? {};
        const oldValues: Record<string, unknown> = {};
        for (const [k] of fixEntries) {
          oldValues[k] = Object.hasOwn(existingFields, k) ? existingFields[k] : null;
        }

        const nextFields = { ...existingFields, ...c.body.fields };
        const fixedKeys = new Set(Object.keys(c.body.fields));
        const nextUnsure = (call.unsure_fields ?? []).filter((k) => !fixedKeys.has(k));

        await tx.query(
          `update public.calls
           set fields = $3::jsonb, unsure_fields = $4::text[]
           where tenant_id = $1 and id = $2`,
          [c.tenantId, c.params.id, JSON.stringify(nextFields), nextUnsure],
        );

        if (call.lead_id) {
          const newName = typeof c.body.fields.name === 'string' && c.body.fields.name.trim()
            ? c.body.fields.name.trim()
            : null;
          const attrPatch: Record<string, string> = {};
          for (const [k, v] of fixEntries) {
            if (k !== 'name') attrPatch[k] = v;
          }
          await tx.query(
            `update public.leads
             set name = coalesce($3, name),
                 attributes = coalesce(attributes, '{}'::jsonb) || $4::jsonb
             where tenant_id = $1 and id = $2 and deleted_at is null`,
            [c.tenantId, call.lead_id, newName, JSON.stringify(attrPatch)],
          );
        }

        await tx.query(
          `insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail)
           values ($1, $2, 'user', 'call.fields.fix', $3, $4::jsonb)`,
          [
            c.tenantId,
            c.userId,
            `calls:${c.params.id}`,
            JSON.stringify({ old: oldValues, new: c.body.fields }),
          ],
        );
      });

      return { ok: true as const };
    },
  });
}
