import { CallCommand } from '../contracts/api.ts';
import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';
import type { CallRegistry } from './registry.ts';

const DEFAULT_POLL_MS = 500;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);

type PendingCommandRow = {
  id: string;
  call_id: string;
  command: string;
  args: Record<string, unknown> | null;
  call_status: string;
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollOnce(deps: Deps, workerId: string, registry: CallRegistry): Promise<void> {
  const rows = await deps.db.query<PendingCommandRow>(
    `select cmd.id::text as id, cmd.call_id, cmd.command, cmd.args, c.status as call_status
     from public.call_commands cmd
     join public.calls c on c.id = cmd.call_id
     where cmd.handled_at is null
       and c.worker_id = $1
     order by cmd.created_at asc, cmd.id asc
     limit 50`,
    [workerId],
  );

  for (const row of rows) {
    let result: string;
    const parsed = CallCommand.safeParse({ command: row.command, ...(row.args ?? {}) });
    if (!parsed.success) {
      result = 'invalid_command';
    } else if (TERMINAL_STATUSES.has(row.call_status)) {
      result = 'call_ended';
    } else {
      const session = registry.get(row.call_id);
      result = session ? session.command(parsed.data) : 'call_ended';
    }

    await deps.db.query(
      `update public.call_commands
       set handled_at = $2, result = $3
       where id = $1::bigint and handled_at is null`,
      [row.id, deps.now(), result],
    );
  }
}

/** Plivo tells any instance that a machine answered; the one that runs the call reads it here. */
async function pollMachines(deps: Deps, workerId: string, registry: CallRegistry): Promise<void> {
  if (registry.size === 0) return;
  const rows = await deps.db.query<{ id: string }>(
    `select id from public.calls where worker_id = $1 and status = 'in_progress' and direction = 'outbound' and answered_by = 'machine'`, [workerId]);
  for (const r of rows) registry.get(r.id)?.onAmd(true); // it listens once
}

/**
 * Polls `call_commands` for calls owned by `workerId` and applies them to live sessions.
 * Runs until `signal` is aborted; commands take effect within ~0.5 s (< 1.5 s SLA).
 */
export async function pollCommands(
  deps: Deps,
  workerId: string,
  registry: CallRegistry,
  signal: AbortSignal,
  intervalMs = DEFAULT_POLL_MS,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await pollOnce(deps, workerId, registry);
      await pollMachines(deps, workerId, registry);
    } catch (err) {
      if (!signal.aborted) {
        log.warn({ workerId, err: String(err) }, 'command_poll_failed');
      }
    }
    if (signal.aborted) break;
    await sleepAbortable(intervalMs, signal);
  }
}
