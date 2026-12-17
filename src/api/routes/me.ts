import type { FastifyInstance } from 'fastify';
import { Me, PasswordSet } from '../../contracts/api.ts';
import { Ok } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

// Both read auth.users, which a signed-in user cannot, so they use deps.db with the caller's own id written out; `slow` keeps a transaction from being held meanwhile.
export function meRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/me', auth: 'user', reply: Me, slow: true, handler: async (c) => {
    const [u] = await c.deps.db.query<{ email: string | null; full_name: string | null; must_change_password: boolean | null; platform_role: 'owner' | 'support' | null }>(
      `select u.email, p.full_name, p.must_change_password, a.role as platform_role from auth.users u
         left join user_profiles p on p.user_id = u.id left join platform_admins a on a.user_id = u.id where u.id = $1`, [c.userId]);
    if (!u) throw new AppError('unauthorized', 'Sign in to continue');
    const memberships = await c.deps.db.query<{ tenant_id: string; tenant_name: string; role: 'admin' | 'supervisor' | 'telecaller' | 'viewer'; status: string; features: string[] }>(
      `select t.id as tenant_id, t.name as tenant_name, m.role, t.status, coalesce(l.features, '{}') as features
         from memberships m join tenants t on t.id = m.tenant_id left join tenant_limits l on l.tenant_id = t.id
        where m.user_id = $1 and m.disabled_at is null order by t.name`, [c.userId]);
    return { user_id: c.userId, email: u.email ?? '', full_name: u.full_name ?? '', must_change_password: u.must_change_password ?? false, platform_role: u.platform_role, memberships };
  } });

  route(app, { method: 'POST', url: '/api/v1/me/password', auth: 'user', body: PasswordSet, reply: Ok, slow: true, handler: async (c) => {
    await c.deps.auth.setPassword(c.userId, c.body.new_password); // first: if clearing the flag fails, the person simply tries again
    await c.deps.db.query('update user_profiles set must_change_password = false where user_id = $1', [c.userId]);
    return { ok: true as const };
  } });
}
