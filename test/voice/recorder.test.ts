import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getTemplate } from '../../src/agents/templates/index.ts';
import type { PlivoOut } from '../../src/contracts/plivo.ts';
import type { TurnRow } from '../../src/contracts/api.ts';
import { makeBrain, type Brain } from '../../src/knowledge/brain.ts';
import type { Deps, Storage } from '../../src/lib/deps.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { Breaker } from '../../src/llm/breaker.ts';
import { CallRegistry } from '../../src/voice/registry.ts';
import { Recorder, type RecorderFs, type VoiceSegment } from '../../src/voice/recorder.ts';
import { buildVoiceServer } from '../../src/voice/server.ts';
import { CallSession, type CallInfo, type CallResult, type CallSink, type Clock } from '../../src/voice/session.ts';
import type { SttEvent, SttStream } from '../../src/voice/stt/types.ts';
import { LineCache, Speaker } from '../../src/voice/tts/speaker.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { FakePlivo } from '../helpers/fake-plivo.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import type { z } from 'zod';

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'ira-rec-test-'));
}

function pcmTone(ms: number, amp = 8000): Buffer {
  const samples = ms * 8;
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / 8000) * amp);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

class FakeClock implements Clock {
  #now = 1_000_000;
  #nextId = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number { return this.#now; }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(h: unknown): void {
    if (typeof h === 'number') this.#timers.delete(h);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, e] of this.#timers) {
        if (e.at <= target && e.at < nextAt) { nextAt = e.at; nextId = id; }
      }
      if (nextId === null) break;
      const e = this.#timers.get(nextId)!;
      this.#timers.delete(nextId);
      this.#now = e.at;
      e.fn();
      for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    }
    this.#now = target;
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  }
}

function parseStereoMulawWav(wav: Buffer) {
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 7, 'audioFormat must be 7 (mu-law)');
  assert.equal(wav.readUInt16LE(22), 2, 'channels must be 2 (stereo)');
  assert.equal(wav.readUInt32LE(24), 8000, 'sampleRate must be 8000 Hz');
  assert.equal(wav.readUInt16LE(32), 2, 'blockAlign must be 2');
  assert.equal(wav.readUInt16LE(34), 8, 'bitsPerSample must be 8');
  assert.equal(wav.subarray(36, 40).toString('ascii'), 'data');
  const dataBytes = wav.readUInt32LE(40);
  assert.equal(wav.length, 44 + dataBytes);
  return wav.subarray(44);
}

test('writes stereo mu-law WAV to disk while call runs, uploads to recordings/<tenant>/<call>.wav, computes peaks', async () => {
  const dir = makeTmpDir();
  try {
    const deps = fakeDeps();
    const callId = randomUUID();
    const tenantId = randomUUID();
    const rec = new Recorder(dir, callId);

    rec.customer(pcmTone(200, 9000)); // 0..200 ms on left
    rec.agent(pcmTone(200, 7000), 300); // 300..500 ms on right

    const localWav = join(dir, `${callId}.wav`);
    assert.ok(existsSync(localWav), 'WAV file must exist on disk while call is running');

    const path = `${tenantId}/${callId}.wav`;
    const res = await rec.finish(deps.storage, path);
    assert.ok(res !== null);
    assert.equal(res.durationMs, 500);

    const uploaded = await deps.storage.get('recordings', path);
    assert.ok(uploaded !== null, 'WAV must be uploaded to recordings bucket');
    const data = parseStereoMulawWav(uploaded);
    assert.equal(data.length, 500 * 8 * 2); // 500 ms * 8 samples/ms * 2 channels

    // Left channel (customer): active 0..200 ms, silence (0xff) 200..500 ms
    let leftActive = 0;
    for (let s = 0; s < 1600; s++) if (data[s * 2] !== 0xff) leftActive++;
    assert.ok(leftActive > 1400, 'left channel must contain customer audio in 0..200 ms');
    for (let s = 1600; s < 4000; s++) assert.equal(data[s * 2], 0xff, 'left channel silent after 200 ms');

    // Right channel (agent): silence (0xff) 0..300 ms, active 300..500 ms
    for (let s = 0; s < 2400; s++) assert.equal(data[s * 2 + 1], 0xff, 'right channel silent before 300 ms');
    let rightActive = 0;
    for (let s = 2400; s < 4000; s++) if (data[s * 2 + 1] !== 0xff) rightActive++;
    assert.ok(rightActive > 1400, 'right channel must contain agent audio in 300..500 ms');

    // Peaks: one customer segment 0..200, one agent segment 300..500, each with 2 peaks in (0, 1]
    assert.deepEqual(
      res.peaks.map((p) => ({ who: p.who, start_ms: p.start_ms, end_ms: p.end_ms, len: p.peaks.length })),
      [
        { who: 'customer', start_ms: 0, end_ms: 200, len: 2 },
        { who: 'agent', start_ms: 300, end_ms: 500, len: 2 },
      ],
    );
    for (const seg of res.peaks) {
      for (const pk of seg.peaks) assert.ok(pk > 0 && pk <= 1);
    }

    assert.equal(existsSync(localWav), false, 'local temp WAV should be removed after successful upload');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed upload retries from disk and preserves file until upload succeeds', async () => {
  const dir = makeTmpDir();
  try {
    const callId = randomUUID();
    const tenantId = randomUUID();
    const path = `${tenantId}/${callId}.wav`;
    const rec = new Recorder(dir, callId, { retryDelaysMs: [1, 1] });
    rec.customer(pcmTone(100, 6000));

    // Case 1: all 3 attempts fail -> returns null, file remains on disk
    let attempts = 0;
    const stored = new Map<string, Buffer>();
    const flakyStorage: Storage = {
      signUpload: async () => ({ url: 'memory://up', expiresAt: new Date() }),
      signDownload: async () => 'memory://down',
      put: async (b, p, d) => {
        attempts++;
        if (attempts <= 3) throw new Error('storage unavailable');
        stored.set(`${b}/${p}`, d);
      },
      get: async (b, p) => stored.get(`${b}/${p}`) ?? null,
      remove: async () => {}, list: async () => [],
    };

    const first = await rec.finish(flakyStorage, path);
    assert.equal(first, null);
    assert.equal(attempts, 3);
    assert.equal(existsSync(join(dir, `${callId}.wav`)), true, 'file must stay on disk when upload fails');

    // Case 2: subsequent retry reads from disk and succeeds
    const second = await rec.finish(flakyStorage, path);
    assert.ok(second !== null);
    assert.equal(second.durationMs, 100);
    assert.ok(stored.has(`recordings/${path}`));
    assert.equal(existsSync(join(dir, `${callId}.wav`)), false, 'file removed once upload succeeds');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full disk (ENOSPC) stops recording without crashing the recorder or call', async () => {
  const dir = makeTmpDir();
  try {
    const deps = fakeDeps();
    const callId = randomUUID();
    let writes = 0;
    const fullDiskFs: Partial<RecorderFs> = {
      writeSync: () => {
        writes++;
        if (writes >= 2) {
          const err = Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
          throw err;
        }
        return 44;
      },
    };
    const rec = new Recorder(dir, callId, { fs: fullDiskFs });
    // Must never throw
    assert.doesNotThrow(() => {
      rec.customer(pcmTone(200, 8000));
      rec.agent(pcmTone(200, 8000), 250);
    });
    const res = await rec.finish(deps.storage, `t/${callId}.wav`);
    assert.equal(res, null);
    assert.equal(await deps.storage.get('recordings', `t/${callId}.wav`), null);

    // Also verify unwritable path (dir is a regular file) never throws
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const rec2 = new Recorder(blocker, callId);
    assert.doesNotThrow(() => {
      rec2.customer(pcmTone(100, 5000));
      rec2.agent(pcmTone(100, 5000), 100);
    });
    assert.equal(await rec2.finish(deps.storage, `t/${callId}.wav`), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CallSession cuts audio dropped by an interruption from the recording', async () => {
  const dir = makeTmpDir();
  try {
    const tpl = getTemplate('education')!;
    const spec = structuredClone(tpl.spec);
    spec.turn_taking.hello_wait_ms = 0;
    spec.turn_taking.bargein_min_words = 1;
    // Long opening so we can interrupt mid-stream
    spec.lines[spec.missions[0]!.opening]!.text['en-IN'] = 'Hello! This is a long opening message that will be interrupted partway through.';
    const brain = makeBrain(
      { versionId: randomUUID(), revision: 1, tenantId: randomUUID(), agentId: randomUUID(), spec, actions: [] },
      [],
    );
    const clock = new FakeClock();
    const callId = randomUUID();
    const recorder = new Recorder(dir, callId);

    // Return 1,800 ms of loud audio for the opening
    const longPcm = pcmTone(1800, 9000);
    const ttsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ audios: [longPcm.toString('base64')] }), { status: 200 });

    const deps = fakeDeps();
    const speaker = new Speaker({
      env: deps.env,
      cache: new LineCache(deps.storage),
      breakers: { sarvam: new Breaker('sarvam'), deepgram: new Breaker('deepgram') },
      costs: deps.costs,
      cost: { purpose: 'tts_live', tenantId: brain.tenantId, callId },
      sessionId: callId,
      fetchFn: ttsFetch,
    });

    let onStt!: (e: SttEvent) => void;
    const sent: PlivoOut[] = [];
    const results: CallResult[] = [];
    const sink: CallSink = {
      turn(_t: z.infer<typeof TurnRow>) {},
      state() {},
      async finish(r) { results.push(r); },
    };

    const session = new CallSession({
      brain,
      info: {
        callId,
        sessionId: callId,
        maxSeconds: 120,
        tenantId: brain.tenantId,
        direction: 'outbound',
        lead: null,
        mission: brain.spec.missions[0]!.id,
        brief: '',
        context: {},
        previous: null,
        openingLine: brain.spec.missions[0]!.opening,
        tz: 'Asia/Kolkata',
      },
      deps,
      speaker,
      openStt: (o) => {
        onStt = o.onEvent;
        const stt: SttStream = { write() {}, setLanguage() {}, close() {}, seconds: () => 0 };
        return stt;
      },
      send: (m) => sent.push(m),
      hangUp: () => {},
      tools: async () => ({ ok: false, text: 'none' }),
      sink,
      clock,
      recorder,
    });

    // Let opening synthesize & queue playAudio chunks
    await clock.advance(50);
    assert.ok(sent.some((m) => m.event === 'playAudio'), 'opening audio should be sent');

    // Only 200 ms elapsed before customer interrupts
    await clock.advance(200);
    session.onAudio(pcmTone(100, 8000));
    onStt({ type: 'partial', text: 'Stop wait please' });
    await clock.advance(20);

    assert.ok(sent.some((m) => m.event === 'clearAudio'), 'interruption must send clearAudio');

    await session.end('customer');
    assert.equal(results.length, 1);

    const recPath = `${brain.tenantId}/${callId}.wav`;
    const rec = await recorder.finish(deps.storage, recPath);
    assert.ok(rec !== null);
    const uploaded = await deps.storage.get('recordings', recPath);
    assert.ok(uploaded !== null);
    const data = parseStereoMulawWav(uploaded);

    // Count active agent samples on right channel: must be <= ~300 ms (far less than 1,800 ms)
    let activeAgentSamples = 0;
    for (let s = 0; s < data.length / 2; s++) {
      if (data[s * 2 + 1] !== 0xff) activeAgentSamples++;
    }
    const recordedAgentMs = activeAgentSamples / 8;
    assert.ok(recordedAgentMs > 50 && recordedAgentMs <= 350, `expected cut agent audio ~200 ms, got ${recordedAgentMs} ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('voice server records call + saves calls.metrics.peaks when record_calls=true and writes nothing when record_calls=false', async () => {
  const dir = makeTmpDir();
  const db = await makeDb();
  const seeded = await seedTenant(db);
  const plivo = new FakePlivo({ authId: `MA_${seeded.accountId.slice(0, 8)}`, authToken: 'rec-secret-tok' });
  const cipher = encrypt(JSON.stringify({ auth_token: plivo.authToken }), fakeDeps().env.ENCRYPTION_KEY);
  const [sec] = await db.query<{ id: string }>(`insert into secrets (kind, ciphertext) values ('plivo', $1) returning id`, [cipher]);
  await db.query(`update telephony_accounts set auth_id = $1, secret_id = $2 where id = $3`, [plivo.authId, sec!.id, seeded.accountId]);

  const tpl = getTemplate('education')!;
  const verOn = randomUUID();
  const specOn = structuredClone(tpl.spec);
  specOn.turn_taking.hello_wait_ms = 0;
  specOn.policies.record_calls = true;
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 2, 'published', $4, 'h-on')`,
    [verOn, seeded.tenantId, seeded.agentId, JSON.stringify(specOn)],
  );

  const verOff = randomUUID();
  const specOff = structuredClone(tpl.spec);
  specOff.turn_taking.hello_wait_ms = 0;
  specOff.policies.record_calls = false;
  await db.query(
    `insert into agent_versions (id, tenant_id, agent_id, version, status, spec, spec_hash) values ($1, $2, $3, 3, 'published', $4, 'h-off')`,
    [verOff, seeded.tenantId, seeded.agentId, JSON.stringify(specOff)],
  );

  const deps = fakeDeps({ db });
  const srv = buildVoiceServer(deps, {
    registry: new CallRegistry(10),
    recordingDir: dir,
    hangupGraceMs: 50,
    ttsFetch: async () => new Response(JSON.stringify({ audios: [pcmTone(200, 7000).toString('base64')] }), { status: 200 }),
    openStt: (() => ({ write() {}, setLanguage() {}, close() {}, seconds: () => 0 })) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
  });

  const addr = await srv.listen();
  try {
    // 1. record_calls: true -> uploads WAV, sets recording_path, saves calls.metrics.peaks
    const callOn = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
       values ($1, $2, 'outbound', '+919876500111', $3, $4, $5, $6, 'invite_visit', 'in_progress')`,
      [callOn, seeded.tenantId, seeded.accountId, seeded.numberId, seeded.agentId, verOn],
    );
    const { signStream } = await import('../../src/telephony/stream-token.ts');
    const tokOn = signStream(deps.env.STREAM_SIGNING_KEY, callOn, deps.now());
    const wsOn = await plivo.connectStream(`${addr.replace(/^http/, 'ws')}/media/${tokOn}`, { callId: callOn, streamId: 'st-on' });
    await wsOn.waitFor((l) => l.some((m) => m.event === 'checkpoint'));
    const ckOn = wsOn.received.find((m): m is Extract<PlivoOut, { event: 'checkpoint' }> => m.event === 'checkpoint')!;
    wsOn.sendEvent({ event: 'playedStream', streamId: 'st-on', name: ckOn.name });
    wsOn.sendEvent({ event: 'media', media: { payload: pcmTone(200, 8000).toString('base64') } });
    await new Promise((r) => setTimeout(r, 40));
    wsOn.sendEvent({ event: 'stop', streamId: 'st-on' });
    await new Promise((r) => wsOn.ws.once('close', r));
    await srv.drain(2000);

    const [rowOn] = await db.query<{ recording_path: string | null; metrics: { peaks?: VoiceSegment[] } }>(
      `select recording_path, metrics from calls where id = $1`,
      [callOn],
    );
    const expectedPath = `${seeded.tenantId}/${callOn}.wav`;
    assert.equal(rowOn!.recording_path, expectedPath);
    assert.ok(await deps.storage.get('recordings', expectedPath) !== null);
    assert.ok(Array.isArray(rowOn!.metrics.peaks) && rowOn!.metrics.peaks.length >= 1);
    assert.ok(rowOn!.metrics.peaks.some((s) => s.who === 'customer'));
    assert.ok(rowOn!.metrics.peaks.some((s) => s.who === 'agent'));

    // 2. record_calls: false -> writes nothing on disk, nothing in storage, recording_path null, no peaks
    const callOff = randomUUID();
    await db.query(
      `insert into calls (id, tenant_id, direction, customer_phone, telephony_account_id, phone_number_id, agent_id, agent_version_id, mission, status)
       values ($1, $2, 'outbound', '+919876500112', $3, $4, $5, $6, 'invite_visit', 'in_progress')`,
      [callOff, seeded.tenantId, seeded.accountId, seeded.numberId, seeded.agentId, verOff],
    );
    const srvOff = buildVoiceServer(deps, {
      registry: new CallRegistry(10),
      recordingDir: dir,
      hangupGraceMs: 50,
      ttsFetch: async () => new Response(JSON.stringify({ audios: [pcmTone(200, 7000).toString('base64')] }), { status: 200 }),
      openStt: (() => ({ write() {}, setLanguage() {}, close() {}, seconds: () => 0 })) as unknown as typeof import('../../src/voice/stt/router.ts').openRoutedStt,
    });
    const addrOff = await srvOff.listen();
    try {
      const tokOff = signStream(deps.env.STREAM_SIGNING_KEY, callOff, deps.now());
      const wsOff = await plivo.connectStream(`${addrOff.replace(/^http/, 'ws')}/media/${tokOff}`, { callId: callOff, streamId: 'st-off' });
      await wsOff.waitFor((l) => l.some((m) => m.event === 'checkpoint'));
      wsOff.sendEvent({ event: 'media', media: { payload: pcmTone(200, 8000).toString('base64') } });
      await new Promise((r) => setTimeout(r, 40));
      wsOff.sendEvent({ event: 'stop', streamId: 'st-off' });
      await new Promise((r) => wsOff.ws.once('close', r));
      await srvOff.drain(2000);

      const [rowOff] = await db.query<{ recording_path: string | null; metrics: { peaks?: VoiceSegment[] } }>(
        `select recording_path, metrics from calls where id = $1`,
        [callOff],
      );
      assert.equal(rowOff!.recording_path, null);
      assert.equal(rowOff!.metrics.peaks, undefined);
      assert.equal(await deps.storage.get('recordings', `${seeded.tenantId}/${callOff}.wav`), null);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      await srvOff.close();
    }
  } finally {
    await srv.close();
    await plivo.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
