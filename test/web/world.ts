import type { Page, Route } from '@playwright/test';
// Shared by the browser specs: the signed-in world, with the API and Supabase's auth endpoints faked. Made-up people only.

// Everything outside the browser is faked: the API, and Supabase's auth endpoints. Made-up people only.
export const SB = 'https://sb.example.test';
export const T1 = '11111111-1111-4111-8111-111111111111';
export const T2 = '22222222-2222-4222-8222-222222222222';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub: string, aal: 'aal1' | 'aal2') => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, aal, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, amr: [{ method: 'password', timestamp: 1 }] })}.sig`;

export type Membership = { tenant_id: string; tenant_name: string; role: 'admin' | 'supervisor' | 'telecaller' | 'viewer'; status: string; features: string[] };
export type World = {
  userId: string; email: string; full_name: string; must_change_password: boolean; platform_role: 'owner' | 'support' | null; memberships: Membership[];
  factor: boolean;           // has a verified authenticator
  expired: boolean;          // the API answers 401 until the next sign-in
  seen: { tenant: string | null; path: string }[];
};
export const club = (id: string, name: string, role: Membership['role'] = 'admin'): Membership => ({ tenant_id: id, tenant_name: name, role, status: 'active', features: ['campaigns', 'inbound'] });
export const world = (o: Partial<World> = {}): World => ({ userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'asha@example.test', full_name: 'Asha Rao', must_change_password: false, platform_role: null, memberships: [club(T1, 'Sea View Clinic')], factor: false, expired: false, seen: [], ...o });

export const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

export async function boot(page: Page, w: World) {
  let aal: 'aal1' | 'aal2' = 'aal1';
  const user = () => ({ id: w.userId, aud: 'authenticated', role: 'authenticated', email: w.email, app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z',
    factors: w.factor ? [{ id: 'f1', factor_type: 'totp', status: 'verified', friendly_name: 'phone', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }] : [] });
  const session = () => ({ access_token: jwt(w.userId, aal), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'refresh', user: user() });

  await page.route('**/config.json', (r) => json(r, { supabase_url: SB, supabase_anon_key: 'anon-test', version: 'test' }));
  await page.route(`${SB}/auth/v1/**`, async (r) => {
    const url = new URL(r.request().url());
    const p = url.pathname.replace('/auth/v1', '');
    if (p === '/token' && url.searchParams.get('grant_type') === 'password') {
      const { password } = r.request().postDataJSON() as { password: string };
      if (password === 'wrong-password') return json(r, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400);
      w.expired = false; aal = 'aal1';
      return json(r, session());
    }
    if (p === '/token') return json(r, session());                                         // refresh
    if (p === '/user') return json(r, user());
    if (p === '/logout') return r.fulfill({ status: 204 });
    if (p === '/factors') return json(r, { id: 'f1', type: 'totp', friendly_name: 'phone', totp: { qr_code: "data:image/svg+xml;utf-8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'/>", secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' } });
    if (p === '/factors/f1/challenge') return json(r, { id: 'c1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 });
    if (p === '/factors/f1/verify') {
      const { code } = r.request().postDataJSON() as { code: string };
      if (code !== '123456') return json(r, { code: 422, error_code: 'mfa_verification_failed', msg: 'Invalid TOTP code entered' }, 422);
      aal = 'aal2'; w.factor = true;
      return json(r, session());
    }
    return json(r, { msg: `unfaked ${p}` }, 404);
  });
  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    w.seen.push({ tenant: r.request().headers()['x-tenant-id'] ?? null, path: u.pathname });
    if (w.expired) return json(r, { error: { code: 'unauthorized', message: 'Sign in to continue', request_id: 'r1' } }, 401);
    if (u.pathname === '/api/v1/me' && r.request().method() === 'GET') {
      return json(r, { user_id: w.userId, email: w.email, full_name: w.full_name, must_change_password: w.must_change_password, platform_role: w.platform_role, memberships: w.memberships });
    }
    if (u.pathname === '/api/v1/me/password') {
      const { new_password } = r.request().postDataJSON() as { new_password: string };
      if (new_password.length < 12) return json(r, { error: { code: 'validation_failed', message: 'Some fields are not valid', request_id: 'r2' } }, 422);
      w.must_change_password = false;
      return json(r, { ok: true });
    }
    return json(r, { error: { code: 'not_found', message: 'Not found', request_id: 'r3' } }, 404);
  });
}

export async function signIn(page: Page, password = 'correct horse battery') {
  await page.getByLabel('Email').fill('asha@example.test');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

