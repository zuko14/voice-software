import { sha256Hex } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IGNORED_NEEDLES = new Set([
  'yes', 'no', 'true', 'false', 'none', 'null', 'undefined', 'unknown',
  'morning', 'afternoon', 'evening', 'any',
  'good', 'help', 'call', 'called', 'callback', 'interested', 'today', 'tomorrow',
  'please', 'thanks', 'thank', 'you', 'for', 'the', 'and', 'with', 'from', 'that', 'this', 'have', 'will', 'not', 'can', 'lead',
  'en-in', 'te-in', 'hi-in', 'ta-in', 'kn-in', 'ml-in', 'mr-in', 'bn-in', 'gu-in', 'pa-in',
]);
const SPLIT_TOKEN_KEY_RE = /name|child|parent|guardian|father|mother|spouse|husband|wife|contact|addr|street|city|area|location|village|town|colony|flat|house|landmark|school|company|note|remark|comment/i;

function anonPhoneFor(leadId: string): string {
  const n = BigInt(`0x${sha256Hex(leadId).slice(0, 16)}`) % 1_000_000_000_000n;
  return `+999${n.toString().padStart(12, '0')}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addNeedle(out: Set<string>, raw: string, splitTokens = false): void {
  const t = raw.trim();
  if (t.length < 3) return;
  if (!IGNORED_NEEDLES.has(t.toLowerCase())) out.add(t);
  if (splitTokens) {
    for (const part of t.split(/[\s,;]+/)) {
      const p = part.trim();
      if (p.length >= 3 && !IGNORED_NEEDLES.has(p.toLowerCase())) {
        out.add(p);
      }
    }
  }
}

function collectAttributeNeedles(obj: unknown, out: Set<string>, keyHint = ''): void {
  if (typeof obj === 'string') {
    addNeedle(out, obj, SPLIT_TOKEN_KEY_RE.test(keyHint));
    return;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectAttributeNeedles(item, out, keyHint);
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      collectAttributeNeedles(v, out, k);
    }
  }
}

function buildScrubber(needles: Iterable<string>, national10Phones: Iterable<string>): (text: string) => string {
  const sorted = [...new Set([...needles].map((s) => s.trim()).filter((s) => s.length >= 3 && !IGNORED_NEEDLES.has(s.toLowerCase())))]
    .sort((a, b) => b.length - a.length);

  const patterns: RegExp[] = [];
  for (const nat of new Set([...national10Phones].filter((d) => /^\d{10}$/.test(d)))) {
    patterns.push(new RegExp(`(?:\\+?91[\\s-]*)?0?${nat.split('').join('[\\s-]*')}`, 'g'));
  }
  for (const s of sorted) {
    const esc = escapeRegExp(s);
    const bounded = s.length < 5 || !/\s/.test(s) ? `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])` : esc;
    patterns.push(new RegExp(bounded, 'giu'));
  }
  if (patterns.length === 0) return (s) => s;

  return (input: string) => {
    let out = input;
    for (const re of patterns) out = out.replace(re, '[erased]');
    return out;
  };
}

function scrubJsonValue(val: unknown, scrub: (s: string) => string): unknown {
  if (typeof val === 'string') return scrub(val);
  if (Array.isArray(val)) return val.map((v) => scrubJsonValue(v, scrub));
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = scrubJsonValue(v, scrub);
    }
    return out;
  }
  return val;
}

type LeadRow = {
  id: string;
  phone_e164: string;
  name: string;
  attributes: Record<string, unknown> | null;
  batch_id: string | null;
};

type CallRow = {
  id: string;
  fields: Record<string, unknown> | null;
  recording_path: string | null;
};

type OcrRow = {
  id: string;
  batch_id: string;
  image_path: string;
  name: string;
  phone_candidate: string | null;
  phone_e164: string | null;
  attributes: Record<string, unknown> | null;
};

/**
 * Job `lead.erase`: removes all PII, recordings, chats, follow-up texts, OCR rows, and source uploads
 * for one lead while keeping the phone in `dnc_registry` and preserving anonymous ledger rows.
 */
export async function eraseLead(deps: Deps, tenantId: string, leadId: string): Promise<void> {
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(leadId)) return;

  const [lead] = await deps.db.query<LeadRow>(
    `select id, phone_e164, name, attributes, batch_id
       from public.leads
      where tenant_id = $1 and id = $2`,
    [tenantId, leadId],
  );
  if (!lead) return;

  const anonPhone = anonPhoneFor(leadId);
  const realPhone = lead.phone_e164 === anonPhone ? null : lead.phone_e164;
  const realDigits = realPhone ? realPhone.replace(/\D/g, '') : null;
  const national10 = realDigits && realDigits.length >= 10 ? realDigits.slice(-10) : null;

  const calls = await deps.db.query<CallRow>(
    `select id, fields, recording_path
       from public.calls
      where tenant_id = $1
        and (lead_id = $2 or ($3::text is not null and customer_phone = $3))`,
    [tenantId, leadId, realPhone],
  );
  const callIds = calls.map((c) => c.id);

  const ocrRows = await deps.db.query<OcrRow>(
    `select id, batch_id, image_path, name, phone_candidate, phone_e164, attributes
       from public.ocr_extractions
      where tenant_id = $1
        and (
          lead_id = $2
          or duplicate_of = $2
          or ($3::text is not null and phone_e164 = $3)
          or ($4::text is not null and (
            audit_digits = $4
            or right(regexp_replace(coalesce(phone_candidate, ''), '\\D', '', 'g'), 10) = $4
          ))
          or ($5::text is not null and $5 <> '' and regexp_replace(coalesce(phone_candidate, ''), '\\D', '', 'g') = $5)
        )`,
    [tenantId, leadId, realPhone, national10, realDigits],
  );

  const batchIdSet = new Set<string>();
  if (lead.batch_id) batchIdSet.add(lead.batch_id);
  for (const r of ocrRows) batchIdSet.add(r.batch_id);
  const batchIds = [...batchIdSet];

  const batchRows = batchIds.length
    ? await deps.db.query<{ id: string; storage_paths: string[] }>(
        `select id, storage_paths
           from public.lead_batches
          where tenant_id = $1 and id = any($2::uuid[])`,
        [tenantId, batchIds],
      )
    : [];

  const recordingPaths = [...new Set(calls.map((c) => c.recording_path).filter((p): p is string => Boolean(p)))];
  const uploadPathSet = new Set<string>();
  for (const b of batchRows) {
    for (const p of b.storage_paths ?? []) uploadPathSet.add(p);
    uploadPathSet.add(`${tenantId}/rejected-${b.id}.csv`);
  }
  for (const r of ocrRows) {
    if (r.image_path && !r.image_path.startsWith('erased:')) uploadPathSet.add(r.image_path);
  }
  const uploadPaths = [...uploadPathSet];

  const needles = new Set<string>();
  const nationalPhones = new Set<string>();
  if (national10) nationalPhones.add(national10);
  if (lead.name.trim()) addNeedle(needles, lead.name, true);
  if (realPhone) {
    needles.add(realPhone);
    if (realDigits && realDigits.length >= 10 && national10) {
      needles.add(national10);
      needles.add(`0${national10}`);
      needles.add(`91${national10}`);
    }
  }
  collectAttributeNeedles(lead.attributes, needles);
  for (const c of calls) collectAttributeNeedles(c.fields, needles);
  for (const r of ocrRows) {
    if (r.name.trim()) addNeedle(needles, r.name, true);
    if (r.phone_candidate) needles.add(r.phone_candidate);
    if (r.phone_e164) needles.add(r.phone_e164);
    collectAttributeNeedles(r.attributes, needles);
  }
  const scrub = buildScrubber(needles, nationalPhones);

  // Remove storage objects before clearing DB paths so a transient storage failure triggers job retry.
  if (recordingPaths.length > 0) {
    await deps.storage.remove('recordings', recordingPaths);
  }
  if (uploadPaths.length > 0) {
    await deps.storage.remove('lead-uploads', uploadPaths);
  }

  const nowIso = deps.now().toISOString();
  const extraRecordings: string[] = [];

  await deps.db.tx(async (tx) => {
    const [locked] = await tx.query<{ id: string }>(
      `select id from public.leads where tenant_id = $1 and id = $2 for update`,
      [tenantId, leadId],
    );
    if (!locked) return;

    if (realPhone) {
      await tx.query(
        `insert into public.dnc_registry (tenant_id, phone_e164, reason)
         values ($1, $2, 'caller_request')
         on conflict (tenant_id, phone_e164) do nothing`,
        [tenantId, realPhone],
      );
    }

    await tx.query(
      `update public.leads
          set deleted_at = coalesce(deleted_at, $3::timestamptz),
              phone_e164 = $4,
              name = '',
              attributes = '{}'::jsonb,
              language = null,
              consent_basis = 'none',
              consent_at = null,
              consent_proof = '',
              dnd_status = 'unknown',
              dnd_checked_at = null,
              assigned_to = null,
              batch_id = null
        where tenant_id = $1 and id = $2`,
      [tenantId, leadId, nowIso, anonPhone],
    );

    await tx.query(
      `update public.campaign_leads
          set state = case
                when state in ('pending', 'dialing', 'in_call', 'retry_wait', 'callback_wait') then 'canceled'
                else state
              end,
              block_reason = 'erased',
              context = '{}'::jsonb,
              outcome = null
        where tenant_id = $1 and lead_id = $2`,
      [tenantId, leadId],
    );

    const updatedCalls = await tx.query<{ id: string; recording_path: string | null }>(
      `update public.calls
          set customer_phone = 'anonymous',
              status = case
                when status in ('dialing', 'ringing', 'in_progress', 'transferring') then 'canceled'
                else status
              end,
              ended_by = case
                when status in ('dialing', 'ringing', 'in_progress', 'transferring') then coalesce(ended_by, 'system')
                else ended_by
              end,
              ended_at = case
                when status in ('dialing', 'ringing', 'in_progress', 'transferring') then coalesce(ended_at, $4::timestamptz)
                else ended_at
              end,
              fields = '{}'::jsonb,
              unsure_fields = '{}'::text[],
              intent = null,
              summary = null,
              next_action = null,
              transfer_reason = null,
              recording_path = null,
              error = null,
              metrics = coalesce(metrics, '{}'::jsonb) - 'transfer_summary'
        where tenant_id = $1
          and (lead_id = $2 or ($3::text is not null and customer_phone = $3))
        returning id, recording_path`,
      [tenantId, leadId, realPhone, nowIso],
    );
    for (const uc of updatedCalls) {
      if (uc.recording_path && !recordingPaths.includes(uc.recording_path)) {
        extraRecordings.push(uc.recording_path);
      }
    }

    const allCallIds = [...new Set([...callIds, ...updatedCalls.map((c) => c.id)])];
    const allCallIdTexts = allCallIds.map(String);

    if (allCallIds.length > 0) {
      await tx.query(
        `update public.call_turns
            set text = '[erased]',
                parts = null,
                stt_confidence = null
          where tenant_id = $1
            and call_id = any($2::uuid[])
            and role = 'customer'`,
        [tenantId, allCallIds],
      );

      const otherTurns = await tx.query<{ id: number; text: string; parts: unknown }>(
        `select id, text, parts
           from public.call_turns
          where tenant_id = $1
            and call_id = any($2::uuid[])
            and role <> 'customer'`,
        [tenantId, allCallIds],
      );
      for (const turn of otherTurns) {
        const nextText = scrub(turn.text);
        const nextParts = turn.parts === null ? null : scrubJsonValue(turn.parts, scrub);
        const partsChanged = JSON.stringify(nextParts) !== JSON.stringify(turn.parts);
        if (nextText !== turn.text || partsChanged) {
          await tx.query(
            `update public.call_turns
                set text = $2,
                    parts = $3::jsonb
              where id = $1`,
            [turn.id, nextText, nextParts === null ? null : JSON.stringify(nextParts)],
          );
        }
      }

      const cmds = await tx.query<{ id: number; command: string; args: Record<string, unknown> }>(
        `select id, command, args
           from public.call_commands
          where tenant_id = $1 and call_id = any($2::uuid[]) and args <> '{}'::jsonb`,
        [tenantId, allCallIds],
      );
      for (const cmd of cmds) {
        let nextArgs: Record<string, unknown> = cmd.args;
        if (cmd.command === 'whisper' && 'text' in cmd.args) {
          nextArgs = { ...cmd.args, text: '[erased]' };
        }
        nextArgs = scrubJsonValue(nextArgs, scrub) as Record<string, unknown>;
        if (JSON.stringify(nextArgs) !== JSON.stringify(cmd.args)) {
          await tx.query(
            `update public.call_commands set args = $2::jsonb where id = $1`,
            [cmd.id, JSON.stringify(nextArgs)],
          );
        }
      }

      const evals = await tx.query<{ id: string; failures: unknown; policy_violations: unknown; human_note: string | null }>(
        `select id, failures, policy_violations, human_note
           from public.call_evaluations
          where tenant_id = $1 and call_id = any($2::uuid[])`,
        [tenantId, allCallIds],
      );
      for (const ev of evals) {
        const cleanFailures = scrubJsonValue(
          Array.isArray(ev.failures)
            ? ev.failures.map((f) =>
                f && typeof f === 'object' ? { ...(f as Record<string, unknown>), evidence: '[erased]' } : f,
              )
            : ev.failures,
          scrub,
        );
        const cleanViolations = scrubJsonValue(
          Array.isArray(ev.policy_violations)
            ? ev.policy_violations.map((v) => {
                if (!v || typeof v !== 'object') return v;
                const rec = { ...(v as Record<string, unknown>) };
                if ('evidence' in rec) rec.evidence = '[erased]';
                if ('detail' in rec) rec.detail = '[erased]';
                return rec;
              })
            : ev.policy_violations,
          scrub,
        );
        await tx.query(
          `update public.call_evaluations
              set failures = $2::jsonb,
                  policy_violations = $3::jsonb,
                  human_note = null
            where id = $1`,
          [ev.id, JSON.stringify(cleanFailures), JSON.stringify(cleanViolations)],
        );
      }
    }

    if (allCallIds.length > 0) {
      // A test call made from a real call is the person's own words, and so is every replay of it.
      const goldens = await tx.query<{ id: string }>(
        `delete from public.golden_calls where tenant_id = $1 and source_call_id = any($2::uuid[]) returning id`,
        [tenantId, allCallIds],
      );
      if (goldens.length > 0) {
        await tx.query(
          `update public.regression_runs r
              set results = (
                select coalesce(jsonb_agg(case when x->>'golden_id' = any($2::text[]) then x || '{"transcript":[],"violations":[]}'::jsonb else x end order by n), '[]'::jsonb)
                  from jsonb_array_elements(r.results) with ordinality as t(x, n)
              )
            where r.tenant_id = $1
              and jsonb_typeof(r.results) = 'array'
              and exists (select 1 from jsonb_array_elements(r.results) x where x->>'golden_id' = any($2::text[]))`,
          [tenantId, goldens.map((g) => g.id)],
        );
      }
      // Suggestions and groups made from these calls may quote them.
      const proposals = await tx.query<{ id: string; title: string; rationale: string; patch: unknown }>(
        `select p.id, p.title, p.rationale, p.patch
           from public.improvement_proposals p
          where p.tenant_id = $1
            and p.cluster_id in (select cluster_id from public.failure_cluster_items where tenant_id = $1 and call_id = any($2::uuid[]))`,
        [tenantId, allCallIds],
      );
      for (const p of proposals) {
        const next = [scrub(p.title), scrub(p.rationale), JSON.stringify(scrubJsonValue(p.patch, scrub))];
        if (next[0] !== p.title || next[1] !== p.rationale || next[2] !== JSON.stringify(p.patch)) {
          await tx.query(`update public.improvement_proposals set title = $2, rationale = $3, patch = $4::jsonb where id = $1`, [p.id, ...next]);
        }
      }
      const clusters = await tx.query<{ id: string; topic: string }>(
        `select id, topic from public.failure_clusters
          where tenant_id = $1 and id in (select cluster_id from public.failure_cluster_items where tenant_id = $1 and call_id = any($2::uuid[]))`,
        [tenantId, allCallIds],
      );
      for (const k of clusters) {
        if (scrub(k.topic) !== k.topic) await tx.query(`update public.failure_clusters set topic = $2 where id = $1`, [k.id, scrub(k.topic)]);
      }
    }

    if (allCallIds.length > 0 || realPhone) {
      await tx.query(
        `update public.failure_cluster_items
            set person_key = 'lead:' || $2
          where tenant_id = $1
            and (call_id = any($3::uuid[]) or ($4::text is not null and person_key = 'phone:' || $4))`,
        [tenantId, leadId, allCallIds, realPhone],
      );
    }

    await tx.query(`delete from public.chats where tenant_id = $1 and lead_id = $2`, [tenantId, leadId]);

    await tx.query(
      `update public.tasks
          set title = '[erased]',
              detail = '',
              status = case when status = 'open' then 'dismissed' else status end,
              closed_at = case when status = 'open' then coalesce(closed_at, $4::timestamptz) else closed_at end
        where tenant_id = $1
          and (lead_id = $2 or call_id = any($3::uuid[]))`,
      [tenantId, leadId, allCallIds, nowIso],
    );

    await tx.query(
      `update public.appointments
          set details = '{}'::jsonb,
              status = case when status = 'held' then 'canceled' else status end,
              hold_expires_at = case when status = 'held' then null else hold_expires_at end
        where tenant_id = $1
          and (lead_id = $2 or call_id = any($3::uuid[]))`,
      [tenantId, leadId, allCallIds],
    );

    await tx.query(
      `update public.messages
          set to_e164 = '[erased]',
              variables = '[]'::jsonb,
              error = null,
              status = case when status = 'queued' then 'failed' else status end
        where tenant_id = $1
          and (lead_id = $2 or call_id = any($3::uuid[]) or ($4::text is not null and to_e164 = $4))`,
      [tenantId, leadId, allCallIds, realPhone],
    );

    await tx.query(
      `update public.ocr_extractions
          set raw_text = '',
              phone_candidate = null,
              phone_e164 = null,
              name = '',
              attributes = '{}'::jsonb,
              audit_digits = null,
              image_path = 'erased:' || id::text
        where tenant_id = $1
          and (
            lead_id = $2
            or duplicate_of = $2
            or ($3::text is not null and phone_e164 = $3)
            or ($4::text is not null and (
              audit_digits = $4
              or right(regexp_replace(coalesce(phone_candidate, ''), '\\D', '', 'g'), 10) = $4
            ))
            or ($5::text is not null and $5 <> '' and regexp_replace(coalesce(phone_candidate, ''), '\\D', '', 'g') = $5)
          )`,
      [tenantId, leadId, realPhone, national10, realDigits],
    );

    if (uploadPaths.length > 0) {
      await tx.query(
        `update public.ocr_extractions
            set image_path = 'erased:' || id::text
          where tenant_id = $1
            and image_path = any($2::text[])`,
        [tenantId, uploadPaths],
      );
    }

    if (batchIds.length > 0) {
      await tx.query(
        `update public.lead_batches
            set storage_paths = '{}'::text[],
                error = null
          where tenant_id = $1 and id = any($2::uuid[])`,
        [tenantId, batchIds],
      );
    }

    await tx.query(
      `update public.webhook_deliveries
          set payload = jsonb_set(payload, '{data}', '{"erased":true}'::jsonb),
              response_body = null,
              status = case when status = 'pending' then 'failed' else status end
        where tenant_id = $1
          and (
            (payload->'data'->>'lead_id') = $2
            or (payload->'data'->'lead'->>'id') = $2
            or (payload->'data'->>'call_id') = any($3::text[])
            or ($4::text is not null and (payload->'data'->>'phone') = $4)
            or ($4::text is not null and (payload->'data'->>'customer_phone') = $4)
          )`,
      [tenantId, leadId, allCallIdTexts, realPhone],
    );

    const callTargets = allCallIdTexts.map((id) => `calls:${id}`);
    const auditRows = await tx.query<{ id: number; action: string; detail: Record<string, unknown> | null }>(
      `select id, action, detail
         from public.audit_log
        where tenant_id = $1
          and (
            target = $2
            or target = $3
            or target = any($4::text[])
            or (detail->>'lead_id') = $3
            or (detail->>'call_id') = any($5::text[])
          )`,
      [tenantId, `leads:${leadId}`, leadId, callTargets, allCallIdTexts],
    );
    for (const ar of auditRows) {
      let nextDetail: unknown = ar.detail ?? {};
      if (ar.action === 'call.fields.fix') {
        nextDetail = { erased: true };
      } else if (ar.action === 'call.command.whisper' && nextDetail && typeof nextDetail === 'object' && 'text' in nextDetail) {
        nextDetail = { ...(nextDetail as Record<string, unknown>), text: '[erased]' };
      } else if (ar.action === 'call.allowed' && nextDetail && typeof nextDetail === 'object' && 'consent_note' in nextDetail) {
        const rest = { ...(nextDetail as Record<string, unknown>) };
        delete rest.consent_note;
        nextDetail = rest;
      }
      nextDetail = scrubJsonValue(nextDetail, scrub);
      if (JSON.stringify(nextDetail) !== JSON.stringify(ar.detail)) {
        await tx.query(
          `update public.audit_log set detail = $2::jsonb where id = $1`,
          [ar.id, JSON.stringify(nextDetail)],
        );
      }
    }

    await tx.query(
      `insert into public.audit_log (tenant_id, actor_kind, action, target, detail)
       values ($1, 'system', 'lead.erased', $2, '{}'::jsonb)`,
      [tenantId, `leads:${leadId}`],
    );
  });

  if (extraRecordings.length > 0) {
    await deps.storage.remove('recordings', [...new Set(extraRecordings)]);
  }
}
