import { useEffect, useState, type FormEvent } from 'react';
import { message, request } from './api';
import { Empty, Status } from './components';
import { date, money, shortId } from './money';
import type { Account } from './types';

type Report = { mismatchCount: number; mismatches: { accountId: string | null; ledgerAccountId: string; storedCents: string; ledgerCents: string }[] };
type AuditEvent = { id: string; actorId: string; accountId: string | null; operationId: string | null; action: string; createdAt: string; detail: Record<string, string> };
type Failed = { eventId: string; operationId: string; attempts: number; lastError: string };
export function Admin({ token, accounts, version, open }: { token: string; accounts: Account[]; version: number; open: (id: string) => void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [failed, setFailed] = useState<Failed[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  async function load(signal?: AbortSignal) {
    setBusy(true); setError('');
    try {
      const [report, audit, receipts] = await Promise.all([
        request<Report>(token, '/admin/reconciliation', { signal }),
        request<{ events: AuditEvent[] }>(token, '/admin/audit?limit=50' + query, { signal }),
        request<{ events: Failed[] }>(token, '/admin/receipts/failed', { signal }),
      ]);
      setReport(report); setEvents(audit.events); setFailed(receipts.events);
    } catch (error) { if (!signal?.aborted) setError(message(error)); }
    finally { if (!signal?.aborted) setBusy(false); }
  }
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [query, version]);
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    for (const name of ['operationId', 'accountId']) if (form.get(name)) params.set(name, String(form.get(name)).trim());
    setQuery('&' + params.toString());
  }
  return <div className="stack">
    <section className="panel"><div className="panel-heading"><h2>Balance reconciliation</h2><button className="secondary" disabled={busy} onClick={() => void load()}>Run check</button></div>
      {report ? <div className={'reconciliation ' + (report.mismatchCount ? 'warning' : 'healthy')}>
        <span className="check-symbol">{report.mismatchCount ? '!' : '✓'}</span><div><h3>{report.mismatchCount ? report.mismatchCount + ' balance differences' : 'Balances match the ledger'}</h3>
          <p className="muted">Stored balances compared with posted accounting entries.</p></div></div> : <p className="loading">Checking balances…</p>}
      {report?.mismatches.map(item => <div className="mismatch" key={item.ledgerAccountId}><code>{item.accountId ?? item.ledgerAccountId}</code>
        <span>Stored {money(item.storedCents)} · Ledger {money(item.ledgerCents)}</span></div>)}
    </section>
    {error && <p className="alert error" role="alert">{error}</p>}
    <section className="panel"><div className="panel-heading"><h2>Audit trail</h2><span className="muted small">Latest 50 matching events</span></div>
      <form className="filters" onSubmit={filter}>
        <label>Account<select name="accountId"><option value="">All accounts</option>{accounts.map(account => <option key={account.id} value={account.id}>{account.ownerName} · {shortId(account.id)}</option>)}</select></label>
        <label>Operation ID<input name="operationId" placeholder="Filter by operation ID" /></label><button className="secondary">Filter audit</button>
      </form>
      {events.length ? <div className="table-scroll"><table><thead><tr><th>Action</th><th>Actor</th><th>When</th><th>Record</th></tr></thead>
        <tbody>{events.map(event => <tr key={event.id}>
          <td><span className="capitalize">{event.action.replaceAll('_', ' ')}</span>{event.detail.reason && <p className="subtext">{event.detail.reason}</p>}
            {event.detail.previous && <p className="subtext">{event.detail.previous} → {event.detail.next}</p>}</td>
          <td><code title={event.actorId}>{shortId(event.actorId)}</code></td><td>{date(event.createdAt)}</td><td>
            {event.operationId ? <button className="text-button" onClick={() => open(event.operationId!)}>View transaction</button> : <code>{event.accountId ? shortId(event.accountId) : '—'}</code>}
          </td></tr>)}</tbody></table></div> : <Empty>No events match the filters.</Empty>}
    </section>
    <section className="panel"><div className="panel-heading"><h2>Failed receipts</h2><Status value={failed.length ? 'error' : 'healthy'} /></div>
      {!failed.length ? <Empty>No failed receipt jobs.</Empty> : failed.map(event => <div className="receipt-row" key={event.eventId}>
        <div><button className="text-button" onClick={() => open(event.operationId)}>{shortId(event.operationId)}</button><p className="subtext">{event.attempts} attempts · {event.lastError}</p></div>
        <button className="secondary" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await request(token, '/admin/receipts/' + event.eventId + '/retry', { method: 'POST' }); await load(); }
          catch (error) { setError(message(error)); setBusy(false); }
        }}>Retry receipt</button>
      </div>)}
    </section>
  </div>;
}
