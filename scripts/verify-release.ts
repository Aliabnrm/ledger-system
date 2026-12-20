import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir, arch, cpus } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { buildApp } from '../src/app.js';

const run = promisify(execFile);
const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl) throw new Error('Set TEST_DATABASE_URL to the local PostgreSQL admin connection.');
const seconds = Number(process.env.LOAD_SECONDS ?? '300');
if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('LOAD_SECONDS must be between 1 and 3600.');
const clients = 10;
const dbName = 'ledger_release_' + randomUUID().replaceAll('-', '');
const restoredName = dbName + '_restore';
const urlFor = (name: string) => new URL('/' + name, adminUrl);
const root = new pg.Client({ connectionString: adminUrl });
const owner = new pg.Client({ connectionString: urlFor(dbName).href });
const pool = new pg.Pool({ connectionString: urlFor(dbName).href, max: clients,
  application_name: 'ledger-load-test', options: '-c role=ledger_runtime' });
const identities: { token: string; id: string }[] = [];
const accounts: string[] = [];
let application: ReturnType<typeof buildApp> | undefined;
let directory: string | undefined;

async function verifyDatabase(client: pg.Client) {
  const { rows: [integrity] } = await client.query(`SELECT
    (SELECT ledger.reconciliation_count()) AS mismatches,
    (SELECT count(*)::int FROM ledger.operations o LEFT JOIN ledger.journals j ON j.operation_id=o.id
      WHERE (o.outcome='posted') IS DISTINCT FROM (j.id IS NOT NULL) OR o.outcome='building') AS incomplete,
    (SELECT count(*)::int FROM (
      SELECT j.id FROM ledger.journals j JOIN ledger.operations o ON o.id=j.operation_id
      LEFT JOIN ledger.entries e ON e.journal_id=j.id GROUP BY j.id,o.fee_cents
      HAVING count(e.id)<>2+(o.fee_cents>0)::int OR sum(CASE WHEN e.side='debit' THEN e.amount_cents ELSE -e.amount_cents END)<>0
    ) broken) AS invalid_journals,
    (SELECT count(*)::int FROM ledger.daily_spend FULL JOIN (
      SELECT source_account_id AS wallet,(posted_at AT TIME ZONE 'UTC')::date AS utc_day,sum(amount_cents) AS posted
      FROM ledger.operations o JOIN ledger.journals j ON j.operation_id=o.id
      WHERE type='transfer' AND outcome='posted' GROUP BY 1,2
    ) totals USING(wallet,utc_day) WHERE principal IS DISTINCT FROM posted) AS bad_limits,
    (SELECT count(*)::int FROM ledger.operations WHERE outcome='posted' AND type='transfer') AS transfers`);
  assert.equal(integrity.mismatches, 0);
  assert.equal(integrity.bad_limits, 0);
  assert.equal(integrity.incomplete, 0);
  assert.equal(integrity.invalid_journals, 0);
  return integrity.transfers as number;
}

try {
  await root.connect();
  await root.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ledger_runtime')
    THEN CREATE ROLE ledger_runtime NOLOGIN; END IF; END $$`);
  await root.query(`CREATE DATABASE "${dbName}"`);
  await owner.connect();
  console.log(JSON.stringify({ concurrency: clients, secondsPerWorkload: seconds, arch: arch(), cpu: cpus()[0]?.model,
    postgresVersion: (await owner.query('SHOW server_version')).rows[0].server_version }));
  const migrationFolder = new URL('../db/', import.meta.url);
  const migrations = (await readdir(migrationFolder)).filter(name => /^\d{3}_.+\.sql$/.test(name)).sort();
  for (const name of migrations) await owner.query(await readFile(new URL(name, migrationFolder), 'utf8'));

  const admin = (await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ('load-admin','admin') RETURNING id")).rows[0].id;
  for (let i = 0; i < clients * 2; i++) {
    const id = (await owner.query(`INSERT INTO ledger.users(identity_subject,role) VALUES ($1,'customer') RETURNING id`, ['load-' + i])).rows[0].id;
    identities.push({ token: randomUUID(), id });
    accounts.push((await owner.query('SELECT ledger.open_account($1) AS id', [id])).rows[0].id);
    if (i % 2 === 0) {
      const deposit = await owner.query(`SELECT ledger.post_operation($1,$2,'deposit',NULL,$3,1000000000000,NULL,NULL,'USD') AS result`,
        [admin, randomUUID(), accounts[i]]);
      assert.equal(deposit.rows[0].result.outcome, 'posted');
    }
  }

  application = buildApp(pool, identities, false);
  const origin = await application.listen({ host: '127.0.0.1', port: 0 });
  let totalTransfers = 0;
  for (const mode of ['independent accounts', 'shared source']) {
    const start = performance.now();
    const deadline = start + seconds * 1000;
    const latencies: number[] = [];
    let replays = 0;
    let errors = 0;
    let maxWaitingForLocks = 0;
    let samplingLocks = false;
    const sampleLocks = setInterval(() => {
      if (samplingLocks) return;
      samplingLocks = true;
      void owner.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database()
        AND application_name='ledger-load-test' AND wait_event_type='Lock'`)
        .then(result => { maxWaitingForLocks = Math.max(maxWaitingForLocks, result.rows[0].waiting); })
        .catch(() => { errors++; }).finally(() => { samplingLocks = false; });
    }, 100);
    await Promise.all(Array.from({ length: clients }, async (_, i) => {
      const source = mode === 'independent accounts' ? i * 2 : 0;
      const destination = i * 2 + 1;
      async function pay(key: string) {
        const started = performance.now();
        const response = await fetch(origin + '/transfers', { method: 'POST', headers: {
          'content-type': 'application/json', authorization: 'Bearer ' + identities[source].token, 'idempotency-key': key,
        }, body: JSON.stringify({ sourceAccountId: accounts[source], destinationAccountId: accounts[destination],
          amountCents: '1', currency: 'USD' }) });
        const result = await response.json() as { id: string };
        latencies.push(performance.now() - started);
        assert.equal(response.status, 201);
        assert.ok(result.id);
        return result.id;
      }
      for (let n = 0; performance.now() < deadline; n++) {
        try {
          const key = randomUUID();
          const id = await pay(key);
          totalTransfers++;
          if (n % 100 === 0) {
            assert.equal(await pay(key), id);
            replays++;
          }
        } catch (error) {
          if (errors === 0) console.error(error);
          errors++;
          break;
        }
      }
    }));
    clearInterval(sampleLocks);
    const elapsed = (performance.now() - start) / 1000;
    latencies.sort((a, b) => a - b);
    console.log(JSON.stringify({ mode, requests: latencies.length, replays, errors,
      requestsPerSecond: Math.round(latencies.length / elapsed),
      p95Ms: Number(latencies[Math.ceil(latencies.length * 0.95) - 1]?.toFixed(2)), maxWaitingForLocks }));
    assert.equal(errors, 0);
    assert.equal(await verifyDatabase(owner), totalTransfers);
  }

  directory = await mkdtemp(join(tmpdir(), 'ledger-release-'));
  const file = join(directory, 'release.dump');
  async function dbCommand(name: string, database: string, args: string[]) {
    const url = urlFor(database);
    const password = decodeURIComponent(url.password);
    url.password = '';
    await run(name, ['--dbname', url.href, ...args], { env: { ...process.env, PGPASSWORD: password || process.env.PGPASSWORD } });
  }
  await dbCommand('pg_dump', dbName, ['--format=custom', '--file', file]);
  await root.query(`CREATE DATABASE "${restoredName}"`);
  await dbCommand('pg_restore', restoredName, ['--exit-on-error', '--no-owner', file]);
  const restored = new pg.Client({ connectionString: urlFor(restoredName).href });
  await restored.connect();
  try {
    assert.equal(await verifyDatabase(restored), totalTransfers);
  } finally {
    await restored.end();
  }
  console.log(JSON.stringify({ postedTransfers: totalTransfers, mismatches: 0, restored: true }));
} finally {
  await application?.close();
  await pool.end();
  await owner.end();
  try {
    await root.query(`DROP DATABASE IF EXISTS "${restoredName}" WITH (FORCE)`);
    await root.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } finally {
    await root.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
