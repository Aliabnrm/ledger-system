import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';

export type PaymentResult = { id: string; outcome: 'posted' | 'rejected'; rejection_code: string | null };

export function validPaymentKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

export function databaseCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
}

export function paymentStatus(result: PaymentResult) {
  if (result.outcome === 'posted') return 201;
  return result.rejection_code === 'forbidden' ? 403 : 422;
}

export async function postPayment(pool: Pool, values: (string | null)[], onRetry: (code: string) => void,
  command: 'pay_request' | 'post_operation' = 'post_operation') {
  for (let retry = 0; ; retry++) {
    const client = await pool.connect().catch(() => null);
    if (!client) return { error: 'database_unavailable' } as const;
    let discard = false;
    const connectionLost = () => { discard = true; };
    client.on('error', connectionLost);
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await client.query<{ result: PaymentResult }>(
        command === 'pay_request' ? 'SELECT ledger.pay_request($1,$2,$3,$4) AS result' :
        'SELECT ledger.post_operation($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result', values);
      await client.query('COMMIT');
      return { payment: result.rows[0].result } as const;
    } catch (error) {
      if (!discard) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
      }
      const code = databaseCode(error);
      if (command === 'pay_request' && code === 'P1001') return { error: 'request_unavailable' } as const;
      if (command === 'pay_request' && code === '42501') return { error: 'forbidden' } as const;
      if (code === '22023' && error instanceof Error && error.message === 'idempotency_conflict') {
        return { error: 'idempotency_conflict' } as const;
      }
      // PostgreSQL guarantees these transactions aborted. Other failures can leave commit uncertain.
      if ((code !== '40001' && code !== '40P01') || retry >= 2) {
        return { error: 'payment_result_unknown', code } as const;
      }
      onRetry(code);
    } finally {
      client.release(discard);
      client.removeListener('error', connectionLost);
    }
    await delay(20 * 2 ** retry + Math.random() * 20);
  }
}
