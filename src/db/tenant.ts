import type { Db } from './client.ts';

export type Ctx = { userId: string; tenantId: string | null };

/** One transaction as the signed-in user: RLS applies even if a handler forgets a filter. `set local` ends with the transaction. */
export function withTenant<T>(db: Db, ctx: Ctx, fn: (tx: Db) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ sub: ctx.userId, role: 'authenticated', tenant_id: ctx.tenantId });
  return db.tx(async (tx) => {
    await tx.query('set local role authenticated');
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims]);
    return fn(tx);
  });
}
