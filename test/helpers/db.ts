/// <reference types="emscripten" />
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import type { Db } from '../../src/db/client.ts';
import { connect, parseNumber } from '../../src/db/client.ts';
import { migrate } from '../../scripts/migrate.ts';

const ROOT = new URL('../../', import.meta.url).pathname;
type Conn = Pick<PGlite, 'query' | 'exec'>;

// Same contract as connect(): no params = simple protocol (a whole migration file runs in one call).
function wrap(pg: PGlite, c: Conn, nested: boolean, depth = { n: 0 }): Db {
  return {
    query: async (text, params) =>
      (params ? (await c.query(text, params)).rows : ((await c.exec(text)).at(-1)?.rows ?? [])) as never,
    tx: async (fn) => {
      if (!nested) return pg.transaction((t) => fn(wrap(pg, t, true, depth)));
      const sp = `sp_${++depth.n}`;
      await c.exec(`savepoint ${sp}`);
      try {
        const out = await fn(wrap(pg, c, true, depth));
        await c.exec(`release ${sp}`);
        return out;
      } catch (e) {
        await c.exec(`rollback to ${sp}`);
        throw e;
      }
    },
  };
}

/** The production driver (`connect`) speaking the wire protocol to PGlite: PGlite's own API encodes parameters differently. */
async function overWire(pg: PGlite): Promise<Db> {
  const srv = createServer((s) => {
    let turn = Promise.resolve();
    let buf = Buffer.alloc(0);
    let started = false;
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      let end = 0; // PGlite must get whole messages: a type byte (not on the first one), then a length that counts itself
      for (;;) {
        const head = started ? 1 : 0;
        if (buf.length < end + head + 4) break;
        const next = end + head + buf.readUInt32BE(end + head);
        if (buf.length < next) break;
        end = next;
        started = true;
      }
      if (!end) return;
      const whole = buf.subarray(0, end);
      buf = buf.subarray(end);
      turn = turn.then(async () => { s.write(await pg.execProtocolRaw(whole)); }).catch(() => { s.destroy(); });
    });
    s.on('error', () => {});
    s.unref();
  });
  await new Promise<void>((done) => srv.listen(0, '127.0.0.1', done));
  srv.unref();
  return connect(`postgres://postgres:x@127.0.0.1:${(srv.address() as AddressInfo).port}/postgres`, { max: 1 });
}

/** A bare PGlite with Postgres extensions and our number parsing. No stub, no migrations. TEST_DRIVER=wire runs any test through the production driver. */
export async function emptyDb(driver = process.env['TEST_DRIVER']): Promise<Db> {
  const pg = await PGlite.create({
    extensions: { vector, pg_trgm, pgcrypto },
    parsers: { 20: parseNumber, 1700: parseNumber },
  });
  return driver === 'wire' ? overWire(pg) : wrap(pg, pg, false);
}

/** Every migration of supabase/migrations on PGlite, behind the Supabase stub of doc 04 section 6. */
export async function makeDb(): Promise<Db> {
  const db = await emptyDb();
  await db.query(readFileSync(`${ROOT}test/helpers/supabase-stub.sql`, 'utf8'));
  await migrate(db, `${ROOT}supabase/migrations`);
  return db;
}

let seq = 0;

/** One client that may be called: admin, supervisor, live agent, 140 number, leads, plan Growth with all its credits. */
export async function seedTenant(db: Db, over: { leads?: number } = {}) {
  const tag = randomUUID().slice(0, 8);
  const id = async (text: string, params: unknown[]) => (await db.query<{ id: string }>(text, params))[0]!.id;
  const user = (role: string) => id('insert into auth.users(email) values($1) returning id', [`${role}-${tag}@example.test`]);
  const adminId = await user('admin');
  const supervisorId = await user('supervisor');
  const tenantId = await id(
    `insert into tenants(name,slug,status,kyc_status) values($1,$1,'active','verified') returning id`, [`t-${tag}`]);
  await db.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'admin'),($1,$3,'supervisor')`,
    [tenantId, adminId, supervisorId]);
  const secretId = await id(`insert into secrets(kind,ciphertext) values('plivo','x') returning id`, []);
  const accountId = await id(
    `insert into telephony_accounts(label,auth_id,secret_id) values($1,$2,$3) returning id`, [`a-${tag}`, `MA${tag.toUpperCase()}`, secretId]);
  const numberId = await id(
    `insert into phone_numbers(telephony_account_id,tenant_id,e164,series,purpose,a2p_declared_at,carrier_dnd_scrub)
     values($1,$2,$3,'140','promotional','2026-11-01',true) returning id`,
    [accountId, tenantId, `+91140${String(++seq).padStart(7, '0')}`]);
  const agentId = await id(`insert into agents(tenant_id,name) values($1,'Ira') returning id`, [tenantId]);
  const agentVersionId = await id(
    `insert into agent_versions(tenant_id,agent_id,version,status,spec,spec_hash) values($1,$2,1,'published','{}','h') returning id`,
    [tenantId, agentId]);
  await db.query('update agents set live_version_id=$1 where id=$2', [agentVersionId, agentId]);
  const leadIds: string[] = [];
  for (let i = 0; i < (over.leads ?? 10); i++) {
    leadIds.push(await id(`insert into leads(tenant_id,phone_e164,name) values($1,$2,'Lead') returning id`,
      [tenantId, `+9190${String(++seq).padStart(8, '0')}`]));
  }
  const planId = await id(`select id from plans where key='growth'`, []);
  await db.query('select app.assign_plan($1,$2)', [tenantId, planId]);
  return { tenantId, adminId, supervisorId, accountId, numberId, agentId, agentVersionId, leadIds, planId };
}
