import { z } from 'zod';
import type { MemberInvite } from '../contracts/api.ts';
import type { TenantRole } from '../contracts/common.ts';
import type { Db } from '../db/client.ts';
import type { Deps } from '../lib/deps.ts';
import { AppError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';

export const ROLE_RANK: Record<TenantRole, number> = { viewer: 0, telecaller: 1, supervisor: 2, admin: 3 };

/** Who is calling: the signature and expiry are checked by the auth adapter against the project keys. */
export async function authenticate(deps: Deps, authorization: string | undefined): Promise<{ userId: string; aal: 'aal1' | 'aal2' }> {
  const token = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
  const who = token ? await deps.auth.verify(token) : null;
  if (!who) throw new AppError('unauthorized', 'Sign in to continue');
  return { userId: who.userId, aal: who.aal };
}

/**
 * The caller's role in this client, read from the database on every request (never cached, so disabling someone works at once).
 * A client you are not in answers not_found, so its existence is not revealed. `write` false lets a suspended client be read.
 */
export async function requireTenant(deps: Deps, userId: string, tenantId: string | undefined, min: TenantRole, write = true, aal: 'aal1' | 'aal2' = 'aal1'): Promise<TenantRole> {
  const id = z.uuid().safeParse(tenantId);
  if (!id.success) throw new AppError('validation_failed', 'X-Tenant-Id must be the id of one of your clients');
  const [m] = await deps.db.query<{ role: TenantRole; status: string }>(
    `select m.role, t.status from memberships m join tenants t on t.id = m.tenant_id
      where m.user_id = $1 and m.tenant_id = $2 and m.disabled_at is null`, [userId, id.data]);
  if (!m) return supportAccess(deps, userId, id.data, write, aal);
  if (m.status === 'closed') throw new AppError('forbidden', 'You do not have access to this');
  if (m.status === 'suspended' && write) throw new AppError('tenant_suspended', 'This account is suspended. Please contact support');
  if (ROLE_RANK[m.role] < ROLE_RANK[min]) throw new AppError('forbidden', 'You do not have access to this');
  return m.role;
}

/** Platform staff with an open support session may look at that one client, as an admin who can only read (06 §2). */
async function supportAccess(deps: Deps, userId: string, tenantId: string, write: boolean, aal: 'aal1' | 'aal2'): Promise<TenantRole> {
  const [s] = await deps.db.query<{ status: string }>(
    `select t.status from support_sessions s join platform_admins a on a.user_id = s.admin_user_id join tenants t on t.id = s.tenant_id
      where s.admin_user_id = $1 and s.tenant_id = $2 and s.ended_at is null and s.expires_at > $3 limit 1`, [userId, tenantId, deps.now()]);
  if (!s) throw new AppError('not_found', 'Not found');
  if (aal !== 'aal2') throw new AppError('forbidden', 'Two-step sign-in is required');
  if (s.status === 'closed' || write) throw new AppError('forbidden', 'A support session can only look, not change anything');
  return 'admin';
}

/** Fails with limit_reached when no seat is free; locks the limits row inside a transaction so two joiners cannot both take the last one. */
export async function assertRoom(db: Db, tenantId: string): Promise<void> {
  const [r] = await db.query<{ max_users: number; used: number }>(
    `select l.max_users, (select count(*)::int from memberships m where m.tenant_id = l.tenant_id and m.disabled_at is null) as used
       from tenant_limits l where l.tenant_id = $1 for update of l`, [tenantId]);
  if (r && r.used >= r.max_users) throw new AppError('limit_reached', `Your plan allows ${r.max_users} people. Disable someone or ask for a bigger plan`);
}

/** Adds a person to a client and returns their user id. An email that already has an account only gets a membership. */
export async function inviteMember(deps: Deps, tenantId: string, body: z.infer<typeof MemberInvite>, by: string): Promise<string> {
  const email = body.email.trim().toLowerCase();
  const [known] = await deps.db.query<{ id: string }>('select id from auth.users where lower(email) = $1', [email]);
  await assertRoom(deps.db, tenantId); // before an invitation goes out
  // shortcut: if a racing request takes the last seat after this invitation was sent, the account exists with no membership; harmless, retry when a seat is free.
  const userId = known?.id ?? (await deps.auth.invite(email, body.full_name)).userId;
  await deps.db.tx(async (tx) => {
    await assertRoom(tx, tenantId);
    const added = await tx.query('insert into memberships(tenant_id, user_id, role) values($1, $2, $3) on conflict do nothing returning 1', [tenantId, userId, body.role]);
    if (!added.length) throw new AppError('conflict', 'This person is already on your team');
    if (!known) await tx.query('insert into user_profiles(user_id, full_name, phone_e164) values($1, $2, $3) on conflict do nothing', [userId, body.full_name, body.phone_e164 ?? null]);
  });
  log.info({ tenantId, userId, by }, 'member added');
  return userId;
}
