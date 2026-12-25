import type { ReactNode } from 'react';
import { t } from '../i18n/en.ts';

export type Column<R> = { key: string; header: string; cell(row: R): ReactNode; numeric?: boolean };

/** A real <table>; on a phone each row stacks and every cell shows its header. shortcut: not virtualised, add it with the first screen that lists over 200 rows. */
export function Table<R>({ caption, columns, rows, rowKey, empty = t.table.empty }: { caption: string; columns: Column<R>[]; rows: R[]; rowKey(row: R): string; empty?: ReactNode }) {
  if (!rows.length) return <p className="quiet">{empty}</p>;
  return (
    <div className="table-wrap"><table className="table">
      <caption className="small quiet" style={{ textAlign: 'left' }}>{caption}</caption>
      <thead><tr>{columns.map((c) => <th key={c.key} scope="col" className={c.numeric ? 'num' : undefined}>{c.header}</th>)}</tr></thead>
      <tbody>{rows.map((r) => <tr key={rowKey(r)}>{columns.map((c) => <td key={c.key} data-label={c.header} className={c.numeric ? 'num nums' : ''}>{c.cell(r)}</td>)}</tr>)}</tbody>
    </table></div>
  );
}
