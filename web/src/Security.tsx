import { useState, type FormEvent } from 'react';
import { message, request } from './api';
import { date, shortId } from './money';
import { useFeed } from './Reports';
import { Modal } from './components';

type Overview = {
  emailCheck: boolean;
  sessions: { id: string; current: boolean; startedAt: string; expiresAt: string }[];
  activity: { action: string; at: string }[];
};

export function Security({ token, email, close }: { token: string; email?: string; close: () => void }) {
  const feed = useFeed<Overview | null>(token, '/security', null, () => 30000, 0);
  const [delivery, setDelivery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const data = feed.data;
  async function act(path: string, body: object) {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await request<{ delivery?: string; count?: number; enabled?: boolean }>(token, '/security/' + path,
        { method: 'POST', body: JSON.stringify(body) });
      setDelivery(result.delivery ?? '');
      if (!result.delivery) {
        setNotice(result.count !== undefined ? 'Sessions ended · ' + result.count
          : result.enabled ? 'Email check enabled.' : 'Email check disabled.');
        feed.refresh();
      }
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void act('email-check', { code: String(new FormData(e.currentTarget).get('code')).trim() });
  }
  return <Modal title="Security" close={() => !busy && close()}>
    <div className="stack">
      {(error || feed.error) && <p className="alert error" role="alert">{error || feed.error}</p>}
      {notice && <p className="alert success" role="status">{notice}</p>}
      {!data && !feed.error && <p role="status">Checking sessions…</p>}
      {data && <>
        {email && <>
          <h3>Email check · {data.emailCheck ? 'On' : 'Off'}</h3>
          <p className="small muted break">Require a code sent to {email} after your password. Changing this signs out other sessions.</p>
          {delivery ? <form className="stack" onSubmit={confirm}>
            <p>{delivery === 'local' ? 'Copy the code from .local-mail.txt.' : 'Check your email.'} It expires in 15 minutes.</p>
            <label>Confirmation code<input name="code" autoComplete="one-time-code" required /></label>
            <button className="primary" disabled={busy}>Confirm change</button>
            <button className="text-button" type="button" onClick={() => setDelivery('')}>Cancel</button>
          </form> : <button className="secondary" disabled={busy} onClick={() => void act('email-check', {})}>
            {data.emailCheck ? 'Disable email check' : 'Enable email check'}</button>}
        </>}
        <h3>Active sessions · {data.sessions.length}</h3>
        {data.sessions.map(s => <div className="split" key={s.id}>
          <div><strong>{s.current ? 'Current session' : shortId(s.id)}</strong>
            <p className="small muted">Started {date(s.startedAt)}<br />Expires {date(s.expiresAt)}</p></div>
          {!s.current && <button className="text-button" disabled={busy} onClick={() => void act('revoke', { sessionId:s.id })}>End session</button>}
        </div>)}
        {data.sessions.length > 1 && <button className="secondary" disabled={busy} onClick={() => void act('revoke', {})}>End all other sessions</button>}
        <h3>Recent security activity</h3>
        {data.activity.map((event,i) => <div className="split small" key={i}>
          <span className="capitalize">{event.action.replaceAll('_',' ')}</span><span className="muted">{date(event.at)}</span>
        </div>)}
      </>}
    </div>
  </Modal>;
}
