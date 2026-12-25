import type { z } from 'zod';
import type { CostEventIn, CostPurpose } from '../contracts/billing.ts';
import type { PlivoCallRecord } from '../contracts/plivo.ts';
import type { Db } from '../db/client.ts';
import type { Env } from './env.ts';

// Everything outside the process, so tests can replace it.

export type Bucket = 'knowledge' | 'lead-uploads' | 'recordings' | 'tts-cache';
export interface Storage {
  signUpload(b: Bucket, path: string): Promise<{ url: string; expiresAt: Date }>;
  signDownload(b: Bucket, path: string, seconds: number): Promise<string>;
  put(b: Bucket, path: string, data: Buffer, mime: string): Promise<void>;
  get(b: Bucket, path: string): Promise<Buffer | null>;
  remove(b: Bucket, paths: string[]): Promise<void>;
  list(b: Bucket, folder: string): Promise<string[]>; // file names, at most 1000
}
export interface Realtime { broadcast(topic: string, event: string, payload: unknown): void } // never throws, never waited for
export interface AuthAdmin {
  verify(jwt: string): Promise<{ userId: string; email: string; aal: 'aal1' | 'aal2' } | null>;
  invite(email: string, name: string): Promise<{ userId: string; isNew: boolean }>;
  setPassword(userId: string, password: string): Promise<void>;
  signOutEverywhere(userId: string): Promise<void>;
}

export type CostTag = { purpose: CostPurpose; tenantId: string | null; callId?: string; campaignId?: string; agentId?: string }; // null = our own cost
export interface CostSink { add(e: CostEventIn): void; flush(): Promise<void> } // add never throws and never waits

// P0-09 writes the client; the shapes are fixed by that task.
export type Msg = { role: 'system' | 'user' | 'assistant'; content: string | Array<{ type: 'text'; text: string } | { type: 'image'; base64: string; mime: string }>; cache?: boolean };
export type Usage = { in: number; cached_in: number; out: number; model: string; ms: number; usd_micros: number | null }; // usage.cost × 1,000,000, rounded
export interface Llm {
  stream(o: { models: string[]; messages: Msg[]; schema: object; maxTokens: number; signal: AbortSignal; cost: CostTag; onUsage?(u: Usage): void; onCost?(e: CostEventIn): void }): AsyncIterable<string>;
  json<S extends z.ZodType>(o: { models: string[]; messages: Msg[]; schema: S; maxTokens: number; cost: CostTag; timeoutMs?: number; batch?: boolean }): Promise<{ value: z.infer<S>; usage: Usage }>;
  embed(texts: string[], cost: CostTag, signal?: AbortSignal): Promise<Float32Array[]>;
  generationCost(id: string): Promise<number | null>; // usd_micros of an earlier request, null = not known yet (V-27)
}

// P2-08 writes the Plivo client; the shapes are fixed by that task.
export interface Telephony {
  placeCall(accountId: string, o: { from: string; to: string; callId: string; ringSec: number; maxSec: number; mayTransfer: boolean; amd: boolean }): Promise<{ requestUuid: string }>;
  hangUp(accountId: string, callUuid: string): Promise<void>; // 404 = already over = fine
  transfer(accountId: string, callUuid: string, callId: string): Promise<void>;
  record(accountId: string, callUuid: string): Promise<PlivoCallRecord | null>; // null = not there yet
}

export type Deps = { env: Env; db: Db; llm: Llm; storage: Storage; realtime: Realtime; auth: AuthAdmin; telephony: Telephony; costs: CostSink; now(): Date };

// For a service that has not got an adapter yet: each call says which one, instead of failing somewhere else.
export const notBuilt = <T extends object>(name: string): T =>
  new Proxy({}, { get: (_, p) => { throw new Error(`${name}.${String(p)} is not built yet`); } }) as T;
