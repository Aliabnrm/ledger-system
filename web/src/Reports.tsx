import { recipientName } from './Recipients';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, message, request } from './api';
import { date, money, shortId } from './money';
import type { Account, Recipient } from './types';
import './reports.css';

type Alert = {
  operationId: string; type: string; status: string; amountCents: string; createdAt: string;
  direction: 'internal' | 'outgoing' | 'incoming'; read: boolean;
};
type Inbox = { upcoming: { id: string; recipient: Recipient; amountCents: string; dueAt: string }[]; unread: number; items: Alert[] };
type Job = {
  id: string; operationId: string | null; month: string | null; accountId: string | null;
  status: 'pending' | 'ready' | 'failed'; createdAt: string; expiresAt: string; failure: string | null;
};

export function useFeed<T>(token: string, path: string, initial: T, delay: (data: T) => number, version: number) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      let interval = 15000;
      try {
        const result = await request<T>(token, path, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]) });
        if (controller.signal.aborted) return;
        setData(result); setError(''); interval = delay(result);
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(message(e));
        if (e instanceof ApiError && e.status === 401) return;
      }
      timer = window.setTimeout(poll, interval);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [token, path, revision, version]);
  return { data, error, refresh: () => setRevision(n => n+1) };
}

export function useNotifications(token: string, version: number) {
  return useFeed<Inbox>(token, '/notifications', { unread: 0, items: [], upcoming: [] }, () => 15000, version);
}

export function InboxList({ token, feed, open }: {
  token: string; feed: ReturnType<typeof useNotifications>; open: (id: string) => void;
}) {
  const [error, setError] = useState('');
  async function read(operationId?: string) {
    try {
      await request(token, '/notifications/read', { method: 'POST', body: JSON.stringify({ operationId }) });
      feed.refresh();
      if (operationId) open(operationId);
    } catch (e) { setError(message(e)); }
  }
  return <div className="stack">
    <div className="split"><span className="muted small">Latest 50 · {feed.data.unread} unread</span>
      <button className="text-button" disabled={!feed.data.unread} onClick={() => void read()}>Mark all as read</button></div>
    {(feed.error || error) && <p role="alert" className="alert error">{feed.error || error}</p>}
    {feed.data.upcoming.length > 0 && <h3>Due in the next 24 hours</h3>}
    {feed.data.upcoming.map(item => <div key={item.id} className="reminder">
      <strong>{money(item.amountCents)} to {recipientName(item.recipient)}</strong>
      <p className="small muted">{date(item.dueAt)} local · Manage in Schedules</p>
    </div>)}
    {!feed.data.items.length && !feed.error && <p>New receipts will appear here.</p>}
    {feed.data.items.map(item => <button key={item.operationId} className={'notification' + (item.read ? '' : ' unread')}
      onClick={() => void read(item.operationId)}>
      <span><strong className="capitalize">{item.status === 'rejected' ? 'Scheduled payment declined' : item.type + ' · ' + item.direction}</strong>
        <small>{item.read ? 'Read' : 'Unread'} · {date(item.createdAt)}</small></span>
      <strong>{money(item.amountCents)}</strong>
    </button>)}
  </div>;
}

function useDocuments(token: string, version = 0) {
  return useFeed<Job[]>(token, '/documents', [], jobs => jobs.some(j => j.status === 'pending') ? 1500 : 30000, version);
}

function Download({ token, job }: { token: string; job: Job }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function get(format: 'pdf' | 'csv') {
    setBusy(true); setError('');
    try {
      const response = await fetch('/documents/' + job.id + '/' + format, {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new ApiError(response.status, response.status === 401 ? 'unauthorized' : 'report_unavailable');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = job.operationId ? 'receipt-' + job.operationId + '.pdf'
        : 'statement-' + job.month + '-' + job.accountId + '.' + format;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  if (job.status === 'pending') return <p className="small muted" role="status">Preparing files…</p>;
  if (job.status === 'failed') return <p className="small" role="alert">{job.failure === 'too_many_rows'
    ? 'This month exceeds the 5,000-entry limit.' : 'Generation failed. Request the document again.'}</p>;
  return <div className="file-buttons">
    <button className="secondary" disabled={busy} onClick={() => void get('pdf')}>Download PDF</button>
    {!job.operationId && <button className="secondary" disabled={busy} onClick={() => void get('csv')}>Download CSV</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function ReceiptFile({ token, operationId }: { token: string; operationId: string }) {
  const feed = useDocuments(token);
  const job = feed.data.find(item => item.operationId === operationId);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function prepare() {
    setBusy(true); setError('');
    try {
      await request(token, '/documents', { method: 'POST', body: JSON.stringify({ operationId }) });
      feed.refresh();
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <>
    {job && <Download token={token} job={job} />}
    {(!job || job.status === 'failed') && <button className="secondary" disabled={busy} onClick={prepare}>Prepare receipt PDF</button>}
    {(error || feed.error) && <p role="alert">{error || feed.error}</p>}
  </>;
}

export function Reports({ token, accounts, selected, version }: {
  token: string; accounts: Account[]; selected: string; version: number;
}) {
  const feed = useDocuments(token, version);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = new Date().toISOString().slice(0,7);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const fields = new FormData(event.currentTarget);
    try {
      await request(token, '/documents', { method: 'POST', body: JSON.stringify({
        accountId: fields.get('account'), month: fields.get('month'),
      }) });
      feed.refresh();
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <section className="panel section form-padding stack">
    <div><h2>Monthly statements</h2>
      <p className="small muted">Posted movements for one account in UTC. Files expire after 24 hours.</p></div>
    <form className="report-form" onSubmit={create}>
      <label>Statement account<select name="account" key={selected} defaultValue={selected} required>
        {accounts.map(a => <option key={a.id} value={a.id}>{shortId(a.id)}</option>)}
      </select></label>
      <label>Month (UTC)<input name="month" type="month" defaultValue={current} max={current} min="2000-01" required /></label>
      <button className="primary" disabled={busy || !accounts.length}>Prepare statement</button>
    </form>
    {(error || feed.error) && <p className="alert error" role="alert">{error || feed.error}</p>}
    {feed.data.length > 0 && <h3>Recent files</h3>}
    <div className="report-list">
      {feed.data.map(job => <div key={job.id} className="split report-item">
        <div><strong>{job.operationId ? 'Receipt · ' + shortId(job.operationId) : job.month + ' · ' + shortId(job.accountId)}</strong>
          <p className="small muted">Requested {date(job.createdAt)}</p></div>
        <Download token={token} job={job} />
      </div>)}
    </div>
  </section>;
}
