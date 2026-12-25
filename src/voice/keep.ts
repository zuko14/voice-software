import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import type { TurnRow } from '../contracts/api.ts';
import { handleCallEnded } from '../dialer/retry.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import type { CallResult } from './session.ts';

/** What a call leaves behind. It must reach the database even when that is away while the call runs. */
export type CallRecord =
  | { what: 'turn'; callId: string; tenantId: string; turn: z.infer<typeof TurnRow> }
  | { what: 'end'; callId: string; tenantId: string; result: Omit<CallResult, 'callback_at'>; callbackAt: string | null; endedAt: string; recordingPath: string | null };

const SAVE_RETRY_MS = [1_000, 5_000, 20_000];
const KEPT_DIR = join(tmpdir(), 'call-records');
const KEPT_PREFIX = 'kept-calls'; // in the private recordings bucket: a redeploy empties the disk
const nameOf = (r: CallRecord) => `${r.callId}-${r.what === 'turn' ? `turn-${r.turn.seq}` : 'end'}.json`;

/** Safe to run twice: a turn is written once, and the end of a call never overwrites what is there. */
export async function saveRecord(deps: Pick<Deps, 'db'>, r: CallRecord): Promise<void> {
  if (r.what === 'turn') {
    const t = r.turn;
    await deps.db.query(
      `insert into public.call_turns (tenant_id, call_id, seq, role, text, language, node_id, interrupted, guardrail_hits, chunk_ids, latency, started_ms)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11::jsonb, $12)
       on conflict (call_id, seq) do nothing`,
      [r.tenantId, r.callId, t.seq, t.role, t.text, t.language, t.node_id, t.interrupted, t.guardrail_hits, t.facts.map((f) => f.chunk_id),
        t.latency ? JSON.stringify(t.latency) : null, Math.round(t.started_ms)],
    );
    return;
  }
  const e = r.result;
  await deps.db.query(
    `update public.calls
     set status = case when status in ('completed','failed','busy','no_answer','canceled') then status else $1 end,
         outcome = coalesce(outcome, $2),
         ended_by = coalesce(ended_by, $3),
         answered_by = case when answered_by in ('machine', 'ivr', 'screening') and $4 = 'human' then answered_by else $4 end,
         language = $5,
         fields = $6::jsonb,
         transfer_to_e164 = $7,
         transfer_reason = $8,
         metrics = coalesce(metrics, '{}'::jsonb) || $9::jsonb,
         error = coalesce(error, $10),
         recording_path = coalesce(recording_path, $11),
         ended_at = coalesce(ended_at, $13::timestamptz)
     where id = $12`,
    [e.status, e.outcome, e.ended_by, e.answered_by, e.language, JSON.stringify(e.fields), e.transfer?.to ?? null, e.transfer?.reason ?? null,
      JSON.stringify(e.metrics), e.error, r.recordingPath, r.callId, r.endedAt],
  );
}

/** Tries for about half a minute, then keeps the record on disk and in storage until `replayKept` can save it. True = it is in the database. */
export async function saveOrKeep(deps: Deps, r: CallRecord, o: { delays?: number[]; dir?: string } = {}): Promise<boolean> {
  const delays = o.delays ?? SAVE_RETRY_MS;
  const dir = o.dir ?? KEPT_DIR;
  for (let n = 0; ; n++) {
    try {
      await saveRecord(deps, r);
      return true;
    } catch (err) {
      log.warn({ callId: r.callId, what: r.what, attempt: n + 1, err: String(err) }, 'call_save_failed');
      if (n >= delays.length || refused(err)) break;
      await new Promise((res) => setTimeout(res, delays[n]));
    }
  }
  const json = JSON.stringify(r);
  const kept = await Promise.allSettled([
    (async () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, nameOf(r)), json, { mode: 0o600 });
    })(),
    deps.storage.put('recordings', `${KEPT_PREFIX}/${nameOf(r)}`, Buffer.from(json), 'application/json'),
  ]);
  const where = ['disk', 'storage'].filter((_, i) => kept[i]!.status === 'fulfilled');
  if (where.length) log.error({ callId: r.callId, what: r.what, where }, 'call_record_kept');
  else log.fatal({ callId: r.callId, what: r.what }, 'call_record_lost');
  return false;
}

const refused = (err: unknown) => /^2[23]/.test(String((err as { code?: unknown } | null)?.code)); // the data itself is wrong: asking again changes nothing

/** Saves what `saveOrKeep` had to keep, turns before ends, and lets the campaign go on. Any voice process may do it. Returns how many were saved. */
export async function replayKept(deps: Deps, o: { dir?: string } = {}): Promise<number> {
  const dir = o.dir ?? KEPT_DIR;
  let onDisk: string[] = [];
  try { onDisk = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* nothing was ever kept here */ }
  const inStorage = await deps.storage.list('recordings', KEPT_PREFIX).catch((err) => {
    log.warn({ err: String(err) }, 'kept_list_failed');
    return [] as string[];
  });
  const names = [...new Set([...onDisk, ...inStorage])].sort((a, b) => Number(a.endsWith('-end.json')) - Number(b.endsWith('-end.json')));
  let saved = 0;
  for (const name of names) {
    try {
      const raw = onDisk.includes(name) ? readFileSync(join(dir, name)) : await deps.storage.get('recordings', `${KEPT_PREFIX}/${name}`);
      if (raw) {
        const r = JSON.parse(raw.toString('utf8')) as CallRecord;
        await saveRecord(deps, r);
        if (r.what === 'end') {
          await handleCallEnded(deps, r.callId, {
            customerTurns: r.result.customer_turns,
            saidGoodbye: r.result.said_goodbye,
            callbackAt: r.callbackAt ? new Date(r.callbackAt) : null,
          });
        }
        saved++;
        log.info({ callId: r.callId, what: r.what }, 'kept_call_record_saved');
      }
      if (onDisk.includes(name)) unlinkSync(join(dir, name));
      if (inStorage.includes(name)) await deps.storage.remove('recordings', [`${KEPT_PREFIX}/${name}`]);
    } catch (err) {
      log.warn({ name, err: String(err) }, 'kept_call_record_waits');
      if (!refused(err)) break; // the database is still away: the rest can wait too
    }
  }
  return saved;
}
