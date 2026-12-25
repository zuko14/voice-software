import { z } from 'zod';
import { GenericLead } from '../contracts/api.ts';
import { LANGS, type Lang } from '../contracts/common.ts';
import { AppError } from '../lib/errors.ts';
import { safeFetch, type SafeFetchOptions, type SafeResponse } from '../lib/http.ts';
import type { LeadInput } from './dedupe.ts';

export type LeadSourceKind = 'generic' | 'meta_lead_ads' | 'google_ads' | 'website_form';
export type MetaFetchFn = (url: string, o?: SafeFetchOptions) => Promise<Pick<SafeResponse, 'status' | 'body'>>;

const LANG_SET = new Set<string>(LANGS);

const GoogleColumn = z.object({
  column_id: z.string().optional(),
  column_name: z.string().optional(),
  string_value: z.string().optional(),
});

const GoogleAdsBody = z.object({
  lead_id: z.string().optional(),
  google_key: z.string().optional(),
  user_column_data: z.array(GoogleColumn).optional(),
}).passthrough();

const MetaBody = z.object({
  leadgen_id: z.string().optional(),
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          field: z.string().optional(),
          value: z.object({ leadgen_id: z.string().optional() }).passthrough().optional(),
        }).passthrough(),
      ).optional(),
    }).passthrough(),
  ).optional(),
}).passthrough();

const MetaGraphPayload = z.object({
  field_data: z.array(
    z.object({
      name: z.string(),
      values: z.array(z.string()).default([]),
    }),
  ).optional(),
}).passthrough();

function firstString(raw: Record<string, string>, candidates: string[]): string {
  for (const key of candidates) {
    if (!key) continue;
    const v = raw[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return '';
}

function asStringMap(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v).trim();
      if (s !== '') out[k] = s;
    }
  }
  return out;
}

function mapFlatFields(
  raw: Record<string, string>,
  map: Record<string, string>,
  defaults: { phone: string[]; name: string[]; externalId?: string[] },
): LeadInput & { external_id: string } {
  const phoneKeys = [map.phone ?? '', ...defaults.phone];
  const nameKeys = [map.name ?? '', ...defaults.name];
  const langKeys = [map.language ?? '', 'language'];
  const extKeys = [map.external_id ?? '', ...(defaults.externalId ?? ['external_id'])];

  const phone = firstString(raw, phoneKeys);
  let name = firstString(raw, nameKeys);
  if (!name) {
    const first = firstString(raw, ['first_name', 'FIRST_NAME']);
    const last = firstString(raw, ['last_name', 'LAST_NAME']);
    if (first || last) name = `${first} ${last}`.trim();
  }

  const rawLang = firstString(raw, langKeys);
  const language = LANG_SET.has(rawLang) ? (rawLang as Lang) : undefined;
  const external_id = firstString(raw, extKeys);

  const usedSourceKeys = new Set<string>();
  const markUsed = (keys: string[]) => {
    for (const k of keys) if (k && k in raw) usedSourceKeys.add(k);
  };
  markUsed(phoneKeys);
  markUsed(nameKeys);
  markUsed(langKeys);
  markUsed(extKeys);

  const attributes: Record<string, string> = {};
  for (const [target, sourceKey] of Object.entries(map)) {
    if (target === 'phone' || target === 'name' || target === 'language' || target === 'external_id' || target === 'ignore') continue;
    const val = raw[sourceKey];
    if (val) {
      attributes[target] = val;
      usedSourceKeys.add(sourceKey);
    }
  }
  for (const [k, v] of Object.entries(raw)) {
    if (usedSourceKeys.has(k) || k === 'google_key') continue;
    if (v) attributes[k] = v;
  }

  return { external_id, phone, name, attributes, ...(language ? { language } : {}) };
}

/** Extracts Meta `leadgen_id` values from a Meta Lead Ads webhook payload. */
export function extractMetaLeadgenIds(body: unknown): string[] {
  const parsed = MetaBody.safeParse(body);
  if (!parsed.success) return [];
  const ids: string[] = [];
  if (parsed.data.leadgen_id) ids.push(parsed.data.leadgen_id);
  for (const entry of parsed.data.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      if (ch.field && ch.field !== 'leadgen') continue;
      const id = ch.value?.leadgen_id;
      if (id) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

/** Fetches lead answers from Meta Graph API (`field_data` or flat fields) using SSRF-safe HTTP. */
export async function fetchMetaFields(
  leadgenId: string,
  pageAccessToken: string,
  fetchFn: MetaFetchFn = safeFetch,
): Promise<Record<string, string>> {
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(leadgenId)}?fields=field_data,created_time`;
  const res = await fetchFn(url, { timeoutMs: 5_000, followRedirects: false, headers: { authorization: `Bearer ${pageAccessToken}` } }); // a token in a URL ends up in logs
  if (res.status < 200 || res.status >= 300) {
    throw new AppError('provider_error', 'Could not fetch lead answers from Meta');
  }
  let json: unknown;
  try {
    json = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new AppError('provider_error', 'Meta returned an unreadable reply');
  }
  const parsed = MetaGraphPayload.safeParse(json);
  if (!parsed.success) throw new AppError('provider_error', 'Meta returned an unexpected reply');

  const out: Record<string, string> = {};
  if (parsed.data.field_data) {
    for (const f of parsed.data.field_data) {
      const val = f.values.map((s) => s.trim()).filter(Boolean).join(', ');
      if (val) out[f.name] = val;
    }
  } else {
    Object.assign(out, asStringMap(parsed.data));
  }
  return out;
}

/** Normalizes any supported webhook/form payload into `LeadInput & { external_id }`. */
export async function parseLead(
  kind: LeadSourceKind,
  body: unknown,
  map: Record<string, string>,
  d: { fetchMeta(leadgenId: string): Promise<Record<string, string>> },
): Promise<LeadInput & { external_id: string }> {
  if (kind === 'generic') {
    const gen = GenericLead.safeParse(body);
    if (gen.success) {
      const g = gen.data;
      const attrs = { ...g.attributes };
      for (const [target, src] of Object.entries(map)) {
        if (target === 'phone' || target === 'name' || target === 'language' || target === 'external_id') continue;
        if (src in attrs && !(target in attrs)) {
          attrs[target] = attrs[src]!;
          delete attrs[src];
        }
      }
      return {
        external_id: g.external_id ?? '',
        phone: g.phone,
        name: g.name,
        attributes: attrs,
        ...(g.language ? { language: g.language } : {}),
      };
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return mapFlatFields(asStringMap(body as Record<string, unknown>), map, {
        phone: ['phone', 'phone_number', 'mobile', 'tel'],
        name: ['name', 'full_name'],
        externalId: ['external_id', 'id'],
      });
    }
    throw new AppError('validation_failed', 'Lead payload must be a JSON object');
  }

  if (kind === 'website_form') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError('validation_failed', 'Form payload must be a JSON object');
    }
    return mapFlatFields(asStringMap(body as Record<string, unknown>), map, {
      phone: ['phone', 'phone_number', 'mobile', 'tel', 'contact'],
      name: ['name', 'full_name', 'customer_name'],
      externalId: ['external_id', 'submission_id', 'id'],
    });
  }

  if (kind === 'meta_lead_ads') {
    const ids = extractMetaLeadgenIds(body);
    const leadgenId = ids[0];
    if (!leadgenId) {
      throw new AppError('validation_failed', 'Meta payload is missing leadgen_id');
    }
    const raw = await d.fetchMeta(leadgenId);
    const mapped = mapFlatFields(raw, map, {
      phone: ['phone_number', 'phone', 'mobile_number', 'mobile'],
      name: ['full_name', 'name'],
    });
    return { ...mapped, external_id: leadgenId };
  }

  // google_ads
  const parsed = GoogleAdsBody.safeParse(body);
  if (!parsed.success) {
    throw new AppError('validation_failed', 'Google Ads payload could not be read');
  }
  const g = parsed.data;
  const raw: Record<string, string> = {};
  const attrDisplay: Record<string, string> = {};

  for (const col of g.user_column_data ?? []) {
    const val = col.string_value?.trim();
    if (!val) continue;
    if (col.column_id) raw[col.column_id] = val;
    if (col.column_name) raw[col.column_name] = val;
    const attrKey = col.column_name || col.column_id;
    if (attrKey) attrDisplay[attrKey] = val;
  }
  if (Object.keys(raw).length === 0) {
    Object.assign(raw, asStringMap(g));
    Object.assign(attrDisplay, raw);
  }

  const mapped = mapFlatFields(raw, map, {
    phone: ['PHONE_NUMBER', 'USER_PHONE', 'Phone Number', 'phone_number', 'phone'],
    name: ['FULL_NAME', 'Full Name', 'full_name', 'name'],
    externalId: ['lead_id', 'external_id'],
  });

  // Preserve readable column_name attributes rather than duplicating column_id keys
  const cleanAttrs: Record<string, string> = {};
  const phoneVal = mapped.phone;
  const nameVal = mapped.name;
  for (const [k, v] of Object.entries(attrDisplay)) {
    if (v === phoneVal || v === nameVal) continue;
    cleanAttrs[k] = v;
  }
  for (const [target, srcKey] of Object.entries(map)) {
    if (target === 'phone' || target === 'name' || target === 'language' || target === 'external_id' || target === 'ignore') continue;
    if (raw[srcKey]) cleanAttrs[target] = raw[srcKey];
  }

  return {
    ...mapped,
    attributes: cleanAttrs,
    external_id: g.lead_id ?? mapped.external_id,
  };
}
