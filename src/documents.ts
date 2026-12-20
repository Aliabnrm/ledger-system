import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

type Snapshot = { rows?: unknown[] };
type Files = { pdf: Buffer; csv: Buffer | null };

function render(snapshot: Snapshot): Promise<Files> {
  const python = process.env.DOCUMENT_PYTHON ?? fileURLToPath(new URL('../.venv/bin/python', import.meta.url));
  const script = fileURLToPath(new URL('../scripts/render-document.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-I', script], {
      timeout: 30000, maxBuffer: 12 * 1024 * 1024, env: { LANG: 'en_US.UTF-8' },
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const files = JSON.parse(stdout);
        resolve({ pdf: Buffer.from(files.pdf, 'base64'), csv: files.csv ? Buffer.from(files.csv, 'base64') : null });
      } catch (e) { reject(e); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(snapshot));
  });
}

export async function processDocument(pool: Pool) {
  const { rows: [job] } = await pool.query('SELECT * FROM ledger.claim_document()');
  if (!job) return null;
  const ids = [job.job_id, job.token];
  const result = await pool.query<{ data: Snapshot | null }>('SELECT ledger.document_data($1,$2) AS data', ids);
  const data = result.rows[0].data;
  if (!data) return { outcome: 'expired' };
  let files: Files | undefined;
  let failure: string | null = null;
  if (data.rows && data.rows.length > 5000) failure = 'too_many_rows';
  else {
    try { files = await render(data); }
    catch { failure = 'render_failed'; }
  }
  const finished = await pool.query('SELECT ledger.finish_document($1,$2,$3,$4,$5) AS ok',
    [...ids, files?.pdf ?? null, files?.csv ?? null, failure]);
  return { jobId: job.job_id, outcome: !finished.rows[0].ok ? 'expired' : failure ?? 'ready' };
}
