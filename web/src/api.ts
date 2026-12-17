import type { z } from 'zod';
import type { Me } from '@contracts/api.ts';
import { ApiError } from '@contracts/common.ts';
import { expireSession, getAccessToken, getTenantId, getViewing } from './auth.ts';
import { t } from './i18n/en.ts';

export class UiError extends Error {
  code: string;
  requestId: string;
  constructor(code: string, message: string, requestId = '') { super(message); this.name = 'UiError'; this.code = code; this.requestId = requestId; }
}

/** One call to our API. `path` is as written in doc 06, e.g. '/api/v1/me'. The reply is checked against its schema; failures arrive as UiError in words a person can act on. */
export async function call<S extends z.ZodType>(method: string, path: string, reply: S, body?: unknown, o: { idempotencyKey?: string } = {}): Promise<z.infer<S>> {
  if (getViewing() && method !== 'GET' && !(method === 'DELETE' && path.startsWith('/api/v1/owner/support-sessions/'))) throw new UiError('forbidden', t.viewing.readOnly); // looking, not touching
  const token = await getAccessToken();
  const tenant = getTenantId();
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }), ...(tenant && { 'x-tenant-id': tenant }),
        ...(body !== undefined && { 'content-type': 'application/json' }), ...(o.idempotencyKey && { 'idempotency-key': o.idempotencyKey }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new UiError('network', t.errors.network);
  }
  const json: unknown = await res.json().catch(() => null);
  if (res.status === 401) await expireSession();
  if (!res.ok) {
    const e = ApiError.safeParse(json);
    throw e.success ? new UiError(e.data.error.code, e.data.error.message, e.data.error.request_id) : new UiError('internal_error', t.errors.generic);
  }
  return reply.parse(json);
}

export const meQuery = {
  queryKey: ['me'],
  queryFn: async () => call('GET', '/api/v1/me', (await import('@contracts/api.ts')).Me),
  staleTime: 5 * 60_000,
};
export const homeFor = (me: z.infer<typeof Me>): string => {
  if (me.platform_role) return '/owner';
  const stored = getTenantId();
  const current = me.memberships.find((m) => m.tenant_id === stored) ?? me.memberships[0];
  return current?.role === 'telecaller' ? '/app/follow-ups' : '/app';
};
