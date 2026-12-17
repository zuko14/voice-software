import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { AppError } from './errors.ts';

export type SafeFetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  followRedirects?: boolean;
};
export type SafeResponse = { status: number; headers: Headers; body: Buffer };

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) BLOCKED.addSubnet(net, bits, 'ipv6');

const isBlocked = (ip: string) => BLOCKED.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
const bad = (why: string) => new AppError('validation_failed', `url not allowed: ${why}`);

// resolve and allowIps exist for tests (a local server standing in for a public host); production uses the defaults.
export function createSafeFetch(deps: { resolve?: (host: string) => Promise<string[]>; allowIps?: string[] } = {}) {
  const resolve = deps.resolve ?? (async (h) => (await lookup(h, { all: true })).map((a) => a.address));

  async function checkedAddress(u: URL): Promise<string> {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('scheme');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost')) throw bad('host');
    const ips = isIP(host) ? [host] : await resolve(host);
    // Every address must be public: a mixed answer could be used to rebind to the private one.
    if (!ips.length || ips.some((ip) => isBlocked(ip) && !deps.allowIps?.includes(ip))) throw bad('address');
    return ips[0]!;
  }

  function once(u: URL, ip: string, o: SafeFetchOptions, maxBytes: number): Promise<{ res: IncomingMessage; body: Buffer }> {
    return new Promise((resolveP, reject) => {
      const fail = (e: Error) => reject(e instanceof AppError ? e : new AppError('provider_error', `request failed: ${(e as NodeJS.ErrnoException).code ?? e.message}`));
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)({
        host: ip, port: u.port || undefined, path: u.pathname + u.search, method: o.method ?? 'GET',
        headers: { ...o.headers, host: u.host }, servername: isIP(u.hostname) ? undefined : u.hostname,
        timeout: o.timeoutMs ?? 10_000,
      }, (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (c: Buffer) => {
          n += c.length;
          if (n > maxBytes) { req.destroy(); reject(new AppError('payload_too_large', 'response too large')); } else chunks.push(c);
        });
        res.on('end', () => resolveP({ res, body: Buffer.concat(chunks) }));
        res.on('error', fail);
      });
      req.on('timeout', () => req.destroy(new AppError('provider_error', 'request timed out')));
      req.on('error', fail);
      req.end(o.body);
    });
  }

  return async function safeFetch(url: string, o: SafeFetchOptions = {}): Promise<SafeResponse> {
    const maxBytes = o.maxBytes ?? 5 * 1024 * 1024;
    let u: URL;
    try { u = new URL(url); } catch { throw bad('malformed'); }
    let opts = o;
    for (let hops = 0; hops <= 5; hops++) {
      const { res, body } = await once(u, await checkedAddress(u), opts, maxBytes);
      const status = res.statusCode ?? 0;
      const to = res.headers.location;
      if (status >= 300 && status < 400 && to && opts.followRedirects !== false) {
        let next: URL;
        try { next = new URL(to, u); } catch { throw bad('malformed redirect'); }
        const { authorization: _a, cookie: _c, ...rest } = opts.headers ?? {};
        opts = { ...opts, headers: next.host === u.host ? opts.headers : rest, ...(status === 303 ? { method: 'GET' } : {}) };
        if (status === 303) delete opts.body;
        u = next;
        continue;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) headers.append(k, x);
      return { status, headers, body };
    }
    throw new AppError('provider_error', 'too many redirects');
  };
}

export const safeFetch = createSafeFetch();
