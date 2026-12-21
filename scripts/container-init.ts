import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';

const password = process.env.LEDGER_PASSWORD;
const connectionString = process.env.DEMO_ADMIN_DATABASE_URL;
if (!connectionString || !password || !/^[a-f0-9]{48}$/.test(password)) {
  throw new Error('Initialize the local Docker environment with scripts/compose.sh.');
}
const owner = new pg.Client({ connectionString });
await owner.connect();
try {
  await owner.query('SELECT pg_advisory_lock(165017)');
  await owner.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ledger_runtime') THEN
      CREATE ROLE ledger_runtime NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ledger_app') THEN
      CREATE ROLE ledger_app LOGIN PASSWORD '${password}';
    END IF;
  END $$;
  GRANT ledger_runtime TO ledger_app;
  CREATE TABLE IF NOT EXISTS public.schema_versions(name text PRIMARY KEY, checksum text NOT NULL)`);
  const folder = new URL('../db/', import.meta.url);
  const migrations = (await readdir(folder)).filter(file => /^\d{3}_\w+\.sql$/.test(file)).sort();
  for (const name of migrations) {
    const sql = await readFile(new URL(name, folder), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const { rows: [applied] } = await owner.query('SELECT checksum FROM public.schema_versions WHERE name=$1',[name]);
    if (applied) {
      if (applied.checksum !== checksum) throw new Error('Applied migration changed: ' + name);
      continue;
    }
    // Each versioned file opens its own transaction. Record its checksum before commit.
    if (!/^COMMIT;\s*$/m.test(sql) || !sql.trimEnd().endsWith('COMMIT;')) throw new Error('Missing commit: ' + name);
    await owner.query(sql.trimEnd().slice(0,-7));
    await owner.query('INSERT INTO public.schema_versions VALUES ($1,$2)',[name,checksum]);
    await owner.query('COMMIT');
    console.log('Applied', name);
  }
  await import('./demo-web.js');
} finally {
  await owner.end();
}
