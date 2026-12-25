import { PlivoCallCreated, PlivoCallRecord } from '../contracts/plivo.ts';
import type { Deps, Telephony } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { neverSent } from '../lib/http.ts';
import { plivoLogin } from './accounts.ts';

export type { Telephony };

const PLIVO_BASE = 'https://api.plivo.com/v1/Account';
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_MS = 60_000;

export class ProviderBusy extends Error {
  retryAfterMs: number;
  maybePlaced: boolean;

  constructor(message: string, o: { retryAfterMs?: number; maybePlaced?: boolean } = {}) {
    super(message);
    this.name = 'ProviderBusy';
    this.retryAfterMs = o.retryAfterMs ?? DEFAULT_RETRY_MS;
    this.maybePlaced = o.maybePlaced ?? false;
  }
}

function parseRetryAfter(header: string | null): number {
  if (!header) return DEFAULT_RETRY_MS;
  const sec = Number(header.trim());
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : DEFAULT_RETRY_MS;
}

export function createPlivo(
  deps: Deps,
  opts: { baseUrl?: string; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Telephony {
  const baseUrl = (opts.baseUrl ?? PLIVO_BASE).replace(/\/$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request(
    accountId: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: unknown,
    o: { allow404?: boolean; places?: boolean } = {},
  ): Promise<{ status: number; data: unknown }> {
    const { authId, authToken } = await plivoLogin(deps, accountId);
    const auth = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const url = `${baseUrl}/${encodeURIComponent(authId)}/Call/${path}`;

    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new ProviderBusy(timedOut ? 'plivo request timed out' : 'plivo network error', { maybePlaced: Boolean(o.places) && !neverSent(err) });
    }

    if (res.status === 404 && o.allow404) {
      await res.body?.cancel().catch(() => {});
      return { status: 404, data: null };
    }

    const text = await res.text().catch(() => '');
    if (res.ok) {
      let data: unknown = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* the caller's schema refuses null */ }
      return { status: res.status, data };
    }

    if (res.status === 403 && /concurrency/i.test(text)) {
      throw new ProviderBusy('plivo concurrency limit', { retryAfterMs: DEFAULT_RETRY_MS, maybePlaced: false });
    }
    if (res.status === 429 || res.status >= 500) {
      throw new ProviderBusy(`plivo ${res.status}`, {
        retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
        maybePlaced: Boolean(o.places) && res.status >= 500,
      });
    }
    if (res.status === 401) {
      throw new AppError('provider_error', 'plivo unauthorized', { status: 401, pauseAccount: true });
    }
    throw new AppError('provider_error', `plivo ${res.status}`, { status: res.status });
  }

  return {
    async placeCall(accountId, o) {
      const answerUrl = new URL(`/plivo/${accountId}/answer`, deps.env.PUBLIC_VOICE_URL);
      answerUrl.searchParams.set('c', o.callId);
      const ringUrl = new URL(`/plivo/${accountId}/ring`, deps.env.PUBLIC_VOICE_URL).href;
      const hangupUrl = new URL(`/plivo/${accountId}/hangup`, deps.env.PUBLIC_VOICE_URL).href;

      const payload: Record<string, unknown> = {
        from: o.from,
        to: o.to,
        answer_url: answerUrl.href,
        answer_method: 'POST',
        ring_url: ringUrl,
        ring_method: 'POST',
        hangup_url: hangupUrl,
        hangup_method: 'POST',
        ring_timeout: o.ringSec,
        time_limit: o.maxSec + (o.mayTransfer ? 1830 : 30),
      };
      if (o.amd) {
        payload.machine_detection = 'true';
        payload.machine_detection_url = new URL(`/plivo/${accountId}/amd`, deps.env.PUBLIC_VOICE_URL).href;
        payload.machine_detection_time = 5000;
      }

      const { data } = await request(accountId, 'POST', '', payload, { places: true });
      const parsed = PlivoCallCreated.safeParse(data);
      if (!parsed.success) throw new ProviderBusy('plivo accepted the call with an answer we cannot read', { maybePlaced: true });
      return { requestUuid: parsed.data.request_uuid };
    },

    async hangUp(accountId, callUuid) {
      await request(accountId, 'DELETE', `${encodeURIComponent(callUuid)}/`, undefined, { allow404: true });
    },

    async transfer(accountId, callUuid, callId) {
      const alegUrl = new URL(`/plivo/${accountId}/transfer`, deps.env.PUBLIC_VOICE_URL);
      alegUrl.searchParams.set('c', callId);
      await request(accountId, 'POST', `${encodeURIComponent(callUuid)}/`, {
        legs: 'aleg',
        aleg_url: alegUrl.href,
        aleg_method: 'POST',
      });
    },

    async record(accountId, callUuid) {
      const { status, data } = await request(accountId, 'GET', `${encodeURIComponent(callUuid)}/`, undefined, { allow404: true });
      if (status === 404 || !data) return null;
      return PlivoCallRecord.parse(data);
    },
  };
}
