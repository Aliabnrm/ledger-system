import { useEffect, useState } from 'react';
import { message, request } from './api';
import { shortId } from './money';

import type { Recipient } from './types';

export const recipientName = (card: Recipient) => card.username ? '@' + card.username : 'Account ' + shortId(card.accountId);

export function resolveRecipient(token: string, destination: string, signal: AbortSignal) {
  const target = destination.trim().toLowerCase();
  const body = target.includes('-') ? { accountId: target } : { username: target.replace(/^@/, '') };
  return request<Recipient>(token, '/recipients/resolve', { method: 'POST', body: JSON.stringify(body), signal });
}

export function Destination({ token }: { token: string }) {
  const [saved, setSaved] = useState<Recipient[]>([]);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const selected = saved.find(item => item.accountId === value);
  useEffect(() => {
    const controller = new AbortController();
    void request<Recipient[]>(token, '/recipients', { signal: controller.signal })
      .then(setSaved).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [token]);
  async function remove(item: Recipient) {
    try {
      await request(token, '/recipients/' + item.accountId, { method: 'DELETE' });
      setSaved(items => items.filter(r => r.accountId !== item.accountId));
      setValue('');
    } catch (e) { setError(message(e)); }
  }
  return <>
    {saved.length > 0 && <div className="saved-row">
      <label>Saved recipients<select value={selected?.accountId ?? ''} onChange={e => setValue(e.target.value)}>
        <option value="">Choose a recipient</option>
        {saved.map(r => <option key={r.accountId} value={r.accountId}>{recipientName(r)} · {shortId(r.accountId)}</option>)}
      </select></label>
      {selected && <button type="button" className="text-button" onClick={() => void remove(selected)}>Remove</button>}
    </div>}
    <label>To account<input name="destination" aria-label="To account" placeholder="@username or account ID" value={value}
      onChange={e => setValue(e.target.value)} required autoComplete="off" spellCheck={false} autoCapitalize="none" />
      <span className="small muted">A username selects the first wallet opened. Check the account before paying.</span>
    </label>
    {error && <p className="alert error" role="alert">{error}</p>}
  </>;
}

export function SaveRecipient({ token, card }: { token: string; card: Recipient }) {
  const [status, setStatus] = useState('');
  async function save() {
    try {
      await request(token, '/recipients', { method: 'POST', body: JSON.stringify({ accountId: card.accountId }) });
      setStatus('Recipient saved');
    } catch (e) { setStatus(message(e)); }
  }
  return <div className="saved-row">
    <button className="text-button" disabled={status === 'Recipient saved'} onClick={() => void save()}>Save recipient</button>
    <span role="status" className="small muted">{status}</span>
  </div>;
}
