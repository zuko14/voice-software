import { LANGS, type Lang } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { parseLeadPhone } from './csv.ts';

export type LeadInput = { phone: string; name: string; attributes: Record<string, string>; language?: Lang };

const CONSENT_RANK = {
  none: 0,
  existing_customer: 1,
  digital_inquiry: 2,
  explicit: 3,
} as const;
type ConsentBasis = keyof typeof CONSENT_RANK;
const LANG_SET = new Set<string>(LANGS);

function phonetic(token: string): string {
  return token
    .replace(/ksh/g, 'ks')
    .replace(/x/g, 'ks')
    .replace(/ph/g, 'f')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/sh/g, 's')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    .replace(/bh/g, 'b')
    .replace(/kh/g, 'k')
    .replace(/gh/g, 'g');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 0; i < a.length; i++) {
    curr[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      const cost = a[i] === b[j] ? 0 : 1;
      curr[j + 1] = Math.min(curr[j]! + 1, prev[j + 1]! + 1, prev[j]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function tokenSim(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 1 || b.length === 1) {
    return a[0] === b[0] ? 0.85 : 0;
  }
  const pa = phonetic(a);
  const pb = phonetic(b);
  if (pa === pb) return 0.95;
  const maxLen = Math.max(pa.length, pb.length);
  return Math.max(0, 1 - levenshtein(pa, pb) / maxLen);
}

function tokenizeName(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Symmetric 0..1 name similarity handling initials and Indian transliterations ("Lakshmi K" / "K. Laxmi"). */
export function nameSimilarity(a: string, b: string): number {
  const ta = tokenizeName(a);
  const tb = tokenizeName(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  if (ta.join(' ') === tb.join(' ')) return 1;

  // Greedy bipartite match sorted by highest pair score, then token length
  const pairs: Array<{ i: number; j: number; score: number; weight: number }> = [];
  for (let i = 0; i < ta.length; i++) {
    for (let j = 0; j < tb.length; j++) {
      const score = tokenSim(ta[i]!, tb[j]!);
      if (score > 0) {
        pairs.push({ i, j, score, weight: Math.max(ta[i]!.length, tb[j]!.length) });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score || y.weight - x.weight);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  let matchedWeighted = 0;
  for (const p of pairs) {
    if (usedA.has(p.i) || usedB.has(p.j)) continue;
    usedA.add(p.i);
    usedB.add(p.j);
    matchedWeighted += p.score * p.weight;
  }
  const totalWeightA = ta.reduce((s, t) => s + t.length, 0);
  const totalWeightB = tb.reduce((s, t) => s + t.length, 0);
  const denom = Math.max(totalWeightA, totalWeightB);
  return denom > 0 ? Math.min(1, matchedWeighted / denom) : 0;
}

function assertConsentBasis(basis: string): ConsentBasis {
  if (basis in CONSENT_RANK) return basis as ConsentBasis;
  throw new AppError('validation_failed', 'Consent basis is required');
}

type PreparedLead = {
  phone: string;
  name: string;
  language: Lang | null;
  attributes: Record<string, string>;
};

const CHUNK_SIZE = 1000;

/** Bulk upserts leads for one tenant: never overwrites a non-empty name or stronger consent, and adds new attributes. */
export async function upsertLeads(
  db: Db,
  o: { tenantId: string; batchId: string | null; consent: { basis: string; at: Date | null; proof: string }; rows: LeadInput[] },
): Promise<{ created: number; merged: number; invalid: Array<{ row: number; reason: string }> }> {
  const basis = assertConsentBasis(o.consent.basis);
  const consentAt = o.consent.at ? o.consent.at.toISOString() : null;
  const consentProof = o.consent.proof ?? '';

  const invalid: Array<{ row: number; reason: string }> = [];
  let created = 0;
  let merged = 0;

  // Stream in fixed-size chunks so 50,000 rows keep steady memory and stay well within parameter limits.
  let batch = new Map<string, PreparedLead>();

  const flushChunk = async () => {
    if (batch.size === 0) return;
    const list = [...batch.values()];
    batch = new Map();

    const phones = list.map((r) => r.phone);
    const names = list.map((r) => r.name);
    const langs = list.map((r) => r.language);
    const attrs = list.map((r) => JSON.stringify(r.attributes));

    const res = await db.query<{ is_insert: boolean }>(
      `with input as (
         select p, n, nullif(l, '') as l, a::jsonb as a
         from unnest($2::text[], $3::text[], $4::text[], $5::jsonb[]) as t(p, n, l, a)
       )
       insert into public.leads (tenant_id, phone_e164, name, language, attributes, batch_id, consent_basis, consent_at, consent_proof)
       select $1, p, n, l, a, $6, $7, $8::timestamptz, $9
       from input
       on conflict (tenant_id, phone_e164) do update set
         name = case when length(trim(public.leads.name)) > 0 then public.leads.name else excluded.name end,
         language = coalesce(public.leads.language, excluded.language),
         attributes = excluded.attributes || public.leads.attributes,
         consent_basis = case
           when (case excluded.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
              > (case public.leads.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
           then excluded.consent_basis
           else public.leads.consent_basis
         end,
         consent_at = case
           when (case excluded.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
              > (case public.leads.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
           then excluded.consent_at
           when (case excluded.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
              = (case public.leads.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
             and excluded.consent_at is not null
             and (public.leads.consent_at is null or excluded.consent_at > public.leads.consent_at)
           then excluded.consent_at
           else public.leads.consent_at
         end,
         consent_proof = case
           when (case excluded.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
              > (case public.leads.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
           then excluded.consent_proof
           when (case excluded.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
              = (case public.leads.consent_basis when 'explicit' then 3 when 'digital_inquiry' then 2 when 'existing_customer' then 1 else 0 end)
             and excluded.consent_at is not null
             and (public.leads.consent_at is null or excluded.consent_at > public.leads.consent_at)
             and length(excluded.consent_proof) > 0
           then excluded.consent_proof
           else public.leads.consent_proof
         end
       where public.leads.deleted_at is null
       returning (xmax = 0) as is_insert`,
      [o.tenantId, phones, names, langs, attrs, o.batchId, basis, consentAt, consentProof],
    );

    for (const r of res) {
      if (r.is_insert) created++;
      else merged++;
    }
  };

  for (let i = 0; i < o.rows.length; i++) {
    const row = o.rows[i]!;
    const parsed = parseLeadPhone(row.phone);
    if (!parsed.phone) {
      invalid.push({ row: i, reason: parsed.reason ?? 'Invalid phone number' });
      continue;
    }
    const cleanName = (row.name ?? '').trim().slice(0, 200);
    const lang = row.language && LANG_SET.has(row.language) ? row.language : null;
    const cleanAttrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.attributes ?? {})) {
      if (k && v !== undefined && v !== null && String(v).trim() !== '') {
        cleanAttrs[k] = String(v).trim();
      }
    }

    const prev = batch.get(parsed.phone);
    if (prev) {
      if (!prev.name && cleanName) prev.name = cleanName;
      if (!prev.language && lang) prev.language = lang;
      // Add new attributes without overwriting earlier keys
      for (const [k, v] of Object.entries(cleanAttrs)) {
        if (!(k in prev.attributes)) prev.attributes[k] = v;
      }
      merged++;
    } else {
      batch.set(parsed.phone, { phone: parsed.phone, name: cleanName, language: lang, attributes: cleanAttrs });
      if (batch.size >= CHUNK_SIZE) await flushChunk();
    }
  }

  await flushChunk();
  return { created, merged, invalid };
}
