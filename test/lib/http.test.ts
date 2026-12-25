import Fastify from 'fastify';
import { TRUSTED_PROXIES } from '../../src/lib/http.ts';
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

test('a server that drips bytes, or a name server that never answers, is given up at the time limit', async () => {
  const drip = createServer((_q, res) => { const t = setInterval(() => res.write('x'), 20); res.on('close', () => clearInterval(t)); });
  await new Promise<void>((r) => drip.listen(0, '127.0.0.1', r));
  const t0 = Date.now();
  await assert.rejects(local().f(`http://test.example:${(drip.address() as AddressInfo).port}/`, { timeoutMs: 150 }), /timed out/);
  await assert.rejects(createSafeFetch({ resolve: () => new Promise(() => {}) })('http://slow-dns.test/', { timeoutMs: 100 }), /timed out/);
  assert.ok(Date.now() - t0 < 1500);
  drip.closeAllConnections(); drip.close();
});

test('refuses IPv6 addresses that carry a private IPv4 address inside', async () => {
  for (const ip of ['64:ff9b::a9fe:a9fe', '64:ff9b:1::a00:1', '2002:7f00:1::1', '2001:0:7f00:1::1']) await refused(createSafeFetch({ resolve: async () => [ip] })('http://nat.test/'));
});

test('the address in the audit log is the one Cloudflare saw, not the one a visitor typed into the header', async () => {
  const app = Fastify({ trustProxy: TRUSTED_PROXIES });
  app.get('/', async (req) => req.ip);
  const ip = async (xff?: string) => (await app.inject({ url: '/', remoteAddress: '10.0.0.7', headers: xff ? { 'x-forwarded-for': xff } : {} })).body;
  assert.equal(await ip('1.2.3.4, 203.0.113.9, 172.70.1.1'), '203.0.113.9');
  assert.equal(await ip('203.0.113.9, 172.70.1.1, 10.1.2.3'), '203.0.113.9');
  assert.equal(await ip('1.2.3.4, 2401:4900:1::5, 2606:4700::1'), '2401:4900:1::5');
  assert.equal(await ip(), '10.0.0.7');
});
