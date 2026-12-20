import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';

const { Client } = pg;
const adminUrl = process.env.DEMO_ADMIN_URL;
if (!adminUrl) throw new Error('Set DEMO_ADMIN_URL to a local PostgreSQL admin connection');
const suffix = randomBytes(5).toString('hex');
const database = `ledger_demo_${suffix}`;
const login = `ledger_demo_login_${suffix}`;
const password = randomBytes(24).toString('hex');
const token = randomBytes(32).toString('hex');
const admin = new Client({ connectionString: adminUrl });
await admin.connect();
let databaseCreated = false;
let loginCreated = false;
let demo: pg.Client | undefined;
try {
  await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_runtime')
    THEN CREATE ROLE ledger_runtime NOLOGIN; END IF; END $$`);
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`);
  loginCreated = true;
  await admin.query(`GRANT ledger_runtime TO ${login}`);
  await admin.query(`CREATE DATABASE ${database}`);
  databaseCreated = true;
  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${database}`;
  demo = new Client({ connectionString: ownerUrl.toString() });
  await demo.connect();
  for (const name of ['001_schema', '002_integrity', '003_commands', '004_permissions', '005_account_reads', '006_sessions', '007_history', '008_operations', '009_receipts', '010_web', '011_identity', '012_dashboard', '013_recipients', '014_documents', '015_schedules', '016_holds', '017_finance', '018_security', '019_risk']) {
    await demo.query(await readFile(new URL(`../db/${name}.sql`, import.meta.url), 'utf8'));
  }
  await demo.query("INSERT INTO ledger.users(identity_subject,role) VALUES ('system:sandbox-funding','admin')");
  const users = await demo.query(`INSERT INTO ledger.users(identity_subject,role)
    VALUES ($1,'admin'),($2,'customer'),($3,'customer') RETURNING id`, [randomUUID(), randomUUID(), randomUUID()]);
  const [adminId, aliceId, bobId] = users.rows.map(row => row.id as string);
  const alice = (await demo.query('SELECT ledger.open_account($1) AS id', [aliceId])).rows[0].id as string;
  const bob = (await demo.query('SELECT ledger.open_account($1) AS id', [bobId])).rows[0].id as string;
  await demo.query('SELECT ledger.post_operation($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [adminId, randomUUID(), 'deposit', null, alice, '10000', null, null, 'USD']);
  const runtimeUrl = new URL(ownerUrl);
  runtimeUrl.username = login;
  runtimeUrl.password = password;
  const env = [
    'DEMO_MODE=true',
    `DATABASE_URL=${JSON.stringify(runtimeUrl.toString())}`,
    `DEMO_ADMIN_DATABASE_URL=${JSON.stringify(ownerUrl.toString())}`,
    `DEMO_USERS_BASE64=${Buffer.from(JSON.stringify([{ token, id: aliceId }])).toString('base64')}`,
    `DEMO_TOKEN=${token}`,
    `DEMO_ALICE=${alice}`,
    `DEMO_BOB=${bob}`,
    '',
  ].join('\n');
  await writeFile('.env', env, { mode: 0o600, flag: 'wx' });
  console.log(`Demo ready. Alice has $100.00 and Bob has $0.00.\nDatabase: ${database}\nRun npm start in another terminal, then follow README.md.`);
} catch (error) {
  await demo?.end().catch(() => {});
  demo = undefined;
  if (databaseCreated) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  if (loginCreated) await admin.query(`DROP ROLE ${login}`);
  throw error;
} finally {
  await demo?.end();
  await admin.end();
}
