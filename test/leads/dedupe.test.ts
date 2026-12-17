import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { Db } from '../../src/db/client.ts';
import { nameSimilarity, upsertLeads, type LeadInput } from '../../src/leads/dedupe.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

test('nameSimilarity scores 0..1 and handles "Lakshmi K" / "K. Laxmi"', () => {
  assert.equal(nameSimilarity('Lakshmi', 'Lakshmi'), 1);
  assert.equal(nameSimilarity('', 'Lakshmi'), 0);
  const sim = nameSimilarity('Lakshmi K', 'K. Laxmi');
  assert.ok(sim >= 0.7, `expected >= 0.7 for "Lakshmi K" vs "K. Laxmi", got ${sim}`);
  assert.equal(sim, nameSimilarity('K. Laxmi', 'Lakshmi K'));
  const diff = nameSimilarity('Asha Devi', 'Ramesh Babu');
  assert.ok(diff < 0.4, `expected < 0.4 for unrelated names, got ${diff}`);
});

test('upsertLeads merges without overwriting non-empty name or stronger consent and adds new attributes', async () => {
  const s = await seedTenant(db);

  // Create initial lead with explicit consent, non-empty name, and one attribute
  const first = await upsertLeads(db, {
    tenantId: s.tenantId,
    batchId: null,
    consent: { basis: 'explicit', at: new Date('2026-12-01T10:00:00Z'), proof: 'Signed form #1' },
    rows: [
      { phone: '9876543210.0', name: 'Lakshmi K', attributes: { city: 'Hyderabad' }, language: 'te-IN' },
      { phone: '9.87654E+09', name: 'Broken', attributes: {} },
    ],
  });
  assert.equal(first.created, 1);
  assert.equal(first.merged, 0);
  assert.equal(first.invalid.length, 1);
  assert.equal(first.invalid[0]!.row, 1);
  assert.match(first.invalid[0]!.reason, /scientific/i);

  // Merge with weaker consent ('none'), different name, and new attribute + existing attribute
  const second = await upsertLeads(db, {
    tenantId: s.tenantId,
    batchId: null,
    consent: { basis: 'none', at: null, proof: '' },
    rows: [
      { phone: '+91 98765 43210', name: 'Other Name', attributes: { city: 'Delhi', course: 'Dance' } },
      { phone: '9123456789', name: '', attributes: { source: 'list' } },
      { phone: '09123456789', name: 'Ravi Kumar', attributes: { fee: '5000' } }, // duplicate within same batch
    ],
  });
  assert.equal(second.created, 1);
  assert.equal(second.merged, 2);
  assert.equal(second.invalid.length, 0);

  const [lakshmi] = await db.query<{ name: string; consent_basis: string; consent_proof: string; attributes: Record<string, string> }>(
    `select name, consent_basis, consent_proof, attributes from public.leads where tenant_id = $1 and phone_e164 = '+919876543210'`,
    [s.tenantId],
  );
  assert.equal(lakshmi!.name, 'Lakshmi K');
  assert.equal(lakshmi!.consent_basis, 'explicit');
  assert.equal(lakshmi!.consent_proof, 'Signed form #1');
  assert.equal(lakshmi!.attributes.city, 'Hyderabad');
  assert.equal(lakshmi!.attributes.course, 'Dance');

  // Empty name from row 1 gets filled by row 2 in same batch
  const [ravi] = await db.query<{ name: string; attributes: Record<string, string> }>(
    `select name, attributes from public.leads where tenant_id = $1 and phone_e164 = '+919123456789'`,
    [s.tenantId],
  );
  assert.equal(ravi!.name, 'Ravi Kumar');
  assert.equal(ravi!.attributes.source, 'list');
  assert.equal(ravi!.attributes.fee, '5000');

  // Stronger consent upgrades weaker consent
  await upsertLeads(db, {
    tenantId: s.tenantId,
    batchId: null,
    consent: { basis: 'digital_inquiry', at: new Date('2026-12-10T10:00:00Z'), proof: 'Web form' },
    rows: [{ phone: '9123456789', name: 'Ignored Name', attributes: {} }],
  });
  const [raviAfter] = await db.query<{ name: string; consent_basis: string; consent_proof: string }>(
    `select name, consent_basis, consent_proof from public.leads where tenant_id = $1 and phone_e164 = '+919123456789'`,
    [s.tenantId],
  );
  assert.equal(raviAfter!.name, 'Ravi Kumar');
  assert.equal(raviAfter!.consent_basis, 'digital_inquiry');
  assert.equal(raviAfter!.consent_proof, 'Web form');
});

test('upsertLeads requires a valid consent basis', async () => {
  const s = await seedTenant(db);
  await assert.rejects(
    () =>
      upsertLeads(db, {
        tenantId: s.tenantId,
        batchId: null,
        consent: { basis: '', at: null, proof: '' },
        rows: [{ phone: '9876543210', name: 'Asha', attributes: {} }],
      }),
    /consent/i,
  );
});

test('upsertLeads handles 50,000 rows in under 60 s with steady memory', async () => {
  const s = await seedTenant(db, { leads: 0 });
  const rows: LeadInput[] = Array.from({ length: 50_000 }, (_, i) => ({
    phone: `+91${String(7000000000 + i)}`,
    name: `Lead ${i}`,
    attributes: { row: String(i) },
  }));

  const heapBefore = process.memoryUsage().heapUsed;
  const start = Date.now();
  const res = await upsertLeads(db, {
    tenantId: s.tenantId,
    batchId: null,
    consent: { basis: 'explicit', at: new Date('2026-12-01T00:00:00Z'), proof: 'Consent log' },
    rows,
  });
  const elapsedMs = Date.now() - start;
  const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

  assert.equal(res.created, 50_000);
  assert.equal(res.merged, 0);
  assert.equal(res.invalid.length, 0);
  assert.ok(elapsedMs < 60_000, `50k upsert took ${elapsedMs}ms (limit 60000ms)`);
  assert.ok(heapDeltaMb < 250, `heap grew by ${heapDeltaMb.toFixed(1)} MB`);
});
