import { emailDelivery } from './mail.js';
import pg from 'pg';
import { installWeb } from './web.js';
import { buildApp } from './app.js';
import type { DemoUser } from './auth.js';

const { Pool } = pg;
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
let users: DemoUser[] = [];
if (process.env.DEMO_MODE === 'true' && process.env.DEMO_USERS_BASE64) {
  users = JSON.parse(Buffer.from(process.env.DEMO_USERS_BASE64, 'base64').toString('utf8'));
  if (!Array.isArray(users) || users.some(user => !user.token || !user.id)) {
    throw new Error('Invalid demo identities');
  }
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: 'ledger-api', connectionTimeoutMillis: 3000 });
const app = buildApp(pool, users, true, { deliver: emailDelivery(process.env), sandbox: process.env.DEMO_MODE === 'true' });
await installWeb(app);
pool.on('error', () => app.log.error('Idle PostgreSQL connection failed'));
let checking = false;
async function reconcile() {
  if (checking) return;
  checking = true;
  try {
    const { rows: [stats] } = await pool.query(`SELECT ledger.reconciliation_count() AS mismatches,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()
        AND application_name = 'ledger-api' AND wait_event_type = 'Lock') AS waiting`);
    const report = { mismatchCount: stats.mismatches, waitingForLocks: stats.waiting };
    if (stats.mismatches) app.log.warn(report, 'Scheduled reconciliation found balance drift');
    else app.log.info(report, 'Scheduled reconciliation complete');
  } catch {
    app.log.error('Scheduled reconciliation failed');
  } finally {
    checking = false;
  }
}
const timer = setInterval(() => { void reconcile(); }, 60 * 60 * 1000).unref();
app.addHook('onClose', async () => { clearInterval(timer); await pool.end(); });
app.get('/health/ready', async (_, reply) => {
  try {
    await pool.query('SELECT 1 FROM ledger.account_funds(NULL,NULL) LIMIT 0');
    return { ready: true };
  } catch { return reply.code(503).send({ ready: false }); }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close(); });
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 3000) });

void reconcile();
