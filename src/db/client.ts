import postgres from 'postgres';

export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

/** bigint and numeric as JS numbers. Paise stay far below 2^53, so anything above it is a bug to surface, not to round. */
export function parseNumber(text: string): number {
  const n = Number(text);
  if (!Number.isSafeInteger(Math.trunc(n))) throw new RangeError(`${text} is above Number.MAX_SAFE_INTEGER`);
  return n;
}

type Sql = postgres.Sql | postgres.TransactionSql;

// Params are positional ($1) and sent as-is; no params means the simple protocol, so a whole migration file runs in one call.
function wrap(sql: Sql, nested: boolean): Db {
  return {
    query: async <T>(text: string, params?: unknown[]) =>
      Array.from(await (params ? sql.unsafe(text, params as never[]) : sql.unsafe(text))) as T[],
    tx: <T>(fn: (tx: Db) => Promise<T>) =>
      nested
        ? (sql as postgres.TransactionSql).savepoint((s) => fn(wrap(s, true)))
        : (sql as postgres.Sql).begin((s) => fn(wrap(s, true))) as Promise<T>,
  };
}

export function connect(url: string, o: { max?: number } = {}): Db & { close(): Promise<void> } {
  const sql = postgres(url, {
    max: o.max ?? 10,
    prepare: false, // Supabase's transaction pooler (port 6543) does not keep prepared statements
    transform: { undefined: null },
    types: {
      // Callers pass jsonb already stringified. The driver's own rule would stringify it again and store a JSON string.
      json: { to: 3802, from: [114, 3802], serialize: (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown },
      bigint: { to: 20, from: [20], serialize: String, parse: parseNumber },
      numeric: { to: 1700, from: [1700], serialize: String, parse: parseNumber },
    },
  });
  return { ...wrap(sql, false), close: () => sql.end() };
}
