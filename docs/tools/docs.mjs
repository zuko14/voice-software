// Docs harness. No dependencies.
//   node docs/tools/docs.mjs extract            write every "file:" code block from docs/*.md to its path
//   node docs/tools/docs.mjs extract --check    fail if a file on disk differs from its doc block (missing files are fine)
//   node docs/tools/docs.mjs check              cross-doc consistency: links, task ids, tables, env vars, schemas, jobs
//   node docs/tools/docs.mjs next               print the task to work on now
//   node docs/tools/docs.mjs set P0-01 DONE     NOT_STARTED | IN_PROGRESS | DONE | BLOCKED. Updates the plan, the table and the pointer
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = process.env.DOCS_OUT ? resolve(process.env.DOCS_OUT) : resolve(DOCS, '..');
const files = readdirSync(DOCS).filter((f) => f.endsWith('.md')).sort();
const docs = Object.fromEntries(files.map((f) => [f, readFileSync(join(DOCS, f), 'utf8')]));

const FILE_LINE = /^(?:--|\/\/|#) file: (\S+)$/;
function blocks() {
  const out = [];
  for (const [doc, md] of Object.entries(docs)) {
    for (const m of md.matchAll(/^```\w*[^\n]*\n([\s\S]*?)^```/gm)) {
      const [first, ...rest] = m[1].split('\n');
      const path = first.match(FILE_LINE)?.[1];
      if (path) out.push({ doc, path, body: `${first.replace(' file: ', ` generated from docs/${doc}: `)}\n${rest.join('\n')}` });
    }
  }
  return out;
}

export function tasks() {
  const md = docs['07-PHASED-IMPLEMENTATION-PLAN.md'] ?? '';
  return [...md.matchAll(/^- \[( |x)\] \*\*(P\d-\d\d)\*\* ([^\n]*)\n((?: {2}[^\n]*\n|\n(?= {2}))*)/gm)].map((m) => ({
    done: m[1] === 'x', id: m[2], title: m[3], body: m[4],
    deps: [...(m[4].match(/\*\*Depends:\*\*([^\n]*)/)?.[1] ?? '').matchAll(/P\d-\d\d/g)].map((d) => d[0]),
  }));
}

const STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'DONE', 'BLOCKED'];
const statusOf = (progress) => new Map([...progress.matchAll(/^\| (P\d-\d\d) \| [^\n|]* \| (\w+) \|/gm)].map((m) => [m[1], m[2]]));
// A task in progress comes first, then the first not-started task whose dependencies are done.
function nextTask(ts, status) {
  const done = new Set(ts.filter((t) => status.get(t.id) === 'DONE').map((t) => t.id));
  return ts.find((t) => status.get(t.id) === 'IN_PROGRESS')
    ?? ts.find((t) => status.get(t.id) === 'NOT_STARTED' && t.deps.every((d) => done.has(d)));
}
const pointer = (t) => `**Current next task:** ${t ? `${t.id} ${t.title}` : 'none. Everything is done or blocked'}`;
const POINTER = /^\*\*Current next task:\*\* .*$/m;

function set(id, to) {
  const ts = tasks(); const t = ts.find((x) => x.id === id);
  const planFile = join(DOCS, '07-PHASED-IMPLEMENTATION-PLAN.md'); const progressFile = join(DOCS, 'PROGRESS.md');
  if (!t || !STATUSES.includes(to)) { console.error(`usage: docs.mjs set <task id> <${STATUSES.join(' | ')}>`); process.exit(1); }
  const status = statusOf(docs['PROGRESS.md']);
  const open = t.deps.filter((d) => status.get(d) !== 'DONE');
  if ((to === 'DONE' || to === 'IN_PROGRESS') && open.length) { console.error(`✖ ${id} needs ${open.join(', ')} first`); process.exit(1); }
  status.set(id, to);
  const progress = docs['PROGRESS.md'].replace(new RegExp(`^(\\| ${id} \\| [^\\n|]* \\| )\\w+( \\|)`, 'm'), `$1${to}$2`).replace(POINTER, () => pointer(nextTask(ts, status)));
  writeFileSync(planFile, docs['07-PHASED-IMPLEMENTATION-PLAN.md'].replace(new RegExp(`^- \\[[ x]\\] (\\*\\*${id}\\*\\*)`, 'm'), `- [${to === 'DONE' ? 'x' : ' '}] $1`));
  writeFileSync(progressFile, progress);
  console.log(`${id} is ${to}. ${progress.match(POINTER)[0].replaceAll('*', '')}`);
}

function check() {
  const errors = [];
  const all = Object.values(docs).join('\n');
  const uniq = (re, s = all) => new Set([...s.matchAll(re)].map((m) => m[1]));

  for (const [doc, md] of Object.entries(docs)) {
    for (const [, target] of md.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)) {
      const path = target.split('#')[0];
      if (path && !existsSync(resolve(DOCS, path))) errors.push(`${doc}: broken link ${target}`);
    }
  }

  const ts = tasks();
  const ids = ts.map((t) => t.id);
  if (!ts.length) errors.push('no tasks found in docs/07');
  ids.forEach((id, i) => { if (ids.indexOf(id) !== i) errors.push(`duplicate task ${id}`); });
  const seen = new Set();
  for (const t of ts) {
    for (const field of ['Depends', 'Read', 'Files', 'Contract', 'Enforce', 'Verify']) if (!t.body.includes(`**${field}:**`)) errors.push(`${t.id}: missing ${field}`);
    if (!/\*\*Verify:\*\*[\s\S]*`[^`]+`/.test(t.body)) errors.push(`${t.id}: Verify has no command`);
    for (const d of t.deps) if (!seen.has(d)) errors.push(`${t.id}: depends on ${d}, which is missing or listed later`);
    seen.add(t.id);
  }
  // a task may change only what it made itself or what a task it depends on made; otherwise it can be started too early
  const maker = new Map(), before = new Map();
  for (const t of ts) {
    before.set(t.id, new Set(t.deps.flatMap((x) => [x, ...(before.get(x) ?? [])])));
    const [made, changed = ''] = (t.body.match(/\*\*Files:\*\* ([^\n]*)/)?.[1] ?? '').split(/modify /);
    for (const [, f] of made.matchAll(/`([^`*]+)`/g)) if (!maker.has(f)) maker.set(f, t.id);
    for (const [, f] of changed.matchAll(/`([^`*]+)`/g)) if (maker.has(f) && maker.get(f) !== t.id && !before.get(t.id).has(maker.get(f))) errors.push(`${t.id}: changes ${f} but does not depend on ${maker.get(f)}`);
  }
  for (const id of uniq(/\b(P\d-\d\d)\b/g)) if (!ids.includes(id)) errors.push(`reference to unknown task ${id}`);

  const progress = docs['PROGRESS.md'] ?? ''; const status = statusOf(progress);
  for (const t of ts) {
    const s = status.get(t.id);
    if (!STATUSES.includes(s)) errors.push(`PROGRESS.md: ${t.id} has no valid status`);
    else if ((s === 'DONE') !== t.done) errors.push(`${t.id}: checkbox and PROGRESS.md disagree. Use "docs.mjs set"`);
  }
  if (progress.match(POINTER)?.[0] !== pointer(nextTask(ts, status))) errors.push('PROGRESS.md: the next-task pointer is wrong. Use "docs.mjs set"');

  // "05 §4.2" must name a real section
  for (const [doc, md] of Object.entries(docs)) for (const [, n, sec] of md.matchAll(/\b(0\d) §(\d+(?:\.\d+)?)/g)) {
    const target = files.find((f) => f.startsWith(n));
    if (!target || !new RegExp(`^#{2,3} ${sec.replace('.', '\\.')}\\.? `, 'm').test(docs[target])) errors.push(`${doc}: no section ${n} §${sec}`);
  }
  // every file the docs talk about is created by a task, generated from a doc, or already exists
  const plan = docs['07-PHASED-IMPLEMENTATION-PLAN.md'] ?? '';
  const generated = new Set(blocks().map((b) => b.path));
  for (const [doc, md] of Object.entries(docs)) for (const [, p] of md.matchAll(/(?<![\w./-])((?:src|web|test|scripts|docs)\/[\w./-]+\.(?:tsx?|mjs|json|css|yaml|md|sql))\b/g)) {
    if (doc.startsWith('07') || generated.has(p) || existsSync(join(DOCS, '..', p))) continue;
    if (!plan.includes(p)) errors.push(`${doc}: ${p} is created by no task`);
  }

  const sql = blocks().filter((b) => b.path.endsWith('.sql')).map((b) => b.body).join('\n');
  const tables = uniq(/create table public\.(\w+)/g, sql);
  for (const t of uniq(/\bpublic\.(\w+)/g, sql)) if (!tables.has(t)) errors.push(`SQL references unknown table public.${t}`);
  const fns = uniq(/function app\.(\w+)/g, sql);
  for (const f of uniq(/\bapp\.([a-z_]+)\b(?=[(`])/g)) if (!fns.has(f)) errors.push(`unknown SQL function app.${f}`);

  const env = docs['03-SYSTEM-ARCHITECTURE.md'] ?? '';
  const declared = uniq(/^\| `([A-Z][A-Z0-9_]+)` \|/gm, env);
  for (const v of uniq(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) if (!declared.has(v)) errors.push(`env var ${v} used but not declared in docs/03`);
  for (const v of uniq(/- \{? ?key: ([A-Z][A-Z0-9_]+)/g)) if (!declared.has(v) && v !== 'NODE_VERSION') errors.push(`render.yaml env ${v} not declared in docs/03`);

  const contracts = blocks().filter((b) => b.path.startsWith('src/contracts/')).map((b) => b.body).join('\n');
  const exported = uniq(/^export (?:const|type|interface|function) (\w+)/gm, contracts);
  const api = docs['06-API-AND-EVENT-CONTRACTS.md'] ?? '';
  const routes = [...api.matchAll(/^\| `(GET|POST|PATCH|PUT|DELETE|WS) ([^`]+)` \|([^\n]*)/gm)];
  for (const r of routes) {
    for (const s of r[3].matchAll(/`([A-Z]\w+)(?:\[\])?`/g)) if (!exported.has(s[1])) errors.push(`route ${r[1]} ${r[2]}: unknown schema ${s[1]}`);
    const owner = r[3].match(/P\d-\d\d/)?.[0];
    if (!owner) errors.push(`route ${r[1]} ${r[2]}: no owning task`);
  }
  const jobKinds = new Set([...(contracts.match(/export const JobKind = z\.enum\(\[([\s\S]*?)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const t of ts) for (const j of t.body.matchAll(/job `([a-z_]+\.[a-z_]+)`/g)) if (!jobKinds.has(j[1])) errors.push(`${t.id}: unknown job ${j[1]}`);
  for (const j of jobKinds) if (!ts.some((t) => t.body.includes(`\`${j}\``))) errors.push(`job ${j} has no task`);

  // Plivo replaced Exotel (ADR-029). The old name may stay only where a line is about the prototype or the decision itself.
  const old = /prototype|P2-12|src\/exotel\.js|ADR-029|\*\*029\*\*/i;
  for (const [doc, md] of Object.entries(docs)) md.split('\n').forEach((l, i) => { if (/exotel|exophone/i.test(l) && !old.test(l) && !/replaces Exotel/.test(l)) errors.push(`${doc}:${i + 1}: still talks about Exotel`); });

  const tables07 = uniq(/table `(\w+)`/g);
  for (const t of tables07) if (!tables.has(t)) errors.push(`unknown table ${t}`);

  console.log(`${files.length} docs, ${ts.length} tasks, ${tables.size} tables, ${routes.length} routes, ${exported.size} contract exports, ${declared.size} env vars`);
  if (errors.length) { console.error(errors.map((e) => `✖ ${e}`).join('\n')); process.exit(1); }
  console.log('✔ docs are consistent');
}

const [cmd, flag] = process.argv.slice(2);
if (cmd === 'extract') {
  let drift = 0;
  for (const b of blocks()) {
    const to = join(ROOT, b.path);
    if (flag === '--check') {
      if (existsSync(to) && readFileSync(to, 'utf8') !== b.body) { drift++; console.error(`✖ ${b.path} differs from docs/${b.doc}`); }
    } else { mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, b.body); console.log(`wrote ${b.path}`); }
  }
  if (drift) process.exit(1);
} else if (cmd === 'check') check();
else if (cmd === 'next') {
  const t = nextTask(tasks(), statusOf(docs['PROGRESS.md']));
  console.log(t ? `${t.id} ${t.title}\n${t.body}` : 'No task is ready. All done, or a dependency is blocked: see docs/PROGRESS.md');
} else if (cmd === 'set') set(flag, process.argv[4]);
else { console.error('usage: docs.mjs extract [--check] | check | next | set <task id> <status>'); process.exit(1); }
