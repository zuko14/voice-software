import type { z } from 'zod';
import type { CreditAsk, CreditGrant, CreditHistory, CreditHistoryQuery, CreditsSummary, CreditUsage, CreditUsageQuery, GrantResult, RequestDecision, RequestRow } from '../contracts/billing.ts';
import type { Db } from '../db/client.ts';
import { notifyOwner } from '../lib/alerts.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { ISO, audit } from '../api/routes/owner-tenants.ts';

// Reads here name `tenant_id` themselves and run on deps.db: the route has already checked who is asking (and plans, which clients cannot read, hold the next plan's name).

type Summary = z.infer<typeof CreditsSummary>;
type Request = z.infer<typeof RequestRow>;
type History = z.infer<typeof CreditHistory>;
type HistoryQuery = z.infer<typeof CreditHistoryQuery>;
type Result = z.infer<typeof GrantResult>;

const DAY_MS = 86_400_000;
// What a client spent: a use of credits, unless it was given back (giveBack writes `refund:<kind>:<ref>`). `l` is the ledger row.
const USED = `l.credits < 0 and l.kind in ('call','ocr','whatsapp','sms','chat')
  and not exists (select 1 from credit_ledger r where r.tenant_id = l.tenant_id and r.kind = 'refund' and r.ref = 'refund:' || l.kind || ':' || l.ref)`;
const REQUEST_COLS = `r.id, r.credits, r.note, r.resume_campaigns, r.status, r.granted_credits, r.reply, coalesce(p.full_name, '') as requested_by_name,
  ${ISO('r.created_at')} as created_at, ${ISO('r.decided_at')} as decided_at`;
const REQUEST_FROM = 'credit_requests r left join user_profiles p on p.user_id = r.requested_by';

// ---------- paging ----------
export const encodeCursor = (a: unknown[]) => Buffer.from(JSON.stringify(a)).toString('base64url');
/** The last number in a cursor: a ledger id, or the offset of an owner list. */
export function readCursor(cursor: string): number {
  try {
    const a: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const n = Array.isArray(a) ? a.at(-1) : undefined;
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) return n;
  } catch { /* said below */ }
  throw new AppError('validation_failed', 'That page cursor is not valid');
}

// ---------- the summary ----------
export async function creditsSummary(db: Db, tenantId: string, now: Date): Promise<Summary> {
  const [s] = await db.query<Record<string, any>>(
    `select s.plan_name, s.status, s.monthly_price_paise, s.monthly_credits, s.monthly_left, s.extra_left, s.reserved, s.credit_alert, s.cycle_end::text as renews_on,
            s.pulse_seconds, s.credits_per_pulse, s.rollover_credits_cap, s.credits_per_ocr_page, s.credits_per_whatsapp, s.credits_per_sms, s.credits_per_chat_reply,
            (select name from plans where id = s.next_plan_id) as next_plan_name, ((s.cycle_start::timestamp) at time zone t.timezone) as cycle_from
       from subscriptions s join tenants t on t.id = s.tenant_id where s.tenant_id = $1`, [tenantId]);
  const [limits] = await db.query<Summary['limits']>(
    `select max_concurrent_calls, inbound_reserved_lines, max_daily_calls, max_agents, max_users, max_leads, max_call_seconds, languages, features, recording_retention_days
       from tenant_limits where tenant_id = $1`, [tenantId]);
  const [pf] = await db.query<{ contact_whatsapp: string | null; contact_phone: string | null; contact_email: string | null; payment_note: string; credit_packs: Summary['packs'] }>(
    'select contact_whatsapp, contact_phone, contact_email, payment_note, credit_packs from platform_settings');
  const ACTIVE = `c.status in ('dialing','ringing','in_progress','transferring')`;
  const [calls] = await db.query<{ active: number; today: number }>(
    `select count(*) filter (where ${ACTIVE})::int as active,
            count(*) filter (where (c.created_at at time zone t.timezone)::date = ($2::timestamptz at time zone t.timezone)::date)::int as today
       from calls c join tenants t on t.id = c.tenant_id
      where c.tenant_id = $1 and (${ACTIVE} or c.created_at > $2::timestamptz - interval '2 days')`, [tenantId, now]);
  const [open] = await db.query<Request>(
    `select ${REQUEST_COLS} from ${REQUEST_FROM}
      where r.tenant_id = $1 and (r.status = 'open' or (r.status = 'declined' and r.decided_at > $2::timestamptz - interval '7 days'))
      order by (r.status = 'open') desc, r.created_at desc limit 1`, [tenantId, now]);

  const none = { used: 0, week: 0, settled: 0, average: 0 };
  const use = !s ? none : (await db.query<{ used: number; week: number }>(
    `select coalesce(-sum(l.credits) filter (where l.created_at >= $2::timestamptz), 0)::int as used,
            coalesce(-sum(l.credits) filter (where l.created_at > $3::timestamptz - interval '7 days'), 0)::int as week
       from credit_ledger l where l.tenant_id = $1 and ${USED}`, [tenantId, s.cycle_from, now]))[0]!;
  const pace = !s ? none : (await db.query<{ settled: number; average: number }>(
    `select count(*)::int as settled, coalesce(avg(credits_used), 0)::float8 as average
       from (select credits_used from calls where tenant_id = $1 and credits_settled_at is not null and credits_used > 0 order by credits_settled_at desc limit 200) x`, [tenantId]))[0]!;
  const available = s ? s.monthly_left + s.extra_left - s.reserved : 0;
  const usable = Math.max(available, 0);
  return {
    plan_name: s?.plan_name ?? null, status: s?.status ?? 'not_started', monthly_price_paise: s?.monthly_price_paise ?? null,
    monthly_credits: s?.monthly_credits ?? 0, monthly_left: s?.monthly_left ?? 0, extra_left: s?.extra_left ?? 0, in_use: s?.reserved ?? 0, available, used_this_month: use.used,
    renews_on: s?.renews_on ?? null, next_plan_name: s?.next_plan_name ?? null, alert: s?.credit_alert ?? 'none',
    est_calls_left: pace.settled >= 20 ? Math.floor(usable / pace.average) : null, // hidden until 20 connected calls are settled (05 §8.1)
    est_minutes_left: s ? Math.floor((usable / s.credits_per_pulse) * s.pulse_seconds / 60) : 0,
    days_left: use.week > 0 ? Math.floor(usable / (use.week / 7)) : null,
    terms: s ? { rollover_credits_cap: s.rollover_credits_cap, pulse_seconds: s.pulse_seconds, credits_per_pulse: s.credits_per_pulse, credits_per_ocr_page: s.credits_per_ocr_page,
      credits_per_whatsapp: s.credits_per_whatsapp, credits_per_sms: s.credits_per_sms, credits_per_chat_reply: s.credits_per_chat_reply } : null,
    limits: limits!, active_calls: calls?.active ?? 0, calls_today: calls?.today ?? 0,
    contact: { whatsapp: pf!.contact_whatsapp, phone: pf!.contact_phone, email: pf!.contact_email, payment_note: pf!.payment_note },
    packs: pf!.credit_packs, open_request: open ?? null,
  };
}

// ---------- spending and giving back ----------
const WEIGHT = { ocr: 'credits_per_ocr_page', whatsapp: 'credits_per_whatsapp', sms: 'credits_per_sms', chat: 'credits_per_chat_reply' } as const;

/** Charges one thing at the weight of the client's own terms, once per `ref`. Throws no_credits and writes nothing when what is free is not enough. */
export async function useCredits(db: Db, o: { tenantId: string; kind: keyof typeof WEIGHT; ref: string; agentId?: string; campaignId?: string; mission?: string }): Promise<void> {
  const [r] = await db.query<{ ok: boolean }>(
    `select app.consume_credits(s.tenant_id, $2, s.${WEIGHT[o.kind]}, $3, true, $4::uuid, $5::uuid, $6) as ok from subscriptions s where s.tenant_id = $1`,
    [o.tenantId, o.kind, o.ref, o.agentId ?? null, o.campaignId ?? null, o.mission ?? null]);
  if (!r?.ok) throw new AppError('no_credits', 'Your credits are used up');
}

/** Returns what a thing cost, once per `ref` (the ledger key makes a second call do nothing). Nothing charged, nothing given back. */
export async function giveBack(db: Db, o: { tenantId: string; kind: 'ocr' | 'whatsapp' | 'sms' | 'chat'; ref: string }): Promise<void> {
  // shortcut: goes to the extra bucket, which never expires, even when the charge came from monthly credits; upgrade if clients notice.
  await db.query(
    `select app.grant_credits($1::uuid, 'refund', n, 0, 'refund:' || $2 || ':' || $3, null, null, null, false, 'Given back')
       from (select -sum(credits)::int as n from credit_ledger where tenant_id = $1 and kind = $2 and ref = $3) c where n > 0`, [o.tenantId, o.kind, o.ref]);
}

// ---------- usage and history ----------
const CHANNEL = `case l.kind when 'call' then 'Calls' when 'ocr' then 'Photos' when 'whatsapp' then 'WhatsApp' when 'sms' then 'SMS' else 'Chat answers' end`;
const DAY = `(l.created_at at time zone t.timezone)::date::text`;
const GROUP = {
  agent: { key: `coalesce(l.agent_id::text, '-')`, label: `case when l.agent_id is null then 'No agent' else coalesce(a.name, 'Deleted agent') end` },
  campaign: { key: `coalesce(l.campaign_id::text, '-')`, label: `case when l.campaign_id is null then 'No campaign' else coalesce(k.name, 'Deleted campaign') end` },
  mission: { key: `coalesce(l.mission, '-')`, label: `coalesce(l.mission, 'Not set')` },
  channel: { key: 'l.kind', label: CHANNEL },
  day: { key: DAY, label: DAY },
} as const;

/** Credits used between two days (in the client's time zone), grouped. The items always add up to `total`. */
export async function creditUsage(db: Db, tenantId: string, q: z.infer<typeof CreditUsageQuery>): Promise<z.infer<typeof CreditUsage>> {
  const g = GROUP[q.by];
  const items = await db.query<z.infer<typeof CreditUsage>['items'][number]>(
    `with u as (
       select -l.credits as credits, l.call_id, c.duration_sec, ${g.key} as key, ${g.label} as label
         from credit_ledger l join tenants t on t.id = l.tenant_id
         left join calls c on c.id = l.call_id and c.tenant_id = l.tenant_id
         left join agents a on a.id = l.agent_id and a.tenant_id = l.tenant_id
         left join campaigns k on k.id = l.campaign_id and k.tenant_id = l.tenant_id
        where l.tenant_id = $1 and ${USED} and (l.created_at at time zone t.timezone)::date between $2::date and $3::date
     ), per_call as (select key, label, call_id, sum(credits) as credits, max(duration_sec) as seconds from u group by key, label, call_id)
     select key, label, sum(credits)::int as credits, count(call_id)::int as calls, round(coalesce(sum(seconds), 0) / 60.0, 1)::float8 as minutes
       from per_call group by key, label order by credits desc, key`, [tenantId, q.from, q.to]);
  return { total: items.reduce((n, i) => n + i.credits, 0), items };
}

const duration = (s: number) => (s < 60 ? `${s} s` : s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} s`);
const SAYS: Record<string, string> = { ocr: 'Photo page', whatsapp: 'WhatsApp message', sms: 'SMS message', chat: 'WhatsApp chat answer', monthly_grant: 'Monthly credits',
  monthly_expire: 'Monthly credits that ended', topup: 'Extra credits', refund: 'Given back', adjustment: 'Adjustment' };

async function historyRows(db: Db, tenantId: string, q: HistoryQuery, names: boolean, limit: number): Promise<{ rows: History['items']; more: boolean }> {
  const args: unknown[] = [tenantId];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where = ['l.tenant_id = $1'];
  if (q.kind) where.push(`l.kind = ${arg(q.kind)}`);
  if (q.from) where.push(`(l.created_at at time zone t.timezone)::date >= ${arg(q.from)}::date`);
  if (q.to) where.push(`(l.created_at at time zone t.timezone)::date <= ${arg(q.to)}::date`);
  if (q.cursor) where.push(`l.id < ${arg(readCursor(q.cursor))}`);
  const rows = await db.query<History['items'][number] & { seconds: number | null; lead_name: string | null }>(
    `select l.id, ${ISO('l.created_at')} as at, l.kind, l.bucket, l.credits, l.note, l.call_id, c.duration_sec as seconds, ${names ? 'ld.name' : 'null'} as lead_name
       from credit_ledger l join tenants t on t.id = l.tenant_id
       left join calls c on c.id = l.call_id and c.tenant_id = l.tenant_id
       left join leads ld on ld.id = c.lead_id and ld.tenant_id = l.tenant_id
      where ${where.join(' and ')} order by l.id desc limit ${limit + 1}`, args);
  return {
    more: rows.length > limit,
    rows: rows.slice(0, limit).map(({ seconds, lead_name, ...r }) => ({
      ...r, what: r.kind === 'call' ? `Call${lead_name ? ` with ${lead_name}` : ''}${seconds ? `, ${duration(seconds)}` : ''}` : (SAYS[r.kind] ?? r.kind),
    })),
  };
}

/** Every credit in or out, newest first. `names: false` leaves the customer's name out of the text (a viewer, platform staff). */
export async function creditHistory(db: Db, tenantId: string, q: HistoryQuery, o: { names: boolean }): Promise<History> {
  const { rows, more } = await historyRows(db, tenantId, q, o.names, q.limit);
  return { items: rows, next_cursor: more ? encodeCursor([rows.at(-1)!.at, rows.at(-1)!.id]) : null } as never;
}

// A cell that starts like a formula would run in a spreadsheet: the client types the notes, and the customer's name is in "what".
const cell = (v: string) => {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
/** The history as a CSV file. Ignores the page size: shortcut, at most 10,000 rows; upgrade to streaming when a client has more in one export. */
export async function creditHistoryCsv(db: Db, tenantId: string, q: HistoryQuery, o: { names: boolean }): Promise<string> {
  const { rows } = await historyRows(db, tenantId, { ...q, cursor: undefined }, o.names, 10_000);
  return ['Date,What,Credits,Bucket,Kind,Note', ...rows.map((r) => [r.at, cell(r.what), r.credits, r.bucket, r.kind, cell(r.note)].join(','))].join('\r\n') + '\r\n';
}

// ---------- asking ----------
const requestById = async (db: Db, tenantId: string, id: string) =>
  (await db.query<Request>(`select ${REQUEST_COLS} from ${REQUEST_FROM} where r.id = $1 and r.tenant_id = $2`, [id, tenantId]))[0];

/** One open request per client: asking again edits it. Tells the owner without waiting for the chat tool. */
export async function askCredits(deps: Deps, a: { tenantId: string; userId: string; body: z.infer<typeof CreditAsk> }): Promise<Request> {
  const [row] = await deps.db.query<{ id: string; name: string }>(
    `with r as (
       insert into credit_requests(tenant_id, requested_by, credits, note, resume_campaigns) values($1, $2, $3, $4, $5)
       on conflict (tenant_id) where status = 'open'
       do update set requested_by = excluded.requested_by, credits = excluded.credits, note = excluded.note, resume_campaigns = excluded.resume_campaigns returning id)
     select r.id, t.name from r, tenants t where t.id = $1`, [a.tenantId, a.userId, a.body.credits, a.body.note, a.body.resume_campaigns]);
  const { id, name } = row!;
  const what = a.body.credits === null ? 'asked you to contact them about credits' : `asked for ${a.body.credits.toLocaleString('en-IN')} credits`;
  void notifyOwner(deps, { key: `credit.request:${id}`, severity: 'info', text: `${name} ${what}` }); // never throws; the event is written before this line returns
  return (await requestById(deps.db, a.tenantId, id))!;
}

/** Withdraws the client's own open request. */
export async function cancelRequest(db: Db, tenantId: string, id: string): Promise<void> {
  const done = await db.query(`update credit_requests set status = 'canceled', decided_at = now() where id = $1 and tenant_id = $2 and status = 'open' returning id`, [id, tenantId]);
  if (done.length) return;
  throw await requestById(db, tenantId, id) ? new AppError('conflict', 'That request was already answered') : new AppError('not_found', 'Not found');
}

// ---------- the owner's answers ----------
// `changed`: something was decided now (not by an earlier click), so the client's bar must reload. `added`: credits were given.
async function after(deps: Deps, tenantId: string, o: { changed: boolean; added: boolean; resume: boolean }): Promise<Result> {
  let resumed = 0;
  if (o.added && o.resume) {
    try { // a second transaction: the credits are already safe if this fails, and the next renewal or grant restarts them
      resumed = (await deps.db.tx((tx) => tx.query<{ n: number }>('select app.resume_credit_paused($1) as n', [tenantId])))[0]?.n ?? 0;
    } catch (e) {
      log.error({ err: String(e), tenantId }, 'resuming paused campaigns failed');
    }
  }
  const [s] = await deps.db.query<{ left: number; alert: string }>('select monthly_left + extra_left as left, credit_alert as alert from subscriptions where tenant_id = $1', [tenantId]);
  if (o.changed) deps.realtime.broadcast(`tenant:${tenantId}:live`, 'credits.updated', { type: 'credits.updated', alert: s?.alert ?? 'none' });
  return { added: o.added, credits_left: s?.left ?? 0, resumed_campaigns: resumed };
}

/** The owner's one click. Approving twice, or by two owners at once, gives the credits once: the other reply is `added: false`. */
export async function decideRequest(deps: Deps, requestId: string, body: z.infer<typeof RequestDecision>, by: string): Promise<Result> {
  const [r] = await deps.db.query<{ tenant_id: string; resume_campaigns: boolean }>('select tenant_id, resume_campaigns from credit_requests where id = $1', [requestId]);
  if (!r) throw new AppError('not_found', 'Not found');
  const added = body.action === 'approve';
  const changed = await deps.db.tx(async (tx) => {
    if (body.action === 'decline') {
      const done = await tx.query(`update credit_requests set status = 'declined', reply = $2, decided_by = $3, decided_at = $4 where id = $1 and status = 'open' returning id`, [requestId, body.reply, by, deps.now()]);
      if (done.length) await audit(tx, by, r.tenant_id, 'credit.request.decline', `credit_requests:${requestId}`, { status: 'open' }, { status: 'declined', reply: body.reply });
      return done.length > 0;
    }
    const [ok] = await tx.query<{ ok: boolean }>('select app.approve_credit_request($1, $2, $3, $4, $5, $6, $7, $8, $9) as ok',
      [requestId, body.credits, body.amount_paise, by, body.invoice_no, body.payment_ref, body.paid, body.reply, body.gst_paise]);
    if (ok!.ok) {
      const { action: _, ...paid } = body;
      await audit(tx, by, r.tenant_id, 'credit.request.approve', `credit_requests:${requestId}`, { status: 'open' }, { status: 'approved', ...paid });
    }
    return ok!.ok;
  });
  return after(deps, r.tenant_id, { changed, added: added && changed, resume: r.resume_campaigns });
}

/** A top-up, adjustment or refund by the owner. The reference makes it safe to send twice. */
export async function grantCredits(deps: Deps, tenantId: string, body: z.infer<typeof CreditGrant>, by: string): Promise<Result> {
  if (body.kind === 'topup' && !body.invoice_no && !body.payment_ref) throw new AppError('validation_failed', 'A purchase needs an invoice number or a payment reference');
  const [t] = await deps.db.query<{ resume: boolean | null }>('select (select resume_after_credits from subscriptions where tenant_id = t.id) as resume from tenants t where t.id = $1', [tenantId]);
  if (!t) throw new AppError('not_found', 'Not found');
  if (t.resume === null) throw new AppError('validation_failed', 'This client has no plan yet');
  const added = await deps.db.tx(async (tx) => {
    const [ok] = await tx.query<{ ok: boolean }>('select app.grant_credits($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as ok',
      [tenantId, body.kind, body.credits, body.amount_paise, body.ref, by, body.invoice_no, body.payment_ref, body.paid, body.note, body.gst_paise]);
    if (ok!.ok) await audit(tx, by, tenantId, 'credits.grant', `credit_ledger:${body.ref}`, null, body);
    return ok!.ok;
  });
  return after(deps, tenantId, { changed: added, added, resume: t.resume && body.credits > 0 });
}

// ---------- the alert job ----------
/** Job credits.alert: tells the client's bar and the owner once. The balance is read again first: a renewal may have filled it up since. */
export async function creditAlert(deps: Deps, tenantId: string, level: 'low' | 'zero'): Promise<void> {
  const [s] = await deps.db.query<{ alert: string; name: string; last: number }>(
    `select s.credit_alert as alert, t.name, (select coalesce(max(id), 0) from credit_ledger where tenant_id = s.tenant_id) as last
       from subscriptions s join tenants t on t.id = s.tenant_id where s.tenant_id = $1`, [tenantId]);
  if (!s || s.alert !== level) return;
  deps.realtime.broadcast(`tenant:${tenantId}:live`, 'credits.updated', { type: 'credits.updated', alert: level });
  // the last ledger id is in the key, so running low again after a top-up is a new alert and not the same one inside the hour
  await notifyOwner(deps, { key: `credits:${tenantId}:${level}:${s.last}`, severity: level === 'zero' ? 'warn' : 'info',
    text: level === 'zero' ? `${s.name} has used up its credits` : `${s.name} is running low on credits` });
}
