import { createClient } from '@supabase/supabase-js';
import type { AuthAdmin, Bucket, Realtime, Storage } from './deps.ts';
import type { Env } from './env.ts';
import { AppError } from './errors.ts';
import { log } from './log.ts';

const UPLOAD_SECONDS = 2 * 3600; // Supabase: signed upload URLs are valid for 2 hours (storage-js createSignedUploadUrl)

// shortcut: not run against a real Supabase project yet (H4: no project exists); the shapes follow the installed SDK types. Check each method once the project is there.
export function createSupabase(env: Env): { storage: Storage; realtime: Realtime; auth: AuthAdmin } {
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const bucket = (b: Bucket) => sb.storage.from(b);
  const must = <T>(r: { data: T | null; error: { message: string } | null }, what: string): T => {
    if (r.error || r.data === null) throw new AppError('provider_error', `Storage ${what} failed: ${r.error?.message ?? 'no data'}`);
    return r.data;
  };

  const storage: Storage = {
    async signUpload(b, path) {
      const r = must(await bucket(b).createSignedUploadUrl(path), 'signUpload');
      return { url: r.signedUrl, expiresAt: new Date(Date.now() + UPLOAD_SECONDS * 1000) };
    },
    async signDownload(b, path, seconds) { return must(await bucket(b).createSignedUrl(path, seconds), 'signDownload').signedUrl; },
    async put(b, path, data, mime) {
      const r = await bucket(b).upload(path, data, { contentType: mime, upsert: true });
      if (r.error) throw new AppError('provider_error', `Storage put failed: ${r.error.message}`);
    },
    async get(b, path) {
      const r = await bucket(b).download(path);
      if (r.error) {
        if (/not found/i.test(r.error.message)) return null;
        throw new AppError('provider_error', `Storage get failed: ${r.error.message}`);
      }
      return Buffer.from(await r.data.arrayBuffer());
    },
    async remove(b, paths) {
      const r = await bucket(b).remove(paths);
      if (r.error) throw new AppError('provider_error', `Storage remove failed: ${r.error.message}`);
    },
    async list(b, folder) { return must(await bucket(b).list(folder, { limit: 1000 }), 'list').map((f) => f.name); },
  };

  // Private channels (06 §5); never throws and never waited for.
  const realtime: Realtime = {
    broadcast(topic, event, payload) {
      const ch = sb.channel(topic, { config: { private: true } });
      ch.httpSend(event, payload)
        .then((r) => { if (!r.success) log.warn({ topic, event, status: r.status }, 'realtime broadcast refused'); })
        .catch((e) => log.warn({ topic, event, err: String(e) }, 'realtime broadcast failed'))
        .finally(() => void sb.removeChannel(ch));
    },
  };

  const auth: AuthAdmin = {
    async verify(jwt) {
      const r = await sb.auth.getClaims(jwt); // checks the signature against the project's JWKS and the expiry
      const c = r.data?.claims;
      if (r.error || !c?.sub) return null;
      return { userId: c.sub, email: c.email ?? '', aal: c.aal === 'aal2' ? 'aal2' : 'aal1' };
    },
    // shortcut: an address that already has an account is not looked up (the SDK has no get-by-email); the call fails and P0-10 decides how to find that user.
    async invite(email, name) {
      const r = await sb.auth.admin.inviteUserByEmail(email, { data: { name }, redirectTo: env.PUBLIC_WEB_URL });
      if (r.error || !r.data.user) throw new AppError('provider_error', `Invite failed: ${r.error?.message ?? 'no user'}`);
      return { userId: r.data.user.id, isNew: true };
    },
    async setPassword(userId, password) {
      const r = await sb.auth.admin.updateUserById(userId, { password });
      if (r.error) throw new AppError('provider_error', `Setting the password failed: ${r.error.message}`);
    },
    // Supabase documents admin.signOut(jwt, scope) only: it needs a session token, not a user id (docs checked 13 Dec 2026). Left unbuilt rather than guessed; see the P0-06 log entry.
    async signOutEverywhere() { throw new AppError('internal_error', 'signOutEverywhere is not built: the Supabase admin API signs out by token, not by user id'); },
  };
  return { storage, realtime, auth };
}
