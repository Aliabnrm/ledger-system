import pg from 'pg';

const connection = new pg.Client({ connectionString: process.env.DEMO_ADMIN_DATABASE_URL });
await connection.connect();
try {
  const result = await connection.query(`SELECT a.id, l.balance_cents FROM ledger.accounts a
    JOIN ledger.ledger_accounts l ON l.id = a.ledger_account_id WHERE a.id = ANY($1::uuid[])`,
  [[process.env.DEMO_ALICE, process.env.DEMO_BOB]]);
  for (const [name, id] of [['Alice', process.env.DEMO_ALICE], ['Bob', process.env.DEMO_BOB]]) {
    const cents = BigInt(result.rows.find(row => row.id === id).balance_cents);
    console.log(`${name}: $${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`);
  }
} finally {
  await connection.end();
}
