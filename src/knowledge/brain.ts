import type { z } from 'zod';
import { AgentSpec, type LocalText } from '../contracts/agent-spec.ts';
import type { ActionParam } from '../contracts/api.ts';
import { ActionParam as ActionParamSchema } from '../contracts/api.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { grams, words } from './unlock.ts';

export type Fact = { id: string; class: 'verified' | 'conditional' | 'forbidden'; topic: string; question: string; content: string; spoken: LocalText; triggers: string[]; variants: string[]; embedding: Float32Array | null };
export type Action = { id: string; key: string; description: string; params: Array<z.infer<typeof ActionParam>>; changesData: boolean };
export type Brain = { versionId: string; revision: number; tenantId: string; agentId: string; spec: AgentSpec; tier: 'A' | 'B'; facts: Fact[]; // facts[0] is "f1": fixed order for one revision
  actions: Action[]; // enabled custom actions named in spec.actions
  search(q: string, o?: { vector?: Float32Array; k?: number }): Array<{ fact: Fact; score: number }> };

const CACHE_SIZE = 200; // 05 §5.2
const TIER_A_TOKENS = 6000;
const K = 4;          // chunks per turn in tier B
const POOL = 50;      // each ranker hands its best 50 to the fusion
const RRF = 60;
const BM25_K1 = 1.2, BM25_B = 0.75;
const MIN_TRIGRAM = 0.2; // below this a trigram match is noise

// ---------- the index, built once when a brain is made ----------
type Index = { n: number; len: Float64Array; avg: number; terms: Map<string, Array<[doc: number, tf: number]>>; tri: Map<string, number[]>; triSize: Int32Array; dims: number; matrix: Float32Array; has: Uint8Array };

const unit = (v: Float32Array): Float32Array => { let s = 0; for (const x of v) s += x * x; const r = Math.sqrt(s) || 1; return v.map((x) => x / r); };

function buildIndex(facts: Fact[]): Index {
  const n = facts.length;
  const terms = new Map<string, Array<[number, number]>>();
  const tri = new Map<string, number[]>();
  const len = new Float64Array(n);
  const triSize = new Int32Array(n);
  const dims = facts.find((f) => f.embedding)?.embedding?.length ?? 0;
  const matrix = new Float32Array(n * dims);
  const has = new Uint8Array(n);
  facts.forEach((f, d) => {
    const tf = new Map<string, number>();
    const w = words([f.question, ...f.variants, f.content].join(' '));
    len[d] = w.length;
    for (const t of w) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const [t, c] of tf) { const p = terms.get(t); if (p) p.push([d, c]); else terms.set(t, [[d, c]]); }
    const g = grams(words([f.question, ...f.variants].join(' ')).join(' '));
    triSize[d] = g.size;
    for (const x of g) { const p = tri.get(x); if (p) p.push(d); else tri.set(x, [d]); }
    if (f.embedding && f.embedding.length === dims) { matrix.set(unit(f.embedding), d * dims); has[d] = 1; }
  });
  return { n, len, avg: len.reduce((a, b) => a + b, 0) / Math.max(n, 1), terms, tri, triSize, dims, matrix, has };
}

/** Indexes of the best `POOL` documents by score (only those above `floor`), best first. */
function best(score: Float64Array, floor: number): number[] {
  const hits: number[] = [];
  for (let i = 0; i < score.length; i++) if (score[i]! > floor) hits.push(i);
  return hits.sort((a, b) => score[b]! - score[a]!).slice(0, POOL);
}

function makeSearch(facts: Fact[], x: Index): Brain['search'] {
  return (q, o) => {
    const query = words(q);
    if (!query.length) return [];
    const fused = new Float64Array(x.n);
    const fuse = (ranked: number[]) => ranked.forEach((d, rank) => { fused[d]! += 1 / (RRF + rank + 1); });

    // R1: BM25 over question, variants and content
    const bm = new Float64Array(x.n);
    for (const t of new Set(query)) {
      const posts = x.terms.get(t);
      if (!posts) continue;
      const idf = Math.log(1 + (x.n - posts.length + 0.5) / (posts.length + 0.5));
      for (const [d, tf] of posts) bm[d]! += idf * (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * x.len[d]! / x.avg));
    }
    fuse(best(bm, 0));

    // R2: trigrams of question and variants, so a speech engine's spelling still lands (cosine of the two sets)
    const qg = grams(query.join(' '));
    const common = new Float64Array(x.n);
    for (const g of qg) for (const d of x.tri.get(g) ?? []) common[d]! += 1;
    for (let d = 0; d < x.n; d++) if (common[d]) common[d] = common[d]! / Math.sqrt(qg.size * x.triSize[d]!);
    fuse(best(common, MIN_TRIGRAM));

    // R3: meaning, only when the question's embedding is already here
    if (o?.vector && x.dims && o.vector.length === x.dims) {
      const v = unit(o.vector);
      const cos = new Float64Array(x.n);
      for (let d = 0; d < x.n; d++) {
        if (!x.has[d]) continue;
        let s = 0;
        const at = d * x.dims;
        for (let i = 0; i < x.dims; i++) s += x.matrix[at + i]! * v[i]!;
        cos[d] = s;
      }
      fuse(best(cos, 0.2));
    }
    return best(fused, 0).slice(0, o?.k ?? K).map((d) => ({ fact: facts[d]!, score: fused[d]! }));
  };
}

/** A brain from facts already in memory (loadBrain, and the benchmark). */
export function makeBrain(h: Pick<Brain, 'versionId' | 'revision' | 'tenantId' | 'agentId' | 'spec' | 'actions'>, facts: Fact[]): Brain {
  // shortcut: a token is counted as 4 characters; the real count is the model's. Upgrade if tier A prompts ever go over their budget.
  const tokens = facts.filter((f) => f.class === 'verified').reduce((n, f) => n + f.content.length / 4, 0);
  return { ...h, facts, tier: tokens <= TIER_A_TOKENS ? 'A' : 'B', search: makeSearch(facts, buildIndex(facts)) };
}

// ---------- loading ----------
const cache = new Map<string, Brain>(); // insertion order = least recently used first
const inflight = new Map<string, Promise<Brain>>();

type ChunkRow = { id: string; class: Fact['class']; topic: string; question: string; content: string; spoken: LocalText; triggers: string[]; variants: string[]; embedding: string | number[] | null };
const vectorOf = (e: ChunkRow['embedding']): Float32Array | null => (e === null ? null : Float32Array.from(typeof e === 'string' ? (JSON.parse(e) as number[]) : e));

async function build(db: Db, tenantId: string, versionId: string): Promise<Brain> {
  const [v] = await db.query<{ agent_id: string; spec: unknown; revision: number }>(
    `select v.agent_id, v.spec, a.knowledge_revision as revision from agent_versions v join agents a on a.tenant_id = v.tenant_id and a.id = v.agent_id where v.tenant_id = $1 and v.id = $2`, [tenantId, versionId]);
  if (!v) throw new AppError('not_found', 'Not found'); // another client's version looks the same as none
  const key = `${tenantId}:${versionId}:${v.revision}`;
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }

  const spec = AgentSpec.parse(v.spec);
  const rows = await db.query<ChunkRow>(
    `select id, class, topic, question, content, spoken, triggers, variants, embedding::text as embedding from knowledge_chunks
      where tenant_id = $1 and agent_id = $2 and approved_at is not null order by created_at, id`, [tenantId, v.agent_id]);
  const facts: Fact[] = rows.map((r) => ({ ...r, embedding: vectorOf(r.embedding) }));

  let actions: Action[] = [];
  if (spec.actions.length && (await db.query('select 1 from tenant_limits where tenant_id = $1 and $2 = any(features)', [tenantId, 'custom_actions'])).length) {
    const found = await db.query<{ id: string; key: string; description: string; params: unknown; changes_data: boolean }>(
      'select id, key, description, params, changes_data from custom_actions where tenant_id = $1 and enabled and key = any($2::text[])', [tenantId, spec.actions]);
    actions = spec.actions.flatMap((k) => found.filter((a) => a.key === k)).map((a) => ({ id: a.id, key: a.key, description: a.description, params: ActionParamSchema.array().parse(a.params), changesData: a.changes_data }));
  }
  const brain = makeBrain({ versionId, revision: v.revision, tenantId, agentId: v.agent_id, spec, actions }, facts);
  cache.set(key, brain);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return brain;
}

/** The approved facts and enabled actions of one agent version, indexed and cached under (version, revision). Loads at the same moment share one read. */
export function loadBrain(db: Db, tenantId: string, versionId: string): Promise<Brain> {
  const key = `${tenantId}:${versionId}`;
  let p = inflight.get(key);
  if (!p) {
    p = build(db, tenantId, versionId).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
