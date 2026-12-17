import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MemberInvite, MemberList, MemberPatch } from '../../contracts/api.ts';
import { Created, Ok } from '../../contracts/common.ts';
import type { Db } from '../../db/client.ts';
import type { Deps } from '../../lib/deps.ts';
import { AppError } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { assertRoom, inviteMember } from '../auth.ts';
import { route } from '../route.ts';

// Membership rows and emails sit behind the API (04 §1), so these use deps.db with tenant_id written out; `slow` keeps a transaction from being held meanwhile.
async function updateMember(deps: Deps, tenantId: string, userId: string, p: z.infer<typeof MemberPatch>): Promise<void> {
  await deps.db.tx(async (tx) => {
    const admins = await tx.query(`select user_id from memberships where tenant_id = $1 and role = 'admin' and disabled_at is null for update`, [tenantId]);
    const [cur] = await tx.query<{ role: string; disabled_at: Date | null }>('select role, disabled_at from memberships where tenant_id = $1 and user_id = $2 for update', [tenantId, userId]);
    if (!cur) throw new AppError('not_found', 'Not found');
    const role = p.role ?? cur.role;
    const disabled = p.disabled ?? cur.disabled_at !== null;
    const isAdmin = cur.role === 'admin' && cur.disabled_at === null;
    if (isAdmin && (role !== 'admin' || disabled) && admins.length < 2) throw new AppError('conflict', 'A client needs at least one admin. Make someone else an admin first');
    if (cur.disabled_at !== null && !disabled) await assertRoom(tx, tenantId);
    await tx.query(
      `update memberships set role = $3, disabled_at = case when $4::boolean then coalesce(disabled_at, $5::timestamptz) end,
              available_for_transfer = coalesce($6::boolean, available_for_transfer) where tenant_id = $1 and user_id = $2`,
      [tenantId, userId, role, disabled, deps.now(), p.available_for_transfer ?? null]);
    if (disabled) {
      await tx.query(
        `update public.tasks set assigned_to = null where tenant_id = $1 and assigned_to = $2 and status = 'open'`,
        [tenantId, userId]);
    }
  });
}

export const listMembers = (db: Db, tenantId: string) => db.query<z.infer<typeof MemberList>['items'][number]>(
  `select m.user_id, coalesce(u.email, '') as email, coalesce(p.full_name, '') as full_name, p.phone_e164, m.role,
          m.disabled_at is not null as disabled, m.available_for_transfer
     from memberships m join auth.users u on u.id = m.user_id left join user_profiles p on p.user_id = m.user_id
    where m.tenant_id = $1 order by m.created_at, u.email`, [tenantId]);

/** updateMember, then ends the open sessions of someone who was disabled. */
export async function changeMember(deps: Deps, tenantId: string, userId: string, p: z.infer<typeof MemberPatch>): Promise<void> {
  await updateMember(deps, tenantId, userId, p);
  if (p.disabled) {
    // The next request is refused anyway (membership is read every time); this only ends their open sessions, and must not undo the disable if it fails.
    try { await deps.auth.signOutEverywhere(userId); } catch (e) { log.warn({ err: String(e), userId }, 'sign-out of a disabled member failed'); }
  }
}

export function memberRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/members', auth: 'viewer', reply: MemberList, slow: true, handler: async (c) => ({ items: await listMembers(c.deps.db, c.tenantId) }) });

  route(app, { method: 'POST', url: '/api/v1/members', auth: 'admin', body: MemberInvite, reply: Created, slow: true, handler: async (c) => {
    const id = await inviteMember(c.deps, c.tenantId, c.body, c.userId);
    await c.audit('member.invite', id, { role: c.body.role });
    return { id };
  } });

  // Anyone from telecaller up may reach this; only an admin may change roles or disable, or touch another person's availability.
  route(app, { method: 'PATCH', url: '/api/v1/members/:user_id', auth: 'telecaller', params: z.object({ user_id: z.uuid() }), body: MemberPatch, reply: Ok, slow: true, handler: async (c) => {
    const onlyOwnAvailability = c.params.user_id === c.userId && c.body.role === undefined && c.body.disabled === undefined;
    if (c.role !== 'admin' && !onlyOwnAvailability) throw new AppError('forbidden', 'You do not have access to this');
    await changeMember(c.deps, c.tenantId, c.params.user_id, c.body);
    await c.audit('member.update', c.params.user_id, c.body);
    return { ok: true as const };
  } });
}
