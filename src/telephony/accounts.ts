import { decrypt } from '../lib/crypto.ts';
import type { Deps } from '../lib/deps.ts';
import type { Env } from '../lib/env.ts';

export type PlivoLogin = { authId: string; authToken: string };

const TTL_MS = 60_000;
// shortcut: per process, so a new token reaches every instance within 60 s; upgrade if token changes must be instant.
const cache = new Map<string, { at: number; login: PlivoLogin }>();

/** Only server roles can read `secrets`, so this runs on deps.db and nowhere a browser session can reach. */
export async function loadSecret<T>(deps: Deps, secretId: string): Promise<T> {
  const [r] = await deps.db.query<{ ciphertext: string }>('select ciphertext from secrets where id = $1', [secretId]);
  if (!r) throw new Error('secret not found');
  return JSON.parse(decrypt(r.ciphertext, deps.env.ENCRYPTION_KEY)) as T;
}

export async function plivoLogin(deps: Deps, telephonyAccountId: string): Promise<PlivoLogin> {
  const now = deps.now().getTime();
  const hit = cache.get(telephonyAccountId);
  if (hit && now - hit.at < TTL_MS) return hit.login;
  const [a] = await deps.db.query<{ auth_id: string; secret_id: string }>('select auth_id, secret_id from telephony_accounts where id = $1', [telephonyAccountId]);
  if (!a) throw new Error('telephony account not found');
  const login = { authId: a.auth_id, authToken: (await loadSecret<{ auth_token: string }>(deps, a.secret_id)).auth_token };
  cache.set(telephonyAccountId, { at: now, login });
  return login;
}

/** Pasted once into the Plivo console for incoming calls; they carry the account id, so a new token never changes them. */
export const applicationUrls = (env: Env, telephonyAccountId: string): { answer_url: string; hangup_url: string } => ({
  answer_url: new URL(`/plivo/${telephonyAccountId}/answer`, env.PUBLIC_VOICE_URL).href,
  hangup_url: new URL(`/plivo/${telephonyAccountId}/hangup`, env.PUBLIC_VOICE_URL).href,
});
