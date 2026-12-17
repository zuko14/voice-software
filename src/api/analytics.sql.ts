import type { z } from 'zod';
import { AgentSpec } from '../contracts/agent-spec.ts';
import type { Analytics, AnalyticsQuery } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';

type AnalyticsOut = z.infer<typeof Analytics>;
type QueryIn = z.infer<typeof AnalyticsQuery>;

type VersionRow = {
  id: string;
  agent_id: string;
  spec: unknown;
  is_live: boolean;
};

type GroupingRow = {
  grp: number;
  day: string | null;
  hour: number | null;
  agent_id: string | null;
  mission: string | null;
  outcome: string | null;
  intent: string | null;
  dials: number;
  connected: number;
  conversations: number;
  wins: number;
  interested: number;
  total_sec: number;
  total_credits: number;
};

type LatencyQualityRow = {
  first_audio_p50: number | null;
  first_audio_p95: number | null;
  content_p50: number | null;
  content_p95: number | null;
  quality_avg: number | null;
};

type ObjectionDef = {
  id: string;
  triggers: string[];
  line?: string;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const roundIntOrNull = (n: number | null | undefined): number | null =>
  n === null || n === undefined || Number.isNaN(Number(n)) ? null : Math.round(Number(n));

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileTriggerRegex(triggers: string[]): RegExp | null {
  const parts = triggers
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => {
      const esc = escapeRegex(t);
      return /^[\x00-\x7f]+$/.test(t) ? `\\b${esc}\\b` : esc;
    });
  if (parts.length === 0) return null;
  return new RegExp(parts.join('|'), 'i');
}

function buildPgTriggerPattern(triggers: string[]): string | null {
  const clean = [...new Set(triggers.map((t) => t.trim()).filter((t) => t.length > 0))];
  if (clean.length === 0) return null;
  return clean
    .map((t) => {
      const esc = escapeRegex(t);
      return /^[\x00-\x7f]+$/.test(t) ? `\\m${esc}\\M` : esc;
    })
    .join('|');
}

function buildCallFilters(
  tenantId: string,
  q: QueryIn,
  tz: string,
): { whereSql: string; args: unknown[]; boundsCte: string } {
  const args: unknown[] = [tenantId, q.from, tz, q.to];
  const clauses = [
    'c.tenant_id = $1',
    'c.created_at >= b.start_utc',
    'c.created_at < b.end_utc',
  ];
  if (q.agent_id) {
    clauses.push(`c.agent_id = $${args.push(q.agent_id)}`);
  }
  if (q.campaign_id) {
    clauses.push(`c.campaign_id = $${args.push(q.campaign_id)}`);
  }
  return {
    whereSql: clauses.join(' and '),
    args,
    boundsCte: `bounds as (
      select (($2::date)::timestamp at time zone $3) as start_utc,
             ((($4::date + 1)::timestamp) at time zone $3) as end_utc
    )`,
  };
}

/**
 * Computes client analytics for `GET /api/v1/analytics` in the client's local timezone.
 * Definitions: reached = answered_by 'human'; talked = >=1 customer turn; win = spec outcome with win=true.
 */
export async function getAnalytics(db: Db, tenantId: string, q: QueryIn): Promise<AnalyticsOut> {
  if (q.from > q.to) {
    throw new AppError('validation_failed', 'Start date must be on or before end date');
  }

  const [tenant] = await db.query<{ timezone: string }>(
    `select timezone from public.tenants where id = $1`,
    [tenantId],
  );
  if (!tenant) throw new AppError('not_found', 'Not found');
  const tz = tenant.timezone || 'Asia/Kolkata';

  const versionQuery = q.agent_id
    ? db.query<VersionRow>(
        `select v.id, v.agent_id, v.spec, (a.live_version_id = v.id) as is_live
         from public.agent_versions v
         join public.agents a on a.id = v.agent_id and a.tenant_id = v.tenant_id
         where v.tenant_id = $1 and v.agent_id = $2
         order by is_live asc, v.version asc`,
        [tenantId, q.agent_id],
      )
    : db.query<VersionRow>(
        `select v.id, v.agent_id, v.spec, (a.live_version_id = v.id) as is_live
         from public.agent_versions v
         join public.agents a on a.id = v.agent_id and a.tenant_id = v.tenant_id
         where v.tenant_id = $1
         order by is_live asc, v.version asc`,
        [tenantId],
      );

  const versions = await versionQuery;
  const winKeys: string[] = [];
  const winKeySet = new Set<string>();
  const missionLabels = new Map<string, string>();
  const specObjByVersion = new Map<string, Array<{ id: string; re: RegExp | null; triggers: string[] }>>();
  const allSpecObjIds = new Set<string>();
  const allTriggers: string[] = [];

  for (const v of versions) {
    const parsed = AgentSpec.safeParse(v.spec);
    if (!parsed.success) continue;
    const spec = parsed.data;
    for (const o of spec.outcomes) {
      if (o.win) {
        const k = `${v.id}:${o.key}`;
        winKeys.push(k);
        winKeySet.add(k);
      }
    }
    for (const m of spec.missions) {
      missionLabels.set(`${v.agent_id}:${m.id}`, m.label);
    }
    const defs: Array<{ id: string; re: RegExp | null; triggers: string[] }> = [];
    for (const obj of spec.objections as ObjectionDef[]) {
      allSpecObjIds.add(obj.id);
      allTriggers.push(...obj.triggers);
      defs.push({ id: obj.id, re: compileTriggerRegex(obj.triggers), triggers: obj.triggers });
    }
    specObjByVersion.set(v.id, defs);
  }

  const { whereSql, args: baseArgs, boundsCte } = buildCallFilters(tenantId, q, tz);
  const winArgs = [...baseArgs, winKeys];
  const winParam = `$${winArgs.length}`;

  // Single-pass GROUPING SETS over filtered calls for day, hour, outcome, mission, intent.
  // grouping(day, hour, agent_id, mission, outcome, intent) bitmask:
  // day=31 (011111), hour=47 (101111), outcome=61 (111101), (agent_id,mission)=51 (110011), intent=62 (111110)
  const mainSql = `
    with ${boundsCte},
    customer_calls as (
      select distinct ct.call_id
      from public.call_turns ct
      cross join bounds b
      where ct.tenant_id = $1 and ct.role = 'customer' and ct.created_at >= b.start_utc
    ),
    base as (
      select
        to_char((c.created_at at time zone $3)::date, 'YYYY-MM-DD') as day,
        extract(hour from (c.created_at at time zone $3))::int as hour,
        c.agent_id,
        c.mission,
        c.outcome,
        nullif(btrim(c.intent), '') as intent,
        (c.answered_by = 'human') as is_connected,
        (cc.call_id is not null) as is_talked,
        (c.outcome is not null and (c.agent_version_id::text || ':' || c.outcome) = any(${winParam}::text[])) as is_win,
        coalesce(c.duration_sec, 0) as duration_sec,
        coalesce(c.credits_used, 0) as credits_used,
        coalesce(c.interest_score, 0) as interest_score
      from public.calls c
      cross join bounds b
      left join customer_calls cc on cc.call_id = c.id
      where ${whereSql}
    )
    select
      grouping(day, hour, agent_id, mission, outcome, intent) as grp,
      day,
      hour,
      agent_id,
      mission,
      outcome,
      intent,
      count(*)::int as dials,
      count(*) filter (where is_connected)::int as connected,
      count(*) filter (where is_talked)::int as conversations,
      count(*) filter (where is_win)::int as wins,
      count(*) filter (where is_talked and (is_win or interest_score >= 60))::int as interested,
      coalesce(sum(duration_sec), 0)::bigint as total_sec,
      coalesce(sum(credits_used), 0)::bigint as total_credits
    from base
    group by grouping sets (
      (day),
      (hour),
      (outcome),
      (agent_id, mission),
      (intent)
    )
  `;

  const latencySql = `
    with ${boundsCte}
    select
      percentile_cont(0.5) within group (order by (c.metrics->>'first_audio_p50')::float8)
        filter (where jsonb_typeof(c.metrics->'first_audio_p50') = 'number') as first_audio_p50,
      percentile_cont(0.95) within group (order by coalesce((c.metrics->>'first_audio_p95')::float8, (c.metrics->>'first_audio_p50')::float8))
        filter (where jsonb_typeof(c.metrics->'first_audio_p50') = 'number') as first_audio_p95,
      percentile_cont(0.5) within group (order by (c.metrics->>'content_p50')::float8)
        filter (where jsonb_typeof(c.metrics->'content_p50') = 'number') as content_p50,
      percentile_cont(0.95) within group (order by coalesce((c.metrics->>'content_p95')::float8, (c.metrics->>'content_p50')::float8))
        filter (where jsonb_typeof(c.metrics->'content_p50') = 'number') as content_p95
    from public.calls c
    cross join bounds b
    where ${whereSql} and c.metrics <> '{}'::jsonb
  `;

  const qualitySql = `
    with ${boundsCte}
    select round(avg(ev.overall)::numeric, 1)::float8 as quality_avg
    from public.call_evaluations ev
    join public.calls c on c.tenant_id = ev.tenant_id and c.id = ev.call_id
    cross join bounds b
    where ev.tenant_id = $1 and ${whereSql}
  `;

  const questionsSql = `
    with ${boundsCte},
    answered_topics as (
      select distinct c.id as call_id, kc.topic, true as answered
      from public.call_turns ct
      join public.calls c on c.tenant_id = ct.tenant_id and c.id = ct.call_id
      cross join bounds b
      cross join lateral unnest(ct.chunk_ids) as cid
      join public.knowledge_chunks kc on kc.tenant_id = $1 and kc.id = cid
      where ct.tenant_id = $1
        and array_length(ct.chunk_ids, 1) > 0
        and ${whereSql}
        and nullif(btrim(kc.topic), '') is not null
    ),
    eval_gaps as (
      select distinct c.id as call_id, nullif(btrim(fl->>'topic'), '') as topic, false as answered
      from public.call_evaluations ev
      join public.calls c on c.tenant_id = ev.tenant_id and c.id = ev.call_id
      cross join bounds b
      cross join lateral jsonb_array_elements(ev.failures) as fl
      where ev.tenant_id = $1
        and ${whereSql}
        and fl->>'type' = 'rag_gap'
        and nullif(btrim(fl->>'topic'), '') is not null
    ),
    field_gaps as (
      select c.id as call_id, nullif(btrim(c.fields->>'team_question'), '') as topic, false as answered
      from public.calls c
      cross join bounds b
      where ${whereSql}
        and c.fields ? 'team_question'
        and nullif(btrim(c.fields->>'team_question'), '') is not null
        and not exists (select 1 from eval_gaps eg where eg.call_id = c.id)
    ),
    all_q as (
      select call_id, topic, answered from answered_topics
      union
      select call_id, topic, answered from eval_gaps
      union
      select call_id, topic, answered from field_gaps
    )
    select topic, answered, count(*)::int as count
    from all_q
    where topic is not null
    group by topic, answered
    order by count desc, answered asc, topic asc
    limit 20
  `;

  const pgPattern = buildPgTriggerPattern(allTriggers);
  const objArgs = pgPattern ? [...winArgs, pgPattern] : [...winArgs];
  const patParam = pgPattern ? `$${objArgs.length}` : null;

  const objectionsSql = `
    with ${boundsCte}
    select c.id as call_id, c.agent_version_id,
           (c.outcome is not null and (c.agent_version_id::text || ':' || c.outcome) = any(${winParam}::text[])) as is_win,
           'turn'::text as src, ct.text as val
    from public.call_turns ct
    join public.calls c on c.tenant_id = ct.tenant_id and c.id = ct.call_id
    cross join bounds b
    where ct.tenant_id = $1 and ct.role = 'customer'
      and ${whereSql}
      and ${patParam ? `ct.text ~* ${patParam}` : 'false'}
    union all
    select c.id as call_id, c.agent_version_id,
           (c.outcome is not null and (c.agent_version_id::text || ':' || c.outcome) = any(${winParam}::text[])) as is_win,
           case when c.metrics ? 'objections' and jsonb_typeof(c.metrics->'objections') = 'array' and jsonb_array_length(c.metrics->'objections') > 0
                then 'metric_and_intent' else 'intent' end as src,
           case when c.metrics ? 'objections' and jsonb_typeof(c.metrics->'objections') = 'array' and jsonb_array_length(c.metrics->'objections') > 0
                then c.metrics->>'objections' else c.intent end as val
    from public.calls c
    cross join bounds b
    where ${whereSql}
      and (
        c.intent = 'objection'
        or c.intent like 'objection:%'
        or (c.metrics ? 'objections' and jsonb_typeof(c.metrics->'objections') = 'array' and jsonb_array_length(c.metrics->'objections') > 0)
      )
    union all
    select c.id as call_id, c.agent_version_id,
           (c.outcome is not null and (c.agent_version_id::text || ':' || c.outcome) = any(${winParam}::text[])) as is_win,
           'eval'::text as src, coalesce(fl->>'topic', '') as val
    from public.call_evaluations ev
    join public.calls c on c.tenant_id = ev.tenant_id and c.id = ev.call_id
    cross join bounds b
    cross join lateral jsonb_array_elements(ev.failures) as fl
    where ev.tenant_id = $1 and ${whereSql} and fl->>'type' = 'missed_objection'
  `;

  const [mainRows, [lqRow], [qualRow], questionRows, objSignalRows] = await Promise.all([
    db.query<GroupingRow>(mainSql, winArgs),
    db.query<Omit<LatencyQualityRow, 'quality_avg'>>(latencySql, baseArgs),
    db.query<{ quality_avg: number | null }>(qualitySql, baseArgs),
    db.query<{ topic: string; answered: boolean; count: number }>(questionsSql, baseArgs),
    db.query<{ call_id: string; agent_version_id: string; is_win: boolean; src: string; val: string }>(objectionsSql, objArgs),
  ]);

  const byDay: AnalyticsOut['by_day'] = [];
  const byHour: AnalyticsOut['by_hour'] = [];
  const outcomes: AnalyticsOut['outcomes'] = [];
  const byMission: AnalyticsOut['by_mission'] = [];
  const intents: AnalyticsOut['intents'] = [];

  let dials = 0;
  let connected = 0;
  let conversations = 0;
  let wins = 0;
  let interested = 0;
  let totalSec = 0;
  let totalCredits = 0;

  for (const r of mainRows) {
    if (r.grp === 31 && r.day !== null) {
      byDay.push({ day: r.day, dials: r.dials, connected: r.connected, wins: r.wins });
      dials += r.dials;
      connected += r.connected;
      conversations += r.conversations;
      wins += r.wins;
      interested += r.interested;
      totalSec += Number(r.total_sec);
      totalCredits += Number(r.total_credits);
    } else if (r.grp === 47 && r.hour !== null) {
      byHour.push({
        hour: r.hour,
        dials: r.dials,
        connect_rate: r.dials > 0 ? round4(r.connected / r.dials) : 0,
      });
    } else if (r.grp === 61 && r.outcome !== null) {
      outcomes.push({ key: r.outcome, count: r.dials });
    } else if (r.grp === 51 && r.agent_id !== null && r.mission !== null) {
      const mWins = r.wins;
      const mCredits = Number(r.total_credits);
      byMission.push({
        agent_id: r.agent_id,
        mission: r.mission,
        label: missionLabels.get(`${r.agent_id}:${r.mission}`) ?? r.mission,
        conversations: r.conversations,
        wins: mWins,
        credits_per_win: mWins > 0 ? round2(mCredits / mWins) : null,
      });
    } else if (r.grp === 62 && r.intent !== null) {
      intents.push({ key: r.intent, count: r.dials });
    }
  }

  byDay.sort((a, b) => a.day.localeCompare(b.day));
  byHour.sort((a, b) => a.hour - b.hour);
  outcomes.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  byMission.sort((a, b) => b.conversations - a.conversations || b.wins - a.wins || a.mission.localeCompare(b.mission));
  intents.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  // Group objections by spec keys + 'other', deduped per call
  const callObjections = new Map<string, { isWin: boolean; ids: Set<string>; hasSpecific: boolean; hasGeneric: boolean }>();
  for (const sig of objSignalRows) {
    let entry = callObjections.get(sig.call_id);
    if (!entry) {
      entry = { isWin: sig.is_win, ids: new Set(), hasSpecific: false, hasGeneric: false };
      callObjections.set(sig.call_id, entry);
    }
    const defs = specObjByVersion.get(sig.agent_version_id) ?? [];
    if (sig.src === 'turn') {
      for (const d of defs) {
        if (d.re && d.re.test(sig.val)) {
          entry.ids.add(d.id);
          entry.hasSpecific = true;
        }
      }
    } else if (sig.src === 'intent') {
      const colon = sig.val.indexOf(':');
      if (colon > 0) {
        const key = sig.val.slice(colon + 1).trim();
        const id = defs.some((d) => d.id === key) || allSpecObjIds.has(key) ? key : 'other';
        entry.ids.add(id);
        entry.hasSpecific = true;
      } else {
        entry.hasGeneric = true;
      }
    } else if (sig.src === 'metric_and_intent') {
      try {
        const arr = JSON.parse(sig.val) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            const key = String(item).trim();
            const id = key && (defs.some((d) => d.id === key) || allSpecObjIds.has(key)) ? key : 'other';
            entry.ids.add(id);
            entry.hasSpecific = true;
          }
        }
      } catch {
        // ignore malformed json
      }
    } else if (sig.src === 'eval' || sig.src === 'metric') {
      const key = sig.val.trim();
      const id = key && (defs.some((d) => d.id === key) || allSpecObjIds.has(key)) ? key : 'other';
      entry.ids.add(id);
      entry.hasSpecific = true;
    }
  }
  for (const entry of callObjections.values()) {
    if (entry.hasGeneric && !entry.hasSpecific) {
      entry.ids.add('other');
    }
  }

  const objAgg = new Map<string, { count: number; won_after: number }>();
  for (const entry of callObjections.values()) {
    for (const id of entry.ids) {
      const cur = objAgg.get(id) ?? { count: 0, won_after: 0 };
      cur.count += 1;
      if (entry.isWin) cur.won_after += 1;
      objAgg.set(id, cur);
    }
  }
  const objections = [...objAgg.entries()]
    .map(([id, v]) => ({ id, count: v.count, won_after: v.won_after }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  return {
    totals: {
      dials,
      connected,
      conversations,
      wins,
      minutes: round2(totalSec / 60),
      credits: totalCredits,
      credits_per_win: wins > 0 ? round2(totalCredits / wins) : null,
    },
    funnel: [
      { step: 'dials', count: dials },
      { step: 'reached', count: connected },
      { step: 'talked', count: conversations },
      { step: 'interested', count: interested },
      { step: 'won', count: wins },
    ],
    by_day: byDay,
    by_hour: byHour,
    outcomes,
    by_mission: byMission,
    intents,
    objections,
    top_questions: questionRows.map((r) => ({ topic: r.topic, count: r.count, answered: r.answered })),
    latency: {
      first_audio_p50: roundIntOrNull(lqRow?.first_audio_p50),
      first_audio_p95: roundIntOrNull(lqRow?.first_audio_p95),
      content_p50: roundIntOrNull(lqRow?.content_p50),
      content_p95: roundIntOrNull(lqRow?.content_p95),
    },
    quality_avg: qualRow?.quality_avg !== null && qualRow?.quality_avg !== undefined ? Number(qualRow.quality_avg) : null,
  };
}
