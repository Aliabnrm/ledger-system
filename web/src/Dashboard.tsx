import { useState } from 'react';
import { money } from './money';
import type { Account } from './types';
import './dashboard.css';

type Month = {
  month: string; inCents: string; outCents: string; openingCents: string; closingCents: string;
  sentCents: string; payments: number; returnedCents: string; reclaimedCents: string;
  largest: { id: string; amountCents: string } | null;
};
export type DashboardData = { accounts: Account[]; months: Month[] };

function label(month: Month, short = false) {
  return new Date(month.month + '-01T00:00:00Z').toLocaleDateString('en-US', {
    month: short ? 'short' : 'long', year: short ? undefined : 'numeric', timeZone: 'UTC',
  });
}

function Trend({ months, selected, select }: {
  months: Month[]; selected: Month; select: (value: string) => void;
}) {
  const [balance, setBalance] = useState(false);
  const values = months.flatMap(m => balance ? [m.closingCents] : [m.inCents, m.outCents]);
  const peak = values.map(BigInt).reduce((a, b) => a > b ? a : b, 0n);
  // Convert only scaled drawing coordinates to numbers.
  const height = (amount: string) => peak ? Number(BigInt(amount) * 10000n / peak) / 100 : 0;
  const points = months.map((m, i) => (i * 100 + 50) + ',' + (108 - height(m.closingCents))).join(' ');
  return <>
    <div className="split trend-heading">
      <h2>Six-month trend</h2>
      <div className="trend-switch" role="group" aria-label="Chart type">
        <button aria-pressed={!balance} onClick={() => setBalance(false)}>Cash flow</button>
        <button aria-pressed={balance} onClick={() => setBalance(true)}>Balance</button>
      </div>
    </div>
    <div className="split trend-legend">
      <span>{balance ? 'Closing balance' : <><i />Money in <i className="out" />Money out</>}</span>
      <span>Peak {money(peak)}</span>
    </div>
    <div className="trend-plot">
      <svg aria-hidden="true" viewBox="0 0 600 120" preserveAspectRatio="none">
        {[8, 58, 108].map(y => <line key={y} x1="0" y1={y} x2="600" y2={y} stroke="#dce5e3" strokeDasharray={y === 108 ? undefined : '4 4'} />)}
        {balance && <polyline points={points} stroke="#197464" fill="none" strokeWidth="3" vectorEffect="non-scaling-stroke" />}
        {months.map((m, i) => <g key={m.month} transform={'translate(' + (100 * i + 50) + ',0)'}>
          {balance ? <circle cy={108 - height(m.closingCents)} r="5" fill="#197464" stroke="white" strokeWidth="2" />
            : [m.inCents, m.outCents].map((amount, k) =>
              <rect key={k} x={k ? 2 : -22} y={108 - height(amount)} width="20" height={height(amount)}
                rx="4" fill={k ? '#b35c35' : '#197464'} />)}
        </g>)}
      </svg>
      <div className="month-options" role="group" aria-label="Inspect month">
        {months.map(m => <button key={m.month} aria-pressed={m === selected} onClick={() => select(m.month)}
          aria-label={label(m) + ', in ' + money(m.inCents) + ', out ' + money(m.outCents) + ', balance ' + money(m.closingCents)}>
          <span>{label(m, true)}</span>
        </button>)}
      </div>
    </div>
  </>;
}

export function Dashboard({ months, accounts, open }: DashboardData & { open: (id: string) => void }) {
  const [chosen, setChosen] = useState('');
  const current = months[months.length - 1];
  const selected = months.find(m => m.month === chosen) ?? current;
  const net = BigInt(selected.inCents) - BigInt(selected.outCents);
  const largest = selected.largest;
  const active = accounts.filter(a => a.status === 'active').length;
  return <div className="financial-overview section">
    <section className="panel cash-summary">
      <div className="balance-summary">
        <div className="split"><p>Posted balance</p><span>USD</span></div>
        <strong data-testid="total-balance">{money(current.closingCents)}</strong>
        <div className="available-funds">
          <span>Available<b data-testid="available-balance">{money(accounts.reduce((n,a) => n + BigInt(a.availableCents),0n))}</b></span>
          <span>Held<b data-testid="held-balance">{money(accounts.reduce((n,a) => n + BigInt(a.heldCents),0n))}</b></span>
        </div>
        <p><span className="light-dot" />{accounts.length} {accounts.length === 1 ? 'account' : 'accounts'} · {active} active · {accounts.length - active} suspended</p>
      </div>
      <div className="monthly-report" aria-live="polite">
        <h2>{label(selected)}{selected === current && ' to date'}</h2>
        <dl>
          <div><dt>Opening balance</dt><dd>{money(selected.openingCents)}</dd></div>
          <div><dt>Money in</dt><dd data-testid="money-in">{money(selected.inCents)}</dd></div>
          <div><dt>Money out</dt><dd data-testid="money-out">{money(selected.outCents)}</dd></div>
          <div><dt>Net change</dt><dd>{net > 0n && '+'}{money(net)}</dd></div>
          <div><dt>{selected === current ? 'Current balance' : 'Closing balance'}</dt><dd>{money(selected.closingCents)}</dd></div>
        </dl>
      </div>
    </section>
    <section className="panel trend">
      <Trend months={months} selected={selected} select={setChosen} />
      <div className="transfer-insight">
        <p className="eyebrow">{label(selected).toUpperCase()} · UTC</p>
        <p>{selected.payments ? <>You sent <strong>{money(selected.sentCents)}</strong> in {selected.payments} {selected.payments === 1 ? 'transfer' : 'transfers'}.</>
          : 'No outgoing transfers this month.'}</p>
        {largest && <button className="text-button" onClick={() => open(largest.id)}>Largest transfer · {money(largest.amountCents)} →</button>}
        {selected.returnedCents !== '0' && <p>Returned to you · {money(selected.returnedCents)}</p>}
        {selected.reclaimedCents !== '0' && <p>Returned to senders · {money(selected.reclaimedCents)}</p>}
      </div>
      <p className="small muted">Cash flow includes deposits, refunds, reversals and fees. Transfers between your accounts only affect totals by the fee.</p>
    </section>
  </div>;
}
