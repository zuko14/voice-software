import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../../src/db/client.ts';
import type { CostEventIn } from '../../src/contracts/billing.ts';
import { log } from '../../src/lib/log.ts';
import { RateCard, costEvent, createCostSink } from '../../src/billing/cost.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

const shared = await makeDb(); // one migrated database for the file, as in test/db/queue.test.ts
beforeEach(async () => { await shared.query('delete from provider_cost_events'); await shared.query(`delete from provider_rates where source_note like 'test:%'`); });

const AT = '2026-12-15T07:00:00Z';
const ev = (key: string, over: Partial<CostEventIn> = {}): CostEventIn =>
  ({ idempotency_key: key, tenant_id: null, provider: 'plivo', service: 'telephony', purpose: 'call', source: 'computed', cost_paise: 38, occurred_at: AT, ...over });
const rows = (db: Db) => db.query<Record<string, any>>('select * from provider_cost_events order by idempotency_key');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A Db whose record_costs can be switched off, and which remembers every batch it was given. */
function flaky(db: Db) {
  const state = { down: false, batches: [] as number[] };
  const wrapped: Db = {
    query: async (text, params) => {
      if (text.includes('record_costs')) {
        if (state.down) throw new Error('database is away');
        state.batches.push(JSON.parse(params![0] as string).length);
      }
      return db.query(text, params);
    },
    tx: (fn) => db.tx(fn),
  };
  return { db: wrapped, state };
}

test('events go to app.record_costs in batches of 100, and flush() writes the rest', async () => {
  const { db, state } = flaky(shared);
  const sink = createCostSink(db, { everyMs: 3_600_000 });
  for (let i = 0; i < 250; i++) sink.add(ev(`plivo:b${String(i).padStart(3, '0')}`));
  await sink.flush();
  assert.equal((await rows(db)).length, 250);
  assert.ok(state.batches.every((n) => n <= 100), `batches: ${state.batches}`);
  assert.equal(state.batches.reduce((a, b) => a + b, 0), 250);
  await sink.stop();
});

test('a timer writes after everyMs; add() itself never waits for the database', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const { db, state } = flaky(shared);
    const sink = createCostSink(db, { everyMs: 5000 });
    sink.add(ev('plivo:timer1'));
    assert.equal(state.batches.length, 0);
    mock.timers.tick(4999);
    assert.equal(state.batches.length, 0);
    mock.timers.tick(1);
    await sink.flush(); // joins the write the timer started
    assert.deepEqual(state.batches, [1]);
    await sink.stop();
  } finally { mock.timers.reset(); }
});

test('the same key twice in one batch, in two batches or from two sinks costs once', async () => {
  const a = createCostSink(shared, { everyMs: 3_600_000 });
  const b = createCostSink(shared, { everyMs: 3_600_000 });
  a.add(ev('plivo:dup')); a.add(ev('plivo:dup'));
  await a.flush();
  a.add(ev('plivo:dup'));
  b.add(ev('plivo:dup'));
  await a.flush(); await b.flush();
  const r = await rows(shared);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.cost_paise, 38);
  await a.stop(); await b.stop();
});

test('a final figure replaces an estimate; an estimate never replaces a final figure', async () => {
  const sink = createCostSink(shared, { everyMs: 3_600_000 });
  sink.add(ev('openrouter:g1', { provider: 'openrouter', service: 'llm', purpose: 'voice_turn', source: 'estimated', cost_paise: 10 }));
  await sink.flush();
  sink.add(ev('openrouter:g1', { provider: 'openrouter', service: 'llm', purpose: 'voice_turn', source: 'provider_reported', cost_paise: 12 }));
  await sink.flush();
  assert.deepEqual((await rows(shared)).map((r) => [r.source, r.cost_paise]), [['provider_reported', 12]]);
  sink.add(ev('openrouter:g1', { provider: 'openrouter', service: 'llm', purpose: 'voice_turn', source: 'estimated', cost_paise: 99 }));
  await sink.flush();
  assert.deepEqual((await rows(shared)).map((r) => [r.source, r.cost_paise]), [['provider_reported', 12]]);
  // and inside one batch the final figure wins whatever the order
  sink.add(ev('openrouter:g2', { source: 'provider_reported', cost_paise: 5 }));
  sink.add(ev('openrouter:g2', { source: 'estimated', cost_paise: 77 }));
  await sink.flush();
  assert.equal((await rows(shared)).find((r) => r.idempotency_key === 'openrouter:g2')!.cost_paise, 5);
  await sink.stop();
});

test('the database away: nothing is lost, and everything arrives once it is back', async () => {
  const { db, state } = flaky(shared);
  const sink = createCostSink(db, { everyMs: 3_600_000 });
  state.down = true;
  for (let i = 0; i < 150; i++) sink.add(ev(`plivo:down${i}`));
  await assert.doesNotReject(sink.flush()); // a failed write is not an error for the caller
  assert.equal((await rows(db)).length, 0);
  state.down = false;
  await sink.flush();
  assert.equal((await rows(db)).length, 150);
  await sink.stop();
});

test('above max waiting events the oldest are dropped, with one alert line holding the count', async () => {
  const { db, state } = flaky(shared);
  const alerts = mock.method(log, 'error', () => {});
  try {
    const sink = createCostSink(db, { everyMs: 3_600_000, max: 1000, batch: 100 });
    state.down = true;
    for (let i = 0; i < 1005; i++) sink.add(ev(`plivo:over${String(i).padStart(4, '0')}`));
    await sink.flush();
    assert.equal(alerts.mock.callCount(), 1);
    assert.equal((alerts.mock.calls[0]!.arguments[0] as { dropped: number }).dropped, 5);
    state.down = false;
    await sink.flush();
    const keys = (await rows(db)).map((r) => r.idempotency_key);
    assert.equal(keys.length, 1000);
    assert.equal(keys[0], 'plivo:over0005'); // 0000 to 0004 were the oldest
    await sink.stop();
  } finally { alerts.mock.restore(); }
});

test('stop() writes what is left and stops the timer', async () => {
  const sink = createCostSink(shared, { everyMs: 3_600_000 });
  sink.add(ev('plivo:last1')); sink.add(ev('plivo:last2'));
  await sink.stop();
  assert.equal((await rows(shared)).length, 2);
});

test('an event that fails its Zod check is logged and dropped, its batch survives', async () => {
  const warns = mock.method(log, 'warn', () => {});
  try {
    const sink = createCostSink(shared, { everyMs: 3_600_000 });
    sink.add(ev('plivo:good1'));
    assert.doesNotThrow(() => {
      sink.add(ev('plivo:bad-both', { usd_micros: 5 })); // both a paise and a dollar amount
      sink.add(ev('plivo:bad-micros', { cost_paise: null, usd_micros: 12.34 })); // not whole millionths
      sink.add({ nope: true } as never);
    });
    sink.add(ev('plivo:good2'));
    await sink.flush();
    assert.deepEqual((await rows(shared)).map((r) => r.idempotency_key), ['plivo:good1', 'plivo:good2']);
    assert.equal(warns.mock.callCount(), 3);
    await sink.stop();
  } finally { warns.mock.restore(); }
});

// ---------- RateCard and costEvent ----------
const rate = (over: Record<string, unknown>) => shared.query(
  `insert into provider_rates(provider,service,item,unit,price_paise,price_usd_micros,effective_from,source_note) values($1,$2,$3,$4,$5,$6,$7,'test: rate')`,
  [over.provider ?? 'sarvam', over.service ?? 'stt', over.item, over.unit ?? 'minute', over.paise ?? null, over.usd ?? null, over.from ?? '2026-12-01']);
const STT = { provider: 'sarvam', service: 'stt', item: 'saaras:v4', unit: 'minute' };

test('RateCard prices from provider_rates in the natural unit; dollars are whole millionths', async () => {
  await rate({ provider: 'test', service: 'llm', item: 'm1', unit: '1m_tokens_in', usd: 100 });
  const card = new RateCard(shared, () => new Date(AT));
  await card.load();
  assert.deepEqual(card.price(STT, new Date(AT), 120), { cost_paise: 98 });                 // 120 s = 2 min × ₹0.49
  assert.deepEqual(card.price({ ...STT, item: 'bulbul:v4-flash', service: 'tts', unit: '1k_chars' }, new Date(AT), 500), { cost_paise: 100 });
  assert.deepEqual(card.price({ provider: 'deepgram', service: 'stt', item: 'nova-3', unit: 'minute' }, new Date(AT), 120), { usd_micros: 11600 });
  // $0.00001234 is 12 millionths, not 0.0000123
  const p = card.price({ provider: 'test', service: 'llm', item: 'm1', unit: '1m_tokens_in' }, new Date(AT), 123_400);
  assert.deepEqual(p, { usd_micros: 12 });
  assert.equal(card.price({ ...STT, item: 'unknown' }, new Date(AT), 60), null);
});

test('a price that starts tomorrow is not used today, and the newest earlier price wins', async () => {
  await rate({ item: 'later', paise: 100, from: '2026-12-01' });
  await rate({ item: 'later', paise: 200, from: '2026-12-16' });
  const card = new RateCard(shared, () => new Date(AT));
  await card.load();
  const r = { ...STT, item: 'later' };
  assert.deepEqual(card.price(r, new Date('2026-12-15T07:00:00Z'), 60), { cost_paise: 100 });
  assert.deepEqual(card.price(r, new Date('2026-12-15T19:00:00Z'), 60), { cost_paise: 200 }); // 00:30 on the 16th in India
  assert.deepEqual(card.price(r, new Date('2026-12-17T07:00:00Z'), 60), { cost_paise: 200 });
  assert.equal(card.price(r, new Date('2026-11-30T07:00:00Z'), 60), null);
});

test('the rate card is reloaded after 10 minutes, in the background', async () => {
  let t = Date.parse(AT);
  const card = new RateCard(shared, () => new Date(t));
  await card.load();
  const r = { ...STT, item: 'fresh' };
  assert.equal(card.price(r, new Date(AT), 60), null);
  await rate({ item: 'fresh', paise: 7 });
  t += 9 * 60_000;
  card.price(r, new Date(AT), 60);
  await sleep(50);
  assert.equal(card.price(r, new Date(AT), 60), null);
  t += 2 * 60_000;
  card.price(r, new Date(AT), 60); // starts the reload, answers from the old card
  await sleep(100);
  assert.deepEqual(card.price(r, new Date(AT), 60), { cost_paise: 7 });
});

test('costEvent builds a CostEventIn from the tag; no rate means 0 paise, estimated, no exception', async () => {
  const card = new RateCard(shared, () => new Date(AT));
  await card.load();
  const { tenantId } = await seedTenant(shared, { leads: 0 }); // tenant_id is a real foreign key
  const tag = { purpose: 'stt_live', tenantId, callId: '22222222-2222-4222-8222-222222222222' } as const;
  const base = { key: 'stt:abc:1', provider: 'sarvam', service: 'stt', model: 'saaras:v4', quantity: 120, at: new Date(AT), card, rate: STT } as const;
  const e = costEvent(tag, base);
  assert.deepEqual([e.idempotency_key, e.tenant_id, e.call_id, e.campaign_id, e.agent_id, e.purpose, e.cost_paise, e.usd_micros, e.source, e.occurred_at],
    ['stt:abc:1', tag.tenantId, tag.callId, null, null, 'stt_live', 98, null, 'computed', AT.replace('Z', '.000Z')]);

  const usd = costEvent({ purpose: 'stt_live', tenantId: null }, { ...base, key: 'stt:abc:2', provider: 'deepgram', model: 'nova-3', rate: { provider: 'deepgram', service: 'stt', item: 'nova-3', unit: 'minute' } });
  assert.deepEqual([usd.cost_paise, usd.usd_micros, usd.source], [null, 11600, 'computed']);

  const none = costEvent({ purpose: 'message', tenantId: null }, { ...base, key: 'msg:abc', provider: 'meta', service: 'message', rate: { provider: 'meta', service: 'message', item: 'marketing', unit: 'message' } });
  assert.deepEqual([none.cost_paise, none.usd_micros, none.source], [0, null, 'estimated']);
  assert.match(none.raw_amount!, /no price.*meta.*marketing/);

  // what costEvent builds is what the sink accepts and the database stores
  const sink = createCostSink(shared, { everyMs: 3_600_000 });
  for (const x of [e, usd, none]) sink.add(x);
  await sink.stop();
  const r = await rows(shared);
  assert.deepEqual(r.map((x) => [x.idempotency_key, x.cost_paise > 0, x.usd_micros, x.source]),
    [['msg:abc', false, null, 'estimated'], ['stt:abc:1', true, null, 'computed'], ['stt:abc:2', true, 11600, 'computed']]);
});
