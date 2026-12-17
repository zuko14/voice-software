// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/common.ts
import { z } from 'zod';

export const LANGS = ['en-IN', 'te-IN', 'hi-IN', 'ta-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'bn-IN', 'gu-IN', 'pa-IN'] as const;
export const Lang = z.enum(LANGS);
export type Lang = z.infer<typeof Lang>;
// "beta" until a native speaker has signed the language off (P1-14, P7-08). The screens show the word.
export const LANGS_READY = ['en-IN', 'te-IN', 'hi-IN', 'ta-IN'] as const satisfies readonly Lang[];

export const Id = z.uuid();
export const Phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
export const Key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const IsoTime = z.iso.datetime({ offset: true });
export const HourMin = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const TenantRole = z.enum(['admin', 'supervisor', 'telecaller', 'viewer']);
export type TenantRole = z.infer<typeof TenantRole>;

export const ErrorCode = z.enum([
  'unauthorized', 'forbidden', 'not_found', 'validation_failed', 'conflict', 'rate_limited', 'limit_reached',
  'call_blocked', 'no_capacity', 'no_credits', 'tenant_suspended', 'payload_too_large', 'unsupported_file',
  'provider_error', 'signature_invalid', 'internal_error',
]);
export const HTTP_STATUS: Record<z.infer<typeof ErrorCode>, number> = {
  unauthorized: 401, forbidden: 403, not_found: 404, validation_failed: 422, conflict: 409, rate_limited: 429, limit_reached: 409,
  call_blocked: 409, no_capacity: 503, no_credits: 402, tenant_suspended: 403, payload_too_large: 413, unsupported_file: 415,
  provider_error: 502, signature_invalid: 401, internal_error: 500,
};
export const ApiError = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), details: z.unknown().optional(), request_id: z.string() }),
});

// Exactly the values app.dial_block_reason can return (docs/04 §3.9).
export const BLOCK_REASONS = [
  'tenant_inactive', 'kyc_pending', 'no_credits', 'lead_invalid', 'dnc', 'purpose_unknown', 'number_unavailable',
  'number_series_not_allowed', 'a2p_not_declared', 'outside_legal_hours', 'dnd_registered', 'inquiry_expired', 'dnd_unchecked',
  'no_service_relationship', 'daily_attempt_cap',
] as const;
export const BlockReason = z.enum(BLOCK_REASONS);

// Keyset pagination: cursor = base64url(JSON [created_at, id]). limit defaults to 50.
export const PageQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
export const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });
export const Ok = z.object({ ok: z.literal(true) });
export const Created = z.object({ id: Id });
