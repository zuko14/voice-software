import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { homeFor, meQuery } from '../api.ts';
import { isTwoStep, signIn, totpCheck, totpEnroll, totpFactor } from '../auth.ts';
import { t } from '../i18n/en.ts';
import { Button, Field, Pane } from '../ui/controls.tsx';
import { Brand, Wave } from '../ui/Brand.tsx';

// Only a path of this app is followed after sign-in, never another site's address.
export const safeNext = (next: string | undefined): string | undefined => (next && /^\/(?![/\\])/.test(next) ? next : undefined);

/** Email and password, then (for platform staff, whose two-step sign-in is mandatory) the authenticator code. `go` sends the person on. */
export function Login({ next, go }: { next: string | undefined; go(path: string): void }) {
  const qc = useQueryClient();
  const [step, setStep] = useState<'password' | 'two-step'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      await signIn(email, password);
      qc.clear();
      const me = await qc.fetchQuery(meQuery);
      const after = safeNext(next);
      if (me.must_change_password) return go(after ? `/set-password?next=${encodeURIComponent(after)}` : '/set-password');
      if (me.platform_role && !(await isTwoStep())) return setStep('two-step');
      go(after ?? homeFor(me));
    } catch (err) { setError(err instanceof Error ? err.message : t.errors.generic); }
    finally { setBusy(false); }
  }

  return (
    <main className="center">
      <Brand />
      <Wave />
      <Pane className="pane-real card">
        {step === 'password' ? (
          <>
            <h1>{t.login.title}</h1>
            <form onSubmit={submit}>
              <Field label={t.login.email} type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
              <Field label={t.login.password} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
              {error && <div role="alert" className="notice">{error}</div>}
              <Button kind="primary" type="submit" busy={busy}>{t.login.submit}</Button>
            </form>
          </>
        ) : <TwoStep onDone={async () => { const me = await qc.fetchQuery(meQuery); go(safeNext(next) ?? homeFor(me)); }} />}
      </Pane>
    </main>
  );
}

function TwoStep({ onDone }: { onDone(): Promise<void> }) {
  const [setup, setSetup] = useState<{ factorId: string; qr: string; secret: string } | null>(null);
  const [factor, setFactor] = useState<string | null | undefined>(undefined); // undefined while we look
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      const f = await totpFactor();
      if (f) return setFactor(f);
      setSetup(await totpEnroll());
      setFactor(null);
    })().catch(() => setError(t.errors.network));
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const id = factor ?? setup?.factorId;
    if (!id) return;
    setError(''); setBusy(true);
    try { await totpCheck(id, code.trim()); await onDone(); }
    catch (err) { setError(err instanceof Error ? err.message : t.errors.generic); }
    finally { setBusy(false); }
  }

  if (factor === undefined) return <p className="quiet" role="status">{t.errors.loading}</p>;
  return (
    <>
      <h1>{setup ? t.totp.setupTitle : t.totp.enterTitle}</h1>
      <p className="quiet" style={{ margin: 0 }}>{setup ? t.totp.setupHelp : t.totp.enterHelp}</p>
      {setup && (
        <div className="stack">
          <img className="qr" src={setup.qr} alt={t.totp.qrAlt} />
          <div><span className="quiet small">{t.totp.key}</span><br /><span className="secret">{setup.secret}</span></div>
        </div>
      )}
      <form onSubmit={submit}>
        <Field label={t.totp.code} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
        {error && <div role="alert" className="notice">{error}</div>}
        <Button kind="primary" type="submit" busy={busy}>{t.totp.submit}</Button>
      </form>
    </>
  );
}
