import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { findHeaderRow, guessColumns, parseLeadPhone, readTable } from '../../src/leads/csv.ts';
import { buildTestXlsx } from '../helpers/xlsx.ts';

async function collect(iter: AsyncIterable<string[]>): Promise<string[][]> {
  const out: string[][] = [];
  for await (const row of iter) out.push(row);
  return out;
}

test('readTable decodes UTF-16LE/BE and Windows-1252 CSVs with semicolon separators and keeps = cells as text', async () => {
  // UTF-16LE with BOM, title row, ; separator, formula-like cell, Excel damaged & .0 phones
  const utf16Csv = [
    'ABC Coaching - October Leads;;;',
    'Name;Phone;Alt Phone;Formula',
    'Asha;9876543210.0;9123456789;=SUM(1,2)',
    'Ravi;9.87654E+09;;=cmd|calc',
  ].join('\n');
  const bomLe = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Csv, 'utf16le')]);
  const rowsLe = await collect(readTable(bomLe, 'csv'));
  assert.equal(rowsLe.length, 4);
  assert.deepEqual(rowsLe[2], ['Asha', '9876543210.0', '9123456789', '=SUM(1,2)']);
  assert.deepEqual(rowsLe[3], ['Ravi', '9.87654E+09', '', '=cmd|calc']);

  // Title row above header detection
  const detected = findHeaderRow(rowsLe);
  assert.equal(detected.headerIndex, 1);
  assert.deepEqual(detected.header, ['Name', 'Phone', 'Alt Phone', 'Formula']);
  assert.equal(detected.rows.length, 2);

  // UTF-16BE with BOM
  const swapped = Buffer.from(utf16Csv, 'utf16le');
  swapped.swap16();
  const bomBe = Buffer.concat([Buffer.from([0xfe, 0xff]), swapped]);
  const rowsBe = await collect(readTable(bomBe, 'csv'));
  assert.deepEqual(rowsBe[1], ['Name', 'Phone', 'Alt Phone', 'Formula']);

  // Windows-1252 (0xe9 = é, 0x80 = €) with ; separator
  const win1252 = Buffer.concat([
    Buffer.from('Name;Note;Mobile\nJos'),
    Buffer.from([0xe9]),
    Buffer.from(';Fee '),
    Buffer.from([0x80]),
    Buffer.from('500;9876543210\n'),
  ]);
  const rows1252 = await collect(readTable(win1252, 'csv'));
  assert.deepEqual(rows1252[1], ['José', 'Fee €500', '9876543210']);
});

test('readTable respects limit and reads XLSX workbooks including fixture', async () => {
  const xlsxBuf = buildTestXlsx([
    ['Batch Title Only'],
    ['Student', 'Contact', 'FormulaText'],
    ['Ananya', 9876543210, '=1+1'],
    ['Karthik', '9123456780.0', 'B.Tech'],
    ['Meera', '9876543211', 'MBA'],
  ]);

  const limited = await collect(readTable(xlsxBuf, 'xlsx', { limit: 3 }));
  assert.equal(limited.length, 3);
  assert.deepEqual(limited[1], ['Student', 'Contact', 'FormulaText']);
  assert.equal(limited[2]![1], '9876543210');

  // Real ExcelJS-generated static XLSX fixture check
  const fixtureXlsx = readFileSync(new URL('../fixtures/leads/sample.xlsx', import.meta.url));
  const fixtureXlsxRows = await collect(readTable(fixtureXlsx, 'xlsx'));
  assert.equal(fixtureXlsxRows.length, 5);
  assert.deepEqual(fixtureXlsxRows[1], ['Student', 'Contact', 'FormulaText']);
  assert.deepEqual(fixtureXlsxRows[2], ['Ananya', '9876543210', '=1+1']);

  // Static fixture check
  const fixtureCsv = readFileSync(new URL('../fixtures/leads/sample.csv', import.meta.url));
  const fixtureRows = await collect(readTable(fixtureCsv, 'csv'));
  assert.ok(fixtureRows.length >= 3);
});

test('guessColumns handles English/Telugu/Hindi headers, value share, and two phone columns', () => {
  const g1 = guessColumns(
    ['విద్యార్థి పేరు', 'ఫోన్', 'Alt Phone', 'Language'],
    [['లక్ష్మి', '9876543210', '9876543211', 'te-IN']],
  );
  assert.equal(g1.phone, 'ఫోన్');
  assert.equal(g1.name, 'విద్యార్థి పేరు');
  assert.equal(g1.language, 'Language');

  // Vague header guessed from share of valid Indian mobile numbers
  const g2 = guessColumns(
    ['Col A', 'Col B', 'Col C'],
    [
      ['Asha', 'Hyd', '9876543210'],
      ['Ravi', 'Blr', '9123456789'],
      ['Sita', 'Che', '9988776655'],
    ],
  );
  assert.equal(g2.phone, 'Col C');

  // Two phone columns: primary chosen, second stays unmapped (for attributes)
  const g3 = guessColumns(
    ['Name', 'Mobile', 'Secondary Mobile', 'Course'],
    [['Asha', '9876543210', '9876543211', 'Dance']],
  );
  assert.equal(g3.phone, 'Mobile');
  assert.equal(g3.name, 'Name');
});

test('parseLeadPhone repairs trailing .0 and rejects scientific notation with a clear reason', () => {
  assert.deepEqual(parseLeadPhone('9876543210.0'), { phone: '+919876543210' });
  assert.deepEqual(parseLeadPhone('+91 98765-43210'), { phone: '+919876543210' });

  const sci = parseLeadPhone('9.87654E+09');
  assert.equal(sci.phone, null);
  assert.match(sci.reason ?? '', /scientific/i);

  const bad = parseLeadPhone('12345');
  assert.equal(bad.phone, null);
  assert.ok((bad.reason ?? '').length > 5);
});
