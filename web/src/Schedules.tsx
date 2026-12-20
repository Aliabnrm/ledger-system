import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, message, request } from './api';
import { Modal, Status } from './components';
import { Destination, recipientName, resolveRecipient } from './Recipients';
import { useFeed } from './Reports';
import { cents, date, money, shortId } from './money';
import type { Account, Intent, Recipient } from './types';
import './schedules.css';

type Schedule = {
  id: string; version: number; state: 'active'|'paused'|'cancelled'|'completed'|'failed'|'expired';
  amountCents: string; feeCents: string; recipient: Recipient; sourceAccountId: string;
  firstAt: string; nextAt: string | null; frequency: string;
  lastRun: null | { dueAt: string; outcome: string; operationId: string | null; reason: string | null };
};

export function scheduleTime(value: string) {
  return date(value) + ' local · ' + new Date(value).toISOString().slice(0,16).replace('T',' ') + ' UTC';
}

function PlanForm({ token, accounts, selected, onReview, blocked }: {
  token: string; accounts: Account[]; selected: string; onReview: (intent: Intent) => void; blocked: boolean;
}) {
  const active = accounts.filter(a => a.status === 'active');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), []);
  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || blocked) return;
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? '');
    setChecking(true); setError('');
    try {
      const amountCents = cents(value('amount'));
      const first = new Date(value('start'));
      if (!(first.getTime() > Date.now())) throw new Error('Choose a future date and time.');
      const sourceAccountId = value('source');
      const controller = new AbortController();
      lookup.current = controller;
      const recipient = await resolveRecipient(token, value('destination'),
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
      if (controller.signal.aborted) return;
      if (recipient.accountId === sourceAccountId) throw new Error('Choose different source and destination accounts.');
      const key = crypto.randomUUID();
      const frequency = value('frequency');
      onReview({ key, path: '/schedules', recipient,
        description: 'Schedule ' + money(amountCents) + ' to ' + recipientName(recipient) + ' · ' + frequency,
        body: { id: key, firstAt: first.toISOString(), frequency, sourceAccountId,
          destinationAccountId: recipient.accountId, amountCents } });
    } catch (e) {
      setError(e instanceof Error && !(e instanceof ApiError) ? e.message : message(e));
    } finally { setChecking(false); }
  }
  return <form className="panel stack form-padding schedule-form" onSubmit={review}>
    <h2>Schedule a transfer</h2>
    <label>From account<select name="source" key={selected} defaultValue={selected} required>
      {active.map(a => <option key={a.id} value={a.id}>{shortId(a.id)} · {money(a.availableCents)} available</option>)}
    </select></label>
    <Destination token={token} />
    <label>Amount in USD<input name="amount" inputMode="decimal" placeholder="0.00" required /></label>
    <label>First payment (local time)<input type="datetime-local" name="start" required /></label>
    <label>Repeat<select aria-label="Repeat" name="frequency">
      <option value="once">Once</option><option value="daily">Daily</option>
      <option value="weekly">Weekly</option><option value="monthly">Monthly</option>
    </select></label>
    <p className="small muted">Repeats follow UTC. Funds are checked when the payment runs. You can pause or cancel before execution.</p>
    {error && <p className="alert error" role="alert">{error}</p>}
    <button className="primary" disabled={!active.length || blocked || checking}>{checking ? 'Checking…' : 'Review schedule'}</button>
  </form>;
}

export function Schedules({ token, accounts, selected, onReview, blocked, open, version, changed }: {
  token: string; accounts: Account[]; selected: string; onReview: (intent: Intent) => void;
  blocked: boolean; open: (id: string) => void; version: number; changed: () => void;
}) {
  const feed = useFeed<Schedule[]>(token, '/schedules', [], () => 10000, version);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cancel, setCancel] = useState<Schedule>();
  const previous = useRef<string | undefined>(undefined);
  const stamp = feed.data.map(p => p.id + ':' + p.version).join(',');
  useEffect(() => {
    if (previous.current && stamp !== previous.current) changed();
    previous.current = stamp;
  }, [stamp]);
  async function control(plan: Schedule, action: 'pause'|'resume'|'cancel') {
    setError(''); setBusy(true);
    try {
      await request(token, '/schedules/' + plan.id, {
        method: 'PATCH', body: JSON.stringify({ action, version: plan.version }),
      });
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); setCancel(undefined); feed.refresh(); }
  }
  return <div className="schedule-grid">
    <PlanForm {...{ token, accounts, selected, onReview, blocked }} />
    <section className="panel form-padding stack">
      <div className="split"><h2>Your schedules</h2><span className="small muted">{feed.data.filter(s => s.state === 'active').length} active</span></div>
      {(error || feed.error) && <p className="alert error" role="alert">{error || feed.error}</p>}
      {!feed.data.length && !feed.error && <p className="muted">Your upcoming transfers and recent outcomes will appear here.</p>}
      {feed.data.map(plan => {
        const run = plan.lastRun;
        const elapsed = plan.state === 'paused' && plan.frequency === 'once' && Date.parse(plan.firstAt) <= Date.now();
        return <article className="schedule-card stack" key={plan.id}>
          <div className="split"><strong>{money(plan.amountCents)}</strong><Status value={plan.state} /></div>
          {plan.feeCents !== '0' && <p className="small muted">Sender fee · {money(plan.feeCents)} per payment</p>}
          <p className="break">To {recipientName(plan.recipient)} · {shortId(plan.recipient.accountId)}</p>
          <p className="small muted capitalize">{plan.frequency} · From {shortId(plan.sourceAccountId)}</p>
          {plan.nextAt && <p className="small">{plan.state === 'paused' ? 'Paused date' : 'Next payment'}<br />{scheduleTime(plan.nextAt)}</p>}
          {plan.state === 'paused' && <p className="small muted">{elapsed ? 'The date has passed. Cancel and create a new schedule.'
            : 'Resuming skips any dates missed while paused.'}</p>}
          {run && <div className="small">
            Last run · {date(run.dueAt)} · {run.outcome}{run.reason && ' · ' + run.reason.replaceAll('_',' ')}
            {run.operationId && <div><button className="text-button" onClick={() => open(run.operationId!)}>View transaction</button></div>}
          </div>}
          {plan.nextAt && <div className="split">
            {plan.state === 'active'
              ? <button className="secondary" disabled={busy} onClick={() => void control(plan,'pause')}>Pause</button>
              : <button className="secondary" disabled={busy || elapsed} onClick={() => void control(plan,'resume')}>Resume</button>}
            <button className="text-button" disabled={busy} onClick={() => setCancel(plan)}>Cancel schedule</button>
          </div>}
        </article>;
      })}
    </section>
    {cancel && <Modal title="Cancel schedule?" close={() => setCancel(undefined)}>
      <div className="stack">
        <p className="break">Stop future payments of {money(cancel.amountCents)} to {recipientName(cancel.recipient)}. Completed payments stay in your history.</p>
        <button className="primary" disabled={busy} onClick={() => void control(cancel,'cancel')}>Confirm cancellation</button>
        <button className="secondary" disabled={busy} onClick={() => setCancel(undefined)}>Keep schedule</button>
      </div>
    </Modal>}
  </div>;
}
