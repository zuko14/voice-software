import type { z } from 'zod';
import { ActionParam } from '../../contracts/api.ts';
import type { TOOL_ARGS } from '../../contracts/turn.ts';
import { decrypt, sha256Hex } from '../../lib/crypto.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { safeFetch } from '../../lib/http.ts';
import { log, maskPhone } from '../../lib/log.ts';
import { normalizePhone } from '../../lib/phone.ts';
import { createTask } from '../../omni/tasks.ts';
import { hasPhrase, lexicon } from '../lexicon/index.ts';
import type { ToolContext } from '../session.ts';
import type { ToolCallState } from './index.ts';

const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 2500;
const MAX_CACHE = 2000;
const PHONE_RE = /(?:\+?91[\s-]?)?(?:0[\s-]?)?[6-9]\d{4}[\s-]?\d{5}|\+[1-9]\d{0,2}[\s-]?(?:\d[\s-]?){7,12}\d/g;
const INJECTION_RE = /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|your\s+|the\s+|previous\s+|prior\s+)*instructions\b/gi;

export type ActionResult = {
  ok: boolean;
  values: Record<string, string>;
  httpStatus: number | null;
  tookMs: number;
  error: string | null;
  externalFailure?: boolean;
};

const executedByCall = new Map<string, ActionResult>();

function rememberExecution(key: string, res: ActionResult): void {
  if (executedByCall.has(key)) executedByCall.delete(key);
  executedByCall.set(key, res);
  if (executedByCall.size > MAX_CACHE) {
    const oldest = executedByCall.keys().next().value;
    if (oldest !== undefined) executedByCall.delete(oldest);
  }
}

function extractPath(root: unknown, path: string): unknown {
  const parts = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function sanitizeMappedValue(raw: unknown, callerPhone: string | null): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return null;
  const normalizedCaller = callerPhone ? normalizePhone(callerPhone) : null;
  let text = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(INJECTION_RE, '[removed]')
    .replace(PHONE_RE, (m) => {
      const norm = normalizePhone(m);
      if (norm && norm === normalizedCaller) return m;
      return maskPhone(norm ?? m);
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 300) text = text.slice(0, 300).trim();
  return text;
}

function scrubSecret(msg: string, secret: string | null): string {
  if (!secret) return msg;
  return msg.split(secret).join('[redacted]');
}

function honestErrorMessage(err: unknown): string {
  if (err instanceof AppError) {
    if (err.code === 'payload_too_large') return "The system's reply was too large to read.";
    if (err.code === 'validation_failed') return 'This connection address is not allowed.';
    if (/timed out/i.test(err.message)) return 'The system did not reply in time.';
  }
  return 'The system could not be reached right now.';
}

function customerSaidYes(turns: string[], spec: ToolContext['spec']): boolean {
  const langs = spec?.languages ?? (['en-IN'] as const);
  const lex = langs.map((l) => lexicon(l));
  const last = turns.at(-1);
  if (!last) return false;
  return lex.some((l) => hasPhrase(last, l.yes));
}

function customerSaidNo(turns: string[], spec: ToolContext['spec']): boolean {
  const langs = spec?.languages ?? (['en-IN'] as const);
  const lex = langs.map((l) => lexicon(l));
  const last = turns.at(-1);
  if (!last) return false;
  return lex.some((l) => hasPhrase(last, l.no));
}

/**
 * Executes a tenant custom action with SSRF protection, secret decryption, parameter provenance,
 * Idempotency-Key deduplication, and reply_map filtering/sanitization.
 */
export async function runAction(
  deps: Deps,
  o: {
    tenantId: string;
    callId: string | null;
    callerPhone: string | null;
    key: string;
    args: Record<string, string>;
    fields: Record<string, string>;
    fetchFn?: typeof safeFetch;
    allowDisabled?: boolean;
    logger?: Pick<typeof log, 'warn' | 'info'>;
  },
): Promise<ActionResult> {
  const t0 = Date.now();
  const logger = o.logger ?? log;
  const fetchFn = o.fetchFn ?? safeFetch;

  if (!o.allowDisabled) {
    const [hasFeat] = await deps.db.query(
      `select 1 from public.tenant_limits where tenant_id = $1 and 'custom_actions' = any(features)`,
      [o.tenantId],
    );
    if (!hasFeat) {
      return { ok: false, values: {}, httpStatus: null, tookMs: Date.now() - t0, error: 'Custom actions are not included in this plan.' };
    }
  }

  const [action] = await deps.db.query<{
    id: string;
    key: string;
    method: 'GET' | 'POST';
    url: string;
    secret_id: string | null;
    secret_header: string;
    params: unknown;
    reply_map: Record<string, string>;
    changes_data: boolean;
    enabled: boolean;
    last_error: string | null;
  }>(
    `select id, key, method, url, secret_id, secret_header, params, reply_map, changes_data, enabled, last_error
     from public.custom_actions
     where tenant_id = $1 and key = $2`,
    [o.tenantId, o.key],
  );

  if (!action || (!action.enabled && !o.allowDisabled)) {
    return { ok: false, values: {}, httpStatus: null, tookMs: Date.now() - t0, error: 'This action is not available right now.' };
  }

  let secretPlain: string | null = null;
  const fail = async (error: string, httpStatus: number | null = null, recordError = true): Promise<ActionResult> => {
    const safeMsg = scrubSecret(error, secretPlain);
    if (recordError) {
      await deps.db.query(
        `update public.custom_actions set last_error = $3 where id = $1 and tenant_id = $2`,
        [action.id, o.tenantId, safeMsg.slice(0, 300)],
      );
    }
    return { ok: false, values: {}, httpStatus, tookMs: Date.now() - t0, error: safeMsg, externalFailure: recordError };
  };

  const paramDefs = ActionParam.array().parse(action.params);
  const resolved: Record<string, string> = {};
  for (const p of paramDefs) {
    let rawVal: string | undefined;
    if (p.from === 'caller_phone') {
      if (!o.callerPhone || o.callerPhone === 'anonymous') {
        return fail('Your phone number is hidden, so I cannot look that up.', null, false);
      }
      rawVal = o.callerPhone;
    } else if (p.from === 'field') {
      rawVal = o.fields[p.field ?? p.key];
    } else {
      rawVal = o.args[p.key];
    }
    const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (!trimmed) {
      if (p.required) return fail(`Missing required information: ${p.label}.`, null, false);
      continue;
    }
    resolved[p.key] = trimmed;
  }

  if (!action.url.startsWith('https://')) {
    return fail('This connection address is not allowed.');
  }

  const usedInUrl = new Set<string>();
  const substitutedUrl = action.url.replace(/\{([a-z][a-z0-9_]*)\}/g, (m, k: string) => {
    if (!(k in resolved)) return m;
    usedInUrl.add(k);
    return encodeURIComponent(resolved[k]!);
  });
  if (/\{[a-z][a-z0-9_]*\}/.test(substitutedUrl)) {
    return fail('Missing required information for this connection.', null, false);
  }

  let finalUrl: string;
  try {
    const u = new URL(substitutedUrl);
    if (u.protocol !== 'https:') return fail('This connection address is not allowed.');
    if (action.method === 'GET') {
      for (const [k, v] of Object.entries(resolved)) {
        if (!usedInUrl.has(k)) u.searchParams.set(k, v);
      }
    }
    finalUrl = u.toString();
  } catch {
    return fail('This connection address is not allowed.');
  }

  const sortedParams = Object.keys(resolved).sort().map((k) => [k, resolved[k]]);
  const paramsHash = sha256Hex(JSON.stringify({ key: o.key, params: sortedParams }));
  const idemKey = o.callId ? `${o.callId}:${paramsHash}` : null;
  const cacheKey = idemKey ? `${o.tenantId}:${idemKey}` : null;

  if (action.changes_data && cacheKey) {
    const cached = executedByCall.get(cacheKey);
    if (cached) return cached;
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (action.changes_data && idemKey) {
    headers['Idempotency-Key'] = idemKey;
  }

  if (action.secret_id) {
    const [sec] = await deps.db.query<{ ciphertext: string }>(
      `select ciphertext from public.secrets where id = $1 and tenant_id = $2`,
      [action.secret_id, o.tenantId],
    );
    if (!sec) {
      return fail('This connection credential is missing.');
    }
    secretPlain = decrypt(sec.ciphertext, deps.env.ENCRYPTION_KEY);
    headers[action.secret_header] = secretPlain;
  }

  const reqBody = action.method === 'POST' ? JSON.stringify(resolved) : undefined;
  if (reqBody !== undefined) headers['Content-Type'] = 'application/json';

  let resp: { status: number; headers: Headers; body: Buffer };
  try {
    resp = await fetchFn(finalUrl, {
      method: action.method,
      headers,
      body: reqBody,
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      followRedirects: false,
    });
  } catch (err) {
    const errMsg = honestErrorMessage(err);
    logger.warn({ tenantId: o.tenantId, callId: o.callId, action: o.key, error: errMsg }, 'custom_action_fetch_failed');
    return fail(errMsg);
  }

  if (resp.status >= 300 && resp.status < 400) {
    const msg = 'The system redirected the request, which is not allowed.';
    logger.warn({ tenantId: o.tenantId, callId: o.callId, action: o.key, httpStatus: resp.status }, 'custom_action_redirect');
    return fail(msg, resp.status);
  }

  if (resp.status < 200 || resp.status >= 300) {
    const msg = `The system returned an error (HTTP ${resp.status}).`;
    logger.warn({ tenantId: o.tenantId, callId: o.callId, action: o.key, httpStatus: resp.status }, 'custom_action_http_error');
    return fail(msg, resp.status);
  }

  const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
  const rawText = resp.body.toString('utf8').trim();
  const looksHtml = ct.includes('text/html') || /^<(?:!doctype|html)\b/i.test(rawText);
  if (looksHtml) {
    const msg = 'The system returned a page instead of JSON data.';
    logger.warn({ tenantId: o.tenantId, callId: o.callId, action: o.key, httpStatus: resp.status }, 'custom_action_html');
    return fail(msg, resp.status);
  }

  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    const msg = 'The system returned an unreadable reply.';
    logger.warn({ tenantId: o.tenantId, callId: o.callId, action: o.key, httpStatus: resp.status }, 'custom_action_bad_json');
    return fail(msg, resp.status);
  }

  if (json === null || typeof json !== 'object') {
    return fail('The system returned an unreadable reply.', resp.status);
  }

  const values: Record<string, string> = {};
  for (const [outKey, path] of Object.entries(action.reply_map ?? {})) {
    const extracted = extractPath(json, path);
    const cleaned = sanitizeMappedValue(extracted, o.callerPhone);
    if (cleaned !== null) {
      values[outKey] = scrubSecret(cleaned, secretPlain);
    }
  }

  if (action.last_error !== null) {
    await deps.db.query(
      `update public.custom_actions set last_error = null where id = $1 and tenant_id = $2`,
      [action.id, o.tenantId],
    );
  }

  const result: ActionResult = {
    ok: true,
    values,
    httpStatus: resp.status,
    tookMs: Date.now() - t0,
    error: null,
  };
  if (action.changes_data && cacheKey) {
    rememberExecution(cacheKey, result);
  }
  return result;
}

/** Voice-tool wrapper around `runAction` enforcing two-step confirmation for `changes_data` and follow-up ticket on failure. */
export async function runActionTool(
  args: z.infer<typeof TOOL_ARGS.run_action>,
  c: ToolContext,
  state: ToolCallState,
  fetchFn?: typeof safeFetch,
): Promise<{ ok: boolean; text: string }> {
  if (!c.deps) return { ok: false, text: 'Tool dependencies unavailable.' };

  const [action] = await c.deps.db.query<{
    key: string;
    params: unknown;
    changes_data: boolean;
    enabled: boolean;
  }>(
    `select key, params, changes_data, enabled
     from public.custom_actions
     where tenant_id = $1 and key = $2 and enabled = true`,
    [c.tenantId, args.action],
  );
  if (!action) {
    return { ok: false, text: 'This action is not available right now.' };
  }

  const { action: actionKey, ...rawRest } = args;
  const cleanArgs: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawRest)) {
    if (typeof v === 'string') cleanArgs[k] = v;
  }

  const paramDefs = ActionParam.array().parse(action.params);
  const sigPairs: Array<[string, string]> = [];
  for (const p of paramDefs) {
    const raw = p.from === 'caller_phone'
      ? (c.phone ?? '')
      : p.from === 'field'
        ? (c.fields?.[p.field ?? p.key] ?? '')
        : (cleanArgs[p.key] ?? '');
    sigPairs.push([p.key, raw.trim()]);
  }
  sigPairs.sort((a, b) => a[0].localeCompare(b[0]));
  const sig = `${actionKey}:${sha256Hex(JSON.stringify(sigPairs))}`;

  if (action.changes_data) {
    const already = state.executedActions.get(sig);
    if (already) {
      return { ok: true, text: JSON.stringify({ ...already.values, already_done: true }) };
    }

    if (c.customerTurns !== undefined) {
      const pending = state.pendingActions.get(sig);
      const turns = c.customerTurns;
      if (!pending) {
        state.pendingActions.set(sig, { turnCount: turns.length });
        return {
          ok: false,
          text: JSON.stringify({
            needs_confirmation: true,
            message: 'Read back the details and ask the customer to say yes before making this change.',
          }),
        };
      }
      if (turns.length <= pending.turnCount) {
        return {
          ok: false,
          text: JSON.stringify({
            needs_confirmation: true,
            message: 'Wait for the customer to say yes before making this change.',
          }),
        };
      }
      if (customerSaidNo(turns, c.spec)) {
        state.pendingActions.delete(sig);
        return { ok: false, text: JSON.stringify({ declined: true, message: 'Customer declined this change.' }) };
      }
      if (!customerSaidYes(turns, c.spec)) {
        state.pendingActions.set(sig, { turnCount: turns.length });
        return {
          ok: false,
          text: JSON.stringify({
            needs_confirmation: true,
            message: 'Wait for the customer to say yes before making this change.',
          }),
        };
      }
    }
  }

  const res = await runAction(c.deps, {
    tenantId: c.tenantId,
    callId: c.callId,
    callerPhone: c.phone ?? null,
    key: actionKey,
    args: cleanArgs,
    fields: c.fields ?? {},
    fetchFn,
  });

  if (action.changes_data) {
    state.pendingActions.delete(sig);
    if (res.ok) state.executedActions.set(sig, res);
  }

  if (!res.ok) {
    if (c.callId && res.externalFailure) {
      await createTask(c.deps, {
        tenantId: c.tenantId,
        kind: 'ticket',
        title: `Follow-up needed (${actionKey})`.slice(0, 200),
        detail: res.error ?? 'Custom action failed during the call.',
        leadId: c.leadId,
        callId: c.callId,
      }).catch(() => {});
    }
    return { ok: false, text: JSON.stringify({ ok: false, reason: res.error ?? 'Action failed.' }) };
  }

  return { ok: true, text: JSON.stringify(res.values) };
}
