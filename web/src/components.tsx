import { ReportTransfer } from './Risk';
import { refundable } from './Finance';
import { ReceiptFile } from './Reports';
import { Destination, resolveRecipient, recipientName } from './Recipients';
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
export function AccountCards({ accounts, selected, choose, admin }: {
  accounts: Account[]; selected: string; choose: (id: string) => void; admin: boolean;
}) {
  const [copied, setCopied] = useState('');
  return <div className="accounts-grid">{accounts.map(account =>
    <article key={account.id} className={'account-card ' + (selected === account.id ? 'selected' : '')}>
      <div className="split"><span className="account-name">{admin ? account.ownerName : 'USD account'}</span><Status value={account.status} /></div>
      <button className="account-balance" onClick={() => choose(account.id)} aria-label={'View account ' + account.id}>{money(account.balanceCents)}</button>
      <p className="account-funds">Available {money(account.availableCents)} · Held {money(account.heldCents)}</p>
      {!admin && <p className="account-funds">Daily limit left {money(account.dailyRemainingCents)} · Resets 00:00 UTC</p>}
      <div className="split"><code title={account.id}>{shortId(account.id)}</code>
        <button className="text-button" onClick={async () => {
          try { await navigator.clipboard.writeText(account.id); setCopied(account.id); } catch { setCopied(''); }
        }}>Copy ID</button></div>
      <span className="sr-only" role="status">{copied === account.id ? 'Account ID copied' : ''}</span>
    </article>)}</div>;
}
export function PaymentForm({ token, accounts, kind, source, original, onReview }: {
  token: string; accounts: Account[]; kind: 'transfer' | 'deposit' | 'reversal' | 'refund' | 'hold'; source: string; original?: Detail;
  onReview: (intent: Intent) => void;
}) {
  const [error, setError] = useState('');
  const active = accounts.filter(account => account.status === 'active');
  const [resolving, setResolving] = useState(false);
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), []);
  async function submit(event: FormEvent<HTMLFormElement>) {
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
      if (kind === 'refund') {
        if (!original || !reason) throw new Error('Enter a reason for the refund.');
        if (BigInt(amountCents) > refundable(original)) throw new Error('Enter no more than the remaining amount.');
        onReview({ key: crypto.randomUUID(), path: '/transfers/' + original.id + '/refunds', body: { amountCents, reason },
          description: 'Refund ' + money(amountCents) + ' to original sender · ' + shortId(original.sourceAccountId) });
        return;
      }
      const destination = String(form.get('destination')).trim();
      if (kind === 'deposit') {
        onReview({ key: crypto.randomUUID(), path: '/deposits', body: { destinationAccountId: destination, amountCents, currency: 'USD' },
          description: 'Deposit ' + money(amountCents) + ' to ' + shortId(destination) });
        return;
      }
      const sourceAccountId = String(form.get('source'));
      setResolving(true);
      const controller = new AbortController();
      lookup.current = controller;
      const recipient = await resolveRecipient(token, destination, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
      if (controller.signal.aborted) return;
      if (sourceAccountId === recipient.accountId) throw new Error('Choose different source and destination accounts.');
      if (kind === 'hold') {
        const key = crypto.randomUUID();
        onReview({ key, path: '/holds', recipient,
          body: { id: key, sourceAccountId, destinationAccountId: recipient.accountId, amountCents },
          description: 'Reserve ' + money(amountCents) + ' for ' + recipientName(recipient) });
        return;
      }
      onReview({ key: crypto.randomUUID(), path: '/transfers', recipient,
        body: { sourceAccountId, destinationAccountId: recipient.accountId, amountCents, currency: 'USD' },
        description: 'Send ' + money(amountCents) + ' to ' + recipientName(recipient) });
    } catch (error) {
      setError(error instanceof ApiError ? message(error) : error instanceof Error ? error.message : 'Check the form.');
    } finally { setResolving(false); }
  }
  return <form onSubmit={submit} className="stack">
    {(kind === 'transfer' || kind === 'hold') && <label>From account<select name="source" aria-label="From account" defaultValue={source} required>
      {active.map(account => <option key={account.id} value={account.id}>{shortId(account.id)} · {money(account.availableCents)} available</option>)}
    </select></label>}
    {kind !== 'reversal' && <>
      {kind === 'refund' && original
        ? <p>Return up to {money(refundable(original))} to the original sender. This creates a separate payment.</p>
        : kind === 'deposit'
        ? <label>To account<select name="destination" aria-label="To account" defaultValue={source} required>{active.map(account =>
          <option key={account.id} value={account.id}>{account.ownerName} · {shortId(account.id)}</option>)}</select>
          </label> : <Destination token={token} />}
      <label>Amount in USD<div className="money-input"><span>$</span><input name="amount" aria-label="Amount in USD" inputMode="decimal" placeholder="0.00" required autoComplete="off" /></div></label>
    </>}
    {kind === 'refund' && <label>Reason<textarea name="reason" required maxLength={500} rows={3} /></label>}
    {kind === 'reversal' && <>
      <p>This returns {money(original?.amountCents ?? null)} to the original sender. The recipient must have sufficient funds. Any sender fee is retained.</p>
      <label>Reason<textarea name="reason" required rows={3} /></label>
    </>}
    {error && <p className="alert error" role="alert">{error}</p>}
    <button className="primary" disabled={resolving || (kind !== 'reversal' && active.length === 0)}>{resolving ? 'Checking recipient…' : 'Review ' + kind}</button>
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
      <label>Type<select name="type" aria-label="Type"><option value="">All types</option><option>transfer</option><option>deposit</option><option>reversal</option><option>refund</option></select></label>
      <label>Status<select name="status" aria-label="Status"><option value="">All statuses</option><option>posted</option><option>rejected</option></select></label>
      <label>From<input type="datetime-local" name="from" /></label><label>To, exclusive<input type="datetime-local" name="to" /></label>
      <label>Minimum USD<input name="min" inputMode="decimal" placeholder="0.00" /></label><label>Maximum USD<input name="max" inputMode="decimal" placeholder="Any amount" /></label>
      <button className="secondary">Apply filters</button>
    </form>}
    {error && <p role="alert" className="alert error">{error}</p>}
    {items.length > 0 && <div className="table-scroll activity-rows"><table><caption className="sr-only">Payments for the selected account</caption>
      <thead><tr><th>Transaction</th><th>Date</th><th>Status</th><th className="number">Amount</th><th><span className="sr-only">Details</span></th></tr></thead>
      <tbody>{items.map(operation => {
        const posted = operation.status === 'posted';
        const incoming = operation.destinationAccountId === selected;
        const direction = posted ? (incoming ? 'Received' : 'Sent') : 'Rejected';
        return <tr key={operation.id}>
        <td><div className="transaction-title"><span aria-hidden="true">{posted ? (incoming ? '↙' : '↗') : '×'}</span>
          <span>{operation.type}{operation.type === 'transfer' && posted && ' · ' + direction}</span></div>
          <code className="subtext">{shortId(operation.id)}</code>{operation.reversalId && <span className="subtext">Reversal linked</span>}</td>
        <td className="muted">{date(operation.createdAt)}</td><td><Status value={operation.status} /></td>
        <td className={posted && incoming ? 'number incoming' : 'number'}>
          {posted && <span>{incoming ? '+' : '−'}</span>}{posted && !incoming && operation.feeCents !== '0'
            ? <>{money(BigInt(operation.amountCents!) + BigInt(operation.feeCents))}<span className="subtext">Includes {money(operation.feeCents)} fee</span></>
            : money(operation.amountCents)}
        </td><td><button className="text-button" onClick={() => open(operation.id)}>View</button></td>
      </tr>; })}</tbody></table></div>}
    {!busy && !error && !items.length && <Empty>{selected ? 'No transactions match this view.' : 'Open an account to see its activity.'}</Empty>}
    {busy && <p className="loading" role="status">Loading activity…</p>}
    {!compact && next && <div className="panel-footer"><button className="secondary" disabled={busy} onClick={() => void load(next)}>Load more</button></div>}
  </section>;
}
export function OperationDetail({ token, id, user, refresh, close, reverse, refund, inspect }: {
  token: string; id: string; user: User; refresh: number; close: () => void;
  refund: (detail: Detail) => void; reverse: (detail: Detail) => void; inspect: (id: string) => void;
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
    let timer: number;
    async function checkReceipt(attempt = 0) {
      try {
        const issued = await request<{ receiptId: string }>(token, '/operations/' + id + '/receipt', { signal: controller.signal });
        if (!controller.signal.aborted) setReceipt(issued);
      } catch (e) {
        if (!controller.signal.aborted && e instanceof ApiError && e.status === 404 && attempt < 5) {
          timer = window.setTimeout(() => void checkReceipt(attempt + 1), 2000);
        }
      }
    }
    void checkReceipt();
    controller.signal.addEventListener('abort', () => window.clearTimeout(timer));
    return () => controller.abort();
  }, [id, refresh]);
  return <Modal title="Transaction details" close={close}>
    {error && <p className="alert error" role="alert">{error}</p>}
    {!detail && !error && <p role="status">Loading transaction…</p>}
    {detail && <div className="stack">
      <div className="detail-hero"><p className="eyebrow">{detail.type}</p><strong>{money(detail.amountCents)}</strong><Status value={detail.status} /></div>
      <dl className="facts"><dt>Operation ID</dt><dd className="break">{detail.id}</dd><dt>Created</dt><dd>{date(detail.createdAt)}</dd>
        <dt>From</dt><dd className="break">{detail.sourceAccountId ?? 'Platform cash'}</dd><dt>To</dt><dd className="break">{detail.destinationAccountId ?? '—'}</dd>
        {detail.feeCents !== '0' && <>
          <dt>Sender fee</dt><dd>{money(detail.feeCents)}</dd>
          <dt>Total debit</dt><dd>{money(BigInt(detail.amountCents!) + BigInt(detail.feeCents))}</dd>
        </>}
        {detail.type === 'transfer' && detail.status === 'posted' && !detail.reversalId && <>
          <dt>Refunded</dt><dd>{money(detail.refundedCents)}</dd>
          <dt>Refundable</dt><dd>{money(refundable(detail))}</dd>
        </>}
        <dt>Journal</dt><dd className="break">{detail.journalId ?? 'No financial posting'}</dd>
        {detail.rejectionCode && <><dt>Rejection</dt><dd>{detail.rejectionCode.replaceAll('_', ' ')}</dd></>}
        {detail.reason && <><dt>Reason</dt><dd>{detail.reason}</dd></>}
        <dt>Receipt</dt><dd className="break">{receipt?.receiptId ?? (detail.status === 'posted' ? 'Not available yet. Refresh to check.' : 'Not applicable')}</dd>
      </dl>
      {receipt && user.role === 'customer' && <ReceiptFile token={token} operationId={id} />}
      {detail.originalId && <button className="secondary" onClick={() => inspect(detail.originalId!)}>View original payment</button>}
      {detail.reversalId && <button className="secondary" onClick={() => inspect(detail.reversalId!)}>View linked reversal</button>}
      <h3>Visible ledger entries</h3>
      {detail.entries.length ? <ul className="entry-list">{detail.entries.map((entry, index) =>
        <li key={index}><span>{entry.side}<code>{entry.kind === 'fee_revenue' ? 'Fee revenue' : shortId(entry.accountId)}</code></span><strong>{money(entry.amountCents)}</strong></li>)}</ul>
        : <p className="muted">This operation has no posted entries.</p>}
      {user.role === 'customer' && detail.entries.length > 0 && <p className="small muted">This view contains entries for your accounts.</p>}
      {user.role === 'customer' && detail.status === 'posted' && detail.type === 'transfer' &&
        detail.entries.some(entry => entry.accountId === detail.sourceAccountId && entry.side === 'debit') &&
        <ReportTransfer token={token} id={id} />}
      {user.role === 'customer' && refundable(detail) > 0n &&
        detail.entries.some(entry => entry.accountId === detail.destinationAccountId && entry.side === 'credit') &&
        <button className="secondary" onClick={() => refund(detail)}>Issue refund</button>}
      {user.role === 'admin' && detail.refundedCents === '0' && detail.type === 'transfer' && detail.status === 'posted' && !detail.reversalId &&
        <button className="secondary" onClick={() => reverse(detail)}>Reverse full transfer</button>}
    </div>}
  </Modal>;
}
