import { useState, type FormEvent } from 'react';
import { message, request } from './api';
import { date, money, shortId } from './money';
import { useFeed } from './Reports';
import { Modal } from './components';

type Case = {
  id: string; operationId: string; accountId: string; amountCents: string; status: string;
  outcome: string; createdAt: string; report: string | null; signal: 'high_value' | 'customer_report' | 'rapid_transfers';
  decision: 'close' | 'suspend' | null; reason: string; reviewer: string; reviewedAt: string;
};
const labels = { high_value: 'High value', customer_report: 'Customer report', rapid_transfers: 'Rapid transfers' };

export function ReportTransfer({ token, id }: { token: string; id: string }) {
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setBusy(true); setError('');
    const reason = new FormData(e.currentTarget).get('reason');
    try {
      const result = await request<{ id: string }>(token, '/transfers/' + id + '/report',
        { method: 'POST', body: JSON.stringify({ reason }) });
      setTicket(result.id);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  if (ticket) return <p role="status">Report recorded · {shortId(ticket)}</p>;
  return <details><summary>Report a transfer</summary>
    <form className="stack" onSubmit={send}>
      <p className="small muted">Only the first report is saved. An administrator can investigate. Reporting does not reverse a payment. Never include passwords or codes.</p>
      <label>What happened?<textarea name="reason" maxLength={500} required /></label>
      {error && <p className="alert error" role="alert">{error}</p>}
      <button className="secondary" disabled={busy}>Submit report</button>
    </form>
  </details>;
}

export function RiskQueue({ token, version, open, changed }: {
  token: string; version: number; open: (id: string) => void; changed: () => void;
}) {
  const [reviewed, setReviewed] = useState(false);
  const [item, setItem] = useState<Case>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const feed = useFeed<Case[] | null>(token, '/admin/risk?state=' + (reviewed ? 'reviewed' : 'open'), null, () => 15000, version);
  const cases = feed.data?.filter(c => !!c.decision === reviewed);
  async function decide(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!item) return;
    const form = new FormData(e.currentTarget);
    const decision = form.get('decision');
    setBusy(true); setError('');
    try {
      await request(token, '/admin/risk/' + item.id + '/review', {
        method: 'POST', body: JSON.stringify({ decision, reason: form.get('reason') }),
      });
      setItem(undefined); changed();
      setNotice(decision === 'suspend' ? 'Case closed and source account suspended.' : 'Case closed. Account status unchanged.');
    } catch (e) { setError(message(e)); feed.refresh(); }
    finally { setBusy(false); }
  }
  return <section className="panel">
    <div className="panel-heading"><h2>Risk review</h2>
      <button className="secondary" onClick={() => { setReviewed(!reviewed); setNotice(''); }}>
        {reviewed ? 'Open cases' : 'Reviewed cases'}</button></div>
    <div className="stack form-padding">
      <p className="small muted">{reviewed ? 'Latest 50 decisions' : 'Oldest 50 open cases'} · Refreshes every 15 seconds</p>
      {feed.error && <p role="alert">{feed.error}</p>}
      {notice && <p role="status">{notice}</p>}
      {cases?.length === 0 && <p>No {reviewed ? 'reviewed' : 'open'} cases.</p>}
      {cases?.map(c => <article className="hold-item" key={c.id}>
        <div className="split"><h3>{labels[c.signal]}</h3><strong>{money(c.amountCents)}</strong></div>
        <p className="small muted">{date(c.createdAt)} · Payment {c.outcome} · Source {shortId(c.accountId)} · {c.status}</p>
        {c.report && <p className="break">{c.report}</p>}
        {c.decision && <p className="break">{c.decision === 'close' ? 'Closed' : 'Suspended'} by {shortId(c.reviewer)} · {date(c.reviewedAt)} · {c.reason}</p>}
        <div className="split"><button className="text-button" onClick={() => open(c.operationId)}>Inspect payment</button>
          {!c.decision && <button className="secondary" onClick={() => { setItem(c); setError(''); }}>Review case</button>}</div>
      </article>)}
    </div>
    {item && <Modal title="Review case" close={() => !busy && setItem(undefined)}>
      <form className="stack" onSubmit={decide}>
        <p>{labels[item.signal]} · {money(item.amountCents)} · {item.outcome}</p>
        <p className="break">Source account · {item.accountId}</p>
        <label>Decision<select aria-label="Decision" name="decision" required defaultValue=""><option value="" disabled>Choose a decision</option>
          <option value="close">Close without changes</option><option value="suspend">Suspend source account</option></select></label>
        <p className="small muted">Suspension blocks incoming and outgoing payments. Neither decision reverses the transaction.</p>
        <label>Review reason<textarea name="reason" required maxLength={500} /></label>
        {error && <p role="alert" className="alert error">{error}</p>}
        <button className="primary" disabled={busy}>Confirm decision</button>
      </form>
    </Modal>}
  </section>;
}
