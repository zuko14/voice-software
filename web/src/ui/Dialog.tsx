import { useEffect, useId, useRef, type ReactNode } from 'react';

/** Native <dialog>: the browser traps focus, closes on Escape and gives focus back to the opener. The one place besides Shell with real glass. */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose(): void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dialog pane-real" aria-labelledby={id} onClose={onClose}>
      <div className="stack">
        <h2 id={id}>{title}</h2>
        {open && children}
      </div>
    </dialog>
  );
}
