import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { passwordHash } from '../src/auth.js';

if (process.env.DEMO_MODE !== 'true' || !process.env.DEMO_ADMIN_DATABASE_URL) throw new Error('Configure the local demo before seeding web users.');
const file = '.demo-web.json';
type Credentials = { username: string; password: string; accountId?: string };
let existing: Record<string, Credentials> | undefined;
try { existing = JSON.parse(await readFile(file, 'utf8')); } catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}
const owner = new pg.Client({ connectionString: process.env.DEMO_ADMIN_DATABASE_URL });
await owner.connect();
try {
  const installation = (await owner.query("SELECT to_regprocedure('ledger.user_profile(uuid)') AS installed")).rows[0].installed;
  if (!installation) await owner.query(await readFile(new URL('../db/010_web.sql', import.meta.url), 'utf8'));
  if (!(await owner.query("SELECT to_regclass('ledger.customer_profiles') AS profiles")).rows[0].profiles) {
    await owner.query(await readFile(new URL('../db/011_identity.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regprocedure('ledger.customer_dashboard(uuid)') AS dashboard")).rows[0].dashboard) {
    await owner.query(await readFile(new URL('../db/012_dashboard.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regclass('ledger.payment_requests') AS installed")).rows[0].installed) {
    await owner.query(await readFile(new URL('../db/013_recipients.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regclass('ledger.documents') AS installed")).rows[0].installed) {
    await owner.query(await readFile(new URL('../db/014_documents.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regclass('ledger.schedules') AS installed")).rows[0].installed) {
    await owner.query(await readFile(new URL('../db/015_schedules.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regclass('ledger.holds') AS installed")).rows[0].installed) {
    await owner.query(await readFile(new URL('../db/016_holds.sql', import.meta.url), 'utf8'));
  }
  if (!(await owner.query("SELECT to_regprocedure('ledger.transfer_policy()') AS installed")).rows[0].installed) {
    await owner.query(await readFile(new URL('../db/017_finance.sql', import.meta.url), 'utf8'));
  }
  for (const [table, migration] of [['login_protection','018_security'], ['risk_cases','019_risk']]) {
    if (!(await owner.query('SELECT to_regclass($1) AS installed', ['ledger.' + table])).rows[0].installed) {
      await owner.query(await readFile(new URL('../db/' + migration + '.sql', import.meta.url), 'utf8'));
    }
  }
  await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ('system:sandbox-funding','admin') ON CONFLICT DO NOTHING");
  if (existing) {
    console.log('Existing web demo credentials are in .demo-web.json. Account balances retain your earlier activity.');
    for (const [role, account] of Object.entries(existing)) console.log(role, account);
  } else {
    await owner.query('BEGIN');
    const suffix = randomBytes(3).toString('hex');
    const credentials: Record<string, Credentials> = {};
    const ids: Record<string, string> = {};
    for (const name of ['admin', 'alice', 'bob']) {
      const username = name + '_web_' + suffix;
      const password = randomBytes(12).toString('base64url');
      const salt = randomBytes(16);
      const id = (await owner.query('INSERT INTO ledger.users(identity_subject,role) VALUES ($1,$2) RETURNING id',
        [username, name === 'admin' ? 'admin' : 'customer'])).rows[0].id;
      await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)', [id, username, salt, await passwordHash(password, salt)]);
      ids[name] = id;
      credentials[name] = { username, password };
      if (name !== 'admin') credentials[name].accountId = (await owner.query('SELECT ledger.open_account($1) AS id', [id])).rows[0].id;
    }
    await owner.query("SELECT ledger.post_operation($1,$2,'deposit',NULL,$3,10000,NULL,NULL,'USD')",
      [ids.admin, 'web-seed-' + suffix, credentials.alice.accountId]);
    await writeFile(file, JSON.stringify(credentials, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await owner.query('COMMIT');
    console.log('Web demo ready. Open http://127.0.0.1:3000/ui/ after starting the server.');
    console.log('Alice starts with $100. Bob starts with $0. Local credentials are saved in .demo-web.json.');
    for (const [name, account] of Object.entries(credentials)) console.log(name, account);
  }
} catch (error) {
  await owner.query('ROLLBACK');
  throw error;
} finally { await owner.end(); }
