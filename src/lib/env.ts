import { z } from 'zod';

const str = z.string().min(1);
const list = (def: string) => z.string().default(def).transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean));
const key32 = str.refine((s) => /^[A-Za-z0-9+/]+={0,2}$/.test(s) && Buffer.from(s, 'base64').length === 32);

const Schema = z.object({
  SERVICE: z.enum(['web', 'voice', 'worker']),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PUBLIC_WEB_URL: z.url(),
  PUBLIC_VOICE_URL: z.url(),
  DATABASE_URL: str,
  DATABASE_DIRECT_URL: str.optional(), // web only; checked below
  SUPABASE_URL: z.url(),
  SUPABASE_ANON_KEY: str.optional(), // web only; checked below
  SUPABASE_SERVICE_ROLE_KEY: str,
  ENCRYPTION_KEY: key32,
  STREAM_SIGNING_KEY: str,
  OPENROUTER_API_KEY: str,
  LLM_TURN_MODELS: list('anthropic/claude-haiku-5.5,openai/gpt-6-luna'),
  LLM_JUDGE_MODEL: str.default('anthropic/claude-haiku-5.5'),
  LLM_BUILDER_MODEL: str.default('anthropic/claude-sonnet-5.5'),
  LLM_VISION_MODELS: list('anthropic/claude-haiku-5.5,google/gemini-3.5-flash-lite,anthropic/claude-sonnet-5.5'),
  EMBED_MODEL: str.default('baai/bge-m3'),
  SARVAM_API_KEY: str,
  DEEPGRAM_API_KEY: str,
  VOICE_MAX_CALLS: z.coerce.number().int().min(1).default(40),
  SENTRY_DSN: str.optional(),
  ALERT_WEBHOOK_URL: str.optional(),
});
export type Env = Readonly<z.infer<typeof Schema>>;

const WEB_ONLY = ['DATABASE_DIRECT_URL', 'SUPABASE_ANON_KEY'] as const;

// Empty strings count as unset (Render and .env files leave blanks). Messages carry names only, never values.
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const src = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''));
  const r = Schema.safeParse(src);
  const missing = new Set<string>();
  const invalid = new Set<string>();
  if (r.success) {
    if (r.data.SERVICE === 'web') for (const k of WEB_ONLY) if (!r.data[k]) missing.add(k);
  } else {
    for (const i of r.error.issues) (src[String(i.path[0])] === undefined ? missing : invalid).add(String(i.path[0]));
    if (src.SERVICE === 'web') for (const k of WEB_ONLY) if (!src[k]) missing.add(k);
  }
  if (missing.size || invalid.size || !r.success) {
    const parts = [];
    if (missing.size) parts.push(`missing: ${[...missing].join(', ')}`);
    if (invalid.size) parts.push(`invalid: ${[...invalid].join(', ')}`);
    throw new Error(`Bad environment (${parts.join('; ')})`);
  }
  return Object.freeze(r.data);
}
