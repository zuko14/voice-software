import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from 'react';

function normalizePastedDigits(raw: string): string {
  const mapped = raw.replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x0966)).replace(/[౦-౯]/g, (c) => String(c.charCodeAt(0) - 0x0c66));
  let d = mapped.replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d.slice(0, 10);
}

function toCells(value: string): string[] {
  const clean = value.replace(/[^0-9? ]/g, '').slice(0, 10);
  return Array.from({ length: 10 }, (_, i) => {
    const ch = clean[i];
    return !ch || ch === ' ' ? '' : ch;
  });
}

export type DigitBoxesProps = {
  value: string;
  onChange(next: string): void;
  confidence?: number[];
  disabled?: boolean;
  label?: string;
  onEnter?(): void;
  autoFocus?: boolean;
};

/** Ten inputs that behave as one 10-digit mobile number; paste works and unsure digits are outlined in --ember-text. */
export function DigitBoxes({ value, onChange, confidence, disabled, label = 'Mobile number', onEnter, autoFocus }: DigitBoxesProps) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const cells = toCells(value);

  useEffect(() => {
    if (!autoFocus) return;
    const unsureIdx = cells.findIndex((c, i) => c === '?' || (confidence?.[i] !== undefined && confidence[i]! < 0.99));
    const idx = unsureIdx >= 0 ? unsureIdx : 0;
    refs.current[idx]?.focus();
    refs.current[idx]?.select();
    // focus only on mount (caller keys DigitBoxes by row id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);

  function commitCells(next: string[]) {
    onChange(next.map((c) => (c === '' ? ' ' : c)).join('').trimEnd());
  }

  function setAt(index: number, char: string) {
    const next = [...cells];
    next[index] = char;
    commitCells(next);
  }

  function handleKeyDown(i: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      onEnter?.();
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (i > 0) {
        refs.current[i - 1]?.focus();
        refs.current[i - 1]?.select();
      }
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (i < 9) {
        refs.current[i + 1]?.focus();
        refs.current[i + 1]?.select();
      }
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      const next = [...cells];
      if (next[i] && next[i] !== '') {
        next[i] = '';
        commitCells(next);
      } else if (i > 0) {
        next[i - 1] = '';
        commitCells(next);
        refs.current[i - 1]?.focus();
      }
      return;
    }
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      const next = [...cells];
      next[i] = e.key;
      commitCells(next);
      if (i < 9) {
        refs.current[i + 1]?.focus();
        refs.current[i + 1]?.select();
      }
    }
  }

  function handlePaste(i: number, e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const digits = normalizePastedDigits(text);
    if (!digits) return;
    e.preventDefault();
    const start = digits.length >= 10 ? 0 : i;
    const next = [...cells];
    for (let k = 0; k < digits.length && start + k < 10; k++) {
      next[start + k] = digits[k]!;
    }
    commitCells(next);
    const focusIdx = Math.min(9, start + digits.length);
    refs.current[focusIdx]?.focus();
  }

  return (
    <div className="digit-boxes" role="group" aria-label={label}>
      {cells.map((ch, i) => {
        const conf = confidence?.[i];
        const unsure = ch === '?' || (conf !== undefined && conf < 0.99);
        const shown = ch === '?' ? '?' : ch;
        return (
          <input
            key={i}
            ref={(el) => { refs.current[i] = el; }}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            disabled={disabled}
            aria-label={`Digit ${i + 1} of 10`}
            data-unsure={unsure ? 'true' : undefined}
            className={`digit-box nums${unsure ? ' digit-unsure' : ''}`}
            value={shown}
            onChange={(e) => {
              const v = e.target.value.replace(/[^0-9?]/g, '');
              if (v.length >= 1) {
                setAt(i, v.slice(-1));
                if (i < 9) refs.current[i + 1]?.focus();
              } else {
                setAt(i, '');
              }
            }}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => handleKeyDown(i, e)}
            onPaste={(e) => handlePaste(i, e)}
          />
        );
      })}
    </div>
  );
}
