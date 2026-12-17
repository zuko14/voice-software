import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DocumentList, UploadTicket } from '../../src/contracts/api.ts';
import { ApiError, Created } from '../../src/contracts/common.ts';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const shared = await makeDb();
const d = fakeDeps({ db: shared });
const server = buildServer(d, { checkReplies: true });
const PDF = readFileSync(new URL('../fixtures/knowledge/fees.pdf', import.meta.url));

type Tenant = Awaited<ReturnType<typeof seedTenant>> & { viewerId: string };
async function tenant(): Promise<Tenant> {
  const t = await seedTenant(shared, { leads: 0 });
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`viewer-${randomUUID().slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, u!.id]);
  return { ...t, viewerId: u!.id };
}
const call = (t: { tenantId: string }, user: string, method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) =>
  server.inject({ method, url, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, ...(body !== undefined ? { payload: body as object } : {}) });
const code = async (r: ReturnType<typeof call>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const docs = (t: Tenant, body: unknown, as = t.adminId, agent = t.agentId) => call(t, as, 'POST', `/api/v1/agents/${agent}/documents`, body);
const ask = (t: Tenant, as: string, purpose: string, files: Array<{ name: string; size: number; mime: string }>) => call(t, as, 'POST', '/api/v1/uploads', { purpose, files });
const pdfMime = 'application/pdf';
const row = async (id: string) => (await shared.query<{ kind: string; title: string; status: string; source_url: string | null; storage_path: string | null; max_pages: number | null; created_by: string; tenant_id: string; agent_id: string; content_hash: string | null }>(
  'select kind, title, status, source_url, storage_path, max_pages, created_by, tenant_id, agent_id, content_hash from knowledge_documents where id = $1', [id]))[0];
const jobs = (id: string) => shared.query<{ kind: string; tenant_id: string }>(`select kind, tenant_id from job_queue where kind = 'knowledge.ingest' and payload->>'document_id' = $1`, [id]);
const upload = async (t: Tenant, bytes: Buffer) => { const path = `${t.tenantId}/${randomUUID()}.pdf`; await d.storage.put('knowledge', path, bytes, pdfMime); return path; };

// ---------- upload tickets ----------
test('upload tickets: a path inside the client\'s own folder that does not use the file name, a signed link, and only the types of that purpose', async () => {
  const t = await tenant();
  const r = await ask(t, t.adminId, 'knowledge', [{ name: '../../other-client/fees.pdf', size: 1000, mime: pdfMime }, { name: 'b.pdf', size: 25_000_000, mime: pdfMime }]);
  assert.equal(r.statusCode, 200, r.body);
  const { uploads } = UploadTicket.parse(r.json());
  assert.equal(uploads.length, 2);
  for (const u of uploads) {
    assert.match(u.path, new RegExp(`^${t.tenantId}/[0-9a-f-]{36}\\.pdf$`));
    assert.equal(u.signed_url, `memory://knowledge/${u.path}`);
    assert.ok(new Date(u.expires_at) > d.now());
  }
  assert.notEqual(uploads[0]!.path, uploads[1]!.path);

  assert.equal(await code(ask(t, t.adminId, 'knowledge', [{ name: 'a.png', size: 10, mime: 'image/png' }])), 'unsupported_file');
  assert.equal(await code(ask(t, t.adminId, 'knowledge', [{ name: 'a.pdf', size: 10, mime: pdfMime }, { name: 'a.csv', size: 10, mime: 'text/csv' }])), 'unsupported_file', 'one bad file refuses the lot');
  assert.equal(await code(ask(t, t.adminId, 'knowledge', [{ name: 'a.pdf', size: 25_000_001, mime: pdfMime }])), 'validation_failed');
  assert.equal(await code(ask(t, t.adminId, 'knowledge', [{ name: 'a.pdf', size: 0, mime: pdfMime }])), 'validation_failed');
  assert.equal(await code(ask(t, t.adminId, 'knowledge', [])), 'validation_failed');
  assert.equal(await code(ask(t, t.adminId, 'lead-uploads', [{ name: 'a.pdf', size: 10, mime: pdfMime }])), 'unsupported_file');
  const leads = UploadTicket.parse((await ask(t, t.adminId, 'lead-uploads', [{ name: 'list.csv', size: 10, mime: 'text/csv' }, { name: 'page.jpg', size: 10, mime: 'image/jpeg' }])).json());
  assert.deepEqual(leads.uploads.map((u) => u.path.split('.').pop()), ['csv', 'jpg']);
  assert.ok(leads.uploads.every((u) => u.signed_url.startsWith('memory://lead-uploads/')));
});

test('upload tickets: the Business Brain is for admins, lead lists for supervisors and up, nothing for a viewer', async () => {
  const t = await tenant();
  const pdf = [{ name: 'a.pdf', size: 10, mime: pdfMime }];
  assert.equal(await code(ask(t, t.supervisorId, 'knowledge', pdf)), 'forbidden');
  assert.equal(await code(ask(t, t.supervisorId, 'lead-uploads', [{ name: 'a.csv', size: 10, mime: 'text/csv' }])), 200);
  assert.equal(await code(ask(t, t.viewerId, 'lead-uploads', [{ name: 'a.csv', size: 10, mime: 'text/csv' }])), 'forbidden');
  assert.equal(await code(ask(t, t.viewerId, 'knowledge', pdf)), 'forbidden');
});

// ---------- create ----------
test('a text document is kept as typed, listed as pending, and queued for reading', async () => {
  const t = await tenant();
  const r = await docs(t, { kind: 'text', title: 'About us', text: 'We open at nine.' });
  assert.equal(r.statusCode, 200, r.body);
  const { id } = Created.parse(r.json());
  const doc = await row(id);
  assert.deepEqual([doc!.kind, doc!.title, doc!.status, doc!.tenant_id, doc!.agent_id, doc!.created_by], ['text', 'About us', 'pending', t.tenantId, t.agentId, t.adminId]);
  assert.match(doc!.storage_path!, new RegExp(`^${t.tenantId}/${id}\\.txt$`));
  assert.equal((await d.storage.get('knowledge', doc!.storage_path!))?.toString(), 'We open at nine.');
  assert.deepEqual(await jobs(id), [{ kind: 'knowledge.ingest', tenant_id: t.tenantId }]);
});

test('a FAQ is kept as JSON; a website is kept as its address and page limit', async () => {
  const t = await tenant();
  const items = [{ question: 'When?', answer: 'Daily.' }];
  const faq = Created.parse((await docs(t, { kind: 'faq', title: 'FAQ', items })).json()).id;
  assert.equal((await row(faq))!.kind, 'faq');
  assert.deepEqual(JSON.parse((await d.storage.get('knowledge', (await row(faq))!.storage_path!))!.toString()), { items });
  assert.equal((await jobs(faq)).length, 1);

  const site = Created.parse((await docs(t, { kind: 'url', title: 'Website', url: 'https://sunrise.example.test/' })).json()).id;
  const few = Created.parse((await docs(t, { kind: 'url', title: 'Few', url: 'https://sunrise.example.test/a', max_pages: 3 })).json()).id;
  assert.deepEqual([await row(site), await row(few)].map((x) => [x!.kind, x!.source_url, x!.storage_path, x!.max_pages]),
    [['url', 'https://sunrise.example.test/', null, 10], ['url', 'https://sunrise.example.test/a', null, 3]]);
  assert.equal((await jobs(site)).length + (await jobs(few)).length, 2);
});

test('a PDF must be in the client\'s own folder, must be there, and must start with %PDF- whatever its name; a bad file is removed', async () => {
  const t = await tenant();
  const other = await tenant();
  const path = await upload(t, PDF);
  const ok = await docs(t, { kind: 'pdf', title: 'Fees', storage_path: path });
  assert.equal(ok.statusCode, 200, ok.body);
  const id = Created.parse(ok.json()).id;
  assert.deepEqual([(await row(id))!.storage_path, (await row(id))!.status], [path, 'pending']);
  assert.equal((await jobs(id)).length, 1);

  const theirs = await upload(other, PDF);
  assert.equal(await code(docs(t, { kind: 'pdf', title: 'x', storage_path: theirs })), 'validation_failed', 'another client\'s folder');
  assert.equal(await code(docs(t, { kind: 'pdf', title: 'x', storage_path: `${t.tenantId}/../${other.tenantId}/y.pdf` })), 'validation_failed', 'a path that climbs out');
  assert.equal(await code(docs(t, { kind: 'pdf', title: 'x', storage_path: `${t.tenantId}/${randomUUID()}.pdf` })), 'validation_failed', 'nothing was uploaded there');

  const png = await upload(t, Buffer.from('\x89PNG\r\n\x1a\n and not a pdf'));
  assert.equal(await code(docs(t, { kind: 'pdf', title: 'x', storage_path: png })), 'unsupported_file');
  assert.equal(await d.storage.get('knowledge', png), null, 'the rejected file is deleted');

  const huge = await upload(t, Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(25_000_000)]));
  assert.equal(await code(docs(t, { kind: 'pdf', title: 'x', storage_path: huge })), 'payload_too_large');
  assert.equal(await d.storage.get('knowledge', huge), null);
  assert.equal((await shared.query(`select 1 from job_queue where kind = 'knowledge.ingest' and tenant_id = $1`, [t.tenantId])).length, 1, 'only the good one was queued');
});

test('adding a document is for admins and for an agent of the same client', async () => {
  const t = await tenant();
  const other = await tenant();
  const body = { kind: 'text', title: 'a', text: 'b' };
  assert.equal(await code(docs(t, body, t.supervisorId)), 'forbidden');
  assert.equal(await code(docs(t, body, t.viewerId)), 'forbidden');
  assert.equal(await code(docs(t, body, t.adminId, randomUUID())), 'not_found');
  assert.equal(await code(docs(t, body, t.adminId, other.agentId)), 'not_found');
  assert.equal(await code(docs(t, { kind: 'url', title: 'a', url: 'ftp://example.test/x' })), 'validation_failed');
  assert.equal(await code(docs(t, { kind: 'url', title: 'a', url: 'https://example.test/', max_pages: 31 })), 'validation_failed');
  assert.equal((await shared.query('select 1 from knowledge_documents where tenant_id = $1', [t.tenantId])).length, 0);
});

// ---------- list and delete ----------
test('the list counts facts and the ones still waiting for a person; a viewer may read it', async () => {
  const t = await tenant();
  const id = Created.parse((await docs(t, { kind: 'text', title: 'About us', text: 'We open at nine.' })).json()).id;
  const empty = Created.parse((await docs(t, { kind: 'url', title: 'Site', url: 'https://sunrise.example.test/' })).json()).id;
  await shared.query(`update knowledge_documents set status = 'failed', error = 'We could not find that page (404).' where id = $1`, [empty]);
  for (const approved of [true, true, false])
    await shared.query(`insert into knowledge_chunks(tenant_id, agent_id, document_id, class, topic, content, approved_at) values($1,$2,$3,'verified','timings','x', ${approved ? 'now()' : 'null'})`, [t.tenantId, t.agentId, id]);

  const r = await call(t, t.viewerId, 'GET', `/api/v1/agents/${t.agentId}/documents`);
  assert.equal(r.statusCode, 200, r.body);
  const items = DocumentList.parse(r.json()).items;
  assert.deepEqual(items.map((i) => [i.title, i.kind, i.status, i.error, i.chunks, i.pending_review]),
    [['About us', 'text', 'pending', null, 3, 1], ['Site', 'url', 'failed', 'We could not find that page (404).', 0, 0]]);
  const o = await tenant();
  assert.equal(await code(call(o, o.adminId, 'GET', `/api/v1/agents/${t.agentId}/documents`)), 'not_found', 'not another client\'s agent');
});

test('deleting a document deletes its facts and its file, and bumps the revision so live calls reload', async () => {
  const t = await tenant();
  const path = await upload(t, PDF);
  const id = Created.parse((await docs(t, { kind: 'pdf', title: 'Fees', storage_path: path })).json()).id;
  const keep = Created.parse((await docs(t, { kind: 'text', title: 'Keep', text: 'kept' })).json()).id;
  for (const doc of [id, id, keep])
    await shared.query(`insert into knowledge_chunks(tenant_id, agent_id, document_id, class, topic, content, approved_at) values($1,$2,$3,'verified','fees','x', now())`, [t.tenantId, t.agentId, doc]);
  await shared.query(`insert into knowledge_chunks(tenant_id, agent_id, class, topic, content) values($1,$2,'forbidden','by_hand','typed by a person')`, [t.tenantId, t.agentId]);
  const revision = async () => (await shared.query<{ r: number }>('select knowledge_revision::int as r from agents where id = $1', [t.agentId]))[0]!.r;
  const before = await revision();

  assert.equal(await code(call(t, t.viewerId, 'DELETE', `/api/v1/documents/${id}`)), 'forbidden');
  const o = await tenant();
  assert.equal(await code(call(o, o.adminId, 'DELETE', `/api/v1/documents/${id}`)), 'not_found', 'another client\'s admin cannot see it');
  assert.equal(await code(call(t, t.adminId, 'DELETE', `/api/v1/documents/${randomUUID()}`)), 'not_found');
  assert.equal(await code(call(t, t.adminId, 'DELETE', `/api/v1/documents/${id}`)), 200);

  assert.equal(await row(id), undefined);
  assert.deepEqual((await shared.query<{ topic: string }>('select topic from knowledge_chunks where agent_id = $1 order by topic', [t.agentId])).map((c) => c.topic), ['by_hand', 'fees'], 'only this document\'s facts went');
  assert.ok(await revision() > before);
  assert.equal(await d.storage.get('knowledge', path), null);
  assert.equal((await shared.query(`select 1 from audit_log where tenant_id = $1 and action = 'document.delete' and target = $2`, [t.tenantId, id])).length, 1);
  assert.equal(await code(call(t, t.adminId, 'DELETE', `/api/v1/documents/${id}`)), 'not_found');
});
