import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../../src/lib/env.ts';

const KEY = Buffer.alloc(32, 7).toString('base64');
const good = {
  SERVICE: 'voice', PUBLIC_WEB_URL: 'https://app.example.com', PUBLIC_VOICE_URL: 'https://voice.example.com',
  DATABASE_URL: 'postgres://u:p@h:6543/db', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'srk',
  ENCRYPTION_KEY: KEY, STREAM_SIGNING_KEY: 'sign', OPENROUTER_API_KEY: 'or', SARVAM_API_KEY: 'sv', DEEPGRAM_API_KEY: 'dg',
};
const web = { ...good, SERVICE: 'web', DATABASE_DIRECT_URL: 'postgres://u:p@h:5432/db', SUPABASE_ANON_KEY: 'anon' };

test('loadEnv returns defaults, numbers and arrays', () => {
  const e = loadEnv(good);
  assert.equal(e.SERVICE, 'voice');
  assert.equal(e.VOICE_MAX_CALLS, 40);
  assert.equal(e.LOG_LEVEL, 'info');
  assert.equal(typeof e.PORT, 'number');
  assert.deepEqual(e.LLM_TURN_MODELS, ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna']);
  assert.equal(e.LLM_VISION_MODELS.length, 3);
  assert.equal(e.EMBED_MODEL, 'baai/bge-m3');
});

test('loadEnv parses overrides: numbers and comma lists with spaces', () => {
  const e = loadEnv({ ...good, PORT: '8081', VOICE_MAX_CALLS: '12', LLM_TURN_MODELS: 'a/x, b/y ,' });
  assert.equal(e.PORT, 8081);
  assert.equal(e.VOICE_MAX_CALLS, 12);
  assert.deepEqual(e.LLM_TURN_MODELS, ['a/x', 'b/y']);
});

test('loadEnv names every missing variable in one message', () => {
  assert.throws(
    () => loadEnv({ SERVICE: 'worker' }),
    (err: Error) => {
      for (const k of ['PUBLIC_WEB_URL', 'PUBLIC_VOICE_URL', 'DATABASE_URL', 'SUPABASE_URL', 'ENCRYPTION_KEY', 'DEEPGRAM_API_KEY'])
        assert.match(err.message, new RegExp(k));
      return true;
    },
  );
});

test('web needs the direct URL and anon key; voice does not', () => {
  assert.doesNotThrow(() => loadEnv(good));
  assert.throws(() => loadEnv({ ...good, SERVICE: 'web' }), /DATABASE_DIRECT_URL.*SUPABASE_ANON_KEY|SUPABASE_ANON_KEY.*DATABASE_DIRECT_URL/s);
  assert.equal(loadEnv(web).SERVICE, 'web');
});

test('loadEnv never prints a value, even an invalid one', () => {
  const secret = 'hunter2-not-base64-and-short';
  assert.throws(
    () => loadEnv({ ...good, ENCRYPTION_KEY: secret, PUBLIC_WEB_URL: 'not a url secret-url-text', SERVICE: 'bogus-service' }),
    (err: Error) => {
      assert.match(err.message, /ENCRYPTION_KEY/);
      assert.match(err.message, /PUBLIC_WEB_URL/);
      assert.match(err.message, /SERVICE/);
      for (const v of [secret, 'secret-url-text', 'bogus-service']) assert.ok(!err.message.includes(v), `leaked ${v}`);
      return true;
    },
  );
});

test('ENCRYPTION_KEY must be 32 bytes of base64', () => {
  assert.throws(() => loadEnv({ ...good, ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') }), /ENCRYPTION_KEY/);
});
