import { useState, type FormEvent } from 'react';
import { message, request } from './api';
import { Modal } from './components';
import type { User } from './types';

type Mode = 'login' | 'register' | 'reset';
export function Login({ onLogin }: { onLogin: (username: string, password: string, code?: string) => Promise<'email' | 'local' | undefined> }) {
  const [mode, setMode] = useState<Mode>('login');
  const [challenge, setChallenge] = useState<'local' | 'email'>();
  const [delivery, setDelivery] = useState<'local' | 'email'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const login = mode === 'login';
  const register = mode === 'register';
  const title = login ? 'Sign in to Ledger' : register ? 'Create your wallet' : 'Reset your password';
  const action = login ? 'Sign in' : !delivery ? 'Send code' : register ? 'Verify and create wallet' : 'Save new password';

  function go(next: Mode, info = '') {
    setMode(next); setChallenge(undefined);
    setDelivery(undefined);
    setError('');
    setNotice(info);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? '');
    const path = register ? '/registrations' : '/password-resets';
    try {
      if (login) {
        setChallenge(await onLogin(value('username'), value('password'), challenge ? value('code').trim() : undefined));
      } else if (!delivery) {
        const result = await request<{ delivery: 'local' | 'email' }>(null, path, {
          method: 'POST', body: JSON.stringify({ email: value('email').trim() }),
        });
        setDelivery(result.delivery);
      } else {
        await request(null, path + '/confirm', { method: 'POST', body: JSON.stringify({
          code: value('code').trim(), password: value('password'), ...(register && { username: value('username') }),
        }) });
        go('login', register ? 'Email verified. Your USD wallet is ready. Sign in with your new username.'
          : 'Password changed. All previous sessions have ended.');
      }
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return <main className="login-layout">
    <section className="login-story"><a className="brand" href="/ui/"><span className="brand-mark">L</span>Ledger</a>
      <div><p className="eyebrow">FINANCIAL WORKSPACE</p><h1>Every movement.<br />A clear record.</h1>
        <p>Manage your accounts, move funds, and follow the record from payment to receipt.</p></div>
      <p className="login-footnote">A financial engineering simulation · USD</p>
    </section>
    <section className="login-panel">
      <form key={mode + delivery} onSubmit={submit} className="login-form">
        <p className="eyebrow">{login ? 'WELCOME BACK' : delivery ? 'STEP 2 OF 2' : 'STEP 1 OF 2'}</p>
        <h2>{title}</h2>
        {notice && <p role="status" className="alert success">{notice}</p>}
        {login ? <>
          <label>Username<input name="username" autoComplete="username" required autoFocus /></label>
          <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
          {challenge && <>
            <p role="status">{challenge === 'local' ? 'Copy the sign-in code from .local-mail.txt.' : 'Check your email for the sign-in code.'} It expires in 15 minutes.</p>
            <label>Sign-in code<input name="code" required autoComplete="one-time-code" autoFocus /></label>
            <button type="button" className="text-button" onClick={() => setChallenge(undefined)}>Restart sign-in</button>
          </>}
        </> : !delivery ? <>
          <p className="muted">{register ? 'Verify your email to open a simulated USD account.' : 'Enter the email you verified when joining Ledger.'}</p>
          <label>Email address<input name="email" type="email" autoComplete="email" required maxLength={254} autoFocus /></label>
        </> : <>
          <p className="muted" role="status">If your address is eligible, {delivery === 'local'
            ? <>copy the code from <code>.local-mail.txt</code> in the project folder. This demo simulates email.</>
            : 'check your inbox.'} Codes expire after 15 minutes.</p>
          <label>Verification code<input name="code" autoComplete="one-time-code" required autoFocus spellCheck={false} /></label>
          {register && <label>Username<input name="username" autoComplete="username" pattern="[a-z0-9_]{3,32}" required aria-describedby="user-hint" />
            <span id="user-hint" className="small muted">3–32 lowercase letters, numbers or underscores</span></label>}
          <label>New password<input name="password" type="password" autoComplete="new-password" required minLength={15} maxLength={256} aria-describedby="pass-hint" />
            <span id="pass-hint" className="small muted">Use at least 15 characters.</span></label>
        </>}
        {error && <p role="alert" className="alert error">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? 'Please wait…' : action}</button>
        <div className="split">
          {login && <button type="button" className="text-button" disabled={busy} onClick={() => go('register')}>Create account</button>}
          {delivery && <button type="button" className="text-button" disabled={busy} onClick={() => go(mode)}>Request new code</button>}
          <button type="button" className="text-button" disabled={busy} onClick={() => go(login ? 'reset' : 'login')}>
            {login ? 'Forgot password?' : 'Back to sign in'}
          </button>
        </div>
      </form>
    </section>
  </main>;
}

export function Profile({ token, user, saved, close }: {
  token: string; user: User; saved: (user: User) => void; close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    const displayName = String(new FormData(event.currentTarget).get('name')).trim();
    try {
      saved(await request<User>(token, '/profile', { method: 'PATCH', body: JSON.stringify({ displayName }) }));
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return <Modal title="My profile" close={() => !busy && close()}>
    <form className="stack" onSubmit={submit}>
      <p className="break">Verified email · {user.email}</p>
      <p className="break">Username · {user.username}</p>
      <label>Display name<input name="name" defaultValue={user.displayName} maxLength={60} required /></label>
      <p className="small muted">Your sign-in username stays the same.</p>
      {error && <p role="alert" className="alert error">{error}</p>}
      <button className="primary" disabled={busy}>Save profile</button>
    </form>
  </Modal>;
}
