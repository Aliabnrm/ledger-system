import { money } from './money';
import type { Account, Intent, Operation } from './types';

export function refundable(payment: Operation) {
  if (payment.type !== 'transfer' || payment.status !== 'posted' || payment.reversalId) return 0n;
  return BigInt(payment.amountCents!) - BigInt(payment.refundedCents);
}

export function PaymentCost({ intent, accounts }: { intent: Intent; accounts: Account[] }) {
  const source = accounts.find(account => account.id === intent.body.sourceAccountId);
  if (!source?.dailyLimitCents) return null;
  const principal = BigInt(intent.requestAmountCents ?? intent.body.amountCents);
  const fee = principal >= BigInt(source.feeThresholdCents) ? BigInt(source.transferFeeCents) : 0n;
  const scheduled = intent.path === '/schedules';
  const hold = intent.path === '/holds';
  return <div>
    <dl className="facts">
      <dt>Sender fee</dt><dd>{money(fee)}</dd>
      <dt>{hold ? 'Total reserved' : scheduled ? 'Total per payment' : 'Total debit'}</dt>
      <dd><strong>{money(principal + fee)}</strong></dd>
      <dt>Daily limit left</dt><dd>{money(source.dailyRemainingCents)}</dd>
    </dl>
    <p className="small muted">{money(source.transferFeeCents)} fee on transfers of {money(source.feeThresholdCents)} or more.
      {' '}Refunds and reversals exclude fees. The {money(source.dailyLimitCents)} daily limit resets at 00:00 UTC.
      {hold && ' The limit is checked at capture.'}
      {scheduled && ' The limit is checked on each payment date.'}</p>
    {principal > BigInt(source.dailyLimitCents) ? <p className="alert error">This amount exceeds the daily limit.</p>
      : !scheduled && principal > BigInt(source.dailyRemainingCents) &&
        <p className="alert error">This amount exceeds today’s remaining limit.</p>}
  </div>;
}
