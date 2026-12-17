import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const tsconfig = JSON.parse(read('tsconfig.json'));

test('npm scripts match the P0-01 contract', () => {
  assert.deepEqual(pkg.scripts, {
    ...pkg.scripts, // simulate (prototype) may stay
    start: 'node --env-file-if-exists=.env src/server.js',
    'start:web': 'node src/api/main.ts',
    'start:voice': 'node src/voice/main.ts',
    'start:worker': 'node src/worker/main.ts',
    test: 'node --test "test/**/*.test.{js,ts}"',
    typecheck: 'tsc --noEmit',
    'docs:extract': 'node docs/tools/docs.mjs extract',
    'docs:check': 'node docs/tools/docs.mjs check && node docs/tools/docs.mjs extract --check',
    'db:migrate': 'node scripts/migrate.ts',
    'build:web': 'npm run build -w web',
    check: 'npm run docs:check && npm run typecheck && npm test',
  });
});

test('the test script passes a glob, never a folder (a folder fails on Node 24)', () => {
  assert.match(pkg.scripts.test, /\*\*\/\*\.test\./);
});

test('engines require Node 24 or newer', () => {
  assert.equal(pkg.engines.node, '>=24');
});

test('tsconfig is strict, erasable-only and type-stripping friendly', () => {
  assert.deepEqual(tsconfig.compilerOptions, {
    strict: true,
    noUncheckedIndexedAccess: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    module: 'nodenext',
    target: 'es2024',
    types: ['node'],
  });
  assert.deepEqual(tsconfig.include, ['src/**/*.ts', 'test/**/*.ts', 'scripts/**/*.ts']);
});

test('CI runs npm ci then npm run check on push and pull request', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /^\s*push:/m);
  assert.match(ci, /^\s*pull_request:/m);
  assert.match(ci, /node-version:\s*['"]?24/);
  assert.ok(ci.indexOf('npm ci') > -1 && ci.indexOf('npm ci') < ci.indexOf('npm run check'));
});
