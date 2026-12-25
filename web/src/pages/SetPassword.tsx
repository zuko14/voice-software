import { useState, type FormEvent } from 'react';
import { Ok } from '@contracts/common.ts';
import { call, UiError } from '../api.ts';
import { t } from '../i18n/en.ts';
import { Button, Field, Pane } from '../ui/controls.tsx';
import { Brand, Wave } from '../ui/Brand.tsx';

/** The first sign-in of an invited person: choose a password before anything else (06 section 2, must_change_password). */
export function SetPassword({ onDone }: { onDone(): void }) {
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<{ pw?: string; again?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const { PasswordSet } = await import('@contracts/api.ts');
    const body = PasswordSet.safeParse({ new_password: pw });
    if (!body.success) return setError({ pw: t.setPassword.short });
    if (pw !== again) return setError({ again: t.setPassword.mismatch });
    setError({}); setBusy(true);
    try { await call('POST', '/api/v1/me/password', Ok, body.data); onDone(); }
    catch (err) { setError({ form: err instanceof UiError ? err.message : t.errors.generic }); }
    finally { setBusy(false); }
  }

  return (
    <main className="center">
      <Brand />
      <Wave />
      <Pane className="pane-real card">
        <h1>{t.setPassword.title}</h1>
        <form onSubmit={submit} noValidate>
          <Field label={t.setPassword.password} type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} help={t.setPassword.help} error={error.pw} />
          <Field label={t.setPassword.confirm} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} error={error.again} />
          {error.form && <div role="alert" className="notice">{error.form}</div>}
          <Button kind="primary" type="submit" busy={busy}>{t.setPassword.submit}</Button>
        </form>
      </Pane>
    </main>
  );
}
