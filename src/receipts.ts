import type { Pool } from 'pg';

type Claim = { event_id: string; claim_id: string; attempts: number };

// Separate commits exercise the crash window between issuing a receipt and acknowledging it.
export async function processReceipt(pool: Pool) {
  const { rows: [job] } = await pool.query<Claim>('SELECT * FROM ledger.claim_receipt()');
  if (!job) return null;
  const ids = [job.event_id, job.claim_id];
  const context = { eventId: job.event_id, attempt: job.attempts };
  let failure: string | null = null;
  try {
    const issued = await pool.query('SELECT ledger.issue_receipt($1,$2) AS ok', ids);
    if (!issued.rows[0].ok) return { ...context, outcome: 'expired' };
  } catch {
    failure = 'receipt_write_failed';
  }
  const finished = await pool.query('SELECT ledger.finish_receipt($1,$2,$3) AS ok', [...ids, failure]);
  if (!finished.rows[0].ok) return { ...context, outcome: 'expired' };
  return { ...context, outcome: failure ? 'error' : 'completed' };
}
