import nodeFs from 'node:fs';
import { join } from 'node:path';
import type { Storage } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import { toMulaw, wavHeader } from './audio.ts';

export type VoiceSegment = { who: 'customer' | 'agent'; start_ms: number; end_ms: number; peaks: number[] };

export type RecorderFs = Pick<
  typeof nodeFs,
  'mkdirSync' | 'openSync' | 'readSync' | 'writeSync' | 'readFileSync' | 'closeSync' | 'unlinkSync' | 'existsSync'
>;

export type RecorderOpts = {
  fs?: Partial<RecorderFs>;
  retryDelaysMs?: number[];
};

const SAMPLE_RATE = 8000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
const BUCKET_MS = 100;
const SAMPLES_PER_BUCKET = SAMPLES_PER_MS * BUCKET_MS; // 800 samples per 100 ms
const WAV_HEADER_BYTES = 44;
const MULAW_SILENCE = 0xff;
const SILENCE_FILL_CHUNK = Buffer.alloc(65536, MULAW_SILENCE);
const PEAK_THRESHOLD = 0.01;
const DEFAULT_RETRY_DELAYS_MS = [50, 150, 450];

function buildSegments(
  who: 'customer' | 'agent',
  buckets: Map<number, number>,
  durationMs: number,
): VoiceSegment[] {
  const active = [...buckets.entries()]
    .filter(([, peak]) => peak > PEAK_THRESHOLD)
    .sort((a, b) => a[0] - b[0]);

  const segments: VoiceSegment[] = [];
  let current: VoiceSegment | null = null;
  let lastIdx = -2;

  for (const [idx, peak] of active) {
    const startMs = idx * BUCKET_MS;
    const endMs = Math.min(durationMs, (idx + 1) * BUCKET_MS);
    if (current && idx === lastIdx + 1) {
      current.end_ms = Math.max(current.end_ms, endMs);
      current.peaks.push(peak);
    } else {
      if (current) segments.push(current);
      current = { who, start_ms: startMs, end_ms: Math.max(startMs + 1, endMs), peaks: [peak] };
    }
    lastIdx = idx;
  }
  if (current) segments.push(current);
  return segments;
}

/**
 * Streams 8 kHz stereo G.711 mu-law WAV (customer left, agent right) to local disk during a call,
 * then uploads to storage on finish and computes 100 ms VoiceSegment peaks.
 */
export class Recorder {
  #callId: string;
  #filePath: string;
  #fs: RecorderFs;
  #retryDelaysMs: number[];

  #fd: number | null = null;
  #disabled = false;
  #finished = false;
  #finalized = false;
  #uploaded = false;

  #totalFrames = 0;
  #customerFrame = 0;
  #customerBuckets = new Map<number, number>();
  #agentBuckets = new Map<number, number>();

  #durationMs = 0;
  #peaks: VoiceSegment[] = [];

  constructor(dir: string, callId: string, opts: RecorderOpts = {}) {
    this.#callId = callId;
    const safeName = callId.replace(/[^a-zA-Z0-9._-]/g, '_');
    this.#filePath = join(dir, `${safeName}.wav`);
    this.#fs = { ...nodeFs, ...opts.fs };
    this.#retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

    try {
      this.#fs.mkdirSync(dir, { recursive: true });
      this.#fd = this.#fs.openSync(this.#filePath, 'w+');
      this.#writeAll(wavHeader({ bytes: 0, format: 'mulaw', channels: 2 }), 0);
    } catch (err) {
      this.#abortOnDiskError('init', err);
    }
  }

  customer(pcm: Buffer): void {
    if (this.#disabled || this.#finished || pcm.length < 2) return;
    const samples = Math.floor(pcm.length / 2);
    this.#writeChannel(0, this.#customerFrame, pcm, samples);
    if (!this.#disabled) this.#customerFrame += samples;
  }

  agent(pcm: Buffer, atMs: number): void {
    if (this.#disabled || this.#finished || pcm.length < 2) return;
    const samples = Math.floor(pcm.length / 2);
    const startFrame = Math.max(0, Math.round(Math.max(0, atMs) * SAMPLES_PER_MS));
    this.#writeChannel(1, startFrame, pcm, samples);
  }

  /** Another instance went on with this call: what was recorded here is not the recording of the call. */
  discard(): void { this.#abortOnDiskError('discarded', 'call taken over'); }

  async finish(storage: Storage, path: string): Promise<{ durationMs: number; peaks: VoiceSegment[] } | null> {
    if (this.#disabled) return null;
    if (this.#uploaded) return { durationMs: this.#durationMs, peaks: this.#peaks };

    if (!this.#finalized) {
      this.#finalized = true;
      this.#finished = true;
      if (this.#fd !== null) {
        try {
          this.#fs.closeSync(this.#fd);
        } catch (err) {
          log.warn({ callId: this.#callId, err: String(err) }, 'recording_close_failed');
        }
        this.#fd = null;
      }
      if (this.#totalFrames === 0) {
        this.#tryUnlink();
        return null;
      }
      this.#durationMs = Math.round(this.#totalFrames / SAMPLES_PER_MS);
      this.#peaks = [
        ...buildSegments('customer', this.#customerBuckets, this.#durationMs),
        ...buildSegments('agent', this.#agentBuckets, this.#durationMs),
      ].sort((a, b) => a.start_ms - b.start_ms || (a.who === b.who ? 0 : a.who === 'customer' ? -1 : 1));
    }

    let wavBytes: Buffer;
    try {
      wavBytes = this.#fs.readFileSync(this.#filePath);
    } catch (err) {
      log.warn({ callId: this.#callId, err: String(err) }, 'recording_read_failed');
      return null;
    }

    const totalAttempts = 1 + this.#retryDelaysMs.length;
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        await storage.put('recordings', path, wavBytes, 'audio/wav');
        this.#uploaded = true;
        this.#tryUnlink();
        return { durationMs: this.#durationMs, peaks: this.#peaks };
      } catch (err) {
        log.warn({ callId: this.#callId, attempt: attempt + 1, err: String(err) }, 'recording_upload_failed');
        const delay = this.#retryDelaysMs[attempt];
        if (delay !== undefined && delay > 0) {
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    // Keep WAV on disk so a subsequent retry can upload it without losing audio.
    return null;
  }

  #writeChannel(channel: 0 | 1, startFrame: number, pcm: Buffer, samples: number): void {
    if (this.#fd === null || samples <= 0) return;
    const mulaw = toMulaw(pcm);
    const endFrame = startFrame + samples;
    const prevTotal = this.#totalFrames;

    try {
      if (endFrame > prevTotal && !this.#ensureFrames(endFrame)) return;

      const pairBytes = samples * 2;
      const buf = Buffer.alloc(pairBytes, MULAW_SILENCE);
      const overlapFrames = Math.max(0, Math.min(endFrame, prevTotal) - startFrame);
      if (overlapFrames > 0) {
        this.#readAll(buf, overlapFrames * 2, WAV_HEADER_BYTES + startFrame * 2);
      }
      for (let i = 0; i < samples; i++) {
        buf[i * 2 + channel] = mulaw[i]!;
      }
      this.#writeAll(buf, WAV_HEADER_BYTES + startFrame * 2);

      const targetMap = channel === 0 ? this.#customerBuckets : this.#agentBuckets;
      for (let i = 0; i < samples; i++) {
        const amp = Math.min(1, Math.round((Math.abs(pcm.readInt16LE(i * 2)) / 32768) * 1000) / 1000);
        const bucket = Math.floor((startFrame + i) / SAMPLES_PER_BUCKET);
        const prev = targetMap.get(bucket) ?? 0;
        if (amp > prev) targetMap.set(bucket, amp);
      }
    } catch (err) {
      this.#abortOnDiskError('write', err);
    }
  }

  #ensureFrames(targetFrames: number): boolean {
    if (this.#fd === null) return false;
    let remainingBytes = (targetFrames - this.#totalFrames) * 2;
    let offset = WAV_HEADER_BYTES + this.#totalFrames * 2;
    while (remainingBytes > 0) {
      const chunkLen = Math.min(remainingBytes, SILENCE_FILL_CHUNK.length);
      this.#writeAll(SILENCE_FILL_CHUNK.subarray(0, chunkLen), offset);
      offset += chunkLen;
      remainingBytes -= chunkLen;
    }
    this.#totalFrames = targetFrames;
    this.#writeAll(wavHeader({ bytes: this.#totalFrames * 2, format: 'mulaw', channels: 2 }), 0);
    return true;
  }

  #writeAll(buf: Buffer, position: number): void {
    if (this.#fd === null) throw new Error('recorder closed');
    let written = 0;
    while (written < buf.length) {
      const n = this.#fs.writeSync(this.#fd, buf, written, buf.length - written, position + written);
      if (n <= 0) throw new Error('short write');
      written += n;
    }
  }

  #readAll(buf: Buffer, length: number, position: number): void {
    if (this.#fd === null) throw new Error('recorder closed');
    let read = 0;
    while (read < length) {
      const n = this.#fs.readSync(this.#fd, buf, read, length - read, position + read);
      if (n <= 0) break;
      read += n;
    }
  }

  #abortOnDiskError(stage: string, err: unknown): void {
    if (this.#disabled) return;
    this.#disabled = true;
    this.#finished = true;
    log.warn({ callId: this.#callId, stage, err: String(err) }, 'recording_disabled_disk_error');
    if (this.#fd !== null) {
      try {
        this.#fs.closeSync(this.#fd);
      } catch {
        // ignore close failure on broken disk
      }
      this.#fd = null;
    }
    this.#tryUnlink();
  }

  #tryUnlink(): void {
    try {
      if (this.#fs.existsSync(this.#filePath)) this.#fs.unlinkSync(this.#filePath);
    } catch {
      // ignore cleanup error
    }
  }
}
