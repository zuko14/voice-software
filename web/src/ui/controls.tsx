import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { UiError } from '../api.ts';
import { t } from '../i18n/en.ts';

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain' | 'danger'; busy?: boolean };
/** One primary per view. While busy the label stays, so the button keeps its width. */
export function Button({ kind = 'plain', busy, className = '', children, disabled, ...rest }: ButtonProps) {
  return <button {...rest} aria-busy={busy || undefined} disabled={disabled || busy} className={`btn ${kind === 'plain' ? '' : `btn-${kind}`} ${className}`}>{children}</button>;
}

/** Painted glass. `real` (a blurred pane) is only for Shell and Dialog, which set the class themselves. */
export const Pane = ({ children, className = '' }: { children: ReactNode; className?: string }) => <div className={`pane ${className}`}>{children}</div>;

type FieldProps = InputHTMLAttributes<HTMLInputElement> & { label: string; help?: string; error?: string | undefined };
/** Label above, help below, the error in place of the help. */
export function Field({ label, help, error, ...input }: FieldProps) {
  const id = useId();
  const note = error ?? help;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input {...input} id={id} aria-invalid={error ? true : undefined} aria-describedby={note ? `${id}-note` : undefined} />
      {note && <div id={`${id}-note`} className={error ? 'error' : 'help'}>{note}</div>}
    </div>
  );
}

/** Status is a word and a dot, never colour alone. */
export const Status = ({ tone, children }: { tone: 'ok' | 'wait' | 'person' | 'bad'; children: ReactNode }) => <span className={`status status-${tone}`}>{children}</span>;

/** One sentence and one action. */
export const Empty = ({ children, action }: { children: ReactNode; action?: ReactNode }) => <div className="stack"><p className="quiet" style={{ margin: 0 }}>{children}</p>{action}</div>;

/** A drop-down with its label above, like Field. */
export function SelectField({ label, children, ...select }: SelectHTMLAttributes<HTMLSelectElement> & { label: string }) {
  const id = useId();
  return <div className="field"><label htmlFor={id}>{label}</label><select {...select} id={id}>{children}</select></div>;
}

/** A tick box or a radio with its words beside it; the whole line can be clicked. */
export const Check = ({ label, note, ...input }: InputHTMLAttributes<HTMLInputElement> & { label: string; note?: string | undefined }) => (
  <label className="check"><input {...input} /><span>{label}{note && <span className="small quiet"> {note}</span>}</span></label>
);

/** What a person sees while a list loads, when it is empty, when it failed (with a way to retry) and when they may not see it. */
export function QueryState<T>({ q, isEmpty, empty, children }: { q: { isPending: boolean; isError: boolean; error: unknown; data: T | undefined; refetch(): unknown }; isEmpty?: (d: T) => boolean; empty?: ReactNode; children(d: T): ReactNode }) {
  if (q.isPending) return <p role="status" className="quiet">{t.errors.loading}</p>;
  if (q.isError || q.data === undefined) {
    const e = q.error instanceof UiError ? q.error : null;
    if (e?.code === 'forbidden') return <p className="quiet">{t.errors.noAccess}</p>;
    return <div role="alert" className="stack"><p style={{ margin: 0 }}>{e?.message ?? t.errors.generic}</p><div><Button onClick={() => void q.refetch()}>{t.errors.retry}</Button></div></div>;
  }
  return isEmpty?.(q.data) ? <>{empty}</> : <>{children(q.data)}</>;
}
