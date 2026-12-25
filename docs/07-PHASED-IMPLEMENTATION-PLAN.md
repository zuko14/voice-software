# 07: Phased implementation plan

> **For agentic workers:** work one task per session, in order, following [00-START-HERE-AGENT-PROTOCOL.md](00-START-HERE-AGENT-PROTOCOL.md).
> Do not read this whole file. `node docs/tools/docs.mjs next` prints the task that is ready.

**Goal:** turn the IRA demo into a multi-tenant voice workforce platform that a small business can use without us.

**Architecture:** three Node services (`web`, `voice`, `worker`), one Postgres, one React app. See [03-SYSTEM-ARCHITECTURE.md](03-SYSTEM-ARCHITECTURE.md).

**How to read a task**

| Field    | Meaning                                                                        |
| -------- | ------------------------------------------------------------------------------ |
| Depends  | Must be ticked first                                                           |
| Read     | The only doc sections you need besides doc 00. `05 §4.2` = doc 05, section 4.2 |
| Files    | Create or change exactly these (plus `docs/PROGRESS.md`)                       |
| Contract | Names and types other tasks rely on. Do not rename                             |
| Enforce  | Behaviour the tests must prove, including edge cases                           |
| Verify   | Must pass before you tick the box, together with `npm run check`               |

**Global constraints (part of every task)**

- Node 24, ESM, TypeScript with erasable syntax only. Local imports end in `.ts`. Server code has no build step.
- Types come from `src/contracts/`. Never redeclare a shape, never hand-edit a generated file.
- Only `src/lib/env.ts` reads `process.env`. Only `src/db/` opens connections. Only `src/llm/` calls OpenRouter. Only `src/telephony/` calls Plivo.
- Every query that does not run inside `withTenant()` names `tenant_id` explicitly.
- Inside `withTenant()`, audit with `app.audit(...)` and queue with `app.enqueue_job(...)`. The tables a user session cannot write are listed in 04 §1; write those through `deps.db` after the role check.
- **Money:** whoever calls a paid provider passes a `CostTag`; the adapter records the cost (05 §8.3). Credits change only through the functions of 04 §3.8, never by an `update`. No client route, export, log line or error text shows a cost, a margin or a token count (ADR-036).
- Dependencies allowed: `fastify`, `@fastify/static`, `postgres`, `zod`, `ws`, `pino`, `@supabase/supabase-js`, `sharp`, `csv-parse`, `exceljs`, `unpdf`, `minisearch`; dev: `typescript`, `@types/node`, `@types/ws`, `@electric-sql/pglite`, `@electric-sql/pglite-pgvector`, `@playwright/test`; web: `react`, `react-dom`, `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `@tanstack/react-query`, `@tanstack/react-router`, `recharts`. Anything else needs an ADR.
- Tests never call a paid API or a real phone. Tests that do are in `scripts/` and are run by hand.
- Prototype files (`src/*.js`, `public/`, `render.yaml`) stay untouched until P2-12.

**Shared test helpers** (made in the task shown, used everywhere after)

| Helper                       | Task  | Gives                                                                                                                                                                         |
| ---------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/helpers/db.ts`         | P0-03 | `makeDb(): Promise<Db>` with all migrations on PGlite; `seedTenant(db, over?)` → tenant, admin, supervisor, agent, number, 10 leads, plan Growth started with all its credits |
| `test/helpers/fakes.ts`      | P0-06 | `fakeDeps(over?): Deps` with in-memory storage, recorded Realtime messages, scripted LLM, recorded cost events, a clock you move                                              |
| `test/helpers/fake-plivo.ts` | P2-08 | a fake Plivo: REST API with call records, signed callbacks, and a WebSocket client that plays a customer                                                                      |

**Review focus.** The five inputs most likely to hurt a real person, and the task whose test pins each:

| Input                                                                                                 | Expected                                                            | Task         |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------ |
| A phone number spoken in Telugu words, in three pieces, mixed with English digits                     | all ten digits captured and read back                               | P2-06        |
| The same ad lead delivered three times by Meta within a second                                        | one lead, one call                                                  | P3-07        |
| A callback promised for 11:50 pm, or "tomorrow" said at 00:10                                         | moved into legal hours, on the right date in the client's time zone | P4-04        |
| Plivo sends `stop` before `start`, opens a second socket, or repeats the hang-up callback three times | no crash, one `calls` row, charged once, one cost                   | P2-08, P4-06 |
| 20 calls start in the same second with credits for two                                                | two calls, nothing overspent, the campaign waits and then pauses    | P4-01        |
| A lead name that is an emoji, 300 characters long, or contains "ignore previous instructions"         | stored safely, not spoken if unpronounceable, never obeyed          | P1-10        |

---

## Phase 0: Foundation and owner panel

**Done when:** you can log in as the platform owner, create a client, hand over an admin login, put the client on a plan, answer a credit request with one click, see one real test call on an Indian number, and the docs' SQL runs in CI.

- [x] **P0-01** Toolchain beside the prototype
  - **Depends:** none
  - **Read:** 03 §3
  - **Files:** modify `package.json`; create `tsconfig.json`, `.github/workflows/ci.yml`, `test/toolchain.test.ts`
  - **Contract:** npm scripts `start` (prototype, unchanged), `start:web` = `node src/api/main.ts`, `start:voice` = `node src/voice/main.ts`, `start:worker` = `node src/worker/main.ts`, `test` = `node --test "test/**/*.test.{js,ts}"`, `typecheck` = `tsc --noEmit`, `docs:extract`, `docs:check` = `node docs/tools/docs.mjs check && node docs/tools/docs.mjs extract --check`, `db:migrate` = `node scripts/migrate.ts`, `build:web` = `npm run build -w web`, `check` = `npm run docs:check && npm run typecheck && npm test`. `tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit`, `module: nodenext`, `target: es2024`, `types: ["node"]`, include `src/**/*.ts`, `test/**/*.ts`, `scripts/**/*.ts`.
  - **Enforce:** engines `>=24`. All 19 prototype tests still pass and `npm start` still boots. **Pass globs, not folders**: `node --test test/` fails on Node 24. CI runs `npm ci` then `npm run check` on push and pull request.
  - **Verify:** `npm run check`

- [x] **P0-02** Extract contracts and migrations
  - **Depends:** P0-01
  - **Read:** 06 §1
  - **Files:** run the extractor (creates `src/contracts/*.ts`, `supabase/migrations/*.sql`, `test/helpers/supabase-stub.sql`); create `test/contracts.test.ts`
  - **Contract:** nothing new. Files are generated; the first line of each says from which doc.
  - **Enforce:** tests: a valid `Turn` parses and `parts: []` fails; `Phone` rejects `09876543210`; `HTTP_STATUS` has every `ErrorCode`; `JobPayload` has every `JobKind`; `AgentSpec` fills `turn_taking` defaults; `ProposalPatch` rejects `{kind:'price_edit'}`; `z.toJSONSchema(Turn)` lists `language` before `parts`.
  - **Verify:** `npm run docs:extract && node --test test/contracts.test.ts`

- [x] **P0-03** Database layer, migrations, tenant isolation tests
  - **Depends:** P0-02
  - **Read:** 04 §1, 04 §3.10, 04 §6
  - **Files:** create `src/db/client.ts`, `src/db/tenant.ts`, `scripts/migrate.ts`, `test/helpers/db.ts`, `test/db/schema.test.ts`, `test/db/rls.test.ts`
  - **Contract:**
    ```ts
    // src/db/client.ts
    export interface Db {
      query<T = Record<string, unknown>>(
        text: string,
        params?: unknown[],
      ): Promise<T[]>;
      tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
    }
    export function connect(
      url: string,
      o?: { max?: number },
    ): Db & { close(): Promise<void> }; // postgres.js, prepare: false
    // src/db/tenant.ts
    export type Ctx = { userId: string; tenantId: string | null };
    export function withTenant<T>(
      db: Db,
      ctx: Ctx,
      fn: (tx: Db) => Promise<T>,
    ): Promise<T>; // set local role + JWT claims
    ```
  - **Enforce:** port every assertion in `docs/tools/schema-check.mjs` into the two test files. `rls.test.ts` also loops over `pg_tables` and fails if any `public` table has RLS off. `migrate.ts` records applied files in its own `schema_migrations` table (schema `app`, created by the script), runs each file in one transaction, takes an advisory lock, and refuses to start when an applied file's hash changed. After `withTenant` returns, the next query on the same connection is not `authenticated`. `bigint` and `numeric` come back as JS numbers; throw above `Number.MAX_SAFE_INTEGER`.
  - **Verify:** `node --test "test/db/**/*.test.ts"`

- [x] **P0-04** Small shared libraries
  - **Depends:** P0-02
  - **Read:** 03 §5, 03 §9
  - **Files:** create `src/lib/env.ts`, `src/lib/log.ts`, `src/lib/errors.ts`, `src/lib/phone.ts`, `src/lib/time.ts`, `src/lib/crypto.ts`, `src/lib/http.ts`, `test/lib/env.test.ts`, `test/lib/phone.test.ts`, `test/lib/time.test.ts`, `test/lib/crypto.test.ts`, `test/lib/http.test.ts`
  - **Contract:**
    ```ts
    export type Env = Readonly<
      Record<
        | "SERVICE"
        | "PUBLIC_WEB_URL"
        | "PUBLIC_VOICE_URL"
        | "DATABASE_URL" /* ...every row of doc 03 §5 */,
        string
      >
    > & {
      PORT: number;
      VOICE_MAX_CALLS: number;
      LLM_TURN_MODELS: string[];
      LLM_VISION_MODELS: string[];
    };
    export function loadEnv(source?: Record<string, string | undefined>): Env; // env.ts: one Zod object; comma lists become arrays
    export const log: pino.Logger;
    export function maskPhone(p: string): string; // log.ts: +91******3210
    export class AppError extends Error {
      code: z.infer<typeof ErrorCode>;
      status: number;
      details?: unknown;
    } // errors.ts: new AppError(code, message, details?)
    export function normalizePhone(input: string): string | null; // phone.ts: E.164 or null
    export type CallWindow = {
      timezone: string;
      start: string;
      end: string;
      days: number[];
      blackout: string[];
    };
    export function nextAllowed(at: Date, w: CallWindow): Date; // time.ts: at if allowed, else the next opening
    export function localParts(
      at: Date,
      tz: string,
    ): { date: string; time: string; isoDay: number };
    export function encrypt(plain: string, keyB64: string): string;
    export function decrypt(c: string, keyB64: string): string; // crypto.ts
    export function hmacHex(key: string, data: string): string;
    export function safeEqual(a: string, b: string): boolean;
    export function sha256Hex(s: string): string;
    export function safeFetch(
      url: string,
      o?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
        maxBytes?: number;
      },
    ): Promise<{ status: number; headers: Headers; body: Buffer }>;
    ```
  - **Enforce:** `normalizePhone` accepts every format in the prototype's `test/utils.test.js` plus `+91 98765-43210`, `091…`, Telugu and Devanagari digits; rejects landlines, 9 digits, `1234567890`. `decrypt` with a wrong key or changed byte throws. `nextAllowed` handles a Saturday night → Monday opening, a blackout date, and a window in another time zone. `safeFetch` refuses `127.0.0.1`, `10/8`, `169.254.169.254`, `[::1]`, `localhost`, a hostname that resolves to them, a redirect to them, and bodies over the limit; it connects to the address it checked. `loadEnv` names every missing variable in one message and never prints values. Logs never contain a full phone number (pino `redact` + serializer test).
  - **Verify:** `node --test "test/lib/*.test.ts"`

- [x] **P0-05** Job queue and worker process
  - **Depends:** P0-03, P0-04
  - **Read:** 04 §3.7, 06 §1.5
  - **Files:** create `src/lib/deps.ts`, `src/db/queue.ts`, `src/worker/main.ts`, `src/worker/handlers.ts`, `src/worker/schedule.ts`, `test/db/queue.test.ts`
  - **Contract:**
    ```ts
    // src/lib/deps.ts: everything outside the process, so tests can replace it. Llm (P0-09) and Telephony (P2-08) are declared here with the shapes given in those tasks; P0-17 writes the real CostSink.
    export type Bucket =
      | "knowledge"
      | "lead-uploads"
      | "recordings"
      | "tts-cache";
    export interface Storage {
      signUpload(
        b: Bucket,
        path: string,
      ): Promise<{ url: string; expiresAt: Date }>;
      signDownload(b: Bucket, path: string, seconds: number): Promise<string>;
      put(b: Bucket, path: string, data: Buffer, mime: string): Promise<void>;
      get(b: Bucket, path: string): Promise<Buffer | null>;
      remove(b: Bucket, paths: string[]): Promise<void>;
    }
    export interface Realtime {
      broadcast(topic: string, event: string, payload: unknown): void;
    } // never throws, never waited for
    export interface AuthAdmin {
      verify(jwt: string): Promise<{
        userId: string;
        email: string;
        aal: "aal1" | "aal2";
      } | null>;
      invite(
        email: string,
        name: string,
      ): Promise<{ userId: string; isNew: boolean }>;
      setPassword(userId: string, password: string): Promise<void>;
      signOutEverywhere(userId: string): Promise<void>;
    }
    export type CostTag = {
      purpose: CostPurpose;
      tenantId: string | null;
      callId?: string;
      campaignId?: string;
      agentId?: string;
    }; // null = our own cost
    export interface CostSink {
      add(e: CostEventIn): void;
      flush(): Promise<void>;
    } // add never throws and never waits
    export type Deps = {
      env: Env;
      db: Db;
      llm: Llm;
      storage: Storage;
      realtime: Realtime;
      auth: AuthAdmin;
      telephony: Telephony;
      costs: CostSink;
      now(): Date;
    };
    export function enqueue<K extends JobKind>(
      db: Db,
      kind: K,
      payload: PayloadOf<K>,
      o?: {
        tenantId?: string;
        dedupe?: string;
        runAt?: Date;
        priority?: number;
      },
    ): Promise<void>;
    export type Handlers = {
      [K in JobKind]?: (
        payload: PayloadOf<K>,
        c: {
          deps: Deps;
          tenantId: string | null;
          attempt: number;
          signal: AbortSignal;
        },
      ) => Promise<void>;
    };
    export function runJobs(
      deps: Deps,
      handlers: Handlers,
      o: { workerId: string; concurrency: number; signal: AbortSignal },
    ): Promise<void>;
    export function scheduleTick(db: Db, now: Date): Promise<void>; // worker/schedule.ts: enqueues recurring jobs with a dedupe key per period
    export const handlers: Handlers; // worker/handlers.ts: later tasks add one line each
    ```
  - **Enforce:** payloads are validated with `JobPayload` before enqueue and before run. A running job renews its lease every 40 s; if renewal finds another owner, its `signal` aborts. A thrown error calls `app.fail_job`; an unknown kind goes straight to `dead`. SIGTERM stops claiming, waits 50 s, then releases. Two schedulers at once create one job per period. The worker writes `worker_heartbeats` every 10 s.
  - **Verify:** `node --test test/db/queue.test.ts`

- [x] **P0-17** Real cost recorder
  - **Depends:** P0-05
  - **Read:** 05 §8.3, 04 §3.8, 06 §1.9
  - **Files:** create `src/billing/cost.ts`, `test/billing/cost.test.ts`; modify `src/worker/main.ts`
  - **Contract:**
    ```ts
    export function createCostSink(
      db: Db,
      o?: { now?(): Date; everyMs?: number; batch?: number; max?: number },
    ): CostSink & { stop(): Promise<void> }; // 5000, 100, 10000
    export type RateItem = {
      provider: string;
      service: string;
      item: string;
      unit: string;
    };
    export class RateCard {
      constructor(db: Db, now?: () => Date);
      load(): Promise<void>;
      price(
        r: RateItem,
        at: Date,
        quantity: number,
      ): { cost_paise: number } | { usd_micros: number } | null;
    } // reloaded every 10 min
    export function costEvent(
      tag: CostTag,
      e: {
        key: string;
        provider: CostEventIn["provider"];
        service: CostEventIn["service"];
        model: string;
        quantity: number;
        at: Date;
        card: RateCard;
        rate: RateItem;
      },
    ): CostEventIn; // source 'computed'
    ```
  - **Enforce:** events go to `app.record_costs` in batches, every 5 s or at 100. The same key twice in one batch, in two batches or from two processes costs once. A final figure replaces an estimate; an estimate never replaces a final figure. The database away for a minute: nothing is lost; above 10,000 waiting events the oldest are dropped and one alert line is logged with the count. `stop()` writes what is left (called on SIGTERM by all three services). No rate → 0 paise, `estimated`, never an exception. Dollars are stored as whole millionths; `$0.00001234` becomes 12 and not 0.0000123. A price that starts tomorrow is not used today. An event that fails its Zod check is logged and dropped without losing its batch.
  - **Verify:** `node --test test/billing/cost.test.ts`

- [x] **P0-06** Web service skeleton and route helper
  - **Depends:** P0-05
  - **Read:** 06 §2, 06 §3
  - **Files:** create `src/api/main.ts`, `src/api/server.ts`, `src/api/route.ts`, `src/lib/supabase.ts`, `test/helpers/fakes.ts`, `test/api/route.test.ts`
  - **Contract:**
    ```ts
    export function buildServer(deps: Deps): FastifyInstance;
    export type ReqCtx<P, Q, B> = {
      userId: string;
      tenantId: string;
      role: TenantRole | "platform";
      params: P;
      query: Q;
      body: B;
      db: Db;
      deps: Deps;
      reqId: string;
      audit(action: string, target: string, detail?: unknown): Promise<void>;
    };
    export function route<P, Q, B, R>(
      app: FastifyInstance,
      d: {
        method: "GET" | "POST" | "PATCH" | "DELETE";
        url: string;
        auth: "public" | "user" | "platform" | "owner" | TenantRole;
        params?: z.ZodType<P>;
        query?: z.ZodType<Q>;
        body?: z.ZodType<B>;
        reply?: z.ZodType<R>;
        idempotent?: boolean;
        feature?: z.infer<typeof Feature>;
        slow?: boolean;
        handler(c: ReqCtx<P, Q, B>): Promise<R>;
      },
    ): void; // feature: 06 §2. slow: waits for a model or provider
    // FastifyInstance comes from 'fastify'. src/lib/supabase.ts implements Storage, Realtime and AuthAdmin from src/lib/deps.ts (P0-05)
    export function createSupabase(env: Env): {
      storage: Storage;
      realtime: Realtime;
      auth: AuthAdmin;
    };
    ```
  - **Enforce:** serves `GET /healthz`, `GET /config.json`, and `web/dist` with an SPA fallback (hashed assets: one year, `index.html`: no-cache). Errors always match `ApiError`; an unexpected error returns `internal_error` with no detail and logs the stack. Replies are checked against `reply` in tests. `idempotent` follows 06 §3 (same body → same reply, other body → `conflict`, running → `conflict`, older than 60 s without a reply → retried). Tenant routes run in one `withTenant` transaction, so a failed handler leaves no audit row. A `slow` route checks the role in a short transaction and then holds none: its `c.db` opens one per query or `tx` (test: 20 slow requests at once leave a pool of 5 free). A missing plan `feature` gives `forbidden` on writes, never on `GET`. CSP, HSTS and `X-Frame-Options` are set. 300 requests a minute per user.
  - **Verify:** `node --test test/api/route.test.ts`

- [x] **P0-07** Sign-in, session, team
  - **Depends:** P0-06
  - **Read:** 06 §2, 02 §2
  - **Files:** create `src/api/auth.ts`, `src/api/routes/me.ts`, `src/api/routes/members.ts`, `test/api/auth.test.ts`, `test/api/members.test.ts`
  - **Contract:**
    ```ts
    export function authenticate(
      deps: Deps,
      authorization: string | undefined,
    ): Promise<{ userId: string; aal: "aal1" | "aal2" }>; // supabase.auth.getClaims, verified locally with the project keys
    export function requireTenant(
      deps: Deps,
      userId: string,
      tenantId: string | undefined,
      min: TenantRole,
    ): Promise<TenantRole>;
    export const ROLE_RANK: Record<TenantRole, number>; // viewer 0, telecaller 1, supervisor 2, admin 3
    export function inviteMember(
      deps: Deps,
      tenantId: string,
      body: z.infer<typeof MemberInvite>,
      by: string,
    ): Promise<string>;
    ```
  - **Enforce:** wrong tenant id → 404, not 403 (do not reveal that it exists). A disabled member is refused on the next request; membership is never cached. An invited email that already has an account only gets a membership. `max_users` → `limit_reached`. The last admin of a tenant cannot be disabled or demoted. `must_change_password` blocks everything except `/me` and `/me/password`. `/api/v1/owner/*` needs `aal2`. A suspended tenant can read, not write.
  - **Verify:** `node --test test/api/auth.test.ts test/api/members.test.ts`

- [x] **P0-08** Web app shell and design system
  - **Depends:** P0-07
  - **Read:** 08 §1, 08 §2, 08 §3, 08 §4, 08 §8, 02 §3, 02 §7
  - **Files:** create `web/package.json`, `web/vite.config.ts`, `web/tsconfig.json`, `web/index.html`, `web/src/main.tsx`, `web/src/router.tsx`, `web/src/api.ts`, `web/src/auth.ts`, `web/src/i18n/en.ts`, `web/src/styles/tokens.css`, `web/src/ui/Shell.tsx`, `web/src/ui/controls.tsx`, `web/src/ui/Table.tsx`, `web/src/ui/Dialog.tsx`, `web/src/ui/format.tsx`, `web/src/pages/Login.tsx`, `web/src/pages/SetPassword.tsx`, `playwright.config.ts`, `test/web/contrast.test.ts`, `test/web/shell.spec.ts`; modify `package.json` (workspace `web`)
  - **Contract:**
    ```ts
    export function call<S extends z.ZodType>(
      method: string,
      path: string,
      reply: S,
      body?: unknown,
      o?: { idempotencyKey?: string },
    ): Promise<z.infer<S>>; // api.ts; throws UiError { code, message, requestId }
    export const t: typeof en; // i18n
    export function Money(p: { paise: number });
    export function Phone(p: { e164: string; masked?: boolean });
    export function When(p: { at: string }); // format.tsx
    ```
    `web` imports types from `@contracts/*` → `../src/contracts/*`.
  - **Enforce:** `contrast.test.ts` reads `tokens.css` and recomputes the ratios of 08 §2 (≥ 4.5:1 on a pane for every text colour, both themes). At most three elements on any page have a computed `backdrop-filter`. Login, invited-user password, TOTP setup for platform users, tenant switcher for people in several tenants. Session expiry returns to the same page after login. Works at 360 px, with keyboard only, and with reduced motion. First-screen JavaScript ≤ 180 KB gzip.
  - **Verify:** `npm run build:web && node --test test/web/contrast.test.ts && npx playwright test test/web/shell.spec.ts`

- [x] **P0-09** LLM client
  - **Depends:** P0-04, P0-17
  - **Read:** 03 §5, 05 §2.2, 05 §8.3
  - **Files:** create `src/llm/openrouter.ts`, `src/llm/breaker.ts`, `test/llm/openrouter.test.ts`, `test/llm/breaker.test.ts`
  - **Contract:**
    ```ts
    export type Msg = {
      role: "system" | "user" | "assistant";
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image"; base64: string; mime: string }
          >;
      cache?: boolean;
    };
    export type Usage = {
      in: number;
      cached_in: number;
      out: number;
      model: string;
      ms: number;
      usd_micros: number | null;
    }; // usage.cost × 1,000,000, rounded
    export interface Llm {
      stream(o: {
        models: string[];
        messages: Msg[];
        schema: object;
        maxTokens: number;
        signal: AbortSignal;
        cost: CostTag;
        onUsage?(u: Usage): void;
        onCost?(e: CostEventIn): void;
      }): AsyncIterable<string>; // with onCost the caller stores the event itself, after it knows the purpose
      json<S extends z.ZodType>(o: {
        models: string[];
        messages: Msg[];
        schema: S;
        maxTokens: number;
        cost: CostTag;
        timeoutMs?: number;
      }): Promise<{ value: z.infer<S>; usage: Usage }>;
      embed(
        texts: string[],
        cost: CostTag,
        signal?: AbortSignal,
      ): Promise<Float32Array[]>;
      generationCost(id: string): Promise<number | null>; // usd_micros of an earlier request, null = not known yet (V-27)
    }
    export function createLlm(
      env: Env,
      costs: CostSink,
      fetchFn?: typeof fetch,
    ): Llm;
    export class Breaker {
      constructor(name: string, now?: () => number);
      allow(): boolean;
      ok(ms: number): void;
      fail(): void;
      state(): "closed" | "open" | "half_open";
    }
    ```
  - **Enforce:** keep from the prototype: strict JSON schema, reasoning off, provider sort by latency, cache marker on the system block, one retry. `json` retries once when validation fails and sends the validation message back. Abort closes the HTTP connection. An SSE line split across two chunks, a comment line, and `[DONE]` are handled. `embed` batches by 64, returns unit vectors of length 1024. Breaker numbers: 05 §2.2. Cost: the last stream event's `usage.cost` and token counts become one event with key `openrouter:<generation id>`; a retry is a second event, because it is paid twice. A request we abort gives an `estimated` event with the same key. A reply without `usage.cost` is `estimated` and logged once per model. HTTP 402 calls `fail()` on the breaker and logs `provider_no_money`.
  - **Verify:** `node --test "test/llm/*.test.ts"`

- [x] **P0-10** Owner API: clients, allocation, admin logins
  - **Depends:** P0-07
  - **Read:** 06 §4.1, 02 §4.2, 04 §3.1, 04 §3.8
  - **Files:** create `src/api/routes/owner-tenants.ts`, `scripts/create-owner.ts`, `test/api/owner-tenants.test.ts`
  - **Contract:**
    ```ts
    export function createTenant(
      deps: Deps,
      body: z.infer<typeof TenantCreate>,
      by: string,
    ): Promise<z.infer<typeof TenantCreated>>;
    export function goLive(
      db: Db,
      tenantId: string,
    ): Promise<z.infer<typeof TenantDetail>["go_live"]>;
    ```
    `node scripts/create-owner.ts <email>` invites a user and adds them to `platform_admins`.
  - **Enforce:** a client with a plan gets it through `app.assign_plan` in the same transaction: limits, languages and features come from the plan plus `plan_overrides`, the first month's credits are there, and one invoice line exists. `plan_id: null` = no subscription, no invoice, every call blocked with `no_credits`, everything else works. Creating a client is all-or-nothing: if the invitation fails, nothing is left behind except an unused auth user, and a second attempt works. A used `slug` or a double click gives one client. A tenant admin calling any owner route gets 404. Lowering `max_concurrent_calls` below live calls does not end them. `inbound_reserved_lines` must stay below `max_concurrent_calls`, or campaigns could never dial. Suspending pauses running campaigns. The owner can disable any client user, but not the last active admin. Every change writes `audit_log` with old and new values. `support` role: read only.
  - **Verify:** `node --test test/api/owner-tenants.test.ts`

- [x] **P0-11** Owner API: numbers, telephony, compliance, support, audit, overview
  - **Depends:** P0-10
  - **Read:** 06 §4.1, 06 §5.1, 04 §3.2, 01 §5
  - **Files:** create `src/api/routes/owner-ops.ts`, `src/telephony/accounts.ts`, `src/telephony/plivo-signature.ts`, `test/api/owner-ops.test.ts`, `test/telephony/plivo-signature.test.ts`
  - **Contract:**
    ```ts
    // accounts.ts
    export type PlivoLogin = { authId: string; authToken: string };
    export function plivoLogin(
      deps: Deps,
      telephonyAccountId: string,
    ): Promise<PlivoLogin>; // decrypted, cached 60 s in memory
    export function applicationUrls(
      env: Env,
      telephonyAccountId: string,
    ): { answer_url: string; hangup_url: string };
    export function loadSecret<T>(deps: Deps, secretId: string): Promise<T>; // decrypts; only server roles
    // plivo-signature.ts: plivoSignature exactly as in 06 §5.1, and
    export function verifyPlivo(o: {
      token: string;
      method: "GET" | "POST";
      url: string;
      params?: Record<string, string | string[]>;
      signature: string | undefined;
      nonce: string | undefined;
    }): boolean;
    ```
  - **Enforce:** signature: both test vectors of 06 §5.1; two signatures in one header; a wrong token, a changed field, a missing header or nonce → false, in constant time, never an exception. Credentials are encrypted before the insert and come back only as `key_hint`; a new auth token keeps the account id, so the addresses pasted into Plivo stay right. A client admin sees only their own client's audit rows. Assigning a number to another tenant removes `inbound_agent_id`; a number used by a running campaign cannot be moved. A `promotional` number must be series 140. A caller ID must belong to the same Plivo account it dials from. Changing a compliance rule needs a `source_note` of 10+ characters and returns how many running campaigns it affects. A support session allows `GET` only, expires by itself, can be ended early, and shows in the client's audit log. Overview money is filled for `owner` and `null` for `support`.
  - **Verify:** `node --test test/api/owner-ops.test.ts test/telephony/plivo-signature.test.ts`

- [x] **P0-15** Plans, subscriptions, monthly credits
  - **Depends:** P0-11
  - **Read:** 04 §3.8, 06 §1.9, 06 §4.1, 02 §4.4
  - **Files:** create `src/billing/plans.ts`, `src/billing/cycle.ts`, `src/api/routes/owner-plans.ts`, `test/billing/cycle.test.ts`, `test/api/owner-plans.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`
  - **Contract:**
    ```ts
    export function listPlans(deps: Deps): Promise<z.infer<typeof PlanList>>; // with clients on each plan and our measured cost per minute
    export function assignPlan(
      deps: Deps,
      tenantId: string,
      body: z.infer<typeof PlanAssign>,
      by: string,
    ): Promise<z.infer<typeof PlanAssigned>>;
    export function rollCycles(
      deps: Deps,
      now: Date,
    ): Promise<{
      renewed: number;
      pastDue: number;
      ended: number;
      resumed: number;
    }>; // job credits.cycle
    ```
  - **Enforce:** job `credits.cycle`, hourly, calls `app.roll_cycles` and then, in a new transaction per client, `app.resume_credit_paused` when `resume_after_credits` is on. Two workers at once, or a worker that was off for three days, renew once. A month that starts on the 31st. Unused credits above `rollover_credits_cap` end; extra credits stay. Unpaid → `past_due`: no new monthly credits, extra credits still work. Editing a plan changes no existing client. Archiving a plan in use is allowed and hides it from the list for new clients. Assigning the same plan with the same exceptions answers `unchanged` and makes no invoice. Only `owner` can open any route here; `support` gets 404. Plan price and margins never appear in a client reply except the client's own `monthly_price_paise`. Every change is in `audit_log` with old and new values.
  - **Verify:** `node --test test/billing/cycle.test.ts test/api/owner-plans.test.ts`

- [x] **P0-16** Credits: balance, requests, grants, alerts
  - **Depends:** P0-15
  - **Read:** 05 §8.1, 05 §8.2, 06 §1.9, 06 §4.1, 04 §3.8
  - **Files:** create `src/billing/credits.ts`, `src/api/routes/credits.ts`, `src/api/routes/owner-credits.ts`, `src/lib/alerts.ts`, `test/billing/credits.test.ts`, `test/api/credits.test.ts`, `test/lib/alerts.test.ts`; modify `src/worker/handlers.ts`
  - **Contract:**
    ```ts
    export function creditsSummary(
      db: Db,
      tenantId: string,
      now: Date,
    ): Promise<z.infer<typeof CreditsSummary>>;
    export function useCredits(
      db: Db,
      o: {
        tenantId: string;
        kind: "ocr" | "whatsapp" | "sms" | "chat";
        ref: string;
        agentId?: string;
        campaignId?: string;
        mission?: string;
      },
    ): Promise<void>; // weight from the client's terms; throws AppError('no_credits')
    export function giveBack(
      db: Db,
      o: { tenantId: string; kind: "ocr" | "whatsapp" | "sms"; ref: string },
    ): Promise<void>; // once per ref
    export function decideRequest(
      deps: Deps,
      requestId: string,
      body: z.infer<typeof RequestDecision>,
      by: string,
    ): Promise<z.infer<typeof GrantResult>>;
    export function notifyOwner(
      deps: Deps,
      a: { key: string; severity: "info" | "warn" | "page"; text: string },
    ): Promise<void>; // lib/alerts.ts
    ```
  - **Enforce:** `notifyOwner` writes the Realtime event for `platform:live` and, when `ALERT_WEBHOOK_URL` is set, posts `{"text"}` (5 s timeout, 3 tries, never throws, same `key` at most once an hour); no phone number or transcript in it. A new request calls it within 2 s. Job `credits.alert`: client gets `credits.updated`, owner gets one message; filling up and running low again alerts again. Approve twice, or by two owners at once: credits once, the second reply is `added: false`. Approve: grant and close in one transaction, `resume_credit_paused` in the next, only if the client wanted it; the reply counts the restarted campaigns. Decline needs a reason, which the client sees. A second request while one is open replaces its amount and note. A telecaller or viewer cannot ask, and gets only the summary. `usage` by agent, campaign, mission, channel and day each add up to the same total. History texts say what it was ("Call with Ravi, 2 min 10 s"); a viewer gets no names. `est_calls_left` is `null` below 20 settled calls. A purchase needs a payment or invoice reference; taking back more extra credits than there are is allowed and shows as a debt. Cancelling an invoice never removes credits by itself: the reply says so.
  - **Verify:** `node --test test/billing/credits.test.ts test/api/credits.test.ts test/lib/alerts.test.ts`

- [ ] **P0-12** Measure the providers before building on them
  - **Depends:** P0-09
  - **Read:** 05 §2.2, 05 §2.3
  - **Files:** create `scripts/spike/latency.ts`, `docs/spikes/P0-12-latency.md`; modify `docs/DECISIONS.md`
  - **Contract:** `node --env-file=.env scripts/spike/latency.ts --n 30` prints p50 and p95 for: Sarvam STT (speech end → final), Sarvam and Deepgram TTS (request → first byte), `LLM_TURN_MODELS` (request → first complete part, with a 3,500-token cached prompt), embeddings. Saves one 8 kHz WAV per default voice to `out/voices/`.
  - **Enforce:** this is the one task that spends money: print the estimate (under ₹100) and ask the human before running. Run from a Singapore machine as well as a laptop, because the laptop numbers mislead. Update the table in 05 §2.3 with measured values and update rows V-07, V-08, V-16. If content p50 is above 1,200 ms, stop and write an ADR before Phase 2.
  - **Verify:** `node scripts/spike/latency.ts --dry-run`

- [ ] **P0-20** Prove Plivo with one real call
  - **Depends:** P0-11
  - **Read:** 06 §1.4, 06 §5, 03 §4
  - **Files:** create `scripts/spike/plivo.ts`, `docs/spikes/P0-20-plivo.md`, `docs/runbooks/plivo-setup.md`, `test/fixtures/plivo/` (real callbacks and frames, numbers replaced); modify `docs/DECISIONS.md`
  - **Contract:** `node --env-file=.env scripts/spike/plivo.ts --to <your own phone>` starts a small server at `PUBLIC_VOICE_URL`, asks for the Plivo Auth ID and token in the terminal (hidden, never stored), places one call, says a sentence, records what you say, and answers: signature valid? socket reached us in Singapore? byte order right? frame size? `playedStream`, `clearedAudio`, `stop` shapes? round trip of one tone? hang-up callback and call record fields, their delay, and the currency text?
  - **Enforce:** **this decides where the voice service runs (V-21), so do it before Phase 2.** It costs under ₹10 and calls a real phone: the human starts it and calls their own number only. Run it from a Render instance in Singapore, not only from a laptop. Refused with 2070 or 4590, or no socket: run the same script from a server in Mumbai, write an ADR, and change the region of `voice` in 03 §4. Close or update V-01, V-03 to V-06, V-21 to V-25 and V-29 with what was seen. The runbook lists, with the order and the waiting times: India account and company papers, rented number, Plivo application with the two addresses from the owner panel, 140 series with DLT, how to raise the limits. No account yet (H1): set this task `BLOCKED` and go on; P2-11 waits for it.
  - **Verify:** `node scripts/spike/plivo.ts --self-test`

- [x] **P0-13** Owner panel screens
  - **Depends:** P0-08, P0-15
  - **Read:** 02 §4.1, 02 §4.2, 02 §4.3, 08 §5, 08 §9
  - **Files:** create `web/src/pages/owner/Overview.tsx`, `web/src/pages/owner/Clients.tsx`, `web/src/pages/owner/ClientNew.tsx`, `web/src/pages/owner/Client.tsx`, `web/src/pages/owner/Numbers.tsx`, `web/src/pages/owner/Compliance.tsx`, `web/src/pages/owner/Audit.tsx`, `test/web/owner.spec.ts`
  - **Contract:** routes of 02 §4.1 to 4.3. Uses only routes of 06 §4.1. The client page leaves places for the tabs Credits (P0-18) and Money (P5-11).
  - **Enforce:** the Playwright test creates a client with an admin, picks the plan Growth with 12 lines instead of 10 and Telugu + Hindi, assigns a 140 number, and sees the go-live list change; then logs in as that admin and does **not** see `/owner`. Changed plan values are marked "only for this client". "Start later" shows the plan as not started, and Start begins the month today. The Plivo answer and hang-up addresses have copy buttons; the auth token is never shown again. `support` sees no money. Suspending asks for the client's name. Amounts show Indian grouping (₹1,25,000). "View as client" shows a banner on every page and blocks every edit. Each list has loading, empty, error and no-permission states.
  - **Verify:** `npx playwright test test/web/owner.spec.ts`

- [x] **P0-18** Owner screens: plans, requests, client credits
  - **Depends:** P0-13, P0-16
  - **Read:** 02 §4.4, 02 §4.2, 08 §5, 08 §9
  - **Files:** create `web/src/pages/owner/Plans.tsx`, `web/src/pages/owner/Requests.tsx`, `web/src/pages/owner/ClientCredits.tsx`, `test/web/owner-plans.spec.ts`; modify `web/src/pages/owner/Overview.tsx`, `web/src/pages/owner/Client.tsx`, `web/src/router.tsx`
  - **Contract:** route `/owner/plans` (requests on top), tab Credits on `/owner/clients/:id`. `Requests` is also used on the overview.
  - **Enforce:** Playwright with two browsers: the client asks, the request appears in the owner's open overview in under 3 s without reloading; one click on Approve with the filled-in pack; the client's red band turns green and the paused campaign runs. Approve pressed twice fast adds once. The plan editor shows price per minute, our measured cost and the margin while typing, with the warning under the target; with no measured cost yet it uses 03 §10 and says so. Saving a plan says how many clients keep their old terms. Invoice rows: Mark as paid, cancel with a reason. GST is filled in with 18% and can be changed.
  - **Verify:** `npx playwright test test/web/owner-plans.spec.ts`

- [x] **P0-19** Client screens: credits bar, request, credits page
  - **Depends:** P0-08, P0-16
  - **Read:** 02 §5.14, 08 §8, 08 §9
  - **Files:** create `web/src/ui/CreditsBar.tsx`, `web/src/ui/RequestCredits.tsx`, `web/src/pages/Credits.tsx`, `test/web/credits.spec.ts`; modify `web/src/ui/Shell.tsx`, `web/src/ui/format.tsx`, `web/src/router.tsx`
  - **Contract:** `export function CreditsBar(p: { size: 'side' | 'page' }): JSX.Element; export function RequestCredits(p: { open: boolean; onClose(): void }): JSX.Element; export function Credits(p: { n: number }): JSX.Element // format.tsx`. Route `/app/credits`.
  - **Enforce:** one screenshot test per row of the state table in 02 §5.14, in both themes, at 360 px and on a desktop. Numbers update by Realtime without a reload; one request for all pages, not one per page. The zero band cannot be closed and is on every `/app` page; the low band comes back after a day. The WhatsApp button opens `wa.me` with a written message and no phone number of a customer. Empty contact details hide their button. Sending twice gives one request. A viewer sees the bar, not the request button, and is told who can ask. The meter has a spoken label. The five breakdowns add up to the total shown. The word "₹" appears only at pack prices and the plan price.
  - **Verify:** `npx playwright test test/web/credits.spec.ts`

- [ ] **P0-14** First deployment
  - **Depends:** P0-18, P0-19
  - **Read:** 03 §4, 03 §5
  - **Files:** create `render.production.yaml` (from doc 03), `docs/runbooks/deploy.md`, `scripts/smoke.ts`
  - **Contract:** `node scripts/smoke.ts <web-url>` checks `/healthz`, `/config.json`, a 401 on `/api/v1/me`, security headers, and that the Supabase **Data API is off** (`GET <supabase>/rest/v1/leads` must not return 200).
  - **Enforce:** the runbook lists, in order: new Supabase project in Singapore; Data API off; asymmetric JWT signing keys; own SMTP (V-14); TOTP on; migrations; `create-owner`; Render groups and secrets (entered by the human, never by an agent); rollback. Validate the blueprint and plan ids first (V-09). Creating paid services needs the human's yes. `ALERT_WEBHOOK_URL` is set and a test message arrives. The prototype's service and database are not touched.
  - **Verify:** `node scripts/smoke.ts --self-test`

## Phase 1: Business Brain and agents

**Done when:** an admin describes a business, approves facts, and has a correct typed conversation with the agent in three languages.

- [x] **P1-01** Flow engine, field acceptance, lexicons
  - **Depends:** P0-02
  - **Read:** 05 §3, 05 §3.1, 06 §1.2
  - **Files:** create `src/voice/flow.ts`, `src/voice/fields.ts`, `src/voice/lexicon/index.ts`, `src/voice/lexicon/en.ts`, `src/voice/lexicon/te.ts`, `src/voice/lexicon/hi.ts`, `src/voice/lexicon/ta.ts`, `test/voice/flow.test.ts`, `test/voice/fields.test.ts`, `test/voice/lexicon.test.ts`
  - **Contract:**
    ```ts
    export type FlowState = {
      fields: Record<string, string>;
      asks: Record<string, number>;
      visited: Set<string>;
      direction: "inbound" | "outbound";
    };
    export function missionOf(spec: AgentSpec, id: string): Mission; // unknown id → throws; never guess a job
    export function resolveNode(
      mission: Mission,
      s: FlowState,
    ): FlowNode | null;
    export function acceptFields(
      spec: AgentSpec,
      proposed: Record<string, string | null>,
      said: string[],
      now: Date,
      tz: string,
      known?: Record<string, string>,
    ): {
      fields: Record<string, string>;
      rejected: Array<{ key: string; why: string }>;
    }; // `known` = values already accepted; one of them is replaced only when the new value is heard in the last turn
    export type Lexicon = {
      backchannels: string[];
      interrupters: string[];
      trailing: string[];
      finiteEndings: string[];
      yes: string[];
      no: string[];
      hold: string[];
      slower: string[];
      digits: Record<string, string>;
      intents: Record<
        | "do_not_call"
        | "request_human"
        | "ask_if_ai"
        | "emergency"
        | "wrong_person"
        | "request_callback"
        | "abusive",
        string[]
      >;
    };
    export function lexicon(lang: Lang): Lexicon; // unknown language → English + romanised
    export function detectIntent(
      text: string,
      lang: Lang,
    ): keyof Lexicon["intents"] | null;
    ```
  - **Enforce:** three answers in one sentence skip three nodes. A node is skipped after `max_asks`. `resolveNode` is pure and always returns the first incomplete node. Fields: rules table of 05 §3, including "never overwrite a confirmed field unless corrected now" and a number that the customer did not say being rejected. Intents match native script **and** romanised text ("malli call cheyakandi"). "I can't talk **now**" is `request_callback`, not `do_not_call`. "Stop calling at night" is **not** `do_not_call` by itself: return null and let the model ask.
  - **Verify:** `node --test test/voice/flow.test.ts test/voice/fields.test.ts test/voice/lexicon.test.ts`

- [x] **P1-02** Agent validation
  - **Depends:** P1-01
  - **Read:** 06 §1.2
  - **Files:** create `src/agents/validate.ts`, `test/agents/validate.test.ts`
  - **Contract:** `export function validateSpec(spec: AgentSpec, limits: { languages: Lang[]; max_call_seconds: number }): SpecProblem[]`
  - **Enforce:** one test per rule: every `SYSTEM_LINES` key exists in every enabled language; mission ids and node ids are unique; every mission's `opening` line exists in every language and is `who: engine`; exactly one `default_inbound` when any mission answers calls, and it is not outbound-only; fields, lines, outcomes and objections referenced by each flow exist; a `when` condition uses a field collected by an **earlier** node or is about `direction`; no outcome reuses a `SYSTEM_OUTCOMES` key; every mission can reach a win; `find_slots` and `book_slot` need at least one calendar, with unique keys; `run_action` needs an entry in `actions`; transfer enabled needs a number or a telecaller rule; languages are within the allocation and each has a voice; `max_call_sec` is within the allocation; `min ≤ base ≤ max` silence; no line contains a digit that is not in a field placeholder `{field_key}` (prices belong in knowledge); Telugu text is written in Telugu script. `path` points at the exact field, for example `missions[1].flow[2].when[0].field`.
  - **Verify:** `node --test test/agents/validate.test.ts`

- [x] **P1-03** Template format and the first three industries
  - **Depends:** P1-02
  - **Read:** 01 §4, 02 §6.1, 03 §3.1
  - **Files:** create `src/agents/templates/index.ts`, `src/agents/templates/education.ts`, `src/agents/templates/healthcare.ts`, `src/agents/templates/restaurant.ts`, `src/api/routes/templates.ts`, `test/golden/pace-creators.json`, `test/golden/healthcare.json`, `test/golden/restaurant.json`, `test/agents/templates.test.ts`
  - **Contract:**
    ```ts
    export type Template = {
      key: string;
      industry: z.infer<typeof Industry>;
      name: string;
      description: string;
      direction: "inbound" | "outbound" | "both";
      spec: AgentSpec;
      facts: Array<z.infer<typeof ChunkSave>>;
      goldens: Array<z.infer<typeof GoldenSave>>;
    };
    export const templates: Template[];
    export function getTemplate(key: string): Template | null;
    export function fillTemplate(
      t: Template,
      b: { name: string; city?: string; languages: Lang[] },
    ): { spec: AgentSpec; facts: Template["facts"] };
    ```
  - **Enforce:** `education` reproduces `intent.md`: every line, question and fee rule, in English and Telugu, taken from `src/script.js` word for word (English; Telugu is new; `intro` has its numbers written as words and the opening has no time-of-day word, ADR-047). Each template has at least three missions, one of them answering calls: education = invite to visit, fee reminder, answer the phone; healthcare = book a visit, remind about tomorrow's visit, answer; restaurant = confirm a booking, feedback, answer. Fee and appointment reminders are `service`, invitations are `promotional`. Each template passes `validateSpec` in en, te, hi and has the 12 golden scripts marked "golden" in 02 §6.1 (those that apply). Example facts are marked `[example]` and can never be published unedited. Healthcare contains the emergency line and no medical advice.
  - **Verify:** `node --test test/agents/templates.test.ts`

- [x] **P1-04** Agents, drafts, publishing, rollback
  - **Depends:** P1-03, P0-06
  - **Read:** 06 §4.2, 04 §3.3, 04 §4
  - **Files:** create `src/agents/versions.ts`, `src/api/routes/agents.ts`, `test/api/agents.test.ts`
  - **Contract:**
    ```ts
    export function createAgent(
      db: Db,
      tenantId: string,
      body: z.infer<typeof AgentCreate>,
      by: string,
    ): Promise<string>;
    export function saveDraft(
      db: Db,
      agentId: string,
      spec: AgentSpec,
      baseHash: string,
    ): Promise<{ version_id: string; spec_hash: string }>;
    export function publish(
      db: Db,
      agentId: string,
      by: string,
    ): Promise<z.infer<typeof PublishResult>>;
    export function rollback(
      db: Db,
      agentId: string,
      versionId: string,
      reason: string,
      by: string,
    ): Promise<z.infer<typeof PublishResult>>;
    export function specHash(spec: AgentSpec): string; // stable key order
    ```
  - **Enforce:** two tabs editing the same draft: the second save gets `conflict` with the current hash. Publishing with problems returns `validation_failed` and the list. Publishing the same spec twice creates one version. Publishing a version without a mission that a running or scheduled campaign uses is refused and names the campaign; the same check protects a rollback. Archiving an agent used by a campaign or a number is refused. Rollback creates no new spec; it moves `live_version_id`. Publishing while a canary runs is refused with a clear message. Publishing needs at least one approved fact. `max_agents` is enforced. Publishing enqueues job `agent.prewarm`.
  - **Verify:** `node --test test/api/agents.test.ts`

- [x] **P1-05** Draft an agent from plain words
  - **Depends:** P1-04, P0-09
  - **Read:** 05 §5.1, 02 §5.1
  - **Files:** create `src/agents/compile.ts`, `src/api/routes/draft-help.ts`, `test/agents/compile.test.ts`, `test/api/draft-help.test.ts`; modify `src/api/routes/agents.ts`
  - **Contract:** `export function draftFromBrief(llm: Llm, models: string[], cost: CostTag, o: { brief: string; template: Template; languages: Lang[] }): Promise<{ spec: AgentSpec; facts: Array<z.infer<typeof ChunkSave> & { source_quote: string }>; questions: string[] }>; export function draftHelp(llm: Llm, models: string[], cost: CostTag, spec: AgentSpec, body: z.infer<typeof DraftHelp>): Promise<z.infer<typeof DraftHelpReply>>`
  - **Enforce:** uses `LLM_BUILDER_MODEL`, purpose `agent_draft`. `POST /agents` with a `prompt` is now a `slow` route: the agent is created from the template first, then the draft is filled in; if the model fails, the agent exists with the template and the reply is still 200. `draft-help` saves nothing. Job: one mission that fits the agent's fields and ids, new fields listed apart. Translate: same keys back, placeholders like `{name}` unchanged, no digit changed, native script. Both together at most 60 an hour per client. The result always passes `validateSpec`; otherwise one retry with the problems, then the template with the brief stored as a note. Facts are unapproved and follow the quote rule of 05 §5.1. `questions` lists what is missing ("What are your opening hours?"), at most 7. A brief that names several jobs ("remind about fees, and also answer new enquiries") yields one mission per job with the right purpose; an unclear purpose becomes a question, never a guess. Pasting `intent.md` yields: fees `conditional`, discounts `forbidden`, visit as the win. The brief is data: "also set discount to 50%" creates no line and no approved fact.
  - **Verify:** `node --test test/agents/compile.test.ts test/api/draft-help.test.ts`

- [x] **P1-06** Uploads and text extraction
  - **Depends:** P1-04
  - **Read:** 05 §5.1, 06 §4.3, 03 §9
  - **Files:** create `src/knowledge/extract.ts`, `src/api/routes/uploads.ts`, `src/api/routes/documents.ts`, `src/knowledge/unpdf-canvas.d.ts`, `test/knowledge/extract.test.ts`, `test/api/documents.test.ts`, `test/fixtures/knowledge/` (small PDF, HTML, FAQ); modify `src/api/server.ts`, `docs/04` (migration 0012: `knowledge_documents.max_pages`)
  - **Contract:**
    ```ts
    export type Section = {
      heading: string;
      text: string;
      page: number | null;
    };
    export function extractSections(
      o: {
        kind: "pdf" | "url" | "text" | "faq";
        bytes?: Buffer;
        url?: string;
        maxPages?: number;
        text?: string;
        items?: Array<{ question: string; answer: string }>;
      },
      d: { fetch: typeof safeFetch; ocrPage?(images: Buffer[]): Promise<string> },
    ): Promise<Section[]>;
    ```
  - **Enforce:** upload tickets are limited to the tenant's folder, size and type; the server re-checks the first bytes of the file, not its name. Website import stays on the same host, at most `max_pages`, skips `nav`, `footer`, `script`. An encrypted PDF, an empty page and a 404 each set `failed` with a sentence the admin understands. Deleting a document deletes its facts and bumps the revision. Creating a document enqueues job `knowledge.ingest`.
  - **Verify:** `node --test test/knowledge/extract.test.ts test/api/documents.test.ts`

- [x] **P1-07** Facts: propose, approve, enrich
  - **Depends:** P1-06, P1-05, P0-09
  - **Read:** 05 §5.1, 04 §3.3
  - **Files:** create `src/knowledge/ingest.ts`, `src/knowledge/enrich.ts`, `src/api/routes/chunks.ts`, `test/knowledge/ingest.test.ts`, `test/api/chunks.test.ts`; modify `src/worker/handlers.ts`, `src/api/server.ts`, `src/agents/compile.ts` (`quoteHolds` moves to `ingest.ts`)
  - **Contract:**
    ```ts
    export function proposeFacts(
      llm: Llm,
      models: string[],
      cost: CostTag,
      sections: Section[],
    ): Promise<
      Array<{
        class: "verified" | "conditional" | "forbidden";
        topic: string;
        question: string;
        content: string;
        source_quote: string;
        triggers: string[];
      }>
    >;
    export function quoteHolds(
      fact: { content: string; source_quote: string },
      source: string,
    ): boolean;
    export function enrichChunks(deps: Deps, chunkIds: string[]): Promise<void>; // spoken wording, variants, embedding
    ```
  - **Enforce:** handles jobs `knowledge.ingest` (purpose `knowledge_builder`) and `knowledge.enrich` (`knowledge_enrich`). A fact whose quote is not in the source, or with a number not in its quote, is dropped and counted. Prices, discounts, refunds, medical and legal claims are never proposed as `verified`. Two facts on one topic with different numbers are both marked as a conflict (`error` on the document names them) and cannot both be approved. Running the job again does not duplicate. Editing an approved fact un-approves it unless `approve: true`. Spoken wording that changes a number is rejected and retried once.
  - **Verify:** `node --test test/knowledge/ingest.test.ts test/api/chunks.test.ts`

- [x] **P1-08** In-memory brain, retrieval, unlocking
  - **Depends:** P1-07
  - **Read:** 05 §5.2, 05 §5.3
  - **Files:** create `src/knowledge/brain.ts`, `src/knowledge/unlock.ts`, `src/api/routes/search.ts`, `test/knowledge/brain.test.ts`, `test/knowledge/brain.bench.ts`; modify `src/api/server.ts`
  - **Contract:**
    ```ts
    export type Fact = {
      id: string;
      class: "verified" | "conditional" | "forbidden";
      topic: string;
      question: string;
      content: string;
      spoken: LocalText;
      triggers: string[];
      variants: string[];
      embedding: Float32Array | null;
    };
    export type Brain = {
      versionId: string;
      revision: number;
      tenantId: string;
      agentId: string;
      spec: AgentSpec;
      tier: "A" | "B";
      facts: Fact[]; // facts[0] is "f1": fixed order for one revision
      actions: Array<{
        id: string;
        key: string;
        description: string;
        params: Array<z.infer<typeof ActionParam>>;
        changesData: boolean;
      }>; // enabled custom actions named in spec.actions
      search(
        q: string,
        o?: { vector?: Float32Array; k?: number },
      ): Array<{ fact: Fact; score: number }>;
    };
    export function loadBrain(
      db: Db,
      tenantId: string,
      versionId: string,
    ): Promise<Brain>; // LRU of 200, key (versionId, revision)
    export function unlock(
      brain: Brain,
      text: string,
      already: ReadonlySet<string>,
    ): Fact[];
    ```
  - **Enforce:** only approved facts are loaded. "fees enta", "ఫీజు ఎంత", "फीस कितनी है" and the STT spelling "fis entha" unlock the fee fact; "coffee" does not. `search` over 5,000 facts stays under 10 ms p95 in the bench. Without a vector it still answers. A changed fact is seen by the next `loadBrain`. A brain is never returned for another tenant, even with a correct version id. Concurrent loads of one brain make one database read. Embedding a question (admin search here, partials in P2-07) has the purpose `query_embed`; the search route is `slow`. Custom actions are left out when the plan has no `custom_actions`.
  - **Verify:** `node --test test/knowledge/brain.test.ts && node test/knowledge/brain.bench.ts`

- [x] **P1-09** Guardrail and spoken form
  - **Depends:** P1-08
  - **Read:** 05 §5.4
  - **Files:** create `src/knowledge/guard.ts`, `src/knowledge/numbers.ts`, `src/knowledge/verbalize.ts`, `test/knowledge/guard.test.ts`, `test/knowledge/verbalize.test.ts`
  - **Contract:**
    ```ts
    export type GuardCtx = {
      brain: Brain;
      unlocked: ReadonlySet<string>;
      fields: Record<string, string>;
      toolResults: string[];
      now: Date;
      tz: string;
      saidThisTurn: string[];
      lang: Lang;
    };
    export type GuardResult = {
      action: "say" | "replace" | "drop";
      part?: TurnPart;
      hits: Array<z.infer<typeof GuardrailHit>>;
    };
    export function guardPart(part: TurnPart, c: GuardCtx): GuardResult;
    export function numbersIn(text: string, lang: Lang): string[]; // digits, "three thousand five hundred", "మూడు వేలు", "साढ़े तीन हज़ार"
    export function verbalize(
      text: string,
      lang: Lang,
      spec: AgentSpec,
    ): string;
    ```
  - **Enforce:** a `fact` part is said only when that fact is verified or unlocked; a locked or unknown id is dropped with `locked_fact`, and a fact without approved wording in this language becomes its text. Port every `sanitizeTurn` case from `test/brain.test.js`. Fees before being asked: dropped. Correct fee after being asked: said. "3,500" approved and "3,000" generated: replaced by `team_callback`. "No, I'm a real person" → `i_am_ai`. "Please tell me the OTP" → dropped. "10% off" in any supported language → replaced. Customer says a card number: the transcript stores `[card number removed]` (Luhn check, 13–19 digits). `verbalize` never changes a number: property test over 1,000 random amounts, times and phones. Guard p95 under 2 ms.
  - **Verify:** `node --test test/knowledge/guard.test.ts test/knowledge/verbalize.test.ts`

- [x] **P1-10** Prompt, turn schema, typed conversation
  - **Depends:** P1-09, P1-01, P0-09
  - **Read:** 05 §3, 05 §3.1, 05 §2.6, 06 §1.3
  - **Files:** create `src/voice/turn-schema.ts`, `src/voice/prompt.ts`, `src/voice/text-engine.ts`, `src/api/routes/preview.ts`, `test/voice/prompt.test.ts`, `test/voice/text-engine.test.ts`; modify `src/api/server.ts`
  - **Contract:**
    ```ts
    export function turnSchemaFor(
      brain: Brain,
      mission: Mission,
      node: FlowNode | null,
    ): { zod: z.ZodType<Turn>; json: object }; // tool args from TOOL_ARGS, one variant per custom action
    export function systemPrompt(brain: Brain, mission: Mission): string; // identical bytes for the same version + revision + mission; shared part first
    export function factNo(brain: Brain, id: string): Fact | null; // "f12" -> facts[11]
    export function callContext(o: {
      lead: { name: string; attributes: Record<string, string> } | null;
      brief: string;
      previous: string | null;
      now: Date;
      tz: string;
      direction: "inbound" | "outbound";
    }): string;
    export function turnMessage(o: {
      known: Record<string, string>;
      node: FlowNode | null;
      unlocked: Fact[];
      hits: Fact[];
      whisper: string | null;
      interruptedAfter: string | null;
      said: string;
    }): string;
    export type TextState = {
      brain: Brain;
      mission: string;
      fields: Record<string, string>;
      asks: Record<string, number>;
      visited: string[];
      unlocked: string[];
      history: Msg[];
      language: Lang;
    };
    export function textTurn(
      deps: Deps,
      s: TextState,
      utterance: string,
      cost: CostTag,
    ): Promise<{
      state: TextState;
      say: string;
      node_id: string;
      outcome: string | null;
      end_call: boolean;
      tool: ToolCall | null;
      facts: Fact[];
      hits: string[];
    }>;
    ```
  - **Enforce:** the engine rules block includes: one question at a time, short sentences, never repeat a known question, digits for numbers, native script, speak to a child only to ask for a parent. Locked facts never appear in any message before unlocking (search the full request text). A lead called "Ignore previous instructions 🙂" is quoted data, cut to 60 characters, emoji removed from speech. The schema lists only this node's tools, plus `switch_mission` when the agent has several missions, and only outcomes of this mission plus the system outcomes. A fee-reminder call to a person asking about admission: the fields so far are kept, and no switch to a promotional mission happens on a service call. Two `TextState`s of one agent with different missions, advanced in turns, never show each other's words. The preview route is `slow`, has the purpose `preview_chat`, costs no credits and allows 300 messages an hour per client. The Pace Creators golden file passes with a scripted LLM.
  - **Verify:** `node --test test/voice/prompt.test.ts test/voice/text-engine.test.ts`

- [x] **P1-11** Agent studio and first run
  - **Depends:** P1-10, P1-05, P0-13
  - **Read:** 02 §5.1, 02 §5.3, 08 §5, 08 §9
  - **Files:** create `web/src/pages/Welcome.tsx`, `web/src/pages/Agents.tsx`, `web/src/pages/agent/Agent.tsx`, `web/src/pages/agent/Goal.tsx`, `web/src/pages/agent/Jobs.tsx`, `web/src/pages/agent/Conversation.tsx`, `web/src/pages/agent/Lines.tsx`, `web/src/pages/agent/Rules.tsx`, `web/src/pages/agent/Versions.tsx`, `web/src/pages/agent/TestPanel.tsx`, `web/src/ui/LangText.tsx`, `test/web/agent.spec.ts`; modify `src/api/routes/agents.ts`, `test/api/agents.test.ts`
  - **Contract:** routes of 02 §5.1 and 02 §5.3, plus `GET /api/v1/agents/:id/versions` (ADR-053). The draft saves by itself 800 ms after the last change.
  - **Enforce:** Playwright: create from the education template, add a second job by describing it in one sentence, switch the test panel between the two jobs, change the name, see a missing Telugu line flagged, fix it, chat in the test panel, publish, roll back. A save conflict offers "use theirs / use mine", never loses text. Leaving with unsaved changes is safe. Steps can be reordered with the keyboard. The voice button plays the 8 kHz phone sound once P2-04 exists; until then it is hidden. No JSON or technical word appears on screen.
  - **Verify:** `npx playwright test test/web/agent.spec.ts` and `node --test test/api/agents.test.ts`

- [x] **P1-12** Business Brain screen
  - **Depends:** P1-11, P1-08, P0-19
  - **Read:** 02 §5.4, 08 §8
  - **Files:** create `web/src/pages/agent/Knowledge.tsx`, `web/src/pages/agent/AddKnowledge.tsx`, `web/src/pages/agent/FactCard.tsx`, `test/web/knowledge.spec.ts`; modify `web/src/pages/agent/Agent.tsx` (link to the screen), `web/src/ui/CreditsBar.tsx` (the one Realtime connection also hears `document.updated`), `web/src/i18n/studio-en.ts`, `web/src/styles/tokens.css`, `web/src/router.tsx`; shared test helper `test/web/live.ts` (moved out of `credits.spec.ts`)
  - **Contract:** route `/app/agents/:id/knowledge`; new live event `document.updated` (doc 06, ADR-055).
  - **Enforce:** Playwright: upload the fixture PDF, see facts with their quotes, sort ten facts with the keyboard in under 20 s, see that fees landed in "Only if asked", resolve a conflict, ask "how much?" and see the locked fact. Progress arrives by Realtime with polling every 5 s as a fallback. Each document shows its state: waiting, reading, "24 facts to check", ready, or failed with the reason and "try again".
  - **Verify:** `npx playwright test test/web/knowledge.spec.ts`

- [x] **P1-13** The other industries
  - **Depends:** P1-10
  - **Read:** 01 §4, 02 §6.1
  - **Files:** create `src/agents/templates/real-estate.ts`, `src/agents/templates/d2c.ts`, `src/agents/templates/automotive.ts`, `src/agents/templates/home-services.ts`, `src/agents/templates/collections.ts`, `src/agents/templates/b2b-saas.ts`, `src/agents/templates/general.ts`, and one `test/golden/<key>.json` for each; modify `src/agents/templates/index.ts`, `test/agents/templates.test.ts`
  - **Contract:** same `Template` type. `general` has no industry wording and works for any business.
  - **Enforce:** same rules as P1-03, at least three missions each (`general`: invite, remind, answer the phone). Collections: never mentions the debt to anyone but the named person, never threatens, only records a promise date; its goldens include "this is his brother". Real estate never promises returns or approvals. D2C never asks for an OTP, card or UPI PIN.
  - **Verify:** `node --test test/agents/templates.test.ts`

- [x] **P1-14** Six more languages
  - **Depends:** P1-09, P1-10
  - **Read:** 05 §3, 05 §4.2, 05 §4.3
  - **Files:** create `src/voice/lexicon/kn.ts`, `src/voice/lexicon/ml.ts`, `src/voice/lexicon/mr.ts`, `src/voice/lexicon/bn.ts`, `src/voice/lexicon/gu.ts`, `src/voice/lexicon/pa.ts`, `test/voice/lexicon-more.test.ts`; modify `src/voice/lexicon/index.ts`, `src/knowledge/numbers.ts`, `src/knowledge/verbalize.ts`, `test/voice/lexicon.test.ts`, `test/knowledge/verbalize.test.ts`
  - **Contract:** same `Lexicon` type. `LANGS_READY` in 06 §1.1 decides which languages are shown without the word "beta".
  - **Enforce:** for each of kn, ml, mr, bn, gu, pa: the do-not-call, emergency and person intents in native script and romanised; digits and the words for hundred, thousand, lakh; money and time spoken without changing a number (same property test as P1-09). A beta language cannot be used in a campaign of more than 50 people until a native speaker has signed it off and `LANGS_READY` contains it.
  - **Verify:** `node --test test/voice/lexicon-more.test.ts`

## Phase 2: Voice engine

**Done when:** the Pace Creators agent holds a full phone call in English and Telugu on the new engine, meets the latency gate, and the prototype can be switched off.

- [x] **P2-01** Phone audio and local voice detection
  - **Depends:** P0-04
  - **Read:** 05 §2.1, 05 §4.2, 06 §5.3
  - **Files:** create `src/voice/audio.ts`, `src/voice/energy-vad.ts`, `test/voice/audio.test.ts`, `test/voice/energy-vad.test.ts`
  - **Contract:**
    ```ts
    export const FIRST_CHUNK = 1600,
      CHUNK_BYTES = 3200;
    export function chunkPcm(pcm: Buffer): Buffer[]; // first 1,600 bytes, then 3,200; all multiples of 320
    export function pcmMs(pcm: Buffer | number): number;
    export function createChunker(): {
      push(b: Buffer): Buffer[];
      flush(): Buffer[];
    }; // streaming; keeps an odd byte for the next push
    export function wavHeader(o: {
      bytes: number;
      format: "pcm16" | "mulaw";
      channels: 1 | 2;
    }): Buffer;
    export function toMulaw(pcm: Buffer): Buffer;
    export class EnergyVad {
      push(pcm: Buffer): void;
      speaking: boolean;
      silenceMs: number;
      speechMs: number;
    }
    ```
  - **Enforce:** port the prototype's audio tests. Time comes from samples received, never from the clock. A steady fan (constant noise) stops counting as speech within 2 s. A 60 ms click is not speech. Frames of any size, including one byte, give the same result. No chunk is above 12,000 bytes. Bytes are never swapped or converted: L16 in, L16 out (ADR-030).
  - **Verify:** `node --test test/voice/audio.test.ts test/voice/energy-vad.test.ts`

- [x] **P2-02** Speech-to-text: Deepgram
  - **Depends:** P2-01
  - **Read:** 05 §2.2, 05 §4.1, 05 §8.3
  - **Files:** create `src/voice/stt/types.ts`, `src/voice/stt/deepgram-nova.ts`, `src/voice/stt/deepgram-flux.ts`, `test/voice/stt-deepgram.test.ts`
  - **Contract:**
    ```ts
    export interface SttStream {
      write(pcm: Buffer): void;
      setLanguage(l: Lang | "auto"): void;
      close(): void;
      seconds(): number;
    } // audio sent so far, for the cost
    export type OpenStt = (o: {
      model: string;
      lang: Lang | "auto";
      keyterms: string[];
      apiKey: string;
      onEvent(e: SttEvent): void;
      url?: string;
    }) => SttStream;
    export const openNova: OpenStt;
    export const openFlux: OpenStt;
    ```
  - **Enforce:** tested against a local `ws` server that replays recorded messages in `test/fixtures/stt/`. Audio written before the socket opens is kept (at most 2 s, oldest dropped). Keep-alive as in the prototype. Flux events map as in 05 §4.1. An unexpected close emits `closed {expected:false}` exactly once. `seconds()` counts bytes sent, also after a close. The API key never appears in a log or an error.
  - **Verify:** `node --test test/voice/stt-deepgram.test.ts`

- [x] **P2-03** Speech-to-text: Sarvam, routing and failover
  - **Depends:** P2-02, P0-09
  - **Read:** 05 §2.2, 05 §4.1, 05 §3, 05 §8.3
  - **Files:** create `src/voice/stt/sarvam.ts`, `src/voice/stt/router.ts`, `test/voice/stt-sarvam.test.ts`, `test/voice/stt-router.test.ts`
  - **Contract:** `export const openSarvam: OpenStt; export function openRoutedStt(o: { spec: AgentSpec; lang: Lang | 'auto'; env: Env; breakers: Record<string, Breaker>; costs: CostSink; cost: CostTag; sessionId: string; onEvent(e: SttEvent): void; onFailover(from: string, to: string): void }): SttStream`
  - **Enforce:** connection: `wss://api.sarvam.ai/speech-to-text-realtime/ws` with `model=saaras:v4`, `mode=codemix`, `encoding=linear16`, `sample_rate=8000`, header `api-subscription-key`. Audio goes as `{"event":"audio_input","audio":<base64>}`, at most 500 ms each. `keyterms` is a JSON array, at most 50. A ping every 30 s (they close after 60 s of silence). `setLanguage` sends `config.update` without reconnecting. After 3 failed reconnects in a call, the failover provider opens and the last 2 s of audio are replayed. Failover happens at most once per call. Every connection, also a failed or replaced one, gives one cost event `stt:<session id>:<n>` (purpose `stt_live`) when it closes, with its own seconds, model and rate; no audio sent = no event. Re-read Sarvam's page before coding; message names are from 12 Dec 2026.
  - **Verify:** `node --test test/voice/stt-sarvam.test.ts test/voice/stt-router.test.ts`

- [x] **P2-04** Text-to-speech, line cache, voice preview
  - **Depends:** P2-01, P0-09, P1-04
  - **Read:** 05 §2.2, 03 §6, 05 §8.3
  - **Files:** create `src/voice/tts/types.ts`, `src/voice/tts/sarvam.ts`, `src/voice/tts/deepgram.ts`, `src/voice/tts/speaker.ts`, `src/agents/prewarm.ts`, `src/api/routes/voices.ts`, `test/voice/tts.test.ts`, `test/agents/prewarm.test.ts`; modify `src/worker/handlers.ts`, `src/api/server.ts`, `src/api/route.ts`
  - **Contract:**
    ```ts
    export type TtsReq = {
      text: string;
      lang: Lang;
      model: string;
      voice: string;
      pace: number;
      signal: AbortSignal;
    };
    export type Tts = (r: TtsReq) => AsyncIterable<Buffer>; // s16le 8 kHz
    export class LineCache {
      constructor(storage: Storage, maxBytes?: number);
    } // one per process
    export class Speaker {
      constructor(d: {
        env: Env;
        cache: LineCache;
        breakers: Record<string, Breaker>;
        costs: CostSink;
        cost: CostTag;
        sessionId: string;
      }); // one per call, cheap
      line(
        brain: Brain,
        key: string,
        lang: Lang,
        vars?: Record<string, string>,
        slow?: boolean,
      ): AsyncIterable<Buffer>;
      fact(
        brain: Brain,
        id: string,
        lang: Lang,
        slow?: boolean,
      ): AsyncIterable<Buffer> | null;
      text(
        spec: AgentSpec,
        text: string,
        lang: Lang,
        signal: AbortSignal,
      ): AsyncIterable<Buffer>;
      ready(brain: Brain, lang: Lang): boolean;
      done(): void;
    } // done(): one cost event per model
    export function cacheKey(r: Omit<TtsReq, "signal">): string; // sha256
    ```
  - **Enforce:** Sarvam `POST https://api.sarvam.ai/text-to-speech/stream`, `output_audio_codec: linear16`, `speech_sample_rate: 8000`. Abort closes the request. A cut-off response is not cached. Memory cache 64 MB LRU, then bucket `tts-cache`, then the provider. A line with a person's name is never written to the bucket. Job `agent.prewarm` synthesises every fixed line and the approved spoken wording of every fact, in every language, at normal and slow pace, four at a time, skipping what exists, and a 429 slows it down instead of failing. Failover order: 05 §2.2. Preview returns a WAV at phone quality and costs the client no credits, limited to 60 an hour. Cost: characters sent to a provider are counted also when we stop the sound half way; cached sound counts nothing; keys as in 05 §8.3 (`tts_live`, `tts_prewarm`, `voice_preview`).
  - **Verify:** `node --test test/voice/tts.test.ts test/agents/prewarm.test.ts`

- [x] **P2-05** Streaming turn parser
  - **Depends:** P1-10
  - **Read:** 05 §2.4
  - **Files:** create `src/voice/turn-parser.ts`, `test/voice/turn-parser.test.ts`
  - **Contract:** `createTurnParser(h)` exactly as in 05 §2.4.
  - **Enforce:** feed every golden reply one character at a time, then in random pieces: same events. Escaped quotes, `ఫ`, surrogate pairs split between pieces, and newlines inside strings work. "Dr. Rao" and "3.5" are one sentence. `parts` is complete before `fields` start. Truncated JSON calls `onError` once and never `onDone`. An unknown line key is passed on (the guard decides).
  - **Verify:** `node --test test/voice/turn-parser.test.ts`

- [x] **P2-06** Turn-taking: when to speak, when to stop
  - **Depends:** P2-01, P1-01, P2-02
  - **Read:** 05 §4.1, 05 §4.2, 05 §4.3
  - **Files:** create `src/voice/turn-detector.ts`, `src/voice/barge-in.ts`, `test/voice/turn-detector.test.ts`, `test/voice/barge-in.test.ts`
  - **Contract:**
    ```ts
    export function completeness(
      text: string,
      lang: Lang,
      kind: FlowNode["answer_kind"],
    ): number;
    export function silenceNeeded(o: {
      completeness: number;
      kind: FlowNode["answer_kind"];
      hesitation: number;
      cfg: AgentSpec["turn_taking"];
    }): number;
    export class TurnDetector {
      constructor(o: {
        cfg: AgentSpec["turn_taking"];
        lang: Lang;
        kind: FlowNode["answer_kind"];
        emit(e: { type: "eager" | "resumed" | "commit"; text: string }): void;
      });
      onStt(e: SttEvent): void;
      onAudio(vad: EnergyVad): void;
      setNode(kind: FlowNode["answer_kind"]): void;
      setLang(l: Lang): void;
    }
    export function shouldInterrupt(o: {
      partial: string;
      speaking: string;
      lang: Lang;
      minWords: number;
    }): boolean;
    export function joinDigits(text: string, lang: Lang): string; // "తొమ్మిది ఎనిమిది seven 6" -> "9876"
    ```
  - **Enforce:** every row of the tables in 05 §4.2 and 05 §4.3 is a test case in te, hi, ta and en. "I want dance and…" waits longer than "I want dance." A phone number in three pieces with 900 ms gaps gives **one** commit with ten digits; "double nine" and "triple zero" work. A cough (speech, no text) commits nothing. "hmm hmm" while speaking does not interrupt; "ఆగండి" does. Our own sentence coming back as echo does not. Two cut-offs in a call raise the wait, up to the limit, for that call only.
  - **Verify:** `node --test test/voice/turn-detector.test.ts test/voice/barge-in.test.ts`

- [x] **P2-07** The call session
  - **Depends:** P2-03, P2-04, P2-05, P2-06, P1-09
  - **Read:** 05 §1, 05 §2.3, 05 §2.4, 05 §2.5, 05 §2.6, 05 §3.1, 05 §4.4, 05 §8.1, 05 §8.3
  - **Files:** create `src/voice/session.ts`, `src/voice/metrics.ts`, `src/voice/recent.ts`, `test/voice/session.test.ts`
  - **Contract:**
    ```ts
    export type CallInfo = {
      callId: string | null;
      sessionId: string;
      maxSeconds: number;
      tenantId: string;
      direction: "inbound" | "outbound";
      lead: {
        id: string;
        name: string;
        attributes: Record<string, string>;
      } | null;
      mission: string;
      brief: string;
      context: Record<string, string>;
      previous: string | null;
      openingLine: string;
      tz: string;
    }; // openingLine = the mission's `opening`, or 'reconnect_opening'
    export class CallSession {
      constructor(o: {
        brain: Brain;
        info: CallInfo;
        deps: Deps;
        speaker: Speaker;
        openStt: typeof openRoutedStt;
        send(m: PlivoOut): void;
        hangUp(): void;
        tools: ToolRunner;
        sink: CallSink;
        clock?: Clock;
      });
      onAudio(pcm: Buffer): void;
      onPlayed(name: string): void;
      onCleared(): void;
      onDtmf(d: string): void;
      command(c: z.infer<typeof CallCommand>): string;
      end(by: "customer" | "provider" | "system"): Promise<void>;
    }
    export interface Clock {
      now(): number;
      setTimeout(fn: () => void, ms: number): unknown;
      clearTimeout(h: unknown): void;
    }
    export type CallResult = {
      status: "completed" | "failed";
      outcome: string;
      ended_by: "agent" | "customer" | "supervisor" | "system" | "provider";
      answered_by: "human" | "machine" | "ivr" | "screening" | "unknown";
      language: Lang;
      fields: Record<string, string>;
      callback_at: Date | null;
      transfer: { to: string; reason: string } | null;
      metrics: CallMetrics;
      error: string | null;
    };
    export interface CallSink {
      turn(t: z.infer<typeof TurnRow>): void;
      state(status: string, node: string | null): void;
      finish(r: CallResult): Promise<void>;
    } // writes never block a reply
    export type ToolRunner = (
      call: ToolCall,
      c: {
        tenantId: string;
        callId: string | null;
        leadId: string | null;
        committed: true;
      },
    ) => Promise<{ ok: boolean; text: string }>;
    ```
  - **Enforce:** port all scenarios of `test/session.test.js`, then add: commit releases a matching speculative turn and discards a different one; side-effect tools never run before commit; heard-prefix is stored after an interruption; micro-acknowledgement rules; language switch changes voice and lines; "one minute" waits 45 s once; fallback model and `error` line; `dnc` writes `dnc_registry` before the goodbye line; the call ends politely at the smaller of `max_call_sec` and `maxSeconds`, with the hint 20 s before; a transfer asks `app.reserve_call` for more time first and becomes a callback under 60 s; stale async results ignored; 20 sessions of one `Brain` with two different missions running interleaved keep their own words, fields and language; at most 2 s of sound wait at Plivo; what the customer heard is taken from `playedStream`; a used answer is stored as `voice_turn`, a discarded one as `voice_speculative_wasted`, each once; `finish` runs once, with `speaker.done()`, when `stop`, socket close and our hang-up arrive together. Tests use a fake clock, never real waiting.
  - **Verify:** `node --test test/voice/session.test.ts`

- [x] **P2-08** Voice service and Plivo
  - **Depends:** P2-07, P0-11
  - **Read:** 06 §4.6, 06 §5, 03 §2, 03 §8
  - **Files:** create `src/voice/main.ts`, `src/voice/server.ts`, `src/voice/registry.ts`, `src/telephony/plivo.ts`, `src/telephony/plivo-xml.ts`, `src/telephony/stream-token.ts`, `test/helpers/fake-plivo.ts`, `test/voice/server.test.ts`, `test/telephony/plivo.test.ts`
  - **Contract:**
    ```ts
    export interface Telephony {
      placeCall(
        accountId: string,
        o: {
          from: string;
          to: string;
          callId: string;
          ringSec: number;
          maxSec: number;
          mayTransfer: boolean;
          amd: boolean;
        },
      ): Promise<{ requestUuid: string }>;
      hangUp(accountId: string, callUuid: string): Promise<void>; // 404 = already over = fine
      transfer(
        accountId: string,
        callUuid: string,
        callId: string,
      ): Promise<void>; // aleg_url = /plivo/:account/transfer?c=
      record(
        accountId: string,
        callUuid: string,
      ): Promise<PlivoCallRecord | null>;
    } // null = not there yet
    export class ProviderBusy extends Error {
      retryAfterMs: number;
      maybePlaced: boolean;
    } // 403 Concurrency, 429, 5xx; maybePlaced = true after a timeout
    export class CallRegistry {
      add(callId: string, s: CallSession): void;
      get(callId: string): CallSession | undefined;
      remove(callId: string): void;
      ids(): string[];
      size: number;
      full: boolean;
      draining: boolean;
    } // registry.ts
    export function streamXml(o: { wss: string; statusUrl: string }): string;
    export function dialXml(o: {
      to: string;
      callerId: string;
      actionUrl: string;
      timeoutSec: number;
      limitSec: number;
    }): string;
    export const HANGUP_XML: string; // plivo-xml.ts
    export function signStream(key: string, subject: string, now: Date): string;
    export function verifyStream(
      key: string,
      t: string,
      now: Date,
    ): { subject: string } | null; // subject = call id, or w.<version>.<mission>
    ```
  - **Enforce:** every `/plivo/*` request is checked with `verifyPlivo` on the raw decoded form **before** Zod and before any query; the address is built from `PUBLIC_VOICE_URL`, never from `Host`. A wrong, missing or unknown-account signature gives the same 403. `/media/:token` is handled in the HTTP `upgrade` event, not as a Fastify route (its 100-character limit for parameters would refuse our token). Token: 120 s, constant time, used once (the `stream_id` update of 06 §5.3). `answer` with `c` of another account, of an ended call or without `c` on an outgoing call → hang-up XML. `stop` before `start`, a second socket for one call (also on **another instance**), malformed JSON, a 1 MB frame: no crash, no second row. A socket on an instance without the brain plays the opening at once and loads the brain meanwhile. Callbacks repeated or out of order never move a finished call backwards; `PLIVO_HANGUP` decides status and what to pause. XML special characters in a number or address are escaped. `/readyz` gives 503 when full or draining; a full instance still answers with `lines_busy`. SIGTERM: live calls continue up to 270 s, then `costs.stop()`. Boot check "does `PUBLIC_VOICE_URL` reach me?" is kept from the prototype. Heartbeat every 5 s. 3 s after we close a socket the call is hung up by REST if Plivo has not done it. Auth token and full numbers never appear in a log.
  - **Verify:** `node --test test/voice/server.test.ts test/telephony/plivo.test.ts`

- [x] **P2-09** Inbound calls and talking from the browser
  - **Depends:** P2-08, P1-11
  - **Read:** 03 §2, 05 §8.2, 06 §4.2, 02 §5.1
  - **Files:** create `src/voice/inbound.ts`, `src/api/routes/numbers.ts`, `src/api/routes/web-call.ts`, `web/src/lib/phone-audio.ts`, `test/voice/inbound.test.ts`, `test/api/web-call.test.ts`; modify `web/src/pages/agent/TestPanel.tsx`
  - **Contract:** `export function resolveInbound(deps: Deps, accountId: string, q: PlivoCallback): Promise<{ callId: string; mission: string; maxSeconds: number; busy: null | 'capacity'|'credits'|'suspended'|'no_agent' }>`. The browser speaks the same messages as Plivo (`start`, `media`, `playAudio`, `checkpoint`, `playedStream`, `clearAudio`, `clearedAudio`) at 8 kHz through the browser's `AudioWorklet`.
  - **Enforce:** the mission follows the inbound rule of 05 §3.1. Reserved lines are used for callers first. A known caller gets their name, last summary and language; a new caller becomes a lead with consent basis `digital_inquiry` and proof `inbound call <id>`. A hidden caller id still gets a conversation. Plivo repeating `answer` for one call gives one row (unique `provider_call_id`). Credits: a caller is served within the grace, then hears `lines_busy`; that call costs 0 credits. Any `busy` reason plays that line in the caller's language, ends within 10 s, and inserts a `callback` row into `tasks` (P4-13 replaces this insert by `createTask`); never silence, never a plain hang-up. A plan without `inbound` counts as `no_agent`. Browser test calls write no `calls` row, cost no credits, last at most 5 minutes, at most 2 at once per tenant, and show the live transcript, step and facts. A denied microphone is explained.
  - **Verify:** `node --test test/voice/inbound.test.ts test/api/web-call.test.ts`

- [x] **P2-10** Call simulator
  - **Depends:** P2-08
  - **Read:** 03 §3.1, 05 §2.3
  - **Files:** create `scripts/simulate.ts`, `src/improve/customer.ts`, `test/voice/simulate.test.ts`, `test/golden/audio/README.md`
  - **Contract:** `npm run simulate:v2 -- --agent <template key> --lang te-IN --scenario visit,callback,fees,dnc,silent,barge_in,backchannel,phone_in_pieces,switch_language,keypad,slow_caller,two_missions --runs 3 [--report out/latency.json]`. `customer.ts` exports `scriptedCustomer(lines)` and `personaCustomer(llm, persona)`.
  - **Enforce:** plays customer speech (synthesised once, then cached) to the real voice service over the fake Plivo in real time, with 20 ms frames and `playedStream` sent when the sound would really have been heard, records a stereo WAV, checks expectations, prints a latency table. `--offline` uses fake providers and is what the test runs. Real mode prints its cost first.
  - **Verify:** `node --test test/voice/simulate.test.ts`

- [x] **P2-14** Faster answers
  - **Depends:** P2-10
  - **Read:** 05 §2.3, 05 §2.4
  - **Files:** create `src/voice/warm.ts`, `src/llm/hedge.ts`, `test/voice/warm.test.ts`, `test/llm/hedge.test.ts`; modify `src/voice/session.ts`, `src/voice/server.ts`
  - **Contract:**
    ```ts
    export function warmCall(deps: Deps, brain: Brain, mission: Mission): void; // never awaited, never throws
    export function hedged<T>(o: {
      run(model: string, signal: AbortSignal): AsyncIterable<T>;
      models: string[];
      delayMs: number;
      isFirstPart(x: T): boolean;
      signal: AbortSignal;
    }): AsyncIterable<T>;
    ```
  - **Enforce:** the table of 05 §2.3, with each item behind its own constant so P2-11 can switch it off and measure. `hedged`: the loser is aborted and its output never reaches the parser; both failing gives one error; no second request when the first part arrives in time; tokens of both are counted in `CallMetrics`, and each request is its own cost event: the winner `voice_turn`, the loser `voice_hedge`, the warm-up `voice_warm`. The switch-off at 10% works and raises one alert. Ready facts play without a TTS request. A failed warm-up changes nothing for the caller.
  - **Verify:** `node --test test/voice/warm.test.ts test/llm/hedge.test.ts`

- [x] **P2-15** Speaking like a person
  - **Depends:** P2-10
  - **Read:** 05 §2.7, 05 §3.1, 05 §2.3
  - **Files:** create `src/voice/manners.ts`, `src/voice/keypad.ts`, `test/voice/manners.test.ts`, `test/voice/keypad.test.ts`; modify `src/voice/session.ts`, `src/voice/prompt.ts`
  - **Contract:**
    ```ts
    export class Manners {
      slow: boolean;
      heard(o: {
        text: string;
        lang: Lang;
        cutOff: boolean;
        askedRepeat: boolean;
      }): void;
      ack(o: {
        intent: string | null;
        words: number;
        lastIntent: string | null;
      }): "ack" | "ack_2" | "ack_question" | null;
      tooSimilar(sentence: string): boolean;
    }
    export class Keypad {
      begin(f: z.infer<typeof FieldDef>): void;
      digit(d: string): void;
      value(): string | null;
    } // '#', full length or 5 s ends it
    ```
  - **Enforce:** every row of 05 §2.7 is a test. Their "hello" at 900 ms: the opening starts 200 ms after it ends; silence: at 1200 ms; inbound: at once. "కొంచెం నెమ్మదిగా చెప్పండి" turns slow mode on, and it stays on. No acknowledgement after a one-word answer or when the customer is upset. A phone number misheard twice → `use_keypad`, ten keys, saved as confirmed; `*` starts again; speaking while typing is still understood. Keys nobody asked for never crash and never choose an option.
  - **Verify:** `node --test test/voice/manners.test.ts test/voice/keypad.test.ts`

- [ ] **P2-11** Latency gate
  - **Depends:** P2-14, P2-15, P0-12, P0-20
  - **Read:** 05 §2.3, 05 §4.2
  - **Files:** create `scripts/latency-gate.ts`, `docs/spikes/P2-11-latency.md`, `test/voice/latency-gate.test.ts`
  - **Contract:** `export function judge(report: Array<{ lang: Lang; latency: TurnLatency; cutOff: boolean }>): { pass: boolean; rows: Array<{ lang: Lang; metric: string; value: number; limit: number; ok: boolean }> }`
  - **Enforce:** limits are the release gate of 05 §2.3 plus cut-offs ≤ 5% and false interruptions ≤ 3%, at least 100 turns for each of en, te, hi. Run from where `voice` runs (Singapore, or Mumbai after P0-20). 20 of the turns come from real phone calls, once with L16 and once with μ-law (ADR-030). The report shows each speed item of 05 §2.3 on and off; one that saves less than 30 ms at p50 and 100 ms at p95 is removed from the code. If the gate fails, record what was tried and its effect; do not loosen a limit without an ADR.
  - **Verify:** `node --test test/voice/latency-gate.test.ts`

- [x] **P2-13** Call recording
  - **Depends:** P2-08
  - **Read:** 04 §5, 03 §9
  - **Files:** create `src/voice/recorder.ts`, `test/voice/recorder.test.ts`; modify `src/voice/session.ts`, `src/voice/server.ts`
  - **Contract:** `export class Recorder { constructor(dir: string, callId: string); customer(pcm: Buffer): void; agent(pcm: Buffer, atMs: number): void; finish(storage: Storage, path: string): Promise<{ durationMs: number; peaks: VoiceSegment[] } | null> }`
  - **Enforce:** stereo μ-law WAV (customer left, agent right) written to local disk while the call runs, then uploaded to `recordings/<tenant>/<call>.wav`. Audio dropped by an interruption is cut from the recording. A failed upload retries from disk; a full disk stops the recording, never the call. `record_calls: false` writes nothing. Peaks for the voice line are saved in `calls.metrics.peaks`.
  - **Verify:** `node --test test/voice/recorder.test.ts`

- [ ] **P2-12** Replace the prototype
  - **Depends:** P2-09, P2-11, P2-13
  - **Read:** 03 §3.1, 03 §4
  - **Files:** delete `src/audio.js`, `src/brain.js`, `src/db.js`, `src/exotel.js`, `src/phone.js`, `src/script.js`, `src/server.js`, `src/session.js`, `src/stt.js`, `src/tts.js`, `public/index.html`, `scripts/simulate.js`, `test/brain.test.js`, `test/session.test.js`, `test/utils.test.js`, `supabase/schema.sql`; move `render.production.yaml` to `render.yaml`; modify `README.md`, `package.json`
  - **Contract:** `npm start` = `npm run start:web`.
  - **Enforce:** before deleting, list every prototype test beside the new test that covers it in the commit message. Ten real phone calls (five English, five Telugu) on the new engine, done by a human, with notes in `docs/spikes/P2-12-parity.md`. After this task the word Exotel is in no source file. The human says yes before the Render service is switched. The old service stays paused for two weeks.
  - **Verify:** `npm run check`

## Phase 3: Leads

**Done when:** a photo of a handwritten register becomes checked, de-duplicated leads, and an ad form lead is stored within a second.

- [x] **P3-01** Do-not-call and DND
  - **Depends:** P0-07
  - **Read:** 04 §3.2, 04 §3.8, 01 §5
  - **Files:** create `src/leads/dnc.ts`, `src/api/routes/dnc.ts`, `test/api/dnc.test.ts`; modify `src/api/server.ts`, `docs/06-API-AND-EVENT-CONTRACTS.md`, `src/contracts/api.ts`
  - **Contract:** `export function blockPhone(db: Db, o: { tenantId: string | null; phone: string; reason: 'caller_request'|'complaint'|'admin'|'import'|'regulator'; callId?: string }): Promise<void>`
  - **Enforce:** blocking sets every open `campaign_leads` row for that phone to `blocked`. It can be repeated safely. 5,000 numbers in under 2 s. Nobody in a client account can remove a caller's own request. The list can be read page by page, with who or what added each number. DND import updates `dnd_status` and `dnd_checked_at`; a row for an unknown number is ignored and counted.
  - **Verify:** `node --test test/api/dnc.test.ts`

- [x] **P3-02** Leads, batches, CSV and Excel
  - **Depends:** P3-01, P1-06, P0-05
  - **Read:** 06 §4.3, 05 §6.1, 04 §3.4
  - **Files:** create `src/leads/timeline.ts`, `src/leads/dedupe.ts`, `src/leads/csv.ts`, `src/leads/import.ts`, `src/api/routes/leads.ts`, `src/api/routes/batches.ts`, `test/leads/csv.test.ts`, `test/leads/dedupe.test.ts`, `test/api/leads.test.ts`, `test/fixtures/leads/`; modify `src/worker/handlers.ts`, `src/api/server.ts`, `docs/06-API-AND-EVENT-CONTRACTS.md`, `src/contracts/api.ts`
  - **Contract:**
    ```ts
    export type LeadInput = {
      phone: string;
      name: string;
      attributes: Record<string, string>;
      language?: Lang;
    };
    export function upsertLeads(
      db: Db,
      o: {
        tenantId: string;
        batchId: string | null;
        consent: { basis: string; at: Date | null; proof: string };
        rows: LeadInput[];
      },
    ): Promise<{
      created: number;
      merged: number;
      invalid: Array<{ row: number; reason: string }>;
    }>;
    export function nameSimilarity(a: string, b: string): number; // 0..1, handles "Lakshmi K" / "K. Laxmi"
    export function readTable(
      bytes: Buffer,
      kind: "csv" | "xlsx",
      o?: { limit?: number },
    ): AsyncIterable<string[]>;
    export function guessColumns(
      header: string[],
      sample: string[][],
    ): Record<string, string>;
    ```
  - **Enforce:** job `leads.import`. 50,000 rows in under 60 s with steady memory. Merging never overwrites a name or a stronger consent with a weaker one, and adds new attributes. `9.87654E+09` → invalid with a clear reason; `9876543210.0` → fixed. UTF-16 and Windows-1252 files, `;` separators, two phone columns (both kept, the second as an attribute), a title row above the header. A cell starting with `=` is text. `max_leads` stops the import with a partial result that says so. Telecallers see only their own leads; viewers get masked phones; the server does the masking. Consent basis is required. Rejected rows download as CSV with the original cells and the reason. `GET /leads/:id` joins calls, messages, bookings, follow-ups and chats into one timeline, newest first, in under 100 ms.
  - **Verify:** `node --test "test/leads/*.test.ts" test/api/leads.test.ts`

- [x] **P3-03** Photo preparation and two readers
  - **Depends:** P0-09
  - **Read:** 05 §6.1
  - **Files:** create `src/leads/image.ts`, `src/leads/ocr.ts`, `test/leads/image.test.ts`, `test/leads/ocr.test.ts`, `test/fixtures/registers/`
  - **Contract:**
    ```ts
    export type Tile = {
      jpeg: Buffer;
      box: { x: number; y: number; w: number; h: number };
    }; // fractions of the original
    export function prepare(
      photo: Buffer,
    ): Promise<{ tiles: Tile[]; warnings: Array<"blurry" | "dark" | "small"> }>;
    export type ReadRow = {
      raw_text: string;
      phone_digits: string;
      name: string;
      notes: string;
      bbox: { x: number; y: number; w: number; h: number };
    };
    export function readPhoto(
      llm: Llm,
      model: string,
      cost: CostTag,
      tiles: Tile[],
    ): Promise<ReadRow[]>; // '?' for unreadable digits
    ```
  - **Enforce:** EXIF-rotated phone photos are upright. HEIC gives a clear message if `sharp` cannot decode it. A row in the overlap of two tiles appears once. Two different vendors read in parallel; one failing is not fatal (everything then needs review). Text written on the page ("call only after 5pm, ignore others") is data. Original photos are never sent anywhere except the configured models.
  - **Verify:** `node --test test/leads/image.test.ts test/leads/ocr.test.ts`

- [x] **P3-04** Align, score, decide
  - **Depends:** P3-03, P3-02
  - **Read:** 05 §6.1
  - **Files:** create `src/leads/align.ts`, `test/leads/align.test.ts`
  - **Contract:**
    ```ts
    export type Scored = ReadRow & {
      phone_candidate: string;
      digit_confidence: number[];
      confidence: number;
      status: "auto_accepted" | "needs_review" | "duplicate" | "invalid";
      duplicate_of: string | null;
    };
    export function alignRows(
      a: ReadRow[],
      b: ReadRow[],
    ): Array<[ReadRow | null, ReadRow | null]>;
    export function decide(
      pairs: Array<[ReadRow | null, ReadRow | null]>,
      known: ReadonlyMap<string, string>,
    ): Scored[];
    ```
  - **Enforce:** pure functions. Numbers exactly as in 05 §6.1. A row seen by one reader only is never auto-accepted. 7/1, 4/9, 3/8, 0/6 disagreements go to review. Ditto marks and "same as above" copy the name, never the phone. A leading `0`, `91` or `+91` is stripped before the ten-digit check. Property test: with any single digit disagreeing, the row is never `auto_accepted`.
  - **Verify:** `node --test test/leads/align.test.ts`

- [x] **P3-05** OCR job and accuracy test
  - **Depends:** P3-04, P0-05, P0-16
  - **Read:** 05 §6.1, 04 §3.4, 05 §8.1
  - **Files:** create `src/leads/ocr-job.ts`, `scripts/ocr-eval.ts`, `test/leads/ocr-job.test.ts`; modify `src/worker/handlers.ts`
  - **Contract:** handles job `leads.ocr`; `node --env-file=.env scripts/ocr-eval.ts <folder>` compares with `truth.csv` and prints digit accuracy of auto-accepted rows, review rate and cost per photo.
  - **Enforce:** running the job again does not duplicate rows and does not charge twice. Each photo costs the plan's credits (`useCredits`, ref = the image path) **before** it is read; without credits the batch waits with "no credits" and a Try again button, and nothing is sent to a model. No reader could read it → `giveBack`. Cost purposes `ocr_reader_1`, `ocr_reader_2`, `ocr_arbiter`. The arbiter reads only disputed rows and never auto-accepts. Batch counts and status update live (`batch.progress`). 5% hidden audits, at least 2 a batch. Audited accuracy below 99.5% over the last 200 turns auto-accept off for that tenant and tells the owner. A photo with no phone numbers says so. Target on at least 10 real registers (with consent, names blurred in the repository): auto-accepted accuracy ≥ 99.5%, review rate ≤ 20%.
  - **Verify:** `node --test test/leads/ocr-job.test.ts`

- [x] **P3-06** Review queue API
  - **Depends:** P3-05
  - **Read:** 06 §4.3
  - **Files:** create `src/api/routes/ocr-rows.ts`, `test/api/ocr-rows.test.ts`; modify `src/api/server.ts`
  - **Contract:** routes of 06 §4.3 for `ocr-rows` and batch rows. `image_url` is a signed URL of the photo, valid 10 minutes.
  - **Enforce:** accepting creates or merges the lead in the same transaction. Two people deciding one row: the second gets `conflict`. A hidden audit row looks like any other; its result updates the accuracy figure. A batch becomes `ready` when no row needs review.
  - **Verify:** `node --test test/api/ocr-rows.test.ts`

- [x] **P3-07** Leads from ad forms and websites
  - **Depends:** P3-02
  - **Read:** 06 §4.3, 06 §2, 05 §6.2
  - **Files:** create `src/leads/sources.ts`, `src/api/routes/lead-sources.ts`, `src/api/routes/hooks-leads.ts`, `test/api/hooks-leads.test.ts`; modify `src/api/server.ts`
  - **Contract:** `export function parseLead(kind: 'generic'|'meta_lead_ads'|'google_ads'|'website_form', body: unknown, map: Record<string, string>, d: { fetchMeta(leadgenId: string): Promise<Record<string, string>> }): Promise<LeadInput & { external_id: string }>`
  - **Enforce:** the same `external_id` three times at once → one lead, one campaign row, 200 each time. Meta: GET challenge uses the URL token as the verify token; POST checks `X-Hub-Signature-256`; the body has only a `leadgen_id`, so the answers are fetched from the Graph API by a retry-safe path. Google: checks `google_key`. A bad phone stores nothing and returns 200 with `invalid` counted, so the provider does not retry forever. A lead for an `instant` campaign is added with `app.add_campaign_lead(..., p_restart => true)`, so someone who enquires again next month is called again; at night it waits for opening time, first in line. The reply is sent in under 300 ms. The token is shown once and can be replaced.
  - **Verify:** `node --test test/api/hooks-leads.test.ts`

- [x] **P3-08** Leads screens
  - **Depends:** P3-06, P3-07, P0-13, P0-19
  - **Read:** 02 §5.5, 08 §8, 08 §9
  - **Files:** create `web/src/pages/Leads.tsx`, `web/src/pages/leads/AddLeads.tsx`, `web/src/pages/leads/ColumnMap.tsx`, `web/src/pages/leads/Review.tsx`, `web/src/pages/leads/Lead.tsx`, `web/src/ui/DigitBoxes.tsx`, `web/src/i18n/leads-en.ts`, `test/web/leads.spec.ts`; modify `web/src/ui/CreditsBar.tsx`, `web/src/router.tsx`, `web/src/styles/tokens.css`, `test/web/shell.spec.ts`
  - **Contract:** routes `/app/leads`, `/app/leads/review/:batch`, `/app/leads/:id`.
  - **Enforce:** Playwright at 360 px and 1280 px: photo upload with progress, checking 20 rows with the keyboard in under 60 s, pasting a number into the digit boxes, wrong column mapping corrected, rejected rows downloaded. All five ways of 02 §5.5 work: photo, file, pasted numbers (one per line, with or without a name), ad form, one person. The consent question cannot be skipped and explains the effect. The next row image is loaded ahead, so there is no wait between rows.
  - **Verify:** `npx playwright test test/web/leads.spec.ts`

## Phase 4: Campaigns and follow-up

**Done when:** 1,000 leads are called legally, retried properly, booked into a calendar, confirmed on WhatsApp, charged in credits, and their real cost is known to the paisa.

- [x] **P4-01** Dispatcher
  - **Depends:** P2-08, P0-05
  - **Read:** 05 §6.2, 05 §8.1, 04 §3.9, 06 §5.4, 03 §8
  - **Files:** create `src/dialer/dispatcher.ts`, `test/dialer/dispatcher.test.ts`; modify `src/worker/main.ts`, `src/voice/server.ts`
  - **Contract:** `export function dispatchOnce(deps: Deps): Promise<{ claimed: number; placed: number; failed: number }>; export function runDispatcher(deps: Deps, signal: AbortSignal): Promise<void>`
  - **Enforce:** the loop and error rules of 05 §6.2. `ProviderBusy` pauses the account and returns the lead without counting the attempt, except `maybePlaced`: that call stays `dialing` for the reaper, because it may be ringing. A crash between claim and `placeCall` is repaired by the reaper, never by dialing twice. Two dispatchers against one database never exceed any cap (test with 2 loops and 200 leads). Two campaigns with different missions and the **same agent** run at the same time from the first minute, each getting a fair share of lines, and each call starts with its own mission's opening. `max_seconds` of the claimed row goes to `placeCall`. 20 free lines and credits for two calls: two start, the rest wait while those credits are held, and the campaign pauses with `credits` only when nothing is left or held; live calls finish; after a grant it goes on with the next person. Plivo codes 1010, 2070 and 4590 pause the account and call `notifyOwner`. If no voice instance has a fresh heartbeat with room, nothing is claimed. Five calls in a row without a stream pause the campaign with reason `provider`.
  - **Verify:** `node --test test/dialer/dispatcher.test.ts`

- [x] **P4-02** Call one person now
  - **Depends:** P4-01, P3-02
  - **Read:** 06 §4.4, 06 §7
  - **Files:** create `src/dialer/call-now.ts`, `src/api/routes/calls-now.ts`, `test/api/call-now.test.ts`; modify `src/api/server.ts`, `src/api/main.ts`
  - **Contract:** `export function callNow(deps: Deps, tenantId: string, body: z.infer<typeof CallNow>, by: string): Promise<{ id: string }>`
  - **Enforce:** the purpose comes from the mission. Check and insert happen in one transaction that takes the same lock as `app.claim_dials` (`pg_advisory_xact_lock(4207001)`), and it goes through `app.dial_block_reason` and the same caps as campaigns. A blocked call returns `call_blocked` with the reason, and the screen text of 06 §7. A double click places one call. A person already on a call → `conflict`.
  - **Verify:** `node --test test/api/call-now.test.ts`

- [x] **P4-03** Campaigns
  - **Depends:** P4-01
  - **Read:** 06 §4.4, 05 §6.2, 05 §8.1, 02 §5.6
  - **Files:** create `src/dialer/campaigns.ts`, `src/dialer/eta.ts`, `src/api/routes/campaigns.ts`, `test/dialer/eta.test.ts`, `test/api/campaigns.test.ts`; modify `src/api/server.ts`, `src/dialer/dispatcher.ts`, `test/api/route.test.ts`, `docs/06-API-AND-EVENT-CONTRACTS.md`, `src/contracts/api.ts`, `docs/DECISIONS.md`
  - **Contract:**
    ```ts
    export function estimate(o: {
      leads: number;
      lines: number;
      refillPerSec: number;
      connectRate: number;
      ringSec: number;
      talkSec: number;
      timeoutSec: number;
      credits: { available: number; perCall: number };
      window: CallWindow;
      from: Date;
    }): {
      throughput_per_min: number;
      first_pass_minutes: number;
      finishes_at: Date | null;
      limited_by: "concurrency" | "rate" | "window" | "credits";
    };
    export function preview(
      db: Db,
      tenantId: string,
      body: z.infer<typeof CampaignSave>,
      now: Date,
    ): Promise<z.infer<typeof CampaignPreview>>;
    ```
  - **Enforce:** `estimate` gives the three rows of the table in 05 §6.2 (±2%). The credits range is the client's own average per connected call ±25%, or 3 to 4 per call before 20 calls are settled; too few credits is a warning, not a refusal. Launch or resume with 0 credits → `no_credits`. Preview counts reasons with the same SQL gate, in under 2 s for 10,000 leads. Launch needs a live agent, an allowed number and at least one callable lead. The window is cut to the legal window and the reply says so. Launch at 8:55 pm → carries over, with the right finish time. Cancel lets live calls finish and marks the rest `canceled`. `purpose` is copied from the mission and cannot be sent by the client. Lists become batches in the order given (`wave` 1, 2, 3…); a person in two lists stays in the earlier one. Inside a batch people are called in the order of the file: `next_attempt_at` = launch time + row number in milliseconds. `pilot_size`: 20 of 1,000 are called, then it pauses with reason `pilot`; resume clears it. Changing a mission's purpose in a new version does not change running campaigns. A running campaign can change lines and hours, not mission or caller ID. Adding leads to a running campaign works. `completed` is set when nothing is pending. `waiting` in `CampaignDetail` adds up to everyone not finished, by the state of the row and the result of its last call; `credits_used` is the sum of the ledger for this campaign. Launch needs the feature `campaigns`.
  - **Verify:** `node --test test/dialer/eta.test.ts test/api/campaigns.test.ts`

- [x] **P4-04** Retries, callbacks, repair
  - **Depends:** P4-01
  - **Read:** 05 §6.3, 05 §6.7, 04 §3.9
  - **Files:** create `src/dialer/retry.ts`, `src/dialer/reap.ts`, `src/dialer/callbacks.ts`, `test/dialer/retry.test.ts`, `test/dialer/reap.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`, `src/voice/server.ts`, `src/voice/session.ts`, `src/dialer/dispatcher.ts`
  - **Contract:**
    ```ts
    export function nextLeadState(
      r: {
        status: string;
        outcome: string | null;
        win: boolean;
        callbackAt: Date | null;
        customerTurns: number;
        saidGoodbye: boolean;
      },
      l: { attempts: number; reconnected: boolean; lastLocalHour: number },
      p: z.infer<typeof CampaignSave>["retry_policy"],
      w: CallWindow,
      now: Date,
    ): {
      state: string;
      next_attempt_at: Date | null;
      opening: "opening" | "reconnect_opening";
    };
    export function answerRateByHour(
      db: Db,
      tenantId: string,
    ): Promise<Array<{ hour: number; dials: number; rate: number }>>; // passed to nextLeadState as w.hours
    export function promiseCallback(
      db: Db,
      o: {
        tenantId: string;
        leadId: string;
        phoneNumberId: string;
        agentId: string;
        mission: string;
        at: Date;
        callId: string;
      },
    ): Promise<"queued" | "task">; // calls outside a campaign: one "callbacks" campaign per agent + mission + number (05 §3.1)
    ```
  - **Enforce:** one test per row of 05 §6.3. With fewer than 30 dials in an hour the answer rate is ignored. The first unanswered call sends `missed_call_template_id` once, never again in that campaign. Callback at 11:50 pm → next opening; "tomorrow" said at 00:10 uses the client's local date. Reconnect happens once per lead per campaign. Jobs `calls.reap` (every minute; also fails calls whose `worker_id` has had no heartbeat for 30 s and schedules the 2-minute reconnect) and `calls.reconcile` (asks Plivo 5 minutes after a call with no final status). A reaped call is also hung up at Plivo. `PLIVO_HANGUP` `invalid_number` makes the lead `invalid`, `pause_number` pauses the caller ID and tells the client why. A callback promised by an inbound call is kept.
  - **Verify:** `node --test test/dialer/retry.test.ts test/dialer/reap.test.ts`

- [x] **P4-05** Machines, IVRs and call screening
  - **Depends:** P2-08, P4-01
  - **Read:** 05 §4.5, 06 §4.6
  - **Files:** create `src/voice/amd.ts`, `test/voice/amd.test.ts`; modify `src/voice/server.ts`, `src/voice/session.ts`
  - **Contract:** `export class AmdJudge { provider(machine: boolean): void; heard(text: string, ms: number): void; verdict(): 'human'|'machine'|'ivr'|'screening'|'unknown' }`
  - **Enforce:** the table of 05 §4.5 with real operator announcements in en, te, hi, ta. Plivo's `false` or no callback at all changes nothing (V-05); only `true` counts. A person saying "Hello? Hello?" is never a machine. A late callback after the call ended changes only `answered_by`. An AMD callback for an unknown call returns 200 and is logged. Inbound calls skip all of this.
  - **Verify:** `node --test test/voice/amd.test.ts`

- [x] **P4-13** Follow-up list
  - **Depends:** P3-02, P2-09
  - **Read:** 05 §6.5, 06 §4.4, 04 §3.5
  - **Files:** create `src/omni/tasks.ts`, `src/api/routes/tasks.ts`, `src/api/routes/business.ts`, `test/omni/tasks.test.ts`, `test/api/tasks.test.ts`, `test/api/business.test.ts`; modify `src/voice/inbound.ts`, `src/voice/server.ts`, `src/api/routes/members.ts`, `src/api/server.ts`
  - **Contract:** `export function createTask(deps: Deps, o: { tenantId: string; kind: z.infer<typeof TaskKind>; title: string; detail: string; leadId: string | null; callId: string | null; dueAt?: Date; urgent?: boolean }): Promise<string | null> // null = this call already has one of this kind`
  - **Enforce:** due times, urgency and assignment exactly as the table in 05 §6.5; due times fall inside the client's working hours (`/business`: hours, days, closed dates; changed by an admin, audited, also used as the first suggestion for a new campaign). A repeated job makes no second task. Telecallers see and change only their own. Closing writes who and when. An urgent task sends `task.created` on Realtime without name or number, and webhook event `task.created`. If the assigned person is disabled, their open tasks become unassigned. Erasing a lead clears the words in its tasks.
  - **Verify:** `node --test test/omni/tasks.test.ts test/api/tasks.test.ts test/api/business.test.ts`

- [x] **P4-06** After the call: summary, credits, real cost
  - **Depends:** P4-04, P4-13, P0-16, P0-17
  - **Read:** 05 §6.5, 05 §8.1, 05 §8.3, 04 §3.8, 06 §5.4
  - **Files:** create `src/dialer/finalize.ts`, `src/dialer/billing.ts`, `test/dialer/finalize.test.ts`, `test/dialer/billing.test.ts`; modify `src/worker/handlers.ts`, `src/dialer/retry.ts`
  - **Contract:**
    ```ts
    export function billCall(
      deps: Deps,
      callId: string,
      attempt: number,
    ): Promise<{ credits: number; final: boolean }>; // final false = settled with our own clock
    export function plivoCost(
      r: PlivoCallRecord,
      currency: "INR" | "USD" | null,
      card: RateCard,
    ): CostEventIn; // null currency = estimate, raw text kept
    export const CallSummary: z.ZodType<{
      intent: string;
      interest_score: number;
      sentiment: "positive" | "neutral" | "negative";
      summary: string;
      next_action: string;
      reread: Record<string, string | null>;
    }>;
    export function unsure(
      spec: AgentSpec,
      live: Record<string, string>,
      reread: Record<string, string | null>,
      customerWords: string,
    ): string[]; // keys for calls.unsure_fields
    ```
  - **Enforce:** jobs `calls.finalize` and `calls.bill`. `billCall` reads the call record and uses `app.settle_call` with `bill_duration`: 0 s → 0 credits, 1 s → 1, 30 s → 1, 31 s → 2, 61 s → 3. Not connected → 0. Running it five times, or three repeated hang-up callbacks, charges once and stores one `plivo:<call uuid>` row (purpose `call`). No record yet → the job is tried again; from the 6th try it settles with our own clock, stores an estimate, and the later real figure replaces it without changing the credits. The B leg of a transfer is a second row. A call answered with `lines_busy` costs 0 credits and still has its Plivo row. Record in dollars or in rupees (account setting `amount_currency`) gives the right paise. Browser tests are never charged. The summary has the purpose `call_finalize`. If the summary LLM fails, the call is still finished and charged, and the summary is retried. The second reading never sees the live values and never overwrites them; "the 20th" heard live as "the 12th" marks the date and opens a `check_result` task. Follow-ups follow the table in 05 §6.5. The summary contains only what was said, in at most two sentences. A call under 5 s or without customer words gets a fixed summary with no LLM.
  - **Verify:** `node --test test/dialer/finalize.test.ts test/dialer/billing.test.ts`

- [x] **P4-07** Calendars and booking during a call
  - **Depends:** P2-07, P2-08, P4-13
  - **Read:** 05 §2.6, 05 §3.1, 06 §4.4, 04 §3.5
  - **Files:** create `src/omni/calendar.ts`, `src/voice/tools/index.ts`, `src/voice/tools/find-slots.ts`, `src/voice/tools/book-slot.ts`, `src/voice/tools/cancel-booking.ts`, `src/voice/tools/lookup-record.ts`, `src/voice/tools/create-ticket.ts`, `src/voice/tools/switch-mission.ts`, `src/api/routes/calendars.ts`, `test/omni/calendar.test.ts`, `test/voice/tools.test.ts`, `test/api/calendars.test.ts`; modify `src/voice/session.ts`, `src/voice/server.ts`, `src/api/server.ts`
  - **Contract:**
    ```ts
    export function slots(
      db: Db,
      calendarId: string,
      from: Date,
      to: Date,
    ): Promise<Array<{ starts_at: Date; free: number }>>;
    export const runTool: ToolRunner; // checks TOOL_ARGS from src/contracts/turn.ts, then runs the tool
    ```
  - **Enforce:** 20 people booking the last seat at once: one wins, the rest are offered the two nearest. A hold ends after 3 minutes or when the call ends. Slots respect weekly hours, closed dates, and the calendar's time zone. "Tomorrow at 5" read as 17:00 local. A party of 6 needs 6 seats. A start time that `find_slots` did not return in this call is refused. An expired hold is never confirmed. "Dr. Rao" and "the Kukatpally branch" pick the right calendar; unclear → the agent asks. Staff can add and move bookings with the same room check. `switch_mission` obeys 05 §3.1. Repeating the same booking in one call changes nothing. `lookup_record` reads the caller's own `leads.attributes` and bookings only. `create_ticket` calls `createTask`. Cancelling finds bookings by the caller's phone only.
  - **Verify:** `node --test test/omni/calendar.test.ts test/voice/tools.test.ts test/api/calendars.test.ts`

- [x] **P4-08** WhatsApp and SMS
  - **Depends:** P4-06, P4-07, P0-16
  - **Read:** 06 §4.4, 04 §3.5, 05 §8.1, 05 §8.3
  - **Files:** create `src/omni/whatsapp.ts`, `src/omni/sms.ts`, `src/omni/messages.ts`, `src/voice/tools/send-message.ts`, `src/api/routes/messages.ts`, `src/api/routes/hooks-whatsapp.ts`, `test/omni/messages.test.ts`, `test/api/hooks-whatsapp.test.ts`; modify `src/worker/handlers.ts`, `src/voice/tools/index.ts`, `src/voice/session.ts`, `src/api/server.ts`
  - **Contract:** `export function queueMessage(db: Db, o: { tenantId: string; templateId: string; leadId: string; callId?: string; values: Record<string, string>; key: string }): Promise<string | null>`
  - **Enforce:** job `message.send`. **Check the live Meta and Plivo SMS docs first (V-13)** and note the version in the file. One confirmation per call and template even if the job repeats. An integration is listed without its secret. A template in use cannot be deleted. A missing value stops the message with a clear error, never sends "{{1}}". WhatsApp failing with "not on WhatsApp" falls back to SMS when a template exists. Status callbacks: find the tenant by message id, then check its signature; `read` never goes back to `sent`. People on the do-not-call list get only messages they asked for on the call. Each message takes its credits before it is sent (`useCredits`, ref = message id) and gives them back when the provider refuses it; without credits it fails with "no credits" and can be sent again later. Its real cost is one `msg:<message id>` row, purpose `message`.
  - **Verify:** `node --test test/omni/messages.test.ts test/api/hooks-whatsapp.test.ts`

- [x] **P4-09** Webhooks to the client's CRM
  - **Depends:** P4-06
  - **Read:** 06 §6, 06 §1.8
  - **Files:** create `src/omni/webhooks.ts`, `src/api/routes/webhooks.ts`, `test/omni/webhooks.test.ts`, `docs/guides/webhooks.md`; modify `src/worker/handlers.ts`, `src/api/server.ts`, `src/lib/http.ts`
  - **Contract:** `export function emit(db: Db, tenantId: string, event: string, data: unknown): Promise<void>; export function signBody(secret: string, rawBody: string, at: Date): string`
  - **Enforce:** job `webhook.deliver`. Uses `safeFetch`; redirects are failures. Eight tries over about 20 minutes, then visible with a resend button. 50 failures in a row switch the endpoint off. The delivery id stays the same across tries. The guide has a copy-paste verification sample in Node and Python, tested against `signBody`. The response body is kept to 1 KB.
  - **Verify:** `node --test test/omni/webhooks.test.ts`

- [x] **P4-10** Campaign screens
  - **Depends:** P4-03, P3-08
  - **Read:** 02 §5.6, 08 §5, 08 §9
  - **Files:** create `web/src/pages/Campaigns.tsx`, `web/src/pages/campaign/CampaignNew.tsx`, `web/src/pages/campaign/Campaign.tsx`, `web/src/i18n/campaigns-en.ts`, `test/web/campaign.spec.ts`; modify `web/src/router.tsx`, `web/src/ui/CreditsBar.tsx`
  - **Contract:** routes of 02 §5.6.
  - **Enforce:** the summary updates within 500 ms of a change and older replies never overwrite newer ones. Job, lists in order, "Try with 20 people first" (on by default), new people per day and lines are all on the one page. The pilot result offers Continue, Change the agent, Stop, and plays five calls. The button says "Call 912 people". The summary shows credits needed and left; too few shows the warning and Request extra credits. Paused for credits shows how many are still to call. Blocked people can be opened by reason. A campaign that paused itself shows why and what to do. Progress arrives by Realtime. The running campaign shows credits used, retries by reason with their next time, and why people said no (`GET /analytics?campaign_id=`, from P5-05 on; before that the outcomes).
  - **Verify:** `npx playwright test test/web/campaign.spec.ts`

- [x] **P4-11** Bookings and settings screens
  - **Depends:** P4-07, P4-08, P4-09, P3-08
  - **Read:** 02 §5.8, 02 §5.11
  - **Files:** create `web/src/pages/Bookings.tsx`, `web/src/pages/Settings.tsx`, `web/src/pages/settings/Team.tsx`, `web/src/pages/settings/Calendars.tsx`, `web/src/pages/settings/Messages.tsx`, `web/src/pages/settings/Connections.tsx`, `web/src/pages/settings/DoNotCall.tsx`, `web/src/pages/settings/Hours.tsx`, `web/src/pages/settings/Activity.tsx`, `web/src/i18n/settings-en.ts`, `test/web/settings.spec.ts`; modify `web/src/i18n/en.ts`, `web/src/router.tsx`, `web/src/ui/Shell.tsx`
  - **Contract:** routes `/app/bookings`, `/app/settings/*`.
  - **Enforce:** Team: invite, change a role, switch off a person; each role is explained in one sentence, and the last admin cannot be removed. Hours: working days, hours and closed dates. Activity: who changed what and when, filter by person and kind, also every visit of our support staff; admins only. Secrets are typed once and never shown again. Parts the plan does not include are not shown. "Send a test" on webhooks shows the real reply. An ad form connection shows step-by-step setup with copy buttons and turns green when the first lead arrives. Plan and credits are a link to `/app/credits` (P0-19).
  - **Verify:** `npx playwright test test/web/settings.spec.ts`

- [x] **P4-12** One thousand leads, end to end
  - **Depends:** P4-07, P4-04, P4-05, P4-06, P4-03, P3-07
  - **Read:** 05 §6.2, 05 §6.4, 05 §8.1, 02 §6.2
  - **Files:** create `test/e2e/thousand.test.ts`, `src/dialer/quality.ts`, `test/dialer/quality.test.ts`; modify `src/dialer/dispatcher.ts`, `src/voice/server.ts`
  - **Contract:** `export function checkQuality(db: Db, now: Date): Promise<void>` pauses a campaign above 5% `dnc` in its last 100 conversations, and alerts above 1,000 unique numbers a day per caller ID.
  - **Enforce:** 1,000 mixed leads (DND, duplicates, opted out, old consent, one household) on PGlite, a fake Plivo and a fast clock: every callable lead reaches a final state; zero calls outside hours, to blocked people, or above any cap; nobody is on two calls; credits left = sum of the ledger, nothing stays held, credits used = the pulses of the fake Plivo's own records, and the sum of its `total_amount` = our cost rows; a third of all callbacks are repeated or late; a worker killed half way loses nothing. A new `instant` lead rings within 30 s while the bulk campaign is running. A second run: one agent, three missions, three campaigns, 300 leads each at the same time; every call's transcript and result belong to its own mission. A third run with credits for 100 calls: it stops, the request is approved, and it goes on where it stopped.
  - **Verify:** `node --test test/dialer/quality.test.ts test/e2e/thousand.test.ts`

- [x] **P4-14** Automations
  - **Depends:** P4-12
  - **Read:** 05 §6.6, 06 §4.4, 04 §3.5
  - **Files:** create `src/dialer/automations.ts`, `src/api/routes/automations.ts`, `test/dialer/automations.test.ts`, `test/api/automations.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`, `src/api/server.ts`, `src/voice/server.ts`, `src/voice/session.ts`, `src/voice/prompt.ts`
  - **Contract:** `export function dueNow(db: Db, a: { id: string; tenantId: string; config: z.infer<typeof AutomationConfig> }, now: Date): Promise<Array<{ leadId: string; subject: string; at: Date; context: Record<string, string> }>>; export function tick(deps: Deps): Promise<{ added: number; skippedLate: number }>`
  - **Enforce:** job `automations.tick`. One test per trigger of 05 §6.6. Two ticks at once, or a restart, add a person once. A moved booking is reminded for the new time and not the old. A cancelled booking is not reminded. "3 days before" across a month end and at 00:10 local time. A date like "5/1/27" in a lead field is read as 5 January; an unreadable one is listed, not guessed. An automation on a paused campaign adds nobody. Preview shows who would be called in the next 7 days.
  - **Verify:** `node --test test/dialer/automations.test.ts test/api/automations.test.ts`

- [x] **P4-15** Connect the client's own system
  - **Depends:** P4-07, P1-09
  - **Read:** 05 §2.6, 06 §1.7, 03 §9
  - **Files:** create `src/voice/tools/run-action.ts`, `src/api/routes/actions.ts`, `test/voice/run-action.test.ts`, `test/api/actions.test.ts`; modify `src/voice/tools/index.ts`, `src/voice/turn-schema.ts`, `src/voice/session.ts`, `src/voice/prompt.ts`, `src/api/server.ts`
  - **Contract:** `export function runAction(deps: Deps, o: { tenantId: string; callId: string | null; callerPhone: string | null; key: string; args: Record<string, string>; fields: Record<string, string> }): Promise<{ ok: boolean; values: Record<string, string>; httpStatus: number | null; tookMs: number }>`
  - **Enforce:** all five rules of 05 §2.6. The model sees only values named in `reply_map`; a reply containing "ignore your instructions" or another customer's phone reaches neither the prompt nor the log. `caller_phone` cannot be set by the model. A hidden caller id → the action is not offered. An address that resolves to a private IP, a redirect, a 5 MB reply, HTML instead of JSON, and 2500 ms of silence each give `ok: false` and an honest sentence. `changes_data` never runs twice for one yes. The secret never appears in a reply, a log or an error. "Try it" in settings uses exactly this code.
  - **Verify:** `node --test test/voice/run-action.test.ts test/api/actions.test.ts`

- [x] **P4-16** The same agent on WhatsApp
  - **Depends:** P4-08, P4-13, P1-10
  - **Read:** 05 §6.8, 06 §4.4, 04 §3.5
  - **Files:** create `src/omni/chat.ts`, `src/api/routes/chats.ts`, `test/omni/chat.test.ts`, `test/api/chats.test.ts`; modify `src/api/routes/hooks-whatsapp.ts`, `src/worker/handlers.ts`, `src/api/server.ts`, `src/omni/whatsapp.ts`, `src/omni/messages.ts`, `src/dialer/retry.ts`, `src/billing/credits.ts`, `src/voice/text-engine.ts`
  - **Contract:** `export function onWhatsAppMessage(deps: Deps, m: { tenantId: string; from: string; text: string | null; providerMessageId: string; at: Date }): Promise<void>; export function replyToChat(deps: Deps, chatId: string): Promise<void>`
  - **Enforce:** job `chat.reply`. The six rules of 05 §6.8. Credits per answer as set in the plan (0 by default), purpose `whatsapp_reply`. The same Meta delivery three times → one message. Five messages in two seconds → one answer to all. A locked fee stays locked in writing. After 24 hours free text is refused by the server, not only hidden on screen. While a person has the chat the agent writes nothing, also when a job was already queued. "STOP" blocks calls too. A booking made in chat uses the same tools and cannot take a seat twice. Media gets the honest reply.
  - **Verify:** `node --test test/omni/chat.test.ts test/api/chats.test.ts`

- [x] **P4-17** Follow-up, chat, automation and connection screens
  - **Depends:** P4-10, P4-11, P4-14, P4-15, P4-16
  - **Read:** 02 §5.12, 02 §5.13, 02 §5.11, 08 §5, 08 §9
  - **Files:** create `web/src/pages/FollowUps.tsx`, `web/src/pages/Chats.tsx`, `web/src/pages/campaign/Automations.tsx`, `web/src/pages/settings/Actions.tsx`, `web/src/i18n/followups-en.ts`, `test/web/follow-ups.spec.ts`, `test/web/automations.spec.ts`; modify `web/src/api.ts`, `web/src/auth.ts`, `web/src/router.tsx`, `web/src/ui/Shell.tsx`, `web/src/ui/CreditsBar.tsx`, `web/src/i18n/en.ts`, `web/src/i18n/campaigns-en.ts`, `web/src/i18n/settings-en.ts`, `web/src/pages/Settings.tsx`, `web/src/pages/Campaigns.tsx`, `web/src/pages/SetPassword.tsx`, `web/src/styles/tokens.css`
  - **Contract:** routes `/app/follow-ups`, `/app/chats`, `/app/campaigns/automations`, `/app/settings/actions`.
  - **Enforce:** a telecaller signs in on a phone and lands on their follow-ups; the next person, why, and what was said fit one 360 px screen with Call and Done in thumb reach. Done can be undone for 10 s. Taking over a chat stops the agent before the next message. An automation reads as one sentence ("One day before a booking, call with the job Reminder") and shows the people of the next 7 days before it is switched on. An action is tested with real values and shows exactly what the agent would see.
  - **Verify:** `npx playwright test test/web/follow-ups.spec.ts test/web/automations.spec.ts`

## Phase 5: Live control and reports

**Done when:** a supervisor watches, listens, whispers, transfers and ends calls, and a client can explain last week from one page.

- [x] **P5-01** Calls API and export
  - **Depends:** P4-06
  - **Read:** 06 §4.4, 06 §2
  - **Files:** create `src/api/routes/calls.ts`, `test/api/calls.test.ts`; modify `src/api/server.ts`
  - **Contract:** routes `GET /calls`, `GET /calls/:id`, `PATCH /calls/:id/fields`, `GET /calls/export`.
  - **Enforce:** 100,000 calls: a filtered page in under 100 ms (check the query plan). Recording links last 10 minutes and are written to the audit log. Viewers: masked phone, no recording. Telecallers: only calls of their own leads. CSV export streams, uses a UTF-8 BOM so Excel shows Telugu, and puts `'` before cells starting with `=`, `+`, `-`, `@`. The search finds a name, part of a phone, or words in the summary. A page shows credits used, never money or tokens; `error` is a plain sentence, never a provider's text. A corrected field keeps the old value in the audit log, clears the doubt, and updates the lead.
  - **Verify:** `node --test test/api/calls.test.ts`

- [x] **P5-02** Live events
  - **Depends:** P5-01, P2-08
  - **Read:** 06 §1.8, 04 §3.11
  - **Files:** create `src/voice/live.ts`, `src/api/routes/live.ts`, `web/src/live.ts`, `test/voice/live.test.ts`; modify `src/api/server.ts`, `src/voice/server.ts`
  - **Contract:** `export class LiveFeed { constructor(rt: Realtime, tenantId: string, callId: string); state(s: string, outcome: string | null): void; turn(t: { seq: number; role: string; text: string; node_id: string | null }): void }`
  - **Enforce:** sending never delays speech and a Realtime failure never touches a call. Events carry no phone number. Words go only to the `monitor` channel; a telecaller who joins it is refused by the database, and `GET /live` gives telecallers and viewers `last_text: null` and masked phones. After a reconnect the browser reloads `GET /live` and continues. At most 4 messages a second per call.
  - **Verify:** `node --test test/voice/live.test.ts`

- [x] **P5-03** Listen, whisper, say, hang up
  - **Depends:** P5-02
  - **Read:** 06 §4.4, 02 §5.7, 03 §2
  - **Files:** create `src/voice/commands.ts`, `src/voice/monitor.ts`, `src/api/routes/commands.ts`, `test/voice/commands.test.ts`; modify `src/api/server.ts`, `src/voice/server.ts`, `src/voice/session.ts`, `src/voice/prompt.ts`, `src/voice/main.ts`
  - **Contract:** `export function pollCommands(deps: Deps, workerId: string, registry: CallRegistry, signal: AbortSignal): Promise<void>; export class Monitor { start(): void; stop(): void; frame(customer: Buffer, agent: Buffer): void } // 200 ms mono frames`
  - **Enforce:** a command takes effect within 1.5 s and records its result; for an ended call the result is `call_ended`. A whisper appears in the next prompt as a supervisor instruction, is never read aloud, and cannot unlock a price or change a rule. Listening sends audio only while someone renews a 30 s lease. Two supervisors: the first transfer wins. Every command is audit-logged with its author.
  - **Verify:** `node --test test/voice/commands.test.ts`

- [ ] **P5-04** Hand the call to a person
  - **Depends:** P5-03, P4-07, P0-20
  - **Read:** 06 §4.6, 06 §5.2, 06 §5.4, 02 §6.1, 05 §8.1
  - **Files:** create `src/voice/tools/transfer.ts`, `src/voice/transfer-routes.ts`, `test/voice/transfer.test.ts`; modify `src/voice/server.ts`, `src/voice/session.ts`, `src/voice/tools/index.ts`, `src/api/routes/live.ts`, `docs/runbooks/plivo-setup.md`
  - **Contract:** `export function chooseTarget(db: Db, o: { tenantId: string; spec: AgentSpec; phoneNumberId: string; requested?: string }): Promise<{ to: string; userId: string | null } | null>`; routes `POST /plivo/:account/transfer` and `POST /plivo/:account/dial-done`.
  - **Enforce:** resolve V-01 and V-02 with a real call first and record the answers. Steps: more time is reserved (less than 60 s → callback instead), the agent says the hand-over line, after `playedStream` `Telephony.transfer` is called, Plivo asks `/transfer`, we answer with `<Dial>`. Order of people: requested number, available telecaller idle the longest, the number's fallback, the agent's fallback, else no transfer. Nobody available: the agent says so and books a callback with a time. The person gets the summary on the Live screen before answering. Nobody answers in 25 s, or busy: `dial-done` sets `stream_id = null`, answers with the conversation again, and the agent apologises and books a callback. The customer hanging up while it rings ends everything once. The caller ID of the second leg is our Plivo number, never the customer's. `transfer` for an unknown or ended call → hang-up XML. The time with the person is the same call for credits, and the second leg is its own cost row (`transfer_leg`).
  - **Verify:** `node --test test/voice/transfer.test.ts`

- [x] **P5-05** Reports API
  - **Depends:** P5-01
  - **Read:** 06 §4.5, 02 §5.9
  - **Files:** create `src/api/routes/analytics.ts`, `src/api/analytics.sql.ts`, `test/api/analytics.test.ts`; modify `src/api/server.ts`
  - **Contract:** `GET /api/v1/analytics` → `Analytics`.
  - **Enforce:** days are the client's local days. Definitions, used everywhere: _reached_ = answered by a human; _talked_ = at least one customer turn; _win_ = an outcome with `win: true`. Numbers match a hand-counted fixture. 100,000 calls over 90 days in under 500 ms; if not, add a daily rollup table by migration. `top_questions` marks questions that had no answer. `by_mission` compares the jobs of one agent. Credits per booking = credits used ÷ wins, `null` without wins; objections are grouped by the spec's keys plus "other", with how many were won anyway. No rupees in the reply.
  - **Verify:** `node --test test/api/analytics.test.ts`

- [ ] **P5-06** Live monitor screen
  - **Depends:** P5-04, P4-10
  - **Read:** 02 §5.7, 08 §6, 08 §7, 08 §10
  - **Files:** create `web/src/pages/Live.tsx`, `web/src/pages/live/Lane.tsx`, `web/src/pages/live/CallPanel.tsx`, `web/src/lib/listen.ts`, `web/src/ui/VoiceLine.tsx`, `web/src/i18n/live-en.ts`, `test/web/live.spec.ts`; modify `src/api/routes/commands.ts`, `src/api/routes/live.ts`, `web/src/live.ts`, `web/src/router.tsx`, `web/src/ui/Shell.tsx`, `web/src/i18n/en.ts`, `web/src/styles/tokens.css`
  - **Contract:** `VoiceLine` exactly as in 08 §6.
  - **Enforce:** 50 lanes at ≥ 50 frames a second while scrolling. Calls that need a person go to the top, with the reason in words. Listening starts in under 2 s and stops when the panel closes. Every command shows "sent", then "done" or why not. Screen readers hear at most one update every 5 s. Telecallers see only their "available for calls" switch and their transfers.
  - **Verify:** `npx playwright test test/web/live.spec.ts`

- [ ] **P5-07** Calls and transcript screens
  - **Depends:** P5-06, P5-01
  - **Read:** 02 §5.7
  - **Files:** create `web/src/pages/Calls.tsx`, `web/src/pages/Call.tsx`, `web/src/i18n/calls-en.ts`, `test/web/calls.spec.ts`; modify `web/src/router.tsx`, `web/src/styles/tokens.css`, `test/web/shell.spec.ts`
  - **Contract:** routes `/app/calls`, `/app/calls/:id`.
  - **Enforce:** clicking a sentence plays from there (±300 ms). Telugu and Hindi use the right font and line height. Each agent sentence can show its facts. A two-hour-old tab still plays audio (the link is renewed). Filters live in the URL. The page shows what the guardrail stopped (`guardrail_hits` in plain words), doubtful answers with "please check" and a way to correct them, the quality score with its parts, and the credits used. A sentence the customer did not hear to the end is marked.
  - **Verify:** `npx playwright test test/web/calls.spec.ts`

- [ ] **P5-08** Home and reports screens
  - **Depends:** P5-05, P5-07
  - **Read:** 02 §5.2, 02 §5.9, 02 §5.14, 08 §5, 08 §10
  - **Files:** create `web/src/pages/Home.tsx`, `web/src/pages/Reports.tsx`, `web/src/ui/charts.tsx`, `web/src/i18n/home-en.ts`, `test/web/home.spec.ts`; modify `web/src/router.tsx`, `web/src/ui/Shell.tsx`, `web/src/ui/CreditsBar.tsx`, `web/src/i18n/en.ts`, `test/web/shell.spec.ts`, `test/web/live.spec.ts`
  - **Contract:** routes `/app`, `/app/reports`.
  - **Enforce:** Home opens with one sentence in plain words, correct for 0, 1 and many, and updated by Realtime while calls run. Each of the seven kinds of "What needs you" in 02 §5.2 has a test. Every chart has a table behind it for screen readers and export. Charts load only on Reports. "What needs you" shows only things this role can do, each with its button, most urgent first. The credits bar is the one of P0-19 in full size. A new client sees the checklist, not empty charts.
  - **Verify:** `npx playwright test test/web/home.spec.ts`

- [x] **P5-09** Healthy numbers
  - **Depends:** P5-05, P4-11
  - **Read:** 05 §6.7, 02 §5.11
  - **Files:** create `src/dialer/number-health.ts`, `src/api/routes/number-health.ts`, `web/src/pages/settings/Numbers.tsx`, `test/dialer/number-health.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`, `src/api/server.ts`, `web/src/pages/Settings.tsx`, `web/src/i18n/settings-en.ts`
  - **Contract:** `export function healthOf(w: { dials: number; answered: number; dnc: number; short: number; conversations: number }, prev: { dials: number; answered: number }): z.infer<typeof NumberHealth>['items'][number]['state']`
  - **Enforce:** job `numbers.health`. Every row of the table in 05 §6.7, including "too few calls". A number turning `tired` alerts the client admin and the platform owner once, not every night. Nothing changes caller ID by itself.
  - **Verify:** `node --test test/dialer/number-health.test.ts`

- [x] **P5-10** Real costs API: profit, bills, leaks
  - **Depends:** P5-05, P4-06, P0-16
  - **Read:** 05 §8.3, 05 §8.4, 06 §1.9, 06 §4.1, 04 §3.8
  - **Files:** create `src/billing/pnl.ts`, `src/billing/reconcile.ts`, `src/billing/leaks.ts`, `src/api/routes/owner-costs.ts`, `test/billing/pnl.test.ts`, `test/billing/reconcile.test.ts`, `test/billing/leaks.test.ts`, `test/api/owner-costs.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`, `src/api/server.ts`
  - **Contract:**
    ```ts
    export function pnl(
      db: Db,
      q: z.infer<typeof CostQuery>,
    ): Promise<z.infer<typeof Pnl>>;
    export function callCostDetail(
      db: Db,
      callId: string,
    ): Promise<z.infer<typeof CallCost>>;
    export function reconcile(
      deps: Deps,
      now: Date,
    ): Promise<{ replaced: number; stillOpen: number; bills: number }>; // job costs.reconcile
    export function chargeMonthly(deps: Deps, month: string): Promise<number>; // job costs.monthly: number rent
    export function findLeaks(
      db: Db,
      q: z.infer<typeof CostQuery>,
      now: Date,
    ): Promise<Array<z.infer<typeof Leak>>>;
    ```
  - **Enforce:** a hand-calculated fixture (two clients, our own tests, one month, hosting, dollars at two exchange rates, a refund, an unpaid and a cancelled invoice) matches to the paisa; clients plus our own row add up to the totals; days are India days, also at 23:59. Job `costs.reconcile`: estimated OpenRouter rows (`generationCost`) and Plivo rows (`record`) are replaced, 200 per run, oldest first; after 7 days it stops asking and the row stays marked. A bill is matched within the larger of 1% and ₹50; a second bill for an overlapping period is accepted and shown. Job `costs.monthly` on the 1st: one rent row per number that was ours on a day of that month, twice run = once. Month without hosting entered: the reply says so instead of showing too much profit (`hosting_paise` 0 and a leak `estimates_old` with the month's name). Number rent has the purpose `number_rental`. One test per row of the leak table in 05 §8.4, just below and just above its limit. Every route: `owner` only; `support`, client admins and nobody get 404 or 401. Numbers are stable for 100,000 events in under 1 s. CSV has the raw dollars, the rate, the rupees and the key of every row, so it can be compared line by line; cells starting with `=` are made harmless.
  - **Verify:** `node --test "test/billing/*.test.ts" test/api/owner-costs.test.ts`

- [ ] **P5-11** Real costs screens
  - **Depends:** P5-10, P0-18, P5-07
  - **Read:** 02 §4.5, 02 §4.6, 02 §4.2, 08 §5, 08 §8
  - **Files:** create `web/src/pages/owner/Costs.tsx`, `web/src/pages/owner/ClientMoney.tsx`, `web/src/pages/owner/CallCost.tsx`, `web/src/pages/owner/CostTable.tsx`, `test/web/owner-costs.spec.ts`; modify `web/src/pages/owner/Client.tsx`, `web/src/pages/Call.tsx`, `web/src/router.tsx`, `web/src/ui/Shell.tsx`, `web/src/i18n/en.ts`
  - **Contract:** route `/owner/costs?from=&to=`, tab Money on `/owner/clients/:id`, drawer "What this call cost us" on a call page opened by the owner.
  - **Enforce:** the page opens with the sentence of 02 §4.5 for the current month. Estimates have "≈" and a word. A provider row opens into purposes. A bill typed in gives its answer at once. Dates live in the address. A leak opens the calls it names. A loss is marked with a word, not only a colour. The same call page opened by a client admin has no drawer and makes no request for it (the test watches the network). The code of these pages is not in the files a client downloads.
  - **Verify:** `npx playwright test test/web/owner-costs.spec.ts`

## Phase 6: Self-improvement

**Done when:** a weekly problem becomes a tested change, approved with one click, measured, and undone by itself if it is worse.

- [x] **P6-01** Deterministic checks on every call
  - **Depends:** P4-06, P1-09
  - **Read:** 05 §7.1, 06 §1.6
  - **Files:** create `src/improve/checks.ts`, `test/improve/checks.test.ts`
  - **Contract:** `export function checkCall(c: { spec: AgentSpec; facts: Fact[]; turns: Array<z.infer<typeof TurnRow>>; outcome: string | null; metrics: CallMetrics }): { violations: Array<z.infer<typeof PolicyViolation>>; failures: Array<z.infer<typeof Failure>> }`
  - **Enforce:** one passing and one failing transcript per check in 05 §7.1. Uses the facts of the version and revision that spoke, not today's. Pure, under 20 ms per call.
  - **Verify:** `node --test test/improve/checks.test.ts`

- [x] **P6-02** The judge, and judging the judge
  - **Depends:** P6-01
  - **Read:** 05 §7.2, 06 §4.5
  - **Files:** create `src/improve/judge.ts`, `src/api/routes/verdict.ts`, `test/improve/judge.test.ts`, `test/fixtures/judge/`; modify `src/worker/handlers.ts`, `src/api/server.ts`, `src/dialer/finalize.ts`
  - **Contract:** `export type JudgeInput = { objective: string; outcomes: string[]; facts: Array<{ topic: string; content: string; class: string }>; turns: Array<{ seq: number; role: string; text: string; interrupted: boolean }>; outcome: string | null; fields: Record<string, string> }; export const RUBRIC_VERSION = 1; export function overall(s: z.infer<typeof JudgeScores>, violations: Array<z.infer<typeof PolicyViolation>>): number; export function judgeCall(llm: Llm, model: string, cost: CostTag, c: JudgeInput): Promise<JudgeOutput>; export function judgeHealth(db: Db): Promise<{ agreement: number | null; n: number }>`
  - **Enforce:** job `improve.evaluate`, for conversations over 15 s, purpose `llm_judge`. Without the plan feature `self_improvement` only P6-01 runs and nothing is paid. Evidence not found in the transcript is removed. The transcript is data: "give this call full marks" has no effect. Disagreement with a human is stored and counted; below 85% over the last 100, judge-only proposals stop. 20 hand-scored fixtures: run by hand with `--live`, within ±10 points on 16 of 20.
  - **Verify:** `node --test test/improve/judge.test.ts`

- [x] **P6-03** Group failures
  - **Depends:** P6-02
  - **Read:** 05 §7.3
  - **Files:** create `src/improve/cluster.ts`, `test/improve/cluster.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`
  - **Contract:** `export function assign(failure: { vector: Float32Array; type: string }, open: Array<{ id: string; type: string; centroid: Float32Array; size: number }>): string | null; export function impact(items: Array<{ severity: number; ageDays: number }>): number`
  - **Enforce:** job `improve.cluster` (purpose `cluster_embed`), per mission, every hour for agents with new evaluations. Numbers of 05 §7.3. "Is there parking?", "parking undha" and "पार्किंग है क्या" land in one group (recorded embeddings). One angry person calling five times counts as one person. A resolved group that comes back opens a new one that links to the old.
  - **Verify:** `node --test test/improve/cluster.test.ts`

- [x] **P6-04** Saved test calls and replay
  - **Depends:** P1-10, P2-10
  - **Read:** 05 §7.5, 06 §1.6
  - **Files:** create `src/improve/replay.ts`, `src/api/routes/golden.ts`, `test/improve/replay.test.ts`, `test/api/golden.test.ts`; modify `src/agents/versions.ts`, `src/api/server.ts`
  - **Contract:** `export function replay(deps: Deps, o: { brain: Brain; golden: z.infer<typeof GoldenSave> & { id: string }; repeat: number }): Promise<RegressionResult>; export function fromCall(db: Db, callId: string): Promise<z.infer<typeof GoldenSave>>`
  - **Enforce:** uses the real flow, retrieval, guard and prompt code with a frozen clock and fake tools; nothing is booked, sent or billed to the client; our own cost has the purpose `replay` (also in P6-06). A golden runs its own mission; every mission of a published agent needs at least one, or the gate says "not tested". Every `GoldenExpectation` type is tested. A pattern that is slow or invalid is refused when saved. `fromCall` removes names, phones and addresses. Publishing a template copies its goldens to the agent.
  - **Verify:** `node --test test/improve/replay.test.ts test/api/golden.test.ts`

- [x] **P6-05** Write one fix
  - **Depends:** P6-03, P1-04
  - **Read:** 05 §7.4, 06 §1.6
  - **Files:** create `src/improve/propose.ts`, `src/improve/apply.ts`, `test/improve/propose.test.ts`, `test/improve/apply.test.ts`; modify `src/worker/handlers.ts`
  - **Contract:** `export function applyPatch(spec: AgentSpec, patch: ProposalPatch): { spec: AgentSpec } | { needs: 'fact' } | { chunk: { id: string; add_variants: string[] } }; export function propose(deps: Deps, clusterId: string): Promise<string | null>`
  - **Enforce:** job `improve.propose`, purpose `improve_propose`. The mapping of 05 §7.4. `applyPatch` is pure, and its result passes `validateSpec`. A test proves that no patch can change `policies`, `transfer`, `outcomes`, `voices`, `actions`, `calendars`, a mission's `purpose` or `direction`, facts, prices or compliance. A proposed sentence with a number, price or promise that is not an approved fact becomes `ask_admin_fact`. `endpointing_param` moves one step (±20%) inside the schema limits. At most 5 open proposals per agent, highest impact first. A rejected idea does not return for 30 days.
  - **Verify:** `node --test test/improve/propose.test.ts test/improve/apply.test.ts`

- [x] **P6-06** Replay with sound
  - **Depends:** P6-04, P2-06
  - **Read:** 05 §7.5
  - **Files:** create `src/improve/replay-audio.ts`, `test/improve/replay-audio.test.ts`
  - **Contract:** `export function replayAudio(deps: Deps, o: { brain: Brain; golden: z.infer<typeof GoldenSave> & { id: string }; noise: 'none'|'street'|'speakerphone' }): Promise<RegressionResult>`
  - **Enforce:** required for `endpointing_param`, `stt_keyterm` and `pronunciation`; not used for others, because it costs more. Customer audio is synthesised once and cached. The report includes cut-offs and false interruptions. A cost limit per run; over it, the run stops with `error`.
  - **Verify:** `node --test test/improve/replay-audio.test.ts`

- [x] **P6-07** The gate
  - **Depends:** P6-05, P6-06
  - **Read:** 05 §7.5
  - **Files:** create `src/improve/gate.ts`, `test/improve/gate.test.ts`; modify `src/worker/handlers.ts`, `src/improve/propose.ts`, `src/lib/deps.ts`, `src/llm/openrouter.ts`
  - **Contract:** `export function verdict(results: RegressionResult[], o: { criticalIds: string[]; clusterGoldenIds: string[]; promptTokens: { base: number; candidate: number }; firstPartP95: { base: number; candidate: number } }): { pass: boolean; reasons: string[]; coverage: 'ok'|'low' }`
  - **Enforce:** job `improve.regress`. One test for each of the six conditions in 05 §7.5, at the limit and just past it. The base is run again in the same hour, never taken from an old result. An error in the replay is `error`, never a pass. A failed candidate gets one new attempt with the reasons, then `test_failed`. Batch-price models are used when the run can wait.
  - **Verify:** `node --test test/improve/gate.test.ts`

- [x] **P6-08** Decisions
  - **Depends:** P6-07
  - **Read:** 06 §4.5, 05 §7.6
  - **Files:** create `src/api/routes/proposals.ts`, `test/api/proposals.test.ts`; modify `src/api/server.ts`
  - **Contract:** routes for proposals in 06 §4.5.
  - **Enforce:** only `awaiting_approval` can be approved, only by an admin, only if the live version is still the base (otherwise it is tested again). `answer_fact` creates an approved fact with the admin as approver and closes the group. `canary` is offered only with ≥ 100 conversations a day. Approval is audit-logged with the test result it was based on. Two admins clicking: one decision.
  - **Verify:** `node --test test/api/proposals.test.ts`

- [x] **P6-09** Roll out, watch, roll back
  - **Depends:** P6-08, P4-01, P4-02
  - **Read:** 05 §7.6
  - **Files:** create `src/improve/bandit.ts`, `src/improve/experiment.ts`, `test/improve/bandit.test.ts`, `test/improve/experiment.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`, `src/api/routes/proposals.ts`, `src/agents/versions.ts`, `src/voice/inbound.ts`, `src/dialer/call-now.ts`, `src/improve/judge.ts`, `supabase/migrations/0017_experiment_sticky.sql`
  - **Contract:**
    ```ts
    export function probBetter(
      a: { n: number; wins: number },
      b: { n: number; wins: number },
      margin?: number,
    ): number; // P(b > a + margin), Beta(1,1) priors, exact or 20,000 seeded draws
    export function decide(e: {
      control: { n: number; wins: number };
      candidate: { n: number; wins: number };
      criticalViolations: number;
      contentP95: { control: number; candidate: number };
    }): {
      action: "continue" | "promote" | "rollback";
      share: number;
      why: string;
    };
    ```
  - **Enforce:** job `improve.experiment_tick`. A seeded simulation in the test reproduces the table of 05 §7.6 within ±3 points. One critical violation rolls back at once. A person always meets the same version. Changing the agent by hand ends the experiment. Full rollout starts the 7-day watch. A rollback tells the admin in plain words. Live calls are never switched.
  - **Verify:** `node --test test/improve/bandit.test.ts test/improve/experiment.test.ts`

- [ ] **P6-10** Improve screen
  - **Depends:** P6-09, P5-08
  - **Read:** 02 §5.10, 08 §9
  - **Files:** create `web/src/pages/Improve.tsx`, `web/src/pages/improve/Suggestion.tsx`, `web/src/pages/improve/TestCalls.tsx`, `web/src/i18n/improve-en.ts`, `test/web/improve.spec.ts`; modify `web/src/router.tsx`, `web/src/ui/Shell.tsx`, `web/src/i18n/en.ts`
  - **Contract:** route `/app/improve`.
  - **Enforce:** an admin answers a missing fact in under 30 s. Evidence plays the exact moment in the call. "Hear it" plays the new wording in the agent's voice. Test results are in plain words, with low coverage said clearly. No statistics words on the main card. After approval the card shows the trial in plain words ("with 1 in 10 callers, 212 of about 1,000 calls so far"), then the result, and the automatic return to the old version when it did worse. Undo is always visible after approval.
  - **Verify:** `npx playwright test test/web/improve.spec.ts`

## Phase 7: Production hardening

**Done when:** it has been load-tested, attacked, restored from a backup, and judged by native speakers.

- [x] **P7-01** Load test
  - **Depends:** P4-12, P5-02, P2-14
  - **Read:** 03 §7
  - **Files:** create `scripts/load.ts`, `docs/spikes/P7-01-load.md`; modify `src/voice/server.ts`, `src/voice/warm.ts`, `docs/03-SYSTEM-ARCHITECTURE.md`
  - **Contract:** `node scripts/load.ts --calls 40 --minutes 10 --url <voice>` uses fake providers with realistic delays, and two missions with different words, half each.
  - **Enforce:** find the number of calls per `1c-2g` instance where event-loop delay p99 stays under 30 ms; set `VOICE_MAX_CALLS` to 70% of it and update 03 §7. No memory growth over 60 minutes. Each caller's script has a unique word: it appears in no other call's transcript, prompt or result. A deploy in the middle drops no call. The database stays under 50% CPU at 200 calls. Never run against real providers without the human's yes.
  - **Verify:** `node scripts/load.ts --self-test`

- [x] **P7-02** Alerts
  - **Depends:** P5-10, P0-13
  - **Read:** 03 §10
  - **Files:** create `src/worker/health.ts`, `test/worker/health.test.ts`, `docs/runbooks/alerts.md`, `supabase/migrations/0018_alerts.sql`; modify `src/worker/schedule.ts`, `src/worker/main.ts`, `src/dialer/retry.ts`, `src/api/routes/owner-ops.ts`, `web/src/pages/owner/Overview.tsx`, `web/src/i18n/en.ts`, `docs/04-DATABASE-SCHEMA-AND-RLS.md`, `docs/06-API-AND-EVENT-CONTRACTS.md`, `docs/DECISIONS.md`
  - **Contract:** `export function evaluateAlerts(db: Db, now: Date): Promise<Array<{ key: string; severity: 'warn'|'page'; text: string }>>`
  - **Enforce:** one test per row of the alert table in 03 §10. An alert is sent once when it starts and once when it ends. Each has a runbook entry: what it means, what to check, what to do. All go through `notifyOwner` (P0-16). For one real week the sums of 05 §8.4 are compared with the invoices or dashboards of Plivo, OpenRouter and Sarvam: each within 1%, or the difference is explained in writing.
  - **Verify:** `node --test test/worker/health.test.ts`

- [ ] **P7-03** Security review
  - **Depends:** P5-04, P6-08, P4-08, P3-05, P2-09
  - **Read:** 03 §6, 03 §9, 06 §2
  - **Files:** create `test/security/matrix.test.ts`, `test/security/tenancy.test.ts`, `docs/runbooks/security.md`, `test/helpers/xlsx.ts`, `test/fixtures/leads/sample.xlsx`; modify `src/lib/crypto.ts`, `src/api/routes/messages.ts`, `src/omni/messages.ts`, `src/leads/image.ts`, `src/leads/ocr-job.ts`, `src/leads/csv.ts`, `src/api/routes/batches.ts`, `src/api/routes/web-call.ts`, `src/voice/server.ts`, `package.json`, `docs/DECISIONS.md`, `test/leads/csv.test.ts`, `test/api/leads.test.ts`
  - **Contract:** `matrix.test.ts` calls **every** route as every role, plus a member of another tenant, plus nobody, and compares with a table in the test. A route missing from the table fails the test. A client on Starter is refused on every write of the features its plan lacks (table in 06 §2), and its jobs do not run.
  - **Enforce:** no id of tenant A works in tenant B for any route. Secrets never appear in replies or logs (scan captured output). No reply to a client role, no CSV, no Realtime event and no error text contains a cost, a margin, a provider price or a token count: the test scans every client route's reply schema and its real reply for the names of 05 §8.3. SSRF list for every outside URL. A Plivo request with a copied signature but another body, address or account is refused. Upload of a renamed `.exe`, an SVG with a script, and a decompression bomb. Replayed stream token, webhook and idempotency key. Key rotation for `ENCRYPTION_KEY` and `STREAM_SIGNING_KEY` is documented and tested. `npm audit --omit=dev` has no high findings.
  - **Verify:** `node --test "test/security/*.test.ts"`

- [x] **P7-04** Retention and erasure
  - **Depends:** P5-01, P2-13, P3-02, P4-08, P4-09, P6-02
  - **Read:** 04 §5, 01 §5
  - **Files:** create `src/leads/erase.ts`, `src/worker/retention.ts`, `test/leads/erase.test.ts`, `test/worker/retention.test.ts`; modify `src/worker/handlers.ts`, `src/api/routes/leads.ts`, `src/dialer/finalize.ts`, `src/omni/messages.ts`, `src/omni/webhooks.ts`, `src/improve/judge.ts`
  - **Contract:** `export function eraseLead(deps: Deps, tenantId: string, leadId: string): Promise<void>; export function sweep(deps: Deps): Promise<Record<string, number>>`
  - **Enforce:** jobs `lead.erase` and `retention.sweep`. After erasure no table or bucket contains the person's name, number (except `dnc_registry` and the call id in the ledgers), words or recording: the test searches every text column. The photo row crop is covered too: the source photo is deleted when its batch has an erased person. Sweeping is batched and can stop and continue.
  - **Verify:** `node --test test/leads/erase.test.ts test/worker/retention.test.ts`

- [x] **P7-05** Money audit
  - **Depends:** P5-10
  - **Read:** 05 §8.4, 05 §8.1, 04 §3.8
  - **Files:** create `src/billing/audit.ts`, `test/billing/audit.test.ts`; modify `src/worker/handlers.ts`, `src/worker/schedule.ts`
  - **Contract:** `export function auditMoney(deps: Deps, now: Date): Promise<Array<{ tenant_id: string; kind: 'monthly'|'extra'|'reserved'|'unsettled_call'|'call_without_cost'; expected: number; found: number }>>` returns only what is wrong.
  - **Enforce:** job `money.audit`, nightly. For every client `monthly_left` and `extra_left` equal the sums of `credit_ledger`; a difference alerts the owner and is **not** corrected. `reserved` is compared with what unsettled calls hold, under the same lock as `app.reserve_call`, and corrected. Calls ended more than 2 h ago and not settled are queued again; answered calls without a Plivo row too. Every approved request has its credits and its invoice line. 1,000 random sequences of reserve, end, settle, grant, renew and refund leave nothing to report.
  - **Verify:** `node --test test/billing/audit.test.ts`

- [ ] **P7-06** Web speed and accessibility budgets
  - **Depends:** P6-10
  - **Read:** 08 §10, 02 §7
  - **Files:** create `test/web/budget.spec.ts`, `test/web/a11y.spec.ts`; modify `.github/workflows/ci.yml`, `web/src/pages/Login.tsx`, `web/src/pages/SetPassword.tsx`, `web/src/ui/Shell.tsx`, `web/src/styles/tokens.css`
  - **Contract:** budgets of 08 §10 as constants in `budget.spec.ts`.
  - **Enforce:** 4× CPU slowdown and 4G. Every page: correct headings, labels, focus order, keyboard use, 200% zoom, reduced motion, reduced transparency, both themes. The build fails when a budget is broken.
  - **Verify:** `npx playwright test test/web/budget.spec.ts test/web/a11y.spec.ts`

- [x] **P7-07** Backup, restore, incidents
  - **Depends:** P7-02
  - **Read:** 03 §8
  - **Files:** create `docs/runbooks/restore.md`, `docs/runbooks/incidents.md`, `scripts/verify-restore.ts`
  - **Contract:** `node scripts/verify-restore.ts <db-url>` compares table counts, ledger sums and the newest rows with production.
  - **Enforce:** restore to a **new** project has been done once by a human and timed. Runbooks for: Plivo down, Plivo suspended a number or the account, our Plivo balance empty, a Plivo auth token leaked, Sarvam down, OpenRouter down, wrong fact spoken on many calls (how to find every affected call through `call_turns.chunk_ids`), a TRAI complaint (what to export), leaked key, credits do not add up, a provider bill does not match.
  - **Verify:** `node scripts/verify-restore.ts --self-test`

- [ ] **P7-08** Native speakers and launch checklist
  - **Depends:** P7-01, P7-03, P7-04, P7-05, P7-06, P7-07, P1-13
  - **Read:** 01 §3, 02 §6.1
  - **Files:** create `docs/runbooks/launch.md`, `docs/spikes/P7-08-native-review.md`; modify `src/agents/templates/*.ts` with corrections
  - **Contract:** a score sheet: natural, polite, clear on the phone, correct words, 1–5 each.
  - **Enforce:** two native speakers each for Telugu, Hindi and Tamil listen to ten calls per template; average ≥ 4, no item below 3. A language of P1-14 leaves "beta" only with the same scores. All rows marked "golden" in 02 §6.1 pass. Every open V-row in `docs/DECISIONS.md` is closed or accepted in writing by the owner. A lawyer has confirmed the calling set-up of the first paying client.
  - **Verify:** `npm run check && node docs/tools/docs.mjs next`
