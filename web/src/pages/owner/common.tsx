import { useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { meQuery, UiError } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { formatPhone } from '../../ui/format.tsx';

/** Only the owner changes things or sees money; `support` staff look (02 section 3). The server refuses the rest anyway. */
export const useIsOwner = (): boolean => useQuery(meQuery).data?.platform_role === 'owner';

export const errorText = (e: unknown): string => (e instanceof UiError ? e.message : t.errors.generic);
export const ErrorLine = ({ error }: { error: unknown }) => (error ? <p role="alert" className="notice" style={{ margin: 0 }}>{errorText(error)}</p> : null);

/** One key per opened dialog, so a double click or a retry cannot do a thing twice (06 section 2). */
export const newKey = (): string => crypto.randomUUID();

/** A second press while the first is on its way does nothing: the busy button only shows after the next paint, a fast double click is faster. Call `reset` if the send failed. */
export function useOnce() {
  const sent = useRef(false);
  return { go: (fn: () => void) => { if (sent.current) return; sent.current = true; fn(); }, reset: () => { sent.current = false; } };
}

export const slugOf = (name: string): string => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 49);

export const NF = (n: number): string => n.toLocaleString('en-IN');
export const phone = formatPhone;
