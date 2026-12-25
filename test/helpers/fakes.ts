import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import type { Db } from '../../src/db/client.ts';
import type { Bucket, Deps, Llm } from '../../src/lib/deps.ts';
import { loadEnv } from '../../src/lib/env.ts';

type Session = { userId: string; email: string; aal: 'aal1' | 'aal2' };

// Nothing here touches a network, a phone or a paid API. Test values only.
const ENV = {
  SERVICE: 'web', PUBLIC_WEB_URL: 'https://app.example.test', PUBLIC_VOICE_URL: 'https://voice.example.test', DATABASE_URL: 'postgres://unused',
  DATABASE_DIRECT_URL: 'postgres://unused', SUPABASE_URL: 'https://project.example.test', SUPABASE_ANON_KEY: 'anon-test', SUPABASE_SERVICE_ROLE_KEY: 'service-test',
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), STREAM_SIGNING_KEY: 'stream-test', OPENROUTER_API_KEY: 'or-test', SARVAM_API_KEY: 'sarvam-test', DEEPGRAM_API_KEY: 'dg-test', LOG_LEVEL: 'silent',
};

const absent = <T extends object>(name: string, hint: string): T =>
  new Proxy({}, { get: (_, p) => { throw new Error(`fakeDeps: ${name}.${String(p)} is not faked; ${hint}`); } }) as T;

/** Deps with everything outside the process replaced. The extra `fake` handle is what the tests read and steer. */
export function fakeDeps(over: Partial<Deps> = {}) {
  let t = new Date('2026-12-15T07:00:00Z');
  const files = new Map<string, { data: Buffer; mime: string }>();
  const sessions = new Map<string, Session>();
  const fake = {
    clock: { set: (d: Date) => { t = d; }, advance: (ms: number) => { t = new Date(t.getTime() + ms); } },
    realtime: [] as { topic: string; event: string; payload: unknown }[],
    costs: [] as CostEventIn[],
    /** Replies for Llm.json (a value) and Llm.stream (a string), taken in order. */
    llm: { replies: [] as unknown[], calls: [] as unknown[] },
    passwords: [] as { userId: string; password: string }[],
    signedOut: [] as string[],
    /** A bearer token for a user. aal2 by default, so owner routes work. */
    signIn(userId: string, o: { aal?: 'aal1' | 'aal2'; email?: string } = {}): string {
      const token = `token-${randomUUID()}`;
      sessions.set(token, { userId, email: o.email ?? `${userId}@example.test`, aal: o.aal ?? 'aal2' });
      return token;
    },
  };
  const next = () => { if (!fake.llm.replies.length) throw new Error('fakeDeps: no scripted LLM reply left'); return fake.llm.replies.shift(); };
  const llm: Llm = {
    async *stream(o) {
      fake.llm.calls.push(o);
      if (o.cost.purpose === 'voice_warm') {
        yield '{';
        o.onUsage?.({ in: 10, cached_in: 0, out: 1, model: o.models[0] ?? 'fake', ms: 1, usd_micros: 0 });
        o.onCost?.({
          idempotency_key: `fake:warm:${fake.llm.calls.length}`,
          tenant_id: o.cost.tenantId,
          call_id: o.cost.callId ?? null,
          campaign_id: o.cost.campaignId ?? null,
          agent_id: o.cost.agentId ?? null,
          provider: 'openrouter',
          service: 'llm',
          purpose: 'voice_warm',
          model: o.models[0] ?? 'fake',
          tokens_in: 10,
          tokens_cached: 0,
          tokens_out: 1,
          cost_paise: null,
          usd_micros: 0,
          source: 'estimated',
          raw_amount: 'fake',
          occurred_at: new Date(t).toISOString(),
        });
        return;
      }
      yield String(next());
    },
    async json(o) { fake.llm.calls.push(o); return { value: o.schema.parse(next()) as z.infer<typeof o.schema>, usage: { in: 0, cached_in: 0, out: 0, model: o.models[0] ?? 'fake', ms: 0, usd_micros: 0 } }; },
    async embed(texts) { return texts.map(() => new Float32Array(3)); },
    async generationCost() { return null; },
  };
  const deps: Deps = {
    env: loadEnv(ENV), now: () => new Date(t),
    db: absent<Db>('db', 'pass { db } from makeDb()'),
    llm,
    storage: {
      signUpload: async (b: Bucket, p: string) => ({ url: `memory://${b}/${p}`, expiresAt: new Date(t.getTime() + 7_200_000) }),
      signDownload: async (b, p) => `memory://${b}/${p}`,
      put: async (b, p, data, mime) => { files.set(`${b}/${p}`, { data, mime }); },
      get: async (b, p) => files.get(`${b}/${p}`)?.data ?? null,
      remove: async (b, ps) => { for (const p of ps) files.delete(`${b}/${p}`); },
      list: async (b, dir) => [...files.keys()].filter((k) => k.startsWith(`${b}/${dir}/`)).map((k) => k.slice(b.length + dir.length + 2)),
    },
    realtime: { broadcast: (topic, event, payload) => { fake.realtime.push({ topic, event, payload }); } },
    auth: {
      verify: async (jwt) => sessions.get(jwt) ?? null,
      invite: async (email) => ({ userId: randomUUID(), isNew: !email.endsWith('@known.test') }),
      setPassword: async (userId, password) => { fake.passwords.push({ userId, password }); },
      signOutEverywhere: async (userId) => { fake.signedOut.push(userId); },
    },
    telephony: absent('telephony', 'P2-08 brings fake-plivo'),
    costs: { add: (e) => { fake.costs.push(e); }, flush: async () => {} },
    ...over,
  };
  return Object.assign(deps, { fake });
}
