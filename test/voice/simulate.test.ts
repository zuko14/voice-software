import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { estimateRealCost, runSimulation, ALL_SCENARIOS } from '../../scripts/simulate.ts';
import { personaCustomer, scriptedCustomer } from '../../src/improve/customer.ts';
import { fakeDeps } from '../helpers/fakes.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function mkTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sim-test-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('scriptedCustomer yields lines in order and personaCustomer uses llm.json until hangup or maxTurns', async () => {
  const s = scriptedCustomer(['Hello', { text: 'Wait', interruptAfterMs: 120 }, { text: '', dtmf: '98765#' }]);
  assert.deepEqual(await s.next({ agentSaid: 'Hi', turnIndex: 0, language: 'en-IN', history: [] }), { text: 'Hello' });
  assert.deepEqual(await s.next({ agentSaid: 'Next', turnIndex: 1, language: 'en-IN', history: [] }), { text: 'Wait', interruptAfterMs: 120 });
  assert.deepEqual(await s.next({ agentSaid: 'Keypad', turnIndex: 2, language: 'en-IN', history: [] }), { text: '', dtmf: '98765#' });
  assert.equal(await s.next({ agentSaid: 'End', turnIndex: 3, language: 'en-IN', history: [] }), null);

  const deps = fakeDeps();
  deps.fake.llm.replies.push(
    { say: 'What is the fee?', dtmf: null, hangup: false },
    { say: 'Okay thanks, bye!', dtmf: null, hangup: true },
  );
  const p = personaCustomer(deps.llm, { name: 'Rama', goal: 'Ask fee', language: 'en-IN', maxTurns: 5 });
  const a1 = await p.next({ agentSaid: 'Hello!', turnIndex: 0, language: 'en-IN', history: [{ role: 'agent', text: 'Hello!' }] });
  assert.equal(a1?.text, 'What is the fee?');
  assert.equal(a1?.hangup, false);
  const a2 = await p.next({ agentSaid: 'Fee is 1500.', turnIndex: 1, language: 'en-IN', history: [] });
  assert.equal(a2?.text, 'Okay thanks, bye!');
  assert.equal(a2?.hangup, true);
  assert.equal(await p.next({ agentSaid: 'Bye', turnIndex: 2, language: 'en-IN', history: [] }), null);
  assert.equal((deps.fake.llm.calls[0] as { cost: { purpose: string } }).cost.purpose, 'replay');
});

test('offline simulator runs all 12 scenarios across 2 runs: caches customer audio, streams 20ms frames + timed playedStream, writes stereo WAV & report', async () => {
  const dir = mkTmp();
  const reportPath = join(dir, 'latency.json');
  const outDir = join(dir, 'out');
  const cacheDir = join(dir, 'cache');

  const res = await runSimulation({
    offline: true,
    agent: 'education',
    lang: 'en-IN',
    scenarios: [...ALL_SCENARIOS],
    runs: 2,
    outDir,
    cacheDir,
    reportPath,
  });

  assert.equal(res.results.length, ALL_SCENARIOS.length * 2);
  for (const r of res.results) {
    assert.equal(r.passed, true, `scenario ${r.scenario} run ${r.run} failed: ${r.failures.join('; ')}`);
    assert.ok(existsSync(r.wavPath), `missing wav ${r.wavPath}`);

    // Verify stereo 8 kHz 16-bit WAV header and non-silent customer + agent channels
    const wav = readFileSync(r.wavPath);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt16LE(20), 1); // PCM16
    assert.equal(wav.readUInt16LE(22), 2); // Stereo (left=customer, right=agent)
    assert.equal(wav.readUInt32LE(24), 8000); // 8 kHz
    assert.equal(wav.readUInt16LE(34), 16); // 16-bit

    const pcm = wav.subarray(44);
    assert.ok(pcm.length > 0 && pcm.length % 4 === 0);
    let maxL = 0;
    let maxR = 0;
    for (let i = 0; i < pcm.length; i += 4) {
      const l = Math.abs(pcm.readInt16LE(i));
      const rSamp = Math.abs(pcm.readInt16LE(i + 2));
      if (l > maxL) maxL = l;
      if (rSamp > maxR) maxR = rSamp;
    }
    assert.ok(maxR > 0, `${r.scenario}: right channel (agent) must have audio`);
    if (r.scenario !== 'silent' && r.scenario !== 'keypad') {
      assert.ok(maxL > 0, `${r.scenario}: left channel (customer) must have audio`);
    }
    if (r.playedStreamEvents > 0) {
      assert.ok(r.playedStreamMinDelayMs >= 20, `${r.scenario}: playedStream must reflect real playback delay, got ${r.playedStreamMinDelayMs}`);
    }
  }

  // Customer speech synthesised once on run 1, cached on run 2
  assert.ok(res.synthStats.synthesized > 0);
  assert.ok(res.synthStats.cacheHits > 0);
  assert.ok(existsSync(reportPath));
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as { runs: number; results: unknown[]; summary: { scenarios: Record<string, unknown> } };
  assert.equal(report.runs, 2);
  assert.equal(report.results.length, ALL_SCENARIOS.length * 2);
  assert.equal(Object.keys(report.summary.scenarios).length, ALL_SCENARIOS.length);
  assert.match(res.table, /Scenario/);
  assert.match(res.table, /p50/);
});

test('real mode prints estimated cost before running; CLI simulate:v2 runs cleanly in --offline mode', async () => {
  const est = estimateRealCost({ scenarios: ['visit', 'fees'], runs: 3 });
  assert.ok(est.totalInr > 0);
  assert.match(est.summary, /Estimated real-mode cost:/);

  const dir = mkTmp();
  const reportPath = join(dir, 'cli-report.json');
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      'scripts/simulate.ts',
      '--offline',
      '--agent', 'education',
      '--lang', 'te-IN',
      '--scenario', 'visit,dnc',
      '--runs', '1',
      '--out-dir', join(dir, 'wav'),
      '--cache-dir', join(dir, 'cache'),
      '--report', reportPath,
    ],
    { cwd: process.cwd(), timeout: 30_000 },
  );
  assert.match(stdout, /visit/);
  assert.match(stdout, /dnc/);
  assert.ok(existsSync(reportPath));
});
