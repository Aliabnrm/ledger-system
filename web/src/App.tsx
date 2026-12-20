import { Security } from './Security';
import { RiskQueue } from './Risk';
import { PaymentCost } from './Finance';
import { Holds, HoldReview } from './Holds';
import { Schedules, scheduleTime } from './Schedules';
import { useNotifications, InboxList, Reports } from './Reports';
import { Requests } from './Requests';
import { SaveRecipient } from './Recipients';
import { readLink } from './qr';
import { Dashboard, type DashboardData } from './Dashboard';
import { Login, Profile } from './Identity';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, message, request } from './api';
import { AccountCards, Empty, History, Modal, OperationDetail, PaymentForm } from './components';
import { Admin } from './Admin';
import { money, shortId } from './money';
import type { Account, Detail, Hold, Intent, User } from './types';

type Page = 'overview' | 'activity' | 'transfer' | 'operations' | 'requests' | 'schedules' | 'holds';
type Action = 'transfer' | 'deposit' | 'reversal' | 'refund' | 'status' | null;
type PaymentReply = { id: string; outcome: string; rejectionCode: string | null };
const pendingKey = (user: User) => 'ledger.intent.' + user.id;
function loadIntent(user: User): Intent | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey(user)) ?? 'null');
    return value?.key && value?.path && value?.body ? value : null;
  } catch { return null; }
}

function Notifications({ token, version, open }: { token: string; version: number; open: (id: string) => void }) {
  const feed = useNotifications(token, version);
  const [visible, setVisible] = useState(false);
  return <>
    <button className="text-button inbox-button" onClick={() => { feed.refresh(); setVisible(true); }}>
      Notifications{feed.data.unread ? ' (' + feed.data.unread + ')' : ''}{feed.data.upcoming.length > 0 && ' · Due soon'}
    </button>
    {visible && <Modal title="Notifications" close={() => setVisible(false)}>
      <InboxList token={token} feed={feed} open={id => { setVisible(false); open(id); }} />
    </Modal>}
  </>;
}

export default function App() {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem('ledger.token'));
  const [user, setUser] = useState<User | null>(null);
  const [months, setMonths] = useState<DashboardData['months']>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selected, setSelected] = useState('');
  const [page, setPage] = useState<Page>('overview');
  const [action, setAction] = useState<Action>(null);
  const [original, setOriginal] = useState<Detail>();
  const [detailId, setDetailId] = useState<string | null>(null);
  const [review, setReview] = useState<Intent | null>(null);
  const [pending, setPending] = useState<Intent | null>(null);
  const [busy, setBusy] = useState(false);
  const [security, setSecurity] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [loading, setLoading] = useState(Boolean(token));
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [savedSchedule, setSavedSchedule] = useState('');
  const [linkedRequest, setLinkedRequest] = useState('');
  useEffect(() => {
    if (user?.role !== 'customer') return;
    function openLink() {
      if (!location.hash.startsWith('#pay=')) return;
      try {
        setLinkedRequest(readLink(location.href));
        setPage('requests');
      } catch { setError('Invalid payment request link.'); }
      history.replaceState(null, '', location.pathname);
    }
    openLink();
    window.addEventListener('hashchange', openLink);
    return () => window.removeEventListener('hashchange', openLink);
  }, [user?.id]);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setLoading(true);
    void request<User>(token, '/sessions/current', { signal: controller.signal }).then(profile => {
      setUser(profile); setPending(loadIntent(profile));
    }).catch(error => {
      if (!controller.signal.aborted) {
        sessionStorage.removeItem('ledger.token'); setToken(null); setError(message(error));
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token]);

  async function refresh(signal?: AbortSignal) {
    if (!token || !user) return;
    const result = user.role === 'customer'
      ? await request<DashboardData>(token, '/dashboard', { signal })
      : { ...await request<{ accounts: Account[] }>(token, '/accounts', { signal }), months: [] };
    if (signal?.aborted) return;
    setMonths(result.months);
    setAccounts(result.accounts);
    setSelected(current => result.accounts.some(account => account.id === current) ? current : result.accounts[0]?.id ?? '');
  }
  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    void refresh(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError('Could not refresh balances. ' + message(error));
    });
    return () => controller.abort();
  }, [user?.id, version]);

  async function login(username: string, password: string, code?: string) {
    const session = await request<{ token: string } | { delivery: 'email' | 'local' }>(null, '/sessions', { method: 'POST', body: JSON.stringify({ username, password, code }) });
    if ('delivery' in session) return session.delivery;
    sessionStorage.setItem('ledger.token', session.token);
    setError(''); setNotice(''); setToken(session.token); setPage('overview');
  }
  async function logout() {
    setBusy(true);
    try {
      await request(token, '/sessions/current', { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) { setError(message(error)); setBusy(false); return; }
    }
    sessionStorage.removeItem('ledger.token');
    setLinkedRequest(''); setSecurity(false); setShowProfile(false); setToken(null); setUser(null); setAccounts([]); setMonths([]); setPending(null); setPage('overview');
    setDetailId(null); setReview(null); setAction(null); setBusy(false); setError(''); setNotice('');
  }
  async function execute(intent: Intent) {
    if (!user || busy) return;
    try {
      sessionStorage.setItem(pendingKey(user), JSON.stringify(intent));
    } catch { setError('Enable session storage before confirming a payment.'); return; }
    setBusy(true); setPending(intent); setReview(null); setAction(null); setError(''); setNotice('');
    try {
      const result = await request<PaymentReply | Hold | { id: string }>(token, intent.path, {
        method: 'POST', body: JSON.stringify(intent.body), headers: { 'Idempotency-Key': intent.key },
      });
      sessionStorage.removeItem(pendingKey(user)); setPending(null);
      if ('direction' in result) {
        setPage('holds');
        setNotice('Hold status · ' + result.state);
        if (result.operationId) setDetailId(result.operationId);
      } else if (intent.path === '/schedules') {
        setSavedSchedule(result.id); setPage('schedules'); setNotice('Schedule saved. Check its status in Your schedules.');
      } else {
        setNotice('Posted successfully. Operation ' + shortId(result.id)); setDetailId(result.id);
      }
      setVersion(value => value + 1);
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429) {
        sessionStorage.removeItem(pendingKey(user)); setPending(null);
        const rejected = error.data as Partial<PaymentReply> | undefined;
        if (rejected?.id) setDetailId(rejected.id);
      }
      setError(message(error)); setVersion(value => value + 1);
    } finally { setBusy(false); }
  }
  function begin(kind: Action) {
    if (pending) { setError('Resolve your pending request before starting another payment.'); return; }
    setAction(kind); setError('');
  }
  async function openAccount() {
    setBusy(true); setError('');
    try {
      const result = await request<{ id: string }>(token, '/accounts', { method: 'POST', body: '{}' });
      setSelected(result.id); setVersion(value => value + 1); setNotice('Your new account is open with a zero balance.');
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  async function setStatus(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    const form = new FormData(event.currentTarget);
    const status = String(form.get('status'));
    if (!String(form.get('reason')).trim()) { setError('Enter a reason for the status change.'); setBusy(false); return; }
    try {
      await request(token, '/accounts/' + selected + '/status', { method: 'PATCH',
        body: JSON.stringify({ status, reason: String(form.get('reason')).trim() }) });
      setAction(null); setVersion(value => value + 1); setNotice('Account status changed to ' + status + '.');
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  if (loading && !user) return <main className="loading-screen" role="status">Opening your workspace…</main>;
  if (!token || !user) return <>{error && <div role="alert" className="session-error">{error}</div>}<Login onLogin={login} /></>;
  const admin = user.role === 'admin';
  const active = accounts.filter(account => account.status === 'active').length;
  const total = accounts.reduce((amount, account) => amount + BigInt(account.balanceCents), 0n);
  const current = accounts.find(account => account.id === selected);
  const title = { overview: admin ? 'Account overview' : 'Overview', activity: 'Activity', transfer: 'Send money', operations: 'Operations', requests: 'Requests', schedules: 'Schedules', holds: 'Holds' }[page];
  return <div className="workspace">
    <a className="skip-link" href="#main">Skip to content</a>
    <aside className="sidebar">
      <a href="/ui/" className="brand"><span className="brand-mark">L</span>Ledger</a>
      <p className="nav-label">WORKSPACE</p>
      <nav aria-label="Main navigation">
        {([['overview', 'Overview', '◫'], ['activity', 'Activity', '≡'], [admin ? 'operations' : 'transfer', admin ? 'Operations' : 'Send money', admin ? '◎' : '↗'], ['requests','Requests','▦'], ['schedules','Schedules','◷'], ['holds','Holds','◈']] as const).filter(([id]) => !admin || (id !== 'requests' && id !== 'schedules' && id !== 'holds')).map(([id, label, icon]) =>
          <button key={id} aria-current={page === id ? 'page' : undefined} className={page === id ? 'active' : ''}
            onClick={() => { setLinkedRequest(''); setPage(id); setNotice(''); setError(''); }}><span aria-hidden="true">{icon}</span>{label}</button>)}
      </nav>
      <div className="sidebar-bottom"><div className="simulation"><span className="dot" />Simulation workspace<p>USD · Local environment</p></div>
        <div className="profile"><span className="avatar">{user.username[0].toUpperCase()}</span><div><strong>{user.displayName ?? user.username}</strong><span>{admin ? 'Administrator' : 'Customer'}</span></div></div>
        <button className="text-button logout" onClick={() => void logout()} disabled={busy}>Sign out</button>
      </div>
    </aside>
    <div className="main-shell">
      <header className="topbar"><button className="text-button" onClick={() => setSecurity(true)}>Security</button><span className="topbar-user">
        {!admin && <Notifications token={token} version={version} open={setDetailId} />}
        {user.email ? <button className="text-button" onClick={() => setShowProfile(true)}>My profile</button> : user.username}<span className="avatar small-avatar">{user.username[0].toUpperCase()}</span><button className="text-button mobile-signout" disabled={busy} onClick={() => void logout()}>Sign out</button></span></header>
      <main id="main" className="main-content" tabIndex={-1}>
        <div className="page-heading"><div><p className="eyebrow">{admin ? 'FINANCIAL OPERATIONS' : 'YOUR ACCOUNTS'}</p><h1>{title}</h1>
          <p className="muted">{admin ? 'Manage access and follow each financial record.'
            : page === 'holds' ? 'Reserve, collect or release funds.'
            : page === 'schedules' ? 'Plan a one-time or recurring transfer and track the latest result.'
            : page === 'requests' ? 'Share a payment link or open one to review it.'
            : 'Your balances and payment activity, in one place.'}</p></div>
          <div className="actions"><button className="secondary" onClick={() => { setError(''); setVersion(value => value + 1); }}>Refresh</button>
            {admin ? <button className="primary" disabled={!!pending || !active || busy} onClick={() => begin('deposit')}>+ Add funds</button>
              : <button className="primary" disabled={!!pending || !active || busy} onClick={() => begin('transfer')}>Send money ↗</button>}</div></div>
        {notice && <div className="alert success" role="status">{notice}</div>}
        {error && <div className="alert error" role="alert">{error}{error.includes('session expired') && <button className="text-button" onClick={() => void logout()}>Sign in again</button>}</div>}
        {pending && <section className="pending-banner" aria-live="polite">
          <div><h2>{pending.path === '/schedules' ? 'Schedule needs confirmation' : 'Payment outcome needs confirmation'}</h2><p>{pending.description}</p>
            <p className="small">Retry with the original request. A delayed response can follow a successful posting.</p></div>
          <button className="primary" disabled={busy} onClick={() => void execute(pending)}>{busy ? 'Confirming…' : 'Retry original request'}</button>
        </section>}
        {page === 'overview' && <>
          {admin ? <div className="summary-grid"><section className="balance-summary"><div className="split"><p>Customer balances</p><span>USD</span></div><strong data-testid="total-balance">{money(total)}</strong>
            <p><span className="light-dot" />Across {accounts.length} {accounts.length === 1 ? 'account' : 'accounts'}</p></section>
            <section className="stat-card"><span className="stat-symbol">◫</span><p>Active accounts</p><strong>{active}</strong><span className="small muted">{accounts.length - active} suspended</span></section>
            <section className="stat-card"><span className="stat-symbol">↗</span><p>Account controls</p><h2>Review access</h2>
              <p className="small muted">Status changes require a reason.</p><button className="text-button" disabled={!selected || !!pending} onClick={() => begin('status')}>Change status →</button></section>
          </div> : months.length
            ? <Dashboard months={months} accounts={accounts} open={setDetailId} />
            : !error && <p role="status">Loading your dashboard…</p>}
          <section className="section"><div className="section-heading"><h2>{admin ? 'Customer accounts' : 'Your accounts'}</h2>
            {admin ? <button className="text-button" disabled={busy || !selected} onClick={() => begin('status')}>Change account status</button>
              : <button className="text-button" disabled={busy} onClick={() => void openAccount()}>+ Open account</button>}</div>
            {accounts.length ? <AccountCards accounts={accounts} selected={selected} choose={setSelected} admin={admin} /> : <Empty>You have no accounts yet. Open an account to get started.</Empty>}
          </section>
          <History token={token} accounts={accounts} selected={selected} select={setSelected} version={version} open={setDetailId} compact />
        </>}
        {page === 'activity' && !admin && <Reports token={token} accounts={accounts} selected={selected} version={version} />}
        {page === 'activity' && <History token={token} accounts={accounts} selected={selected} select={setSelected} version={version} open={setDetailId} />}
        {page === 'transfer' && <section className="panel payment-page"><div className="panel-heading"><h2>New transfer</h2><span className="muted small">USD</span></div>
          <div className="form-padding">{pending ? <p>Resolve the pending request above to continue.</p> : <PaymentForm token={token} key={selected} accounts={accounts} kind="transfer" source={selected} onReview={setReview} />}</div></section>}
        {page === 'holds' && !admin && <Holds token={token} accounts={accounts} selected={selected} onReview={setReview}
          blocked={!!pending || busy} open={setDetailId} version={version} changed={() => setVersion(v => v+1)} />}
        {page === 'schedules' && !admin && <Schedules key={savedSchedule} token={token} accounts={accounts} selected={selected} onReview={setReview}
          blocked={!!pending || busy} open={setDetailId} version={version} changed={() => setVersion(v => v+1)} />}
        {page === 'requests' && !admin && <Requests key={linkedRequest} initial={linkedRequest} token={token} accounts={accounts}
          selected={selected} version={version} blocked={!!pending || busy} onReview={setReview} />}
        {page === 'operations' && admin && <RiskQueue token={token} version={version} open={setDetailId} changed={() => setVersion(v => v+1)} />}
        {page === 'operations' && admin && <Admin token={token} accounts={accounts} version={version} open={setDetailId} />}
        <footer className="page-footer"><span>Ledger financial simulation</span><span>Amounts shown in USD</span></footer>
      </main>
    </div>
    {detailId && <OperationDetail key={detailId} token={token} id={detailId} user={user} refresh={version} close={() => setDetailId(null)} inspect={setDetailId}
      refund={detail => { setDetailId(null); setOriginal(detail); begin('refund'); }}
      reverse={detail => { setDetailId(null); setOriginal(detail); begin('reversal'); }} />}
    {action && !review && <Modal title={action === 'status' ? 'Account status' : action === 'deposit' ? 'Add simulated funds' : action === 'refund' ? 'Issue refund' : action === 'reversal' ? 'Reverse transfer' : 'Send money'}
      close={() => !busy && setAction(null)}>
      {error && <p role="alert" className="alert error">{error}</p>}
      {action === 'status' ? <form className="stack" onSubmit={setStatus}>
        <label>Account<select aria-label="Account" value={selected} onChange={event => setSelected(event.target.value)}>{accounts.map(account =>
          <option key={account.id} value={account.id}>{account.ownerName} · {shortId(account.id)}</option>)}</select></label>
        <p className="small muted">Current status is {current?.status}. Suspension blocks incoming and outgoing payments.</p>
        <label>New status<select name="status" aria-label="New status" defaultValue={current?.status === 'active' ? 'suspended' : 'active'}><option value="active">Active</option><option value="suspended">Suspended</option></select></label>
        <label>Reason<textarea name="reason" required rows={3} /></label>
        <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save status'}</button>
      </form> : <PaymentForm token={token} accounts={accounts} kind={action} source={selected} original={original} onReview={setReview} />}
    </Modal>}
    {security && <Security token={token} email={user.email} close={() => setSecurity(false)} />}
    {showProfile && <Profile token={token} user={user} close={() => setShowProfile(false)}
      saved={updated => { setUser(updated); setShowProfile(false); setNotice('Profile saved.'); }} />}
    {review && <Modal title={review.path.startsWith('/holds') ? 'Review hold' : review.path === '/schedules' ? 'Review schedule' : 'Review payment'} close={() => setReview(null)}>
      <div className="stack"><p className="review-amount">{review.description}</p>
        <PaymentCost intent={review} accounts={accounts} />
        {review.body.sourceAccountId && <><span className="muted small">From</span><code className="break">{review.body.sourceAccountId}</code></>}
        {review.recipient && <>
          <span className="muted small">Recipient account</span><code className="break">{review.recipient.accountId}</code>
          <SaveRecipient token={token} card={review.recipient} />
        </>}
        {!review.recipient && review.body.destinationAccountId && <><span className="muted small">To</span><code className="break">{review.body.destinationAccountId}</code></>}
        {review.body.reason && <p>Reason · {review.body.reason}</p>}
        {review.path.startsWith('/holds') ? <HoldReview intent={review} /> : review.path === '/schedules' ? <>
          <p>First payment · {scheduleTime(review.body.firstAt)}</p>
          <p className="small muted">No funds are reserved. Payments at least 24 hours late are skipped. Declined payments are recorded once.</p>
          {review.body.frequency !== 'once' && <p className="small muted">Repeats at the same UTC time until paused or cancelled. A decline does not stop future dates.
            {review.body.frequency === 'monthly' && ' Short months use their last day, then return to the original date.'}</p>}
        </> : <p className="small muted">Confirm the details before posting. A retry of this request will reuse its original payment key.</p>}
        <button className="primary" disabled={busy} onClick={() => void execute(review)}>{review.path === '/holds' ? 'Authorize hold'
          : review.path.endsWith('/capture') ? 'Confirm capture' : review.path.endsWith('/cancel') ? 'Confirm release'
          : review.path.endsWith('/refunds') ? 'Confirm refund' : review.path === '/schedules' ? 'Confirm schedule' : 'Confirm payment'}</button>
        <button className="secondary" onClick={() => setReview(null)}>Back to edit</button>
      </div>
    </Modal>}
  </div>;
}
