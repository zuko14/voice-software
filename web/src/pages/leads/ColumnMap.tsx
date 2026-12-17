import type { z } from 'zod';
import type { CsvPreview } from '@contracts/api.ts';
import { l } from '../../i18n/leads-en.ts';

type Preview = z.infer<typeof CsvPreview>;
type Role = 'phone' | 'name' | 'language' | 'attribute';

function roleOf(col: string, map: Record<string, string>): Role {
  if (map.phone === col) return 'phone';
  if (map.name === col) return 'name';
  if (map.language === col) return 'language';
  return 'attribute';
}

export function ColumnMap({
  preview,
  value,
  onChange,
}: {
  preview: Preview;
  value: Record<string, string>;
  onChange(next: Record<string, string>): void;
}) {
  function setRole(col: string, role: Role) {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== col && (k === 'phone' || k === 'name' || k === 'language')) next[k] = v;
    }
    if (role !== 'attribute') next[role] = col;
    onChange(next);
  }

  return (
    <div className="stack">
      <div className="grid">
        {preview.columns.map((col, idx) => {
          const shown = col || `#${idx + 1}`;
          return (
            <div className="field" key={`${col}-${idx}`}>
              <label htmlFor={`col-map-${idx}`}>{l.file.colLabel(shown)}</label>
              <select
                id={`col-map-${idx}`}
                aria-label={l.file.colLabel(shown)}
                value={roleOf(col, value)}
                onChange={(e) => setRole(col, e.target.value as Role)}
              >
                <option value="phone">{l.file.roles.phone}</option>
                <option value="name">{l.file.roles.name}</option>
                <option value="language">{l.file.roles.language}</option>
                <option value="attribute">{l.file.roles.attribute}</option>
              </select>
            </div>
          );
        })}
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="table">
          <caption className="small quiet" style={{ textAlign: 'left' }}>{l.file.previewCaption}</caption>
          <thead>
            <tr>
              {preview.columns.map((col, idx) => (
                <th key={`${col}-${idx}`} scope="col">
                  {col} <span className="quiet small">({l.file.roles[roleOf(col, value)]})</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.sample.slice(0, 10).map((row, rIdx) => (
              <tr key={rIdx}>
                {preview.columns.map((col, cIdx) => (
                  <td key={cIdx} data-label={col}>{row[cIdx] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
