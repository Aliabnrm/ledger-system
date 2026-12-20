import { processSchedule } from './schedules.js';
import { processDocument } from './documents.js';
import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { processReceipt } from './receipts.js';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL, application_name: 'ledger-worker',
  max: 2, connectionTimeoutMillis: 3000, statement_timeout: 10000,
});
pool.on('error', () => console.error('Idle receipt connection lost'));
let stopping = false;
process.once('SIGTERM', () => { stopping = true; });
process.once('SIGINT', () => { stopping = true; });
async function deliver() {
  while (!stopping) {
    try {
      const result = await processReceipt(pool);
      if (result) console.log(JSON.stringify(result));
      const document = await processDocument(pool);
      if (document) console.log(JSON.stringify(document));
      if (!result && !document) await delay(500);
    } catch {
      console.error('Worker database error. Retrying in 2 seconds.');
      await delay(2000);
    }
  }
}

// Keep due payments independent of long-running document renders.
async function schedule() {
  let sweepAt = 0;
  while (!stopping) {
    try {
      if (Date.now() >= sweepAt) {
        sweepAt = Date.now() + 15000;
        await pool.query('SELECT ledger.expire_holds()');
      }
      const run = await processSchedule(pool);
      if (run) console.log(JSON.stringify(run));
      else await delay(1000);
    } catch {
      console.error('Schedule execution interrupted. Checking due payments again.');
      await delay(2000);
    }
  }
}

try {
  await Promise.all([deliver(), schedule()]);
} finally {
  await pool.end();
}
