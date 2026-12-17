import { AuthClient } from '@supabase/supabase-js';
import { t } from './i18n/en.ts';

// Everything about who is signed in and which client they are working in. Pages never touch Supabase directly.
// Only the auth part of supabase-js is used, so the bundler leaves out storage, realtime and the rest (first-screen weight).
// shortcut: not run against a real Supabase project yet (H4); the options follow the installed SDK types. Check sign-in once the project is there.
type Client = { auth: InstanceType<typeof AuthClient> };
let sb: Promise<Client> | undefined;
function client(): Promise<Client> {
  sb ??= (async () => {
    const [{ PublicConfig }, raw] = await Promise.all([
      import('@contracts/api.ts'),
      fetch('/config.json').then((r) => r.json() as Promise<unknown>),
    ]);
    const cfg = PublicConfig.parse(raw);
    return { auth: new AuthClient({ url: `${cfg.supabase_url}/auth/v1`, headers: { apikey: cfg.supabase_anon_key }, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }) };
  })();
  return sb;
}

export async function getAccessToken(): Promise<string | null> {
  return (await (await client()).auth.getSession()).data.session?.access_token ?? null;
}

export async function signIn(email: string, password: string): Promise<void> {
  const r = await (await client()).auth.signInWithPassword({ email, password });
  if (r.error) throw new Error(t.login.wrong);
}

export async function signOut(): Promise<void> {
  await (await client()).auth.signOut({ scope: 'local' }).catch(() => {}); // a failed call must not keep someone signed in on this device
  expired?.();
}

export async function isTwoStep(): Promise<boolean> {
  return (await (await client()).auth.mfa.getAuthenticatorAssuranceLevel()).data?.currentLevel === 'aal2';
}

/** Two-step sign-in with an authenticator app: set up once, then asked each time. */
export async function totpFactor(): Promise<string | null> {
  const r = await (await client()).auth.mfa.listFactors();
  return r.data?.totp[0]?.id ?? null;
}
export async function totpEnroll(): Promise<{ factorId: string; qr: string; secret: string }> {
  const auth = (await client()).auth;
  for (const f of (await auth.mfa.listFactors()).data?.all ?? []) if (f.status === 'unverified') await auth.mfa.unenroll({ factorId: f.id }); // a half-finished setup would block a new one
  const r = await auth.mfa.enroll({ factorType: 'totp' });
  if (r.error) throw new Error(t.errors.network);
  return { factorId: r.data.id, qr: r.data.totp.qr_code, secret: r.data.totp.secret };
}
export async function totpCheck(factorId: string, code: string): Promise<void> {
  const r = await (await client()).auth.mfa.challengeAndVerify({ factorId, code });
  if (r.error) throw new Error(t.totp.wrong);
}

// The router registers what happens when the session ends, so this file knows nothing of pages.
let expired: (() => void) | undefined;
export const onSessionEnd = (fn: () => void) => { expired = fn; };
export async function expireSession(): Promise<void> {
  await (await client()).auth.signOut({ scope: 'local' }).catch(() => {});
}

// The client the person is working in. Kept on this device; sent as X-Tenant-Id by api.ts.
const KEY = 'tenant';
const listeners = new Set<() => void>();
export const getTenantId = (): string | null => localStorage.getItem(KEY);
export function setTenantId(id: string): void { localStorage.setItem(KEY, id); listeners.forEach((l) => l()); }
export const subscribeTenant = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// "View as client": a support session opened by platform staff. Kept for this tab only; api.ts refuses every change while it lasts.
export type Viewing = { session_id: string; tenant_id: string; tenant_name: string; expires_at: string };
const VIEW = 'viewing';
const viewers = new Set<() => void>();
export const viewingRaw = (): string | null => sessionStorage.getItem(VIEW);
export function getViewing(): Viewing | null {
  const raw = viewingRaw();
  if (!raw) return null;
  const v = JSON.parse(raw) as Viewing;
  return Date.parse(v.expires_at) > Date.now() ? v : null; // an old session no longer counts
}
export function startViewing(v: Viewing): void { sessionStorage.setItem(VIEW, JSON.stringify(v)); setTenantId(v.tenant_id); viewers.forEach((l) => l()); }
export function stopViewing(): void { sessionStorage.removeItem(VIEW); localStorage.removeItem(KEY); viewers.forEach((l) => l()); listeners.forEach((l) => l()); }
export const subscribeViewing = (l: () => void) => { viewers.add(l); return () => { viewers.delete(l); }; };
