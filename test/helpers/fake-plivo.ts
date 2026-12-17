import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import WebSocket from 'ws';
import type { PlivoIn, PlivoOut } from '../../src/contracts/plivo.ts';
import { plivoSignature } from '../../src/telephony/plivo-signature.ts';

export type FakeCall = {
  request_uuid: string;
  call_uuid: string;
  from_number: string;
  to_number: string;
  answer_url: string;
  ring_url?: string;
  hangup_url?: string;
  machine_detection_url?: string;
  time_limit?: number;
  status: 'dialing' | 'ringing' | 'answered' | 'completed' | 'hungup';
  bill_duration: number;
  total_amount: string;
  hangup_cause_code: number;
  aleg_url?: string;
};

export type FakePlivoFault =
  | { kind: 'concurrency' }
  | { kind: 'rate_limit'; retryAfterSec?: number }
  | { kind: 'server_error'; status?: number }
  | { kind: 'timeout' }
  | { kind: 'unauthorized' }
  | { kind: 'bad_request' };

function readRaw(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Fake Plivo server + signed callback sender + WebSocket customer client.
 */
export class FakePlivo {
  authId: string;
  authToken: string;
  calls = new Map<string, FakeCall>();
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  nextFault: FakePlivoFault | null = null;
  recordMissing = false;

  #server: Server | null = null;
  baseUrl = '';

  constructor(o: { authId?: string; authToken?: string } = {}) {
    this.authId = o.authId ?? 'MA_TEST_ACCOUNT';
    this.authToken = o.authToken ?? 'plivo_secret_token_test';
  }

  async start(): Promise<string> {
    if (this.#server) return this.baseUrl;
    this.#server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    const addr = this.#server.address() as { port: number };
    this.baseUrl = `http://127.0.0.1:${addr.port}/v1/Account`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
    this.#server = null;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization ?? '';
    const expected = `Basic ${Buffer.from(`${this.authId}:${this.authToken}`).toString('base64')}`;
    if (auth !== expected) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const raw = await readRaw(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    this.requests.push({ method: req.method ?? 'GET', path: url.pathname, body });

    const fault = this.nextFault;
    this.nextFault = null;
    if (fault) {
      if (fault.kind === 'timeout') {
        // Leave connection open slightly longer than timeout or abort
        await new Promise((r) => setTimeout(r, 150));
        if (!res.writableEnded) {
          res.writeHead(504);
          res.end();
        }
        return;
      }
      if (fault.kind === 'concurrency') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Account Concurrency limit exceeded' }));
        return;
      }
      if (fault.kind === 'rate_limit') {
        res.writeHead(429, {
          'content-type': 'application/json',
          ...(fault.retryAfterSec ? { 'retry-after': String(fault.retryAfterSec) } : {}),
        });
        res.end(JSON.stringify({ error: 'rate limit' }));
        return;
      }
      if (fault.kind === 'server_error') {
        res.writeHead(fault.status ?? 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'plivo down' }));
        return;
      }
      if (fault.kind === 'unauthorized') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid credentials' }));
        return;
      }
      if (fault.kind === 'bad_request') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid destination number' }));
        return;
      }
    }

    const prefix = `/v1/Account/${this.authId}/Call/`;
    if (!url.pathname.startsWith(prefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const rest = url.pathname.slice(prefix.length).replace(/\/$/, '');

    if (req.method === 'POST' && !rest) {
      const requestUuid = `req-${randomUUID()}`;
      const callUuid = `call-${randomUUID()}`;
      this.calls.set(callUuid, {
        request_uuid: requestUuid,
        call_uuid: callUuid,
        from_number: String(body.from ?? ''),
        to_number: String(body.to ?? ''),
        answer_url: String(body.answer_url ?? ''),
        ring_url: body.ring_url ? String(body.ring_url) : undefined,
        hangup_url: body.hangup_url ? String(body.hangup_url) : undefined,
        machine_detection_url: body.machine_detection_url ? String(body.machine_detection_url) : undefined,
        time_limit: typeof body.time_limit === 'number' ? body.time_limit : undefined,
        status: 'dialing',
        bill_duration: 0,
        total_amount: '0.00000',
        hangup_cause_code: 4000,
      });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ request_uuid: requestUuid, message: 'call fired' }));
      return;
    }

    const call = this.calls.get(rest);
    if (!call || (req.method === 'GET' && this.recordMissing)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    if (req.method === 'DELETE') {
      call.status = 'hungup';
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'POST') {
      call.aleg_url = body.aleg_url ? String(body.aleg_url) : call.aleg_url;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'transferring' }));
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        call_uuid: call.call_uuid,
        call_direction: 'outbound',
        from_number: call.from_number,
        to_number: call.to_number,
        bill_duration: call.bill_duration,
        total_amount: call.total_amount,
        hangup_cause_code: call.hangup_cause_code,
      }));
    }
  }

  /** Sends a signed Plivo HTTP form callback to the voice server. */
  async sendCallback(o: {
    targetUrl: string;
    publicUrl?: string;
    params: Record<string, string>;
    token?: string;
    nonce?: string;
    signature?: string;
  }): Promise<{ status: number; headers: Headers; text: string }> {
    const nonce = o.nonce ?? '123456';
    const sigUrl = o.publicUrl ?? o.targetUrl;
    const signature = o.signature ?? plivoSignature({
      token: o.token ?? this.authToken,
      method: 'POST',
      url: sigUrl,
      params: o.params,
      nonce,
    });
    const body = new URLSearchParams(o.params).toString();
    const res = await fetch(o.targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-plivo-signature-v3': signature,
        'x-plivo-signature-v3-nonce': nonce,
      },
      body,
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  }

  /** Connects a WebSocket client simulating Plivo's audio stream. */
  async connectStream(
    wsUrl: string,
    o: { callId?: string; streamId?: string; accountId?: string; sendStart?: boolean; autoAck?: boolean } = {},
  ): Promise<{
    ws: WebSocket;
    received: PlivoOut[];
    audioBytes: number;
    sendEvent: (ev: PlivoIn | unknown) => void;
    close: () => Promise<void>;
    waitFor: (pred: (list: PlivoOut[]) => boolean, timeoutMs?: number) => Promise<void>;
  }> {
    const ws = new WebSocket(wsUrl);
    const received: PlivoOut[] = [];
    let audioBytes = 0;
    const streamId = o.streamId ?? `stream-${randomUUID()}`;

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as PlivoOut;
      received.push(msg);
      if (msg.event === 'playAudio') {
        audioBytes += Buffer.from(msg.media.payload, 'base64').length;
      } else if (msg.event === 'checkpoint' && o.autoAck !== false) {
        ws.send(JSON.stringify({ event: 'playedStream', streamId, name: msg.name }));
      } else if (msg.event === 'clearAudio' && o.autoAck !== false) {
        ws.send(JSON.stringify({ event: 'clearedAudio', streamId }));
      }
    });

    const sendEvent = (ev: PlivoIn | unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev));
    };

    if (o.sendStart !== false && o.callId) {
      sendEvent({
        event: 'start',
        start: {
          callId: o.callId,
          streamId,
          accountId: o.accountId ?? this.authId,
          mediaFormat: { encoding: 'audio/x-l16', sampleRate: 8000 },
        },
      });
    }

    const waitFor = async (pred: (list: PlivoOut[]) => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred(received)) {
        if (Date.now() > deadline) throw new Error('FakePlivo.waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const close = () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      });

    return {
      ws,
      received,
      get audioBytes() {
        return audioBytes;
      },
      sendEvent,
      close,
      waitFor,
    };
  }
}
