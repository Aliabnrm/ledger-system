import { useEffect, useRef, useState, type FormEvent } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import { ApiError, message, request } from './api';
import { cents, date, money, shortId } from './money';
import { recipientName } from './Recipients';
import { decodeImage, readLink, requestLink } from './qr';
import type { Account, Intent, Recipient } from './types';
import './requests.css';

type Card = Recipient & {
  id: string; mine: boolean; amountCents: string; expiresAt: string;
  status: 'open' | 'paid' | 'expired' | 'cancelled';
};
const path = '/payment-requests';
const describe = (e: unknown) => e instanceof Error && !(e instanceof ApiError) ? e.message : message(e);

function Share({ id }: { id: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [notice, setNotice] = useState('');
  const link = requestLink(id);
  async function copy() {
    try { await navigator.clipboard.writeText(link); setNotice('Link copied'); }
    catch { setNotice('Select the link above to copy it manually.'); }
  }
  function download() {
    if (!canvas.current) return;
    const file = document.createElement('a');
    file.href = canvas.current.toDataURL('image/png');
    file.download = 'ledger-request.png';
    file.click();
  }
  return <div className="share-request stack">
    <QRCodeCanvas ref={canvas} value={link} size={256} level="M" marginSize={4} title="Payment request QR code" />
    <label>Payment link<input value={link} readOnly onFocus={e => e.target.select()} /></label>
    <div className="split"><button className="secondary" onClick={copy}>Copy link</button>
      <button className="text-button" onClick={download}>Download QR</button></div>
    {notice && <p className="small" role="status">{notice}</p>}
    <p className="small muted">Anyone with the link can see this request. Share it privately. Local demo links work on this computer.</p>
  </div>;
}

export function Requests({ token, accounts, selected, version, blocked, onReview, initial }: {
  token: string; accounts: Account[]; selected: string; version: number; blocked: boolean;
  onReview: (intent: Intent) => void; initial: string;
}) {
  const active = accounts.filter(a => a.status === 'active');
  const [cards, setCards] = useState<Card[]>([]);
  const [target, setTarget] = useState(initial);
  const [card, setCard] = useState<Card>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const draft = useRef({ body: '', id: '' });
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) };
    setCard(undefined);
    void Promise.all([request<Card[]>(token, path, options),
      target ? request<Card>(token, path + '/' + target, options) : undefined])
      .then(([list, value]) => {
        if (!controller.signal.aborted) { setCards(list); setCard(value); setError(''); }
      }).catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [token, version, target, reload]);

  function inspect(id: string) {
    setError(''); setCard(undefined); setTarget(id); setReload(v => v + 1);
  }
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const accountId = String(form.get('wallet'));
      const amountCents = cents(String(form.get('amount')));
      const body = accountId + '/' + amountCents;
      if (draft.current.body !== body) draft.current = { body, id: crypto.randomUUID() };
      const created = await request<Card>(token, path, { method: 'POST',
        body: JSON.stringify({ id: draft.current.id, accountId, amountCents }) });
      draft.current.body = '';
      inspect(created.id);
    } catch (e) { setError(describe(e)); }
    finally { setBusy(false); }
  }
  async function cancel(id: string) {
    setBusy(true);
    try {
      await request(token, path + '/' + id, { method: 'DELETE' });
      inspect(id);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  async function upload(file: File) {
    setBusy(true);
    try { inspect(await decodeImage(file)); }
    catch (e) { setError(describe(e)); }
    finally { setBusy(false); }
  }
  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try { inspect(readLink(String(new FormData(event.currentTarget).get('link')))); }
    catch (e) { setError(describe(e)); }
  }
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!card || blocked || card.mine || card.status !== 'open') return;
    const sourceAccountId = String(new FormData(event.currentTarget).get('source'));
    onReview({ requestAmountCents: card.amountCents, path: path + '/' + card.id + '/pay', key: crypto.randomUUID(), body: { sourceAccountId },
      recipient: { accountId: card.accountId, username: card.username },
      description: 'Pay ' + money(card.amountCents) + ' to ' + recipientName(card) });
  }
  return <>
    {error && <p role="alert" className="alert error">{error}</p>}
    <div className="request-grid">
      <section className="panel form-padding stack">
        {target ? <>
          <div className="split"><h2>Payment request</h2>
            <button className="text-button" onClick={() => inspect('')}>Back to requests</button></div>
          {!card && !error && <p role="status">Loading request…</p>}
          {card && <>
            <div className="request-amount"><p className="eyebrow">{card.status.toUpperCase()} · USD</p>
              <h3>{money(card.amountCents)}</h3><p className="break">To {recipientName(card)}</p>
              <code className="break">{card.accountId}</code>
              <p className="small muted">Expires {date(card.expiresAt)}</p></div>
            {card.status === 'open' && (card.mine ? <>
              <Share key={card.id} id={card.id} />
              <button className="secondary" disabled={busy} onClick={() => void cancel(card.id)}>Cancel request</button>
            </> : <form onSubmit={review} className="stack">
              <label>Pay from<select name="source" defaultValue={selected} required>
                {active.map(a => <option key={a.id} value={a.id}>{shortId(a.id)} · {money(a.availableCents)} available</option>)}
              </select></label>
              <button className="primary" disabled={!active.length || blocked}>Review request</button>
            </form>)}
          </>}
        </> : <>
          <h2>Request money</h2>
          <p className="small muted">Create a one-time link and QR code. The amount is fixed for 24 hours.</p>
          <form onSubmit={create} className="stack">
            <label>Receive into<select name="wallet" defaultValue={selected} required>
              {active.map(a => <option key={a.id} value={a.id}>{shortId(a.id)} · {money(a.balanceCents)}</option>)}
            </select></label>
            <label>Request amount in USD<input name="amount" inputMode="decimal" placeholder="0.00" required /></label>
            <button className="primary" disabled={busy || !active.length}>Create request</button>
          </form>
          <h2>Pay a request</h2>
          <form className="stack" onSubmit={preview}>
            <label>Request link<input name="link" type="url" placeholder="Paste a Ledger link" required /></label>
            <button className="secondary" disabled={busy}>Open link</button>
          </form>
          <label>Upload QR image<input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void upload(file); }} /></label>
        </>}
      </section>
      <section className="panel form-padding stack"><h2>Your latest requests</h2>
        {!cards.length && <p className="muted small">Your requests will appear here.</p>}
        {cards.map(item => <button className="request-item" key={item.id} aria-pressed={target === item.id}
          onClick={() => inspect(item.id)}>
          <span>{money(item.amountCents)}<small>{shortId(item.id)}</small></span>
          <span className={'status ' + item.status}>{item.status}</span>
        </button>)}
      </section>
    </div>
  </>;
}
