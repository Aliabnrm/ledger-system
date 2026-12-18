import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { processReceipt } from './receipts.js';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL, application_name: 'receipt-worker',
  max: 1, connectionTimeoutMillis: 3000, statement_timeout: 10000,
});
pool.on('error', () => console.error('Idle receipt connection lost'));
let stopping = false;
process.once('SIGTERM', () => { stopping = true; });
process.once('SIGINT', () => { stopping = true; });
try {
  while (!stopping) {
    try {
      const result = await processReceipt(pool);
      if (result) console.log(JSON.stringify(result));
      else await delay(500);
    } catch {
      console.error('Receipt worker database error. Retrying in 2 seconds.');
      await delay(2000);
    }
  }
} finally {
  await pool.end();
}
