import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSafeFetch, safeFetch } from '../../src/lib/http.ts';
import { AppError } from '../../src/lib/errors.ts';

test('AppError carries the HTTP status of its code', () => {
  const e = new AppError('no_credits', 'out of credits', { need: 3 });
  assert.equal(e.status, 402);
  assert.equal(e.code, 'no_credits');
  assert.deepEqual(e.details, { need: 3 });
  assert.ok(e instanceof Error);
  assert.equal(new AppError('not_found', 'x').status, 404);
});

const server = createServer((req, res) => {
  if (req.url === '/big') return void res.end(Buffer.alloc(5000, 1));
  if (req.url === '/hang') return;
  if (req.url === '/to-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest' }); return void res.end(); }
  if (req.url === '/hop') { res.writeHead(302, { location: '/ok' }); return void res.end(); }
  if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); return void res.end(); }
  res.setHeader('x-host', String(req.headers.host));
  res.end('hello');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as AddressInfo).port;
after(() => { server.closeAllConnections(); server.close(); });

// The local server stands in for a public host: test.example resolves to it, and only it is exempt from the block list.
function local(extra: Record<string, string[]> = {}) {
  const calls: string[] = [];
  const f = createSafeFetch({
    resolve: async (h) => { calls.push(h); return extra[h] ?? (h === 'test.example' ? ['127.0.0.1'] : []); },
    allowIps: ['127.0.0.1'],
  });
  return { f, calls };
}

const refused = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => e instanceof AppError && e.code === 'validation_failed');

test('refuses private, loopback and metadata addresses and bad schemes', async () => {
  for (const u of [
    'http://127.0.0.1/', 'http://10.0.0.5/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/', 'http://100.64.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
    'http://localhost:1/', 'http://app.localhost/', 'http://2130706433/', 'ftp://example.com/', 'file:///etc/passwd', 'not a url',
  ])
    await refused(safeFetch(u)).catch((e) => { throw new Error(`${u}: ${e.message}`); });
});

test('refuses a hostname that resolves to a private address, or to a mix', async () => {
  const f = createSafeFetch({ resolve: async (h) => (h === 'evil.test' ? ['10.1.2.3'] : ['93.184.216.34', '10.1.2.3']) });
  await refused(f('http://evil.test/'));
  await refused(f('http://mixed.test/'));
  await refused(createSafeFetch({ resolve: async () => [] })('http://nothing.test/'));
});

test('refuses a redirect to a private address', async () => {
  const { f } = local();
  await refused(f(`http://test.example:${port}/to-metadata`));
});

test('follows a normal redirect, stops a loop', async () => {
  const { f } = local();
  const r = await f(`http://test.example:${port}/hop`);
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), 'hello');
  await assert.rejects(f(`http://test.example:${port}/loop`), (e: unknown) => e instanceof AppError);
});

test('connects to the address it checked and keeps the Host header', async () => {
  const { f, calls } = local();
  const r = await f(`http://test.example:${port}/`);
  assert.equal(calls.length, 1, 'resolved once, so a second lookup cannot swap the address');
  assert.equal(r.headers.get('x-host'), `test.example:${port}`);
});

test('a body over the limit is refused', async () => {
  const { f } = local();
  await assert.rejects(f(`http://test.example:${port}/big`, { maxBytes: 1000 }), (e: unknown) => e instanceof AppError && e.code === 'payload_too_large');
  assert.equal((await f(`http://test.example:${port}/big`, { maxBytes: 5000 })).body.length, 5000);
});

test('a slow server times out', async () => {
  const { f } = local();
  await assert.rejects(f(`http://test.example:${port}/hang`, { timeoutMs: 100 }), (e: unknown) => e instanceof AppError && e.code === 'provider_error');
});
