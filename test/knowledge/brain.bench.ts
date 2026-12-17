// node test/knowledge/brain.bench.ts: search over 5,000 facts must stay under 10 ms at p95 (05 §5.2). Exits 1 when it does not.
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { makeBrain, type Fact } from '../../src/knowledge/brain.ts';

const FACTS = 5000, RUNS = 300, LIMIT_MS = 10, DIMS = 1024;
let seed = 12345;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32; // the same facts on every run
const word = () => `w${Math.floor(rnd() * 3000).toString(36)}${'aeiou'[Math.floor(rnd() * 5)]}`;
const phrase = (n: number) => Array.from({ length: n }, word).join(' ');
const vector = () => Float32Array.from({ length: DIMS }, () => rnd() - 0.5);

const facts: Fact[] = Array.from({ length: FACTS }, (_, i) => ({
  id: `f${i}`, class: i % 5 === 0 ? 'conditional' : 'verified', topic: `topic${i}`, question: phrase(6), content: phrase(15), spoken: {},
  triggers: [word()], variants: Array.from({ length: 16 }, () => phrase(4)), embedding: vector(),
}));
const { spec } = fillTemplate(getTemplate('education')!, { name: 'Bench', languages: ['en-IN'] });

let t = performance.now();
const brain = makeBrain({ versionId: 'v', revision: 1, tenantId: 't', agentId: 'a', spec, actions: [] }, facts);
console.log(`built an index of ${FACTS} facts in ${Math.round(performance.now() - t)} ms`);

// a fast search that finds nothing proves nothing
const probe = brain.search(facts[42]!.variants[3]!);
if (!probe.some((h) => h.fact.id === 'f42')) { console.error('FAILED: the benchmark query does not find its own fact'); process.exit(1); }

function run(label: string, withVector: boolean): number {
  const ms: number[] = [];
  for (let i = 0; i < RUNS + 20; i++) {
    const q = `${facts[Math.floor(rnd() * FACTS)]!.variants[0]} ${phrase(2)}`;
    t = performance.now();
    brain.search(q, withVector ? { vector: vector() } : undefined);
    if (i >= 20) ms.push(performance.now() - t); // the first 20 warm the engine up
  }
  ms.sort((a, b) => a - b);
  const p95 = ms[Math.floor(ms.length * 0.95)]!;
  console.log(`${label}: p50 ${ms[Math.floor(ms.length / 2)]!.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${ms.at(-1)!.toFixed(2)} ms`);
  return p95;
}

const worst = Math.max(run('words only     ', false), run('words + vector ', true));
if (worst >= LIMIT_MS) { console.error(`FAILED: p95 ${worst.toFixed(2)} ms is not under ${LIMIT_MS} ms`); process.exit(1); }
console.log(`ok: p95 under ${LIMIT_MS} ms`);
