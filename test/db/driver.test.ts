import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import { emptyDb } from '../helpers/db.ts';

// The production driver encodes parameters itself; PGlite's own API, used by the other tests, does it differently.
const db = (await emptyDb('wire')) as Db & { close(): Promise<void> };
after(() => db.close());

test('a stringified object sent to a jsonb parameter is stored as an object, not as a JSON string', async () => {
  const [r] = await db.query<{ kind: string; v: unknown; list: string }>(
    'select jsonb_typeof($1::jsonb) as kind, $1::jsonb as v, jsonb_typeof($2::jsonb) as list', [JSON.stringify({ a: 1 }), JSON.stringify([1])]);
  assert.deepEqual(r, { kind: 'object', v: { a: 1 }, list: 'array' });
  const [o] = await db.query<{ v: unknown }>('select $1::jsonb as v', [{ a: 'b' }]);
  assert.deepEqual(o!.v, { a: 'b' }, 'a plain object works too');
});

test('undefined is sent as null, bigint and numeric come back as numbers', async () => {
  const [r] = await db.query('select $1::text as t, $2::bigint as b, $3::numeric as n', [undefined, 5, 1.25]);
  assert.deepEqual(r, { t: null, b: 5, n: 1.25 });
});
