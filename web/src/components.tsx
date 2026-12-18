import { useEffect, useRef, useState, type ReactNode, type FormEvent } from 'react';
import { ApiError, message, request } from './api';
import { cents, date, money, shortId } from './money';
import type { Account, Detail, Intent, Operation, User } from './types';

export function Status({ value }: { value: string }) {
  return <span className={'status ' + value}>{value.replaceAll('_', ' ')}</span>;
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); if (opener instanceof HTMLElement) opener.focus(); };
  }, []);
  return <dialog ref={ref} onCancel={close} onKeyDown={event => {
    if (event.key !== 'Tab') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]',
    )).filter(element => element.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
  }} aria-labelledby="dialog-title">
    <div className="dialog-heading"><h2 id="dialog-title">{title}</h2><button className="icon-button" onClick={close} aria-label="Close dialog">×</button></div>
    {children}
  </dialog>;
}
export function Login({ onLogin }: { onLogin: (username: string, password: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    const fields = new FormData(event.currentTarget);
    try { await onLogin(String(fields.get('username')), String(fields.get('password'))); }
    catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return <main className="login-layout">
    <section className="login-story"><a className="brand" href="/ui/"><span className="brand-mark">L</span>Ledger</a>
      <div><p className="eyebrow">FINANCIAL WORKSPACE</p><h1>Every movement.<br />A clear record.</h1>
        <p>Manage your accounts, move funds, and follow the record from payment to receipt.</p></div>
      <p className="login-footnote">A financial engineering simulation · USD</p>
    </section>
    <section className="login-panel"><form onSubmit={submit} className="login-form">
      <p className="eyebrow">WELCOME BACK</p><h2>Sign in to Ledger</h2>
      <p className="muted">Use the credentials from your local demo setup.</p>
      <label>Username<input name="username" autoComplete="username" required autoFocus /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      {error && <p role="alert" className="alert error">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      <p className="small muted">Customer and administrator access use the same sign-in form.</p>
    </form></section>
  </main>;
}
export function AccountCards({ accounts, selected, choose, admin }: {
  accounts: Account[]; selected: string; choose: (id: string) => void; admin: boolean;
}) {
  const [copied, setCopied] = useState('');
  return <div className="accounts-grid">{accounts.map(account =>
    <article key={account.id} className={'account-card ' + (selected === account.id ? 'selected' : '')}>
      <div className="split"><span className="account-name">{admin ? account.ownerName : 'USD account'}</span><Status value={account.status} /></div>
      <button className="account-balance" onClick={() => choose(account.id)} aria-label={'View account ' + account.id}>{money(account.balanceCents)}</button>
      <div className="split"><code title={account.id}>{shortId(account.id)}</code>
        <button className="text-button" onClick={async () => {
          try { await navigator.clipboard.writeText(account.id); setCopied(account.id); } catch { setCopied(''); }
        }}>Copy ID</button></div>
      <span className="sr-only" role="status">{copied === account.id ? 'Account ID copied' : ''}</span>
    </article>)}</div>;
}
export function PaymentForm({ accounts, kind, source, original, onReview }: {
  accounts: Account[]; kind: 'transfer' | 'deposit' | 'reversal'; source: string; original?: Detail;
  onReview: (intent: Intent) => void;
}) {
  const [error, setError] = useState('');
  const active = accounts.filter(account => account.status === 'active');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError('');
    const form = new FormData(event.currentTarget);
    try {
      const reason = String(form.get('reason') ?? '').trim();
      if (kind === 'reversal') {
        if (!reason || !original) throw new Error('Enter a reason for the reversal.');
        onReview({ key: crypto.randomUUID(), path: '/transfers/' + original.id + '/reversals', body: { reason },
          description: 'Reverse ' + money(original.amountCents) + ' · ' + shortId(original.id) });
        return;
      }
      const amountCents = cents(String(form.get('amount')));
      const destinationAccountId = String(form.get('destination')).trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(destinationAccountId)) {
        throw new Error('Enter a valid destination account ID.');
      }
      const body: Record<string, string> = { destinationAccountId, amountCents, currency: 'USD' };
      if (kind === 'transfer') {
        body.sourceAccountId = String(form.get('source'));
        if (body.sourceAccountId === destinationAccountId) throw new Error('Choose different source and destination accounts.');
      }
      onReview({ key: crypto.randomUUID(), path: '/' + kind + 's', body,
        description: (kind === 'deposit' ? 'Deposit ' : 'Send ') + money(amountCents) + ' to ' + shortId(destinationAccountId) });
    } catch (error) { setError(error instanceof Error ? error.message : 'Check the form.'); }
  }
  return <form onSubmit={submit} className="stack">
    {kind === 'transfer' && <label>From account<select name="source" aria-label="From account" defaultValue={source} required>
      {active.map(account => <option key={account.id} value={account.id}>{shortId(account.id)} · {money(account.balanceCents)}</option>)}
    </select></label>}
    {kind !== 'reversal' && <>
      <label>To account{kind === 'deposit'
        ? <select name="destination" aria-label="To account" defaultValue={source} required>{active.map(account =>
          <option key={account.id} value={account.id}>{account.ownerName} · {shortId(account.id)}</option>)}</select>
        : <input name="destination" placeholder="Recipient account ID" required spellCheck={false} />}</label>
      <label>Amount in USD<div className="money-input"><span>$</span><input name="amount" aria-label="Amount in USD" inputMode="decimal" placeholder="0.00" required autoComplete="off" /></div></label>
    </>}
    {kind === 'reversal' && <>
      <p>This returns {money(original?.amountCents ?? null)} to the original sender. The recipient must have sufficient funds.</p>
      <label>Reason<textarea name="reason" required rows={3} /></label>
    </>}
    {error && <p className="alert error" role="alert">{error}</p>}
    <button className="primary" disabled={kind !== 'reversal' && active.length === 0}>Review {kind}</button>
  </form>;
}
export function History({ token, accounts, selected, select, version, open, compact = false }: {
  token: string; accounts: Account[]; selected: string; select: (id: string) => void; version: number;
  open: (id: string) => void; compact?: boolean;
}) {
  const [items, setItems] = useState<Operation[]>([]);
  const [filter, setFilter] = useState('');
  const sequence = useRef(0);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load(cursor?: string, signal?: AbortSignal) {
    if (!selected) return;
    const call = ++sequence.current;
    setBusy(true); setError('');
    try {
      const data = await request<{ operations: Operation[]; nextCursor: string | null }>(token,
        '/accounts/' + selected + '/operations?limit=' + (compact ? '5' : '20') + (filter ? '&' + filter : '') + (cursor ? '&cursor=' + cursor : ''), { signal });
      if (call !== sequence.current) return;
      setItems(previous => cursor ? [...previous, ...data.operations] : data.operations); setNext(data.nextCursor);
    } catch (error) { if (!signal?.aborted && call === sequence.current) setError(message(error)); }
    finally { if (!signal?.aborted && call === sequence.current) setBusy(false); }
  }
  useEffect(() => {
    setItems([]); setNext(null);
    const controller = new AbortController(); void load(undefined, controller.signal);
    return () => { sequence.current++; controller.abort(); };
  }, [selected, version, filter]);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    try {
      for (const key of ['type', 'status']) if (form.get(key)) params.set(key, String(form.get(key)));
      for (const [field, parameter] of [['from', 'from'], ['to', 'to']]) {
        if (form.get(field)) params.set(parameter, new Date(String(form.get(field))).toISOString());
      }
      for (const [field, parameter] of [['min', 'minCents'], ['max', 'maxCents']]) {
        const value = String(form.get(field) ?? '');
        if (value) params.set(parameter, /^0(?:\.0{1,2})?$/.test(value.trim()) ? '0' : cents(value));
      }
      setFilter(params.toString());
    } catch (error) { setError(error instanceof Error ? error.message : 'Check the filters.'); }
  }
  return <section className="panel">
    <div className="panel-heading"><h2>{compact ? 'Recent activity' : 'Transaction history'}</h2>
      <label className="inline-label"><span className="sr-only">History account</span><select aria-label="History account" value={selected} onChange={event => select(event.target.value)}>
        {accounts.map(account => <option key={account.id} value={account.id}>{account.ownerName} · {shortId(account.id)}</option>)}
      </select></label></div>
    {!compact && <form className="filters" onSubmit={apply}>
      <label>Type<select name="type" aria-label="Type"><option value="">All types</option><option>transfer</option><option>deposit</option><option>reversal</option></select></label>
      <label>Status<select name="status" aria-label="Status"><option value="">All statuses</option><option>posted</option><option>rejected</option></select></label>
      <label>From<input type="datetime-local" name="from" /></label><label>To, exclusive<input type="datetime-local" name="to" /></label>
      <label>Minimum USD<input name="min" inputMode="decimal" placeholder="0.00" /></label><label>Maximum USD<input name="max" inputMode="decimal" placeholder="Any amount" /></label>
      <button className="secondary">Apply filters</button>
    </form>}
    {error && <p role="alert" className="alert error">{error}</p>}
    {items.length > 0 && <p className="table-hint">Scroll the table for amounts and details.</p>}
    {items.length > 0 && <div className="table-scroll"><table><caption className="sr-only">Payments for the selected account</caption>
      <thead><tr><th>Transaction</th><th>Date</th><th>Status</th><th className="number">Amount</th><th><span className="sr-only">Details</span></th></tr></thead>
      <tbody>{items.map(operation => <tr key={operation.id}>
        <td><div className="transaction-title">{operation.type === 'deposit' ? '↓' : operation.type === 'reversal' ? '↶' : '↗'} <span>{operation.type}</span></div>
          <code className="subtext">{shortId(operation.id)}</code>{operation.reversalId && <span className="subtext">Reversal linked</span>}</td>
        <td className="muted">{date(operation.createdAt)}</td><td><Status value={operation.status} /></td>
        <td className="number">{money(operation.amountCents)}</td><td><button className="text-button" onClick={() => open(operation.id)}>View</button></td>
      </tr>)}</tbody></table></div>}
    {!busy && !error && !items.length && <Empty>{selected ? 'No transactions match this view.' : 'Open an account to see its activity.'}</Empty>}
    {busy && <p className="loading" role="status">Loading activity…</p>}
    {!compact && next && <div className="panel-footer"><button className="secondary" disabled={busy} onClick={() => void load(next)}>Load more</button></div>}
  </section>;
}
export function OperationDetail({ token, id, user, refresh, close, reverse, inspect }: {
  token: string; id: string; user: User; refresh: number; close: () => void;
  reverse: (detail: Detail) => void; inspect: (id: string) => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [receipt, setReceipt] = useState<{ receiptId: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setDetail(null); setError(''); setReceipt(null);
    void request<Detail>(token, '/operations/' + id, { signal: controller.signal }).then(setDetail).catch(error => {
      if (!controller.signal.aborted) setError(message(error));
    });
    void request<{ receiptId: string }>(token, '/operations/' + id + '/receipt', { signal: controller.signal }).then(setReceipt).catch(() => {});
    return () => controller.abort();
  }, [id, refresh]);
  return <Modal title="Transaction details" close={close}>
    {error && <p className="alert error" role="alert">{error}</p>}
    {!detail && !error && <p role="status">Loading transaction…</p>}
    {detail && <div className="stack">
      <div className="detail-hero"><p className="eyebrow">{detail.type}</p><strong>{money(detail.amountCents)}</strong><Status value={detail.status} /></div>
      <dl className="facts"><dt>Operation ID</dt><dd className="break">{detail.id}</dd><dt>Created</dt><dd>{date(detail.createdAt)}</dd>
        <dt>From</dt><dd className="break">{detail.sourceAccountId ?? 'Platform cash'}</dd><dt>To</dt><dd className="break">{detail.destinationAccountId ?? '—'}</dd>
        <dt>Journal</dt><dd className="break">{detail.journalId ?? 'No financial posting'}</dd>
        {detail.rejectionCode && <><dt>Rejection</dt><dd>{detail.rejectionCode.replaceAll('_', ' ')}</dd></>}
        {detail.reason && <><dt>Reason</dt><dd>{detail.reason}</dd></>}
        <dt>Receipt</dt><dd className="break">{receipt?.receiptId ?? (detail.status === 'posted' ? 'Not available yet. Refresh to check.' : 'Not applicable')}</dd>
      </dl>
      {detail.originalId && <button className="secondary" onClick={() => inspect(detail.originalId!)}>View original payment</button>}
      {detail.reversalId && <button className="secondary" onClick={() => inspect(detail.reversalId!)}>View linked reversal</button>}
      <h3>Visible ledger entries</h3>
      {detail.entries.length ? <ul className="entry-list">{detail.entries.map((entry, index) =>
        <li key={index}><span>{entry.side}<code>{shortId(entry.accountId)}</code></span><strong>{money(entry.amountCents)}</strong></li>)}</ul>
        : <p className="muted">This operation has no posted entries.</p>}
      {user.role === 'customer' && detail.entries.length > 0 && <p className="small muted">This view contains entries for your accounts.</p>}
      {user.role === 'admin' && detail.type === 'transfer' && detail.status === 'posted' && !detail.reversalId &&
        <button className="secondary" onClick={() => reverse(detail)}>Reverse full transfer</button>}
    </div>}
  </Modal>;
}
