import { z } from 'zod';
import { connect } from '../src/db/client.ts';
import type { Deps } from '../src/lib/deps.ts';
import { loadEnv } from '../src/lib/env.ts';
import { createSupabase } from '../src/lib/supabase.ts';

/** Invites the address (unless it already has an account) and makes it a platform owner. Asking again, or for someone who is support, is fine. */
export async function createOwner(deps: Pick<Deps, 'db' | 'auth'>, address: string): Promise<{ userId: string; invited: boolean }> {
  const email = address.trim().toLowerCase();
  const [known] = await deps.db.query<{ id: string }>('select id from auth.users where lower(email) = $1', [email]);
  const userId = known?.id ?? (await deps.auth.invite(email, email.split('@')[0]!)).userId;
  await deps.db.query(`insert into platform_admins(user_id, role) values($1, 'owner') on conflict (user_id) do update set role = 'owner'`, [userId]);
  return { userId, invited: !known };
}

if (import.meta.main) {
  const email = z.email().safeParse(process.argv[2]);
  if (!email.success) { console.error('usage: node --env-file=.env scripts/create-owner.ts <email>'); process.exit(1); }
  const env = loadEnv({ SERVICE: 'worker', ...process.env }); // worker: this script needs no web-only settings
  const db = connect(env.DATABASE_URL, { max: 1 });
  try {
    const r = await createOwner({ db, auth: createSupabase(env).auth }, email.data);
    console.log(r.invited ? `Invitation sent to ${email.data}.` : `${email.data} already had an account.`, 'It is now a platform owner. Sign in, then set up the authenticator app: the owner panel needs the second step.');
  } finally {
    await db.close();
  }
}
