import { useEffect, useId, useRef, useState, type ChangeEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import type { Lang } from '@contracts/common.ts';

/** Text in an Indian language sets `lang`, so the right font, line height and screen-reader voice are used (08 section 8). */
export const LangText = ({ lang, children }: { lang: Lang; children: ReactNode }) => <span lang={lang}>{children}</span>;

type Base = { lang: Lang; label: string; help?: string | undefined; error?: string | undefined; hideLabel?: boolean };
type Typed = Omit<InputHTMLAttributes<HTMLInputElement>, 'lang' | 'onChange'> & { onChange?(e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void };
/** A text box (or a larger one with `area`) whose words are in `lang`: label above, help below, like Field. */
export function LangField({ lang, label, help, error, hideLabel, area, ...rest }: Base & Typed & { area?: boolean }) {
  const id = useId();
  const note = error ?? help;
  const common = { id, lang, 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? `${id}-note` : undefined, ...(hideLabel && { 'aria-label': label }) };
  return (
    <div className="field">
      {!hideLabel && <label htmlFor={id}>{label}</label>}
      {area ? <textarea {...(rest as object)} {...common} /> : <input {...rest} {...common} />}
      {note && <div id={`${id}-note`} className={error ? 'error' : 'help'}>{note}</div>}
    </div>
  );
}

/** A box for a draft that saves by itself: what is typed is kept here, and only a value that passes `ok` is passed on, so the draft never holds half a thought (an empty name, a number out of range). */
export function EditField({ value, onCommit, ok = (v) => v.trim() !== '', invalid, lang = 'en-IN', ...rest }:
  Omit<Base, 'lang' | 'error'> & Omit<Typed, 'value' | 'onChange'> & { lang?: Lang; area?: boolean; value: string; onCommit(v: string): void; ok?(v: string): boolean; invalid?: string }) {
  const [v, setV] = useState(value);
  const sent = useRef(value);
  useEffect(() => { if (value !== sent.current) { sent.current = value; setV(value); } }, [value]); // changed from outside: the other person's version, a reorder
  return <LangField {...rest} lang={lang} value={v} error={ok(v) ? undefined : invalid} onChange={(e) => { const x = e.target.value; setV(x); if (ok(x)) { sent.current = x; onCommit(x); } }} />;
}
