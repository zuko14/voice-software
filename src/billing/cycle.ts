import type { Deps } from '../lib/deps.ts';
import { log } from '../lib/log.ts';

/** Job credits.cycle. The SQL renews each due client once, whoever asks and however late (04 §3.8); this counts and then restarts paused campaigns. */
export async function rollCycles(deps: Deps, now: Date): Promise<{ renewed: number; pastDue: number; ended: number; resumed: number }> {
  const rows = await deps.db.query<{ tenant_id: string; result: 'active' | 'past_due' | 'ended' }>('select tenant_id, result from app.roll_cycles($1::timestamptz)', [now]);
  const out = { renewed: 0, pastDue: 0, ended: 0, resumed: 0 };
  for (const r of rows) {
    if (r.result === 'active') out.renewed++;
    else if (r.result === 'past_due') out.pastDue++;
    else out.ended++;
  }
  for (const r of rows.filter((x) => x.result === 'active')) {
    try { // its own transaction: one client's failure must not hold back the rest
      out.resumed += await deps.db.tx(async (tx) =>
        (await tx.query<{ n: number }>('select app.resume_credit_paused(tenant_id) as n from subscriptions where tenant_id = $1 and resume_after_credits', [r.tenant_id]))[0]?.n ?? 0);
    } catch (e) {
      // shortcut: not retried (a retry finds nothing left to renew); the client's campaigns go on with the next credits. Upgrade when P0-16 resumes on every grant.
      log.error({ err: String(e), tenantId: r.tenant_id }, 'resuming paused campaigns failed');
    }
  }
  return out;
}
