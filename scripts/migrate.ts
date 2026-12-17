import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, type Db } from '../src/db/client.ts';

const LOCK = 7_243_001; // any constant: it only has to be the same in every migrator

/** Applies the .sql files of `dir` that are not recorded yet, each in its own transaction. Returns the names it applied. */
export async function migrate(db: Db, dir: string): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => {
      const sql = readFileSync(join(dir, name), 'utf8');
      return { name, sql, sha256: createHash('sha256').update(sql).digest('hex') };
    });
  const applied: string[] = [];
  for (const f of files) {
    await db.tx(async (tx) => {
      await tx.query('select pg_advisory_xact_lock($1)', [LOCK]); // a second migrator waits here, then sees this file recorded
      await tx.query('create schema if not exists app');
      await tx.query(`create table if not exists app.schema_migrations (
        name text primary key, sha256 text not null, applied_at timestamptz not null default now())`);
      const done = new Map((await tx.query<{ name: string; sha256: string }>('select name, sha256 from app.schema_migrations'))
        .map((r) => [r.name, r.sha256]));
      for (const g of files) {
        const was = done.get(g.name);
        if (was && was !== g.sha256) throw new Error(`${g.name} was applied and has changed since: write a new migration instead`);
      }
      if (done.has(f.name)) return;
      await tx.query(f.sql);
      await tx.query('insert into app.schema_migrations(name, sha256) values($1, $2)', [f.name, f.sha256]);
      applied.push(f.name);
    });
  }
  return applied;
}

// shortcut: reads DATABASE_URL itself, move to src/lib/env.ts when P0-04 adds it
if (import.meta.main) {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = connect(url, { max: 1 });
  try {
    const names = await migrate(db, new URL('../supabase/migrations', import.meta.url).pathname);
    console.log(names.length ? `applied ${names.join(', ')}` : 'nothing to apply');
  } finally {
    await db.close();
  }
}
