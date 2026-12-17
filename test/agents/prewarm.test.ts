import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { RateCard } from '../../src/billing/cost.ts';
import type { Db } from '../../src/db/client.ts';
import { prewarmAgent } from '../../src/agents/prewarm.ts';
import { handlers } from '../../src/worker/handlers.ts';
import { getTemplate, fillTemplate } from '../../src/agents/templates/index.ts';
import { createAgent, publish, saveDraft } from '../../src/agents/versions.ts';
import { cacheKey } from '../../src/voice/tts/speaker.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

const db = await makeDb();
beforeEach(async () => {
  await db.query('truncate tenants cascade');
});

async function makeRateCard(): Promise<RateCard> {
  const rdb: Db = {
    async query<T>() {
      return [
        { provider: 'sarvam', service: 'tts', item: 'bulbul:v4-flash', unit: '1k_chars', price_paise: 200, price_usd_micros: null, effective_from: '2026-12-01' },
      ] as T[];
    },
    tx: (fn) => fn(rdb),
  };
  const card = new RateCard(rdb, () => new Date('2026-12-15T07:00:00Z'));
  await card.load();
  return card;
}

test('agent.prewarm synthesises fixed lines & approved spoken facts at normal and slow pace, 4 at a time, skipping existing, slowing down on 429', async () => {
  const s = await seedTenant(db);
  const deps = fakeDeps({ db });
  const card = await makeRateCard();

  const agentId = await createAgent(db, s.tenantId, { name: 'Demo', template_key: 'education', direction: 'outbound', prompt: null }, s.adminId);
  const tpl = getTemplate('education')!;
  const { spec } = fillTemplate(tpl, { name: 'Pace Creators', languages: ['en-IN', 'te-IN'] });
  // Keep only a small set of lines + one with a placeholder to verify placeholder lines are skipped
  spec.lines = {
    ...Object.fromEntries(Object.entries(spec.lines).map(([k, v]) => [k, v])),
    personal_greet: { text: { 'en-IN': 'Hi {name}', 'te-IN': 'హాయ్ {name}' }, who: 'engine' },
  };
  const [cur] = await db.query<{ spec_hash: string }>('select spec_hash from agent_versions where agent_id = $1', [agentId]);
  await saveDraft(db, agentId, spec, cur!.spec_hash);

  // Approve 1 fact with spoken wording, leave another unapproved
  const chunks = await db.query<{ id: string }>('select id from knowledge_chunks where agent_id = $1 order by created_at', [agentId]);
  await db.query(`update knowledge_chunks set approved_at = now(), spoken = '{"en-IN":"Monthly fee is 3500 rupees.","te-IN":"నెలవారీ ఫీజు 3500 రూపాయలు."}'::jsonb where id = $1`, [chunks[0]!.id]);
  const pub = await publish(db, agentId, s.adminId);

  // Pre-seed one item in tts-cache bucket so prewarm skips it
  const skipKey = cacheKey({ text: 'Okay.', lang: 'en-IN', model: 'bulbul:v4-flash', voice: 'simran_en_customer', pace: 1 });
  await deps.storage.put('tts-cache', skipKey, Buffer.alloc(160, 1), 'audio/pcm');

  let active = 0;
  let maxConcurrent = 0;
  let hit429 = 0;
  const synthesized: Array<{ text: string; lang: string; pace: number }> = [];

  const fetchFn = (async (_url: string, init: RequestInit) => {
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    const body = JSON.parse(String(init.body)) as { text: string; target_language_code: string; pace: number };
    await new Promise((r) => setTimeout(r, 8));
    active--;
    // Return 429 on first two calls to prove slowdown + retry without failing
    if (hit429 < 2) {
      hit429++;
      return new Response(null, { status: 429 });
    }
    synthesized.push({ text: body.text, lang: body.target_language_code, pace: body.pace });
    return new Response(Buffer.alloc(320, 2), { status: 200 });
  }) as unknown as typeof fetch;

  await prewarmAgent(deps, s.tenantId, pub.version_id, { fetchFn, card, retryDelayMs: 10 });

  assert.equal(maxConcurrent, 4);
  assert.equal(hit429, 2);

  // Existing item was skipped
  assert.equal(synthesized.some((x) => x.text === 'Okay.' && x.lang === 'en-IN' && x.pace === 1), false);
  // Slow pace (0.88) of Okay. WAS synthesized
  assert.equal(synthesized.some((x) => x.text === 'Okay.' && x.lang === 'en-IN' && x.pace === 0.88), true);
  // Approved fact spoken wording in both languages at both paces
  assert.equal(synthesized.some((x) => x.text === 'Monthly fee is 3500 rupees.' && x.lang === 'en-IN' && x.pace === 1), true);
  assert.equal(synthesized.some((x) => x.text === 'Monthly fee is 3500 rupees.' && x.lang === 'en-IN' && x.pace === 0.88), true);
  assert.equal(synthesized.some((x) => x.text === 'నెలవారీ ఫీజు 3500 రూపాయలు.' && x.lang === 'te-IN' && x.pace === 1), true);
  // Line with placeholder was NOT synthesized
  assert.equal(synthesized.some((x) => x.text.includes('{name}') || x.text.startsWith('Hi ')), false);

  // Cost events: tts:prewarm:<cacheKey>:<yyyy-mm-dd>, purpose tts_prewarm, 0 for skipped item
  assert.equal(deps.fake.costs.length, synthesized.length);
  assert.equal(deps.fake.costs.some((c) => c.idempotency_key.startsWith(`tts:prewarm:${skipKey}:`)), false);
  for (const c of deps.fake.costs) {
    assert.match(c.idempotency_key, /^tts:prewarm:[0-9a-f]{64}:2026-12-15$/);
    assert.equal(c.purpose, 'tts_prewarm');
    assert.equal(c.source, 'computed');
  }

  // Worker handler requires a tenantId and invokes prewarmAgent cleanly when items are already cached
  const ac = new AbortController();
  await assert.rejects(() => handlers['agent.prewarm']!({ agent_version_id: pub.version_id }, { deps, tenantId: null, attempt: 1, signal: ac.signal }));
  await handlers['agent.prewarm']!({ agent_version_id: pub.version_id }, { deps, tenantId: s.tenantId, attempt: 1, signal: ac.signal });
});
