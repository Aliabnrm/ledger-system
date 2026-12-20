import { useEffect, useRef } from 'react';
import { PaymentForm, Status } from './components';
import { useFeed } from './Reports';
import { date, money, shortId } from './money';
import { recipientName } from './Recipients';
import type { Account, Hold, Intent } from './types';
import './holds.css';

export function HoldReview({ intent }: { intent: Intent }) {
  const hold = intent.hold;
  if (!hold) return <p className="small muted">The recipient can collect the full amount within 24 hours.
    Your available balance decreases immediately. Either party can cancel before capture.</p>;
  return <>
    <dl className="facts">
      <dt>From</dt><dd className="break">{recipientName(hold.source)}<br />{hold.source.accountId}</dd>
      <dt>To</dt><dd className="break">{recipientName(hold.destination)}<br />{hold.destination.accountId}</dd>
      <dt>Sender fee</dt><dd>{money(hold.feeCents)}</dd>
      <dt>Expires</dt><dd>{date(hold.expiresAt)}</dd>
    </dl>
    <p className="small muted">{intent.path.endsWith('/capture')
      ? 'Capture posts the full payment to your account now.'
      : 'Cancellation releases the reserved funds. This hold cannot be reopened.'}</p>
  </>;
}

export function Holds({ token, accounts, selected, version, blocked, onReview, open, changed }: {
  token: string; accounts: Account[]; selected: string; version: number; blocked: boolean;
  onReview: (intent: Intent) => void; open: (id: string) => void; changed: () => void;
}) {
  const feed = useFeed<Hold[]>(token, '/holds', [], () => 10000, version);
  const stamp = feed.data.map(h => h.id + h.state).join(',');
  const previous = useRef('');
  useEffect(() => {
    if (stamp !== previous.current) changed();
    previous.current = stamp;
  }, [stamp]);

  function review(hold: Hold, action: 'capture' | 'cancel') {
    if (blocked) return;
    onReview({ key: crypto.randomUUID(), path: '/holds/' + hold.id + '/' + action, body: {}, hold,
      description: (action === 'capture' ? 'Capture ' : 'Release ') + money(hold.amountCents) });
  }

  return <div className="hold-grid">
    <section className="panel form-padding stack">
      <div><h2>Authorize a payment</h2>
        <p className="small muted">Reserve funds for another customer to collect within 24 hours.</p>
      </div>
      {!blocked && <PaymentForm token={token} kind="hold" key={selected} accounts={accounts} source={selected} onReview={onReview} />}
    </section>
    <section className="panel form-padding stack">
      <div className="split"><h2>Payment holds</h2>
        <span className="small muted">{feed.data.filter(h => h.state === 'authorized').length} pending</span>
      </div>
      {feed.error && <p role="alert" className="alert error">{feed.error}</p>}
      {!feed.error && !feed.data.length && <p className="muted">Incoming and outgoing holds will appear here.</p>}
      {feed.data.map(h => {
        const incoming = h.direction === 'incoming';
        const other = incoming ? h.source : h.destination;
        return <article className="hold-item" key={h.id}>
          <div className="split"><strong>{money(h.amountCents)}</strong><Status value={h.state} /></div>
          {h.feeCents !== '0' && <p className="small muted">Sender fee · {money(h.feeCents)}</p>}
          <p>{incoming ? 'From ' : 'To '}{recipientName(other)} · {shortId(other.accountId)}</p>
          <p className="small muted">Your account · {shortId((incoming ? h.destination : h.source).accountId)}</p>
          <p className="small muted">{h.state === 'authorized' ? 'Expires ' + date(h.expiresAt) : 'Created ' + date(h.createdAt)}</p>
          {h.state === 'authorized' && <div className="split">
            {incoming ? <button className="primary" disabled={blocked} onClick={() => review(h,'capture')}>Capture payment</button>
              : <span className="small muted">Awaiting capture</span>}
            <button className="text-button" disabled={blocked} onClick={() => review(h,'cancel')}>Cancel hold</button>
          </div>}
          {h.operationId && <button className="text-button" onClick={() => open(h.operationId!)}>View transfer</button>}
        </article>;
      })}
    </section>
  </div>;
}
