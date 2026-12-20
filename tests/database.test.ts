import { processDocument } from '../src/documents.js';
import { processReceipt } from '../src/receipts.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';

const { Client } = pg;
type ClientType = InstanceType<typeof Client>;
type Result = { id: string; outcome: 'posted' | 'rejected'; rejection_code: string | null };
type Command = {
  actor: string; key?: string; type: 'deposit' | 'transfer' | 'reversal' | 'refund';
  source?: string; destination?: string; amount?: string; original?: string; reason?: string;
};
const rootUrl = process.env.TEST_DATABASE_URL;
if (!rootUrl) throw new Error('Set TEST_DATABASE_URL to a local PostgreSQL admin connection. Tests create a separate temporary database.');
const database = `ledger_test_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(rootUrl);
databaseUrl.pathname = `/${database}`;
let root: ClientType;
let owner: ClientType;
let runtime: ClientType;
const extraClients: ClientType[] = [];
const backendPids = new WeakMap<ClientType, number>();
let admin: string, alice: string, bob: string;
let a: string, b: string, c: string;

async function client(asRuntime = false) {
  const connection = new Client({ connectionString: databaseUrl.toString() });
  await connection.connect();
  backendPids.set(connection, (await connection.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  await connection.query("SET statement_timeout = '8s'");
  if (asRuntime) await connection.query('SET ROLE ledger_runtime');
  extraClients.push(connection);
  return connection;
}
async function command(connection: ClientType, input: Command): Promise<Result> {
  const result = await connection.query('SELECT ledger.post_operation($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result', [
    input.actor, input.key ?? randomUUID(), input.type, input.source ?? null, input.destination ?? null,
    input.amount ?? null, input.original ?? null, input.reason ?? null, 'USD',
  ]);
  return result.rows[0].result;
}
async function transfer(amount = '3000', key = randomUUID(), connection = runtime) {
  return command(connection, { actor: alice, key, type: 'transfer', source: a, destination: b, amount });
}
async function balances(...ids: string[]) {
  const result = await owner.query(`SELECT a.id, l.balance_cents FROM ledger.accounts a
    JOIN ledger.ledger_accounts l ON l.id = a.ledger_account_id WHERE a.id = ANY($1::uuid[])`, [ids]);
  return ids.map(id => result.rows.find(row => row.id === id)?.balance_cents);
}
async function open(actor: string) {
  return (await runtime.query('SELECT ledger.open_account($1) AS id', [actor])).rows[0].id as string;
}
async function expectRollback(action: (connection: ClientType) => Promise<unknown>, message: string) {
  const connection = await client();
  await connection.query('BEGIN');
  try {
    await expect(action(connection)).rejects.toThrow(message);
  } finally { await connection.query('ROLLBACK'); }
}
// Observe a real blocking dependency, instead of relying on a guessed sleep duration.
async function waitUntilBlocked(connection: ClientType, blocker: ClientType) {
  const waitingPid = backendPids.get(connection);
  const blockerPid = backendPids.get(blocker);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = await owner.query('SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked', [waitingPid, blockerPid]);
    if (result.rows[0].blocked) return;
    await delay(10);
  }
  throw new Error('Expected database blocking dependency was not observed');
}

beforeAll(async () => {
  root = new Client({ connectionString: rootUrl });
  await root.connect();
  await root.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_runtime')
    THEN CREATE ROLE ledger_runtime NOLOGIN; END IF; END $$`);
  await root.query(`CREATE DATABASE ${database}`);
  owner = new Client({ connectionString: databaseUrl.toString() });
  await owner.connect();
  for (const name of ['001_schema', '002_integrity', '003_commands', '004_permissions', '005_account_reads', '006_sessions', '007_history', '008_operations', '009_receipts', '010_web', '011_identity', '012_dashboard', '013_recipients', '014_documents', '015_schedules', '016_holds', '017_finance', '018_security', '019_risk']) {
    await owner.query(await readFile(new URL(`../db/${name}.sql`, import.meta.url), 'utf8'));
  }
  runtime = new Client({ connectionString: databaseUrl.toString() });
  await runtime.connect();
  await runtime.query('SET ROLE ledger_runtime');
}, 20000);

beforeEach(async () => {
  const users = await owner.query(`INSERT INTO ledger.users(identity_subject,role)
    VALUES ($1,'admin'),($2,'customer'),($3,'customer') RETURNING id`, [randomUUID(), randomUUID(), randomUUID()]);
  [admin, alice, bob] = users.rows.map(row => row.id);
  a = await open(alice); b = await open(bob); c = await open(bob);
  expect((await command(runtime, { actor: admin, type: 'deposit', destination: a, amount: '10000' })).outcome).toBe('posted');
});

afterEach(async () => {
  for (const connection of extraClients.splice(0)) {
    await connection.query('ROLLBACK').catch(() => {});
    await connection.end();
  }
  const mismatch = await owner.query('SELECT * FROM ledger.balance_reconciliation WHERE stored_cents <> ledger_cents');
  expect(mismatch.rows).toEqual([]);
  const incomplete = await owner.query("SELECT id FROM ledger.operations WHERE outcome = 'building'");
  expect(incomplete.rows).toEqual([]);
});

afterAll(async () => {
  await runtime?.end();
  await owner?.end();
  if (root) {
    await root.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await root.end();
  }
});

describe('money and permissions', () => {
  test('deposit creates one journal and two entries with exact cents', async () => {
    expect(await balances(a, b)).toEqual(['10000', '0']);
    const result = await owner.query(`SELECT count(*) AS n, sum(e.amount_cents) AS amount FROM ledger.entries e
      JOIN ledger.journals j ON j.id=e.journal_id JOIN ledger.operations o ON o.id=j.operation_id
      WHERE o.destination_account_id=$1`, [a]);
    expect(result.rows[0]).toEqual({ n: '2', amount: '20000' });
  });
  test('transfer changes ownership while conserving total cash', async () => {
    const before = await owner.query("SELECT balance_cents FROM ledger.ledger_accounts WHERE kind='cash_asset'");
    expect((await transfer()).outcome).toBe('posted');
    expect(await balances(a, b)).toEqual(['7000', '3000']);
    const after = await owner.query("SELECT balance_cents FROM ledger.ledger_accounts WHERE kind='cash_asset'");
    expect(after.rows).toEqual(before.rows);
  });
  test('insufficient funds reject without any journal', async () => {
    const result = await transfer('10001');
    expect(result.rejection_code).toBe('insufficient_funds');
    expect((await owner.query('SELECT * FROM ledger.journals WHERE operation_id=$1', [result.id])).rows).toEqual([]);
    expect(await balances(a, b)).toEqual(['10000', '0']);
  });
  test('another customer cannot spend from Alice', async () => {
    const result = await command(runtime, { actor: bob, type: 'transfer', source: a, destination: b, amount: '100' });
    expect(result.rejection_code).toBe('forbidden');
    expect(await balances(a, b)).toEqual(['10000', '0']);
  });
  test('a customer cannot mint deposits or suspend an account', async () => {
    const result = await command(runtime, { actor: alice, type: 'deposit', destination: a, amount: '100' });
    expect(result.rejection_code).toBe('forbidden');
    await expect(runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','test')", [alice, a])).rejects.toThrow('forbidden');
  });
  test('unknown account and same-account transfer are rejected', async () => {
    expect((await command(runtime, { actor: alice, type: 'transfer', source: a, destination: randomUUID(), amount: '1' })).rejection_code).toBe('account_not_found');
    expect((await command(runtime, { actor: alice, type: 'transfer', source: a, destination: a, amount: '1' })).rejection_code).toBe('same_account');
  });
  test('suspension blocks incoming, outgoing transfers and deposits', async () => {
    await runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','investigation')", [admin, a]);
    expect((await transfer()).rejection_code).toBe('account_suspended');
    expect((await command(runtime, { actor: bob, type: 'transfer', source: b, destination: a, amount: '1' })).rejection_code).toBe('account_suspended');
    expect((await command(runtime, { actor: admin, type: 'deposit', destination: a, amount: '1' })).rejection_code).toBe('account_suspended');
    await runtime.query("SELECT ledger.set_account_status($1,$2,'active','resolved')", [admin, a]);
    expect((await transfer()).outcome).toBe('posted');
  });
  test.each(['0', '-1'])('invalid amount %s is rejected', async amount => {
    await expect(transfer(amount)).rejects.toThrow('invalid_request');
  });
  test('integer overflow returns a business rejection with no second deposit', async () => {
    const connection = await client(true);
    await connection.query('BEGIN');
    const cash = (await owner.query("SELECT balance_cents FROM ledger.ledger_accounts WHERE kind='cash_asset'")).rows[0].balance_cents;
    const amount = (9223372036854775807n - BigInt(cash)).toString();
    expect((await command(connection, { actor: admin, type: 'deposit', destination: a, amount })).outcome).toBe('posted');
    expect((await command(connection, { actor: admin, type: 'deposit', destination: a, amount: '1' })).rejection_code).toBe('balance_limit_exceeded');
    await connection.query('ROLLBACK');
  });
});

describe('idempotency and concurrency', () => {
  test('retry after a committed result returns the identical operation', async () => {
    const key = randomUUID();
    const first = await transfer('3000', key);
    expect(await transfer('3000', key)).toEqual(first);
    expect(await balances(a, b)).toEqual(['7000', '3000']);
    expect((await owner.query('SELECT count(*) AS n FROM ledger.journals WHERE operation_id=$1', [first.id])).rows[0].n).toBe('1');
    await expect(transfer('3001', key)).rejects.toThrow('idempotency_conflict');
  });
  test('a rejected key stays rejected after new funding', async () => {
    const key = randomUUID();
    const first = await transfer('10001', key);
    await command(runtime, { actor: admin, type: 'deposit', destination: a, amount: '1' });
    expect(await transfer('10001', key)).toEqual(first);
    expect((await transfer('10001')).outcome).toBe('posted');
  });
  test('two concurrent $80 transfers from $100 produce one success', async () => {
    const first = await client(true), second = await client(true);
    await first.query('BEGIN');
    const winner = await transfer('8000', randomUUID(), first);
    const pending = transfer('8000', randomUUID(), second);
    await waitUntilBlocked(second, first);
    await first.query('COMMIT');
    expect(winner.outcome).toBe('posted');
    expect((await pending).rejection_code).toBe('insufficient_funds');
    expect(await balances(a, b)).toEqual(['2000', '8000']);
  });
  test('a simultaneous duplicate waits and replays the winner', async () => {
    const first = await client(true), second = await client(true);
    const key = randomUUID();
    await first.query('BEGIN');
    const winner = await transfer('3000', key, first);
    const pending = transfer('3000', key, second);
    await waitUntilBlocked(second, first);
    await first.query('COMMIT');
    expect(await pending).toEqual(winner);
    expect(await balances(a, b)).toEqual(['7000', '3000']);
  });
  test('suspension that locks first makes the waiting transfer reject', async () => {
    const first = await client(true), second = await client(true);
    await first.query('BEGIN');
    await first.query("SELECT ledger.set_account_status($1,$2,'suspended','test')", [admin, a]);
    const pending = transfer('3000', randomUUID(), second);
    await waitUntilBlocked(second, first);
    await first.query('COMMIT');
    expect((await pending).rejection_code).toBe('account_suspended');
    expect(await balances(a, b)).toEqual(['10000', '0']);
  });
  test('rollback after posting discards both entries, balances and key', async () => {
    const connection = await client(true);
    const key = randomUUID();
    await connection.query('BEGIN');
    await transfer('3000', key, connection);
    await connection.query('ROLLBACK');
    expect(await balances(a, b)).toEqual(['10000', '0']);
    expect((await owner.query('SELECT id FROM ledger.operations WHERE actor_id=$1 AND idempotency_key=$2', [alice, key])).rows).toEqual([]);
    expect((await transfer('3000', key)).outcome).toBe('posted');
  });
});

describe('reversals', () => {
  test('reversal appends a journal and preserves the original posted transfer', async () => {
    const original = await transfer();
    const reverse = await command(runtime, { actor: admin, type: 'reversal', original: original.id, reason: 'requested correction' });
    expect(reverse.outcome).toBe('posted');
    expect(await balances(a, b)).toEqual(['10000', '0']);
    expect((await owner.query('SELECT outcome FROM ledger.operations WHERE id=$1', [original.id])).rows[0].outcome).toBe('posted');
  });
  test('spent funds prevent a reversal', async () => {
    const original = await transfer();
    await command(runtime, { actor: bob, type: 'transfer', source: b, destination: c, amount: '3000' });
    expect((await command(runtime, { actor: admin, type: 'reversal', original: original.id, reason: 'test' })).rejection_code).toBe('insufficient_funds');
    expect(await balances(a, b, c)).toEqual(['7000', '0', '3000']);
  });
  test('two reversals cannot both post even with enough funds for both', async () => {
    const original = await transfer();
    await command(runtime, { actor: admin, type: 'deposit', destination: b, amount: '3000' });
    const first = await client(true), second = await client(true);
    await first.query('BEGIN');
    const winner = await command(first, { actor: admin, type: 'reversal', original: original.id, reason: 'one' });
    const pending = command(second, { actor: admin, type: 'reversal', original: original.id, reason: 'two' });
    await waitUntilBlocked(second, first);
    await first.query('COMMIT');
    expect(winner.outcome).toBe('posted');
    expect((await pending).rejection_code).toBe('already_reversed');
    expect(await balances(a, b)).toEqual(['10000', '3000']);
  });
});

describe('database enforcement', () => {
  // Deliberately bypass the posting function as migration owner to probe constraints.
  async function malformed(connection: ClientType, mode: 'missing' | 'unequal' | 'wrong' | 'rejected') {
    const operation = (await connection.query(`INSERT INTO ledger.operations(actor_id,idempotency_key,request,type,
      source_account_id,destination_account_id,amount_cents,currency)
      VALUES ($1,$2,'{}','transfer',$3,$4,100,'USD') RETURNING id`, [alice, randomUUID(), a, b])).rows[0].id;
    if (mode !== 'missing') {
      const journal = (await connection.query("INSERT INTO ledger.journals(operation_id,currency) VALUES ($1,'USD') RETURNING id", [operation])).rows[0].id;
      await connection.query(`INSERT INTO ledger.entries(journal_id,ledger_account_id,side,amount_cents)
        SELECT $1,ledger_account_id,'debit',100 FROM ledger.accounts WHERE id=$2`, [journal, a]);
      await connection.query(`INSERT INTO ledger.entries(journal_id,ledger_account_id,side,amount_cents)
        SELECT $1,ledger_account_id,'credit',$3 FROM ledger.accounts WHERE id=$2`, [journal, mode === 'wrong' ? c : b, mode === 'unequal' ? '99' : '100']);
    }
    const outcome = mode === 'rejected' ? 'rejected' : 'posted';
    await connection.query('UPDATE ledger.operations SET outcome=$2,rejection_code=$3 WHERE id=$1', [operation, outcome, mode === 'rejected' ? 'test' : null]);
    await connection.query('INSERT INTO ledger.audit_events(actor_id,operation_id,action) VALUES ($1,$2,$3)', [alice, operation, outcome]);
    await connection.query('COMMIT');
  }
  test.each([
    ['missing', 'missing_or_invalid_journal'], ['unequal', 'entries_do_not_match_operation'],
    ['wrong', 'entries_do_not_match_operation'], ['rejected', 'rejected_operation_has_journal'],
  ] as const)('commit rejects %s accounting records', async (mode, message) => {
    await expectRollback(connection => malformed(connection, mode), message);
    expect(await balances(a, b, c)).toEqual(['10000', '0', '0']);
  });
  test('unfinished operations cannot commit', async () => {
    await expectRollback(async connection => {
      await connection.query(`INSERT INTO ledger.operations(actor_id,idempotency_key,request,type,amount_cents,currency)
        VALUES ($1,$2,'{}','deposit',100,'USD')`, [admin, randomUUID()]);
      await connection.query('COMMIT');
    }, 'unfinished_operation');
  });
  test('posted records, audits and account ownership cannot be changed', async () => {
    const result = await transfer();
    const entry = (await owner.query(`SELECT e.id FROM ledger.entries e JOIN ledger.journals j ON j.id=e.journal_id
      WHERE j.operation_id=$1 LIMIT 1`, [result.id])).rows[0].id;
    await expect(owner.query('UPDATE ledger.entries SET amount_cents=1 WHERE id=$1', [entry])).rejects.toThrow('immutable_record');
    await expect(owner.query('DELETE FROM ledger.entries WHERE id=$1', [entry])).rejects.toThrow('immutable_record');
    await expect(owner.query("UPDATE ledger.operations SET outcome='rejected',rejection_code='test' WHERE id=$1", [result.id])).rejects.toThrow('final_operation_is_immutable');
    await expect(owner.query('UPDATE ledger.audit_events SET detail=\'{}\' WHERE operation_id=$1', [result.id])).rejects.toThrow('immutable_record');
    await expect(owner.query('UPDATE ledger.accounts SET owner_id=$1 WHERE id=$2', [bob, a])).rejects.toThrow('account_identity_is_immutable');
    await expect(owner.query('TRUNCATE ledger.entries')).rejects.toThrow('immutable_record');
  });
  test('runtime role cannot write tables, read other users, or execute internal helpers', async () => {
    await expect(runtime.query('UPDATE ledger.ledger_accounts SET balance_cents=100000')).rejects.toThrow('permission denied');
    await expect(runtime.query('SELECT * FROM ledger.users')).rejects.toThrow('permission denied');
    await expect(runtime.query("INSERT INTO ledger.entries(journal_id,ledger_account_id,side,amount_cents) VALUES ($1,$2,'credit',1)", [randomUUID(), randomUUID()])).rejects.toThrow('permission denied');
    await expect(runtime.query('SELECT ledger.validate_operation($1)', [randomUUID()])).rejects.toThrow('permission denied');
  });
  test('reconciliation detects owner-induced balance corruption', async () => {
    const connection = await client();
    await connection.query('BEGIN');
    await connection.query(`UPDATE ledger.ledger_accounts SET balance_cents=balance_cents+1
      WHERE id=(SELECT ledger_account_id FROM ledger.accounts WHERE id=$1)`, [a]);
    const result = await connection.query('SELECT * FROM ledger.balance_reconciliation WHERE stored_cents <> ledger_cents');
    expect(result.rows).toHaveLength(1);
    expect(BigInt(result.rows[0].stored_cents) - BigInt(result.rows[0].ledger_cents)).toBe(1n);
    await connection.query('ROLLBACK');
  });
});

describe('transfer HTTP API', () => {
  test('accounts start at zero, reflect transfers, and enforce read permissions', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'bob', id: bob }, { token: 'admin', id: admin }]);
    const headers = { authorization: 'Bearer alice' };
    try {
      const anonymous = await app.inject({ method: 'POST', url: '/accounts', payload: {} });
      expect(anonymous.statusCode).toBe(401);
      const override = await app.inject({ method: 'POST', url: '/accounts', headers, payload: { ownerId: bob } });
      expect(override.statusCode).toBe(400);
      const created = await app.inject({ method: 'POST', url: '/accounts', headers, payload: {} });
      expect(created.statusCode).toBe(201);
      const { id } = created.json();
      const url = `/accounts/${id}`;
      expect(created.headers.location).toBe(url);
      const get = (token: string, path = url) => app.inject({ url: path, headers: { authorization: `Bearer ${token}` } });
      const initial = await get('alice');
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toEqual({ id, status: 'active', currency: 'USD', balanceCents: '0', heldCents: '0', availableCents: '0' });
      const hidden = await get('bob');
      const missing = await get('bob', `/accounts/${randomUUID()}`);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json()).toEqual(missing.json());
      expect((await get('admin')).statusCode).toBe(200);
      const transfer = await app.inject({
        method: 'POST', url: '/transfers', headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: { sourceAccountId: a, destinationAccountId: id, amountCents: '100', currency: 'USD' },
      });
      expect(transfer.statusCode).toBe(201);
      expect((await get('alice')).json().balanceCents).toBe('100');
      expect((await get('alice', '/accounts/invalid')).statusCode).toBe(400);
    } finally {
      await app.close();
      await pool.end();
    }
  });

  test('posts, safely replays, rejects conflicting retry, and enforces authentication and ownership', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'alice-demo-token', id: alice }, { token: 'bob-demo-token', id: bob }]);
    const body = { sourceAccountId: a, destinationAccountId: b, amountCents: '3000', currency: 'USD' };
    const headers = { authorization: 'Bearer alice-demo-token', 'idempotency-key': 'http-retry-1' };
    try {
      const first = await app.inject({ method: 'POST', url: '/transfers', headers, payload: body });
      expect(first.statusCode).toBe(201);
      expect(first.json().outcome).toBe('posted');
      const retry = await app.inject({ method: 'POST', url: '/transfers', headers, payload: body });
      expect(retry.statusCode).toBe(201);
      expect(retry.json()).toEqual(first.json());
      expect(await balances(a, b)).toEqual(['7000', '3000']);
      const changed = await app.inject({ method: 'POST', url: '/transfers', headers, payload: { ...body, amountCents: '3001' } });
      expect(changed.statusCode).toBe(409);
      const unauthorized = await app.inject({ method: 'POST', url: '/transfers', payload: body });
      expect(unauthorized.statusCode).toBe(401);
      const forbidden = await app.inject({ method: 'POST', url: '/transfers', headers: {
        authorization: 'Bearer bob-demo-token', 'idempotency-key': 'bob-attempt',
      }, payload: body });
      expect(forbidden.statusCode).toBe(403);
      const insufficient = await app.inject({ method: 'POST', url: '/transfers', headers: {
        ...headers, 'idempotency-key': 'too-much',
      }, payload: { ...body, amountCents: '7001' } });
      expect(insufficient.statusCode).toBe(422);
      expect(insufficient.json().rejectionCode).toBe('insufficient_funds');
      const invalid = await app.inject({ method: 'POST', url: '/transfers', headers: {
        ...headers, 'idempotency-key': 'bad-amount',
      }, payload: { ...body, amountCents: 10 } });
      expect(invalid.statusCode).toBe(400);
      expect(await balances(a, b)).toEqual(['7000', '3000']);
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe('password sessions and account authorization', () => {
  test('separates identities, denies overrides and rejects revoked and expired tokens', async () => {
    const { passwordHash } = await import('../src/auth.js');
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [], false);
    const password = randomUUID();
    try {
      for (const [name, user] of [['alice', alice], ['bob', bob], ['admin', admin]]) {
        const salt = Buffer.from(randomUUID().replaceAll('-', ''), 'hex');
        await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)',
          [user, name, salt, await passwordHash(password, salt)]);
      }
      const login = (username: string, secret: string = password) => app.inject({
        method: 'POST', url: '/sessions', payload: { username, password: secret },
      });
      const invalid = await login('alice', 'wrong');
      expect(invalid.statusCode).toBe(401);
      expect((await login('unknown')).json()).toEqual(invalid.json());
      async function signIn(name: string) {
        const result = await login(name);
        expect(result.statusCode).toBe(201);
        return { authorization: 'Bearer ' + result.json().token };
      }
      const first = await signIn('alice');
      const profile = await app.inject({ url: '/sessions/current', headers: first });
      expect(profile.json()).toEqual({ id: alice, role: 'customer', username: 'alice' });
      expect((await app.inject({ url: '/sessions/current' })).statusCode).toBe(401);
      const second = await signIn('bob');
      const auditor = await signIn('admin');
      const list = (headers: typeof first) => app.inject({ url: '/accounts', headers });
      expect((await list(first)).json().accounts.map((row: {id: string}) => row.id)).toEqual([a]);
      expect((await list(second)).json().accounts).toHaveLength(2);
      expect((await app.inject({ url: '/accounts/' + a, headers: second })).statusCode).toBe(404);
      expect((await app.inject({ url: '/accounts/' + a, headers: auditor })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/accounts', headers: auditor, payload: {} })).statusCode).toBe(403);
      const denied = await app.inject({ method: 'POST', url: '/transfers',
        headers: { ...auditor, 'idempotency-key': randomUUID() },
        payload: { sourceAccountId: a, destinationAccountId: b, amountCents: '1', currency: 'USD' } });
      expect(denied.statusCode).toBe(403);
      expect((await owner.query('SELECT id FROM ledger.journals WHERE operation_id=$1', [denied.json().id])).rows).toEqual([]);
      expect(await balances(a, b)).toEqual(['10000', '0']);
      expect((await app.inject({ method: 'DELETE', url: '/sessions/current', headers: first })).statusCode).toBe(204);
      expect((await list(first)).statusCode).toBe(401);
      await owner.query('UPDATE ledger.sessions SET expires_at=now() WHERE user_id=$1', [bob]);
      expect((await list(second)).statusCode).toBe(401);
      expect((await list(auditor)).statusCode).toBe(200);
      await expect(pool.query('SELECT * FROM ledger.credentials')).rejects.toThrow('permission denied');
    } finally {
      await app.close();
      await pool.end();
    }
  }, 15000);
});

describe('funding and account controls', () => {
  test('a transfer that locks first commits before suspension takes effect', async () => {
    const first = await client(true);
    const second = await client(true);
    await first.query('BEGIN');
    const result = await transfer('3000', randomUUID(), first);
    const pending = second.query("SELECT ledger.set_account_status($1,$2,'suspended','review')", [admin, a]);
    await waitUntilBlocked(second, first);
    await first.query('COMMIT');
    await pending;
    expect(result.outcome).toBe('posted');
    expect((await transfer()).rejection_code).toBe('account_suspended');
    expect(await balances(a, b)).toEqual(['7000', '3000']);
  });

  test('HTTP deposit retry posts once and conserves cash through a transfer', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'admin', id: admin }, { token: 'bob', id: bob }], false);
    const cash = async () => BigInt((await owner.query(
      "SELECT balance_cents FROM ledger.ledger_accounts WHERE kind='cash_asset'")).rows[0].balance_cents);
    const initial = await cash();
    const headers = { authorization: 'Bearer admin', 'idempotency-key': randomUUID() };
    const deposit = { destinationAccountId: b, amountCents: '10000', currency: 'USD' };
    const send = (payload: object) => app.inject({ method: 'POST', url: '/deposits', headers, payload });
    try {
      const first = await send(deposit);
      expect(first.statusCode).toBe(201);
      expect((await send(deposit)).json()).toEqual(first.json());
      expect((await send({ ...deposit, amountCents: '10001' })).statusCode).toBe(409);
      expect((await send({ ...deposit, sourceAccountId: a })).statusCode).toBe(400);
      expect((await send({ ...deposit, destinationAccountId: 'invalid' })).statusCode).toBe(400);
      expect((await owner.query('SELECT id FROM ledger.journals WHERE operation_id=$1', [first.json().id])).rows).toHaveLength(1);
      const audit = await owner.query('SELECT actor_id, action, created_at FROM ledger.audit_events WHERE operation_id=$1', [first.json().id]);
      expect(audit.rows).toEqual([{ actor_id: admin, action: 'posted', created_at: expect.any(Date) }]);
      const payment = await app.inject({ method: 'POST', url: '/transfers',
        headers: { authorization: 'Bearer bob', 'idempotency-key': randomUUID() },
        payload: { sourceAccountId: b, destinationAccountId: c, amountCents: '3000', currency: 'USD' } });
      expect(payment.statusCode).toBe(201);
      expect(await balances(b, c)).toEqual(['7000', '3000']);
      expect(await cash() - initial).toBe(10000n);
    } finally {
      await app.close();
      await pool.end();
    }
  });

  test('HTTP status changes require admin and a reason, block money and preserve reads', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'admin', id: admin }, { token: 'alice', id: alice }, { token: 'bob', id: bob }], false);
    const patch = (token: string, status: string, reason: string, id = a) => app.inject({
      method: 'PATCH', url: '/accounts/' + id + '/status', headers: { authorization: 'Bearer ' + token },
      payload: { status, reason },
    });
    const deposit = (token: string, destinationAccountId = a) => app.inject({ method: 'POST', url: '/deposits',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': randomUUID() },
      payload: { destinationAccountId, amountCents: '100', currency: 'USD' } });
    try {
      expect((await deposit('alice')).statusCode).toBe(403);
      expect((await deposit('admin', randomUUID())).json().rejectionCode).toBe('account_not_found');
      expect((await patch('alice', 'suspended', 'test')).statusCode).toBe(403);
      expect((await patch('admin', 'suspended', '  \t')).statusCode).toBe(400);
      expect((await patch('admin', 'closed', 'test')).statusCode).toBe(400);
      expect((await patch('admin', 'active', 'test', randomUUID())).statusCode).toBe(404);
      expect((await patch('admin', 'active', 'test', 'bad-id')).statusCode).toBe(400);
      expect((await patch('admin', 'suspended', 'review')).statusCode).toBe(200);
      expect((await deposit('admin')).json().rejectionCode).toBe('account_suspended');
      for (const [token, sourceAccountId, destinationAccountId] of [['alice', a, b], ['bob', b, a]]) {
        const response = await app.inject({ method: 'POST', url: '/transfers',
          headers: { authorization: 'Bearer ' + token, 'idempotency-key': randomUUID() },
          payload: { sourceAccountId, destinationAccountId, amountCents: '1', currency: 'USD' } });
        expect(response.statusCode).toBe(422);
        expect(response.json().rejectionCode).toBe('account_suspended');
      }
      const read = await app.inject({ url: '/accounts/' + a, headers: { authorization: 'Bearer alice' } });
      expect(read.json()).toMatchObject({ status: 'suspended', balanceCents: '10000' });
      expect((await patch('admin', 'active', 'cleared')).statusCode).toBe(200);
      const events = await owner.query(`SELECT actor_id, detail FROM ledger.audit_events
        WHERE account_id=$1 AND action='status_changed' ORDER BY created_at`, [a]);
      expect(events.rows).toEqual([
        { actor_id: admin, detail: { previous: 'active', next: 'suspended', reason: 'review' } },
        { actor_id: admin, detail: { previous: 'suspended', next: 'active', reason: 'cleared' } },
      ]);
      expect((await deposit('admin')).statusCode).toBe(201);
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe('history and reversal HTTP API', () => {
  function historyApp() {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'bob', id: bob }, { token: 'admin', id: admin }], false);
    const read = (token: string, url: string) => app.inject({ url, headers: { authorization: 'Bearer ' + token } });
    const reverse = (token: string, id: string, key = randomUUID(), reason = 'Correction') => app.inject({
      method: 'POST', url: '/transfers/' + id + '/reversals', payload: { reason },
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': key },
    });
    return { read, reverse, async close() { await app.close(); await pool.end(); } };
  }

  test('filters history, preserves timestamp ties and hides rejected attempts from other customers', async () => {
    const api = historyApp();
    const path = '/accounts/' + a + '/operations';
    try {
      await owner.query("ALTER TABLE ledger.operations ALTER COLUMN created_at SET DEFAULT '2025-01-01 00:00:00.123456+00'");
      const payments = [await transfer('2500'), await transfer('2000'), await transfer('1500')];
      const failed = await transfer('999999');
      const query = '?type=transfer&status=posted&from=2025-01-01T00:00:00Z&to=2025-01-02T00:00:00Z&minCents=1500&maxCents=2500&limit=2';
      const first = await api.read('alice', path + query);
      expect(first.statusCode).toBe(200);
      const next = await api.read('alice', path + query + '&cursor=' + first.json().nextCursor);
      const expectedIds = payments.map(payment => payment.id).sort().reverse();
      expect(first.json().operations.map((item: {id: string}) => item.id)).toEqual(expectedIds.slice(0, 2));
      expect(next.json().operations.map((item: {id: string}) => item.id)).toEqual(expectedIds.slice(2));
      expect(next.json().nextCursor).toBeNull();
      expect((await api.read('alice', path + '?type=reversal')).json()).toEqual({ operations: [], nextCursor: null });
      expect((await api.read('alice', path + '?minCents=2001&maxCents=2500')).json().operations.map((item: {id: string}) => item.id)).toEqual([payments[0].id]);
      expect((await api.read('alice', path + '?minCents=3&maxCents=1')).statusCode).toBe(400);
      expect((await api.read('alice', path + '?cursor=' + randomUUID())).statusCode).toBe(400);
      expect((await api.read('bob', path)).statusCode).toBe(404);
      expect((await api.read('bob', '/accounts/' + b + '/operations?status=rejected')).json().operations).toEqual([]);
      expect((await api.read('bob', '/operations/' + failed.id)).statusCode).toBe(404);
      expect((await api.read('alice', '/operations/' + failed.id)).json()).toMatchObject({ status: 'rejected', entries: [] });
    } finally {
      await owner.query('ALTER TABLE ledger.operations ALTER COLUMN created_at SET DEFAULT clock_timestamp()');
      await api.close();
    }
  });

  test('shows scoped accounting details and appends one full reversal with a linked journal', async () => {
    const api = historyApp();
    try {
      const completed = await transfer();
      const path = '/operations/' + completed.id;
      const aliceDetail = (await api.read('alice', path)).json();
      const bobDetail = (await api.read('bob', path)).json();
      const adminDetail = (await api.read('admin', path)).json();
      expect(aliceDetail.entries).toMatchObject([{ accountId: a, side: 'debit', amountCents: '3000' }]);
      expect(bobDetail.entries).toMatchObject([{ accountId: b, side: 'credit', amountCents: '3000' }]);
      expect(adminDetail.entries).toHaveLength(2);
      expect((await api.reverse('alice', completed.id)).statusCode).toBe(403);
      const key = randomUUID();
      const reversed = await api.reverse('admin', completed.id, key);
      expect(reversed.statusCode).toBe(201);
      expect((await api.reverse('admin', completed.id, key)).json()).toEqual(reversed.json());
      expect((await api.reverse('admin', completed.id, key, 'Different reason')).statusCode).toBe(409);
      expect((await api.reverse('admin', completed.id)).json().rejectionCode).toBe('already_reversed');
      const original = (await api.read('admin', path)).json();
      expect(original).toMatchObject({ status: 'posted', journalId: adminDetail.journalId, reversalId: reversed.json().id });
      expect(original.entries).toEqual(adminDetail.entries);
      const reversal = (await api.read('admin', '/operations/' + reversed.json().id)).json();
      expect(reversal).toMatchObject({ type: 'reversal', originalId: completed.id, reason: 'Correction', status: 'posted' });
      expect(reversal.journalId).not.toBe(original.journalId);
      expect(await balances(a, b)).toEqual(['10000', '0']);
      const deposit = await command(runtime, { actor: admin, type: 'deposit', amount: '1', destination: a });
      const rejected = await transfer('999999');
      for (const id of [deposit.id, rejected.id, randomUUID()]) {
        expect((await api.reverse('admin', id)).json().rejectionCode).toBe('invalid_original');
      }
      const spent = await transfer();
      await command(runtime, { actor: bob, type: 'transfer', source: b, destination: c, amount: '3000' });
      const refused = await api.reverse('admin', spent.id);
      expect(refused.statusCode).toBe(422);
      expect(refused.json().rejectionCode).toBe('insufficient_funds');
      expect((await api.read('admin', '/operations/' + refused.json().id)).json().entries).toEqual([]);
    } finally {
      await api.close();
    }
  });
});

describe('HTTP payment recovery and operations', () => {
  function recoveryApp() {
    const pool = new pg.Pool({ connectionString: databaseUrl.toString(), application_name: 'recovery-test',
      options: '-c role=ledger_runtime -c statement_timeout=8000' });
    const app = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'admin', id: admin }], false);
    const path = '/transfers';
    const payload = (amountCents: string) => ({ sourceAccountId: a, destinationAccountId: b, amountCents, currency: 'USD' });
    const headers = (key: string) => ({ authorization: 'Bearer alice', 'idempotency-key': key });
    const send = (amount: string, key: string) => app.inject({ method: 'POST', url: path, headers: headers(key), payload: payload(amount) });
    return { app, send, path, payload, headers, async close() { await app.close(); await pool.end(); } };
  }

  async function blockedWorkers(blocker: ClientType, minimum: number) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const { rows } = await owner.query(`WITH RECURSIVE waiters(pid) AS (
          SELECT $1::int UNION
          SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
          WHERE a.datname = current_database() AND a.application_name = 'recovery-test'
        )
        SELECT pid FROM waiters WHERE pid <> $1`, [backendPids.get(blocker)]);
      if (rows.length >= minimum) return rows;
      await delay(10);
    }
    throw new Error('Payment did not reach the expected lock');
  }

  test('HTTP contenders for $100 leave $20, and duplicate requests share a journal', async () => {
    const api = recoveryApp();
    const blocker = await client();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM ledger.accounts WHERE id=$1 FOR UPDATE', [a]);
      const first = api.send('8000', 'concurrent-1');
      const second = api.send('8000', 'concurrent-2');
      const duplicate = api.send('8000', 'concurrent-1');
      await blockedWorkers(blocker, 3);
      await blocker.query('COMMIT');
      const [one, two, replay] = await Promise.all([first, second, duplicate]);
      expect([one.statusCode, two.statusCode].sort()).toEqual([201, 422]);
      expect(replay.json()).toEqual(one.json());
      expect(await balances(a, b)).toEqual(['2000', '8000']);
      const { rows } = await owner.query(`SELECT j.id FROM ledger.journals j JOIN ledger.operations o ON o.id=j.operation_id
        WHERE o.actor_id=$1 AND o.idempotency_key IN ('concurrent-1','concurrent-2')`, [alice]);
      expect(rows).toHaveLength(1);
    } finally {
      await blocker.query('ROLLBACK');
      await api.close();
    }
  });

  test('an interrupted backend after the debit rolls back and the same key can post', async () => {
    const api = recoveryApp();
    const blocker = await client();
    try {
      await owner.query(`CREATE FUNCTION ledger.test_after_debit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.side = 'debit' THEN PERFORM pg_advisory_xact_lock(932424); END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER z_test_after_debit AFTER INSERT ON ledger.entries
        FOR EACH ROW EXECUTE FUNCTION ledger.test_after_debit()`);
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(932424)');
      const pending = api.send('3000', 'interrupted');
      const [worker] = await blockedWorkers(blocker, 1);
      await owner.query('SELECT pg_terminate_backend($1)', [worker.pid]);
      const failed = await pending;
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error).toBe('transfer_result_unknown');
      const fresh = await client();
      const { rows } = await fresh.query('SELECT id FROM ledger.operations WHERE actor_id=$1 AND idempotency_key=$2', [alice, 'interrupted']);
      expect(rows).toEqual([]);
      expect(await balances(a, b)).toEqual(['10000', '0']);
      await blocker.query('ROLLBACK');
      await owner.query('DROP TRIGGER z_test_after_debit ON ledger.entries');
      expect((await api.send('3000', 'interrupted')).statusCode).toBe(201);
      expect(await balances(a, b)).toEqual(['7000', '3000']);
    } finally {
      await blocker.query('ROLLBACK');
      await api.close();
      await owner.query('DROP TRIGGER IF EXISTS z_test_after_debit ON ledger.entries; DROP FUNCTION IF EXISTS ledger.test_after_debit()');
    }
  });

  test('an explicitly aborted transaction retries with the same key', async () => {
    const api = recoveryApp();
    try {
      await owner.query(`CREATE SEQUENCE ledger.test_attempt;
        CREATE FUNCTION ledger.test_retry() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.side='debit' AND nextval('ledger.test_attempt')=1 THEN
            RAISE EXCEPTION 'test serialization failure' USING ERRCODE='40001';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER z_test_retry AFTER INSERT ON ledger.entries FOR EACH ROW EXECUTE FUNCTION ledger.test_retry()`);
      expect((await api.send('3000', 'automatic-retry')).statusCode).toBe(201);
      expect((await owner.query('SELECT last_value FROM ledger.test_attempt')).rows[0].last_value).toBe('2');
      expect(await balances(a, b)).toEqual(['7000', '3000']);
    } finally {
      await api.close();
      await owner.query('DROP TRIGGER IF EXISTS z_test_retry ON ledger.entries; DROP FUNCTION IF EXISTS ledger.test_retry(); DROP SEQUENCE IF EXISTS ledger.test_attempt');
    }
  });

  test('a real HTTP connection lost after commit recovers the original payment', async () => {
    const api = recoveryApp();
    let operationId: string | undefined;
    api.app.addHook('onSend', async (request, reply, body) => {
      if (request.headers['idempotency-key'] === 'lost-response' && !operationId) {
        operationId = JSON.parse(String(body)).id;
        reply.hijack();
        reply.raw.destroy();
      }
      return body;
    });
    try {
      const origin = await api.app.listen({ host: '127.0.0.1', port: 0 });
      await expect(fetch(origin + api.path, { method: 'POST',
        headers: { ...api.headers('lost-response'), 'content-type': 'application/json' },
        body: JSON.stringify(api.payload('3000')),
      })).rejects.toThrow();
      expect(operationId).toBeTruthy();
      const replay = await api.send('3000', 'lost-response');
      expect(replay.statusCode).toBe(201);
      expect(replay.json().id).toBe(operationId);
      expect(await balances(a, b)).toEqual(['7000', '3000']);
    } finally {
      await api.close();
    }
  });

  test('admins can trace an operation and identify a one-cent discrepancy', async () => {
    const api = recoveryApp();
    const authorization = { authorization: 'Bearer admin' };
    const report = () => api.app.inject({ url: '/admin/reconciliation', headers: authorization });
    try {
      expect((await report()).json()).toEqual({ mismatchCount: 0, mismatches: [] });
      for (const url of ['/admin/audit', '/admin/reconciliation']) {
        expect((await api.app.inject({ url, headers: { authorization: 'Bearer alice' } })).statusCode).toBe(403);
      }
      const posted = await api.send('3000', 'audit-example');
      expect(posted.headers['x-request-id']).toBeTruthy();
      const operationId = posted.json().id;
      const audit = await api.app.inject({ url: '/admin/audit?operationId=' + operationId, headers: authorization });
      expect(audit.json().events).toMatchObject([{ operationId, actorId: alice, action: 'posted' }]);
      await owner.query(`UPDATE ledger.ledger_accounts SET balance_cents=balance_cents+1
        WHERE id=(SELECT ledger_account_id FROM ledger.accounts WHERE id=$1)`, [a]);
      try {
        expect((await report()).json()).toMatchObject({
          mismatchCount: 1, mismatches: [{ accountId: a, storedCents: '7001', ledgerCents: '7000' }],
        });
      } finally {
        await owner.query(`UPDATE ledger.ledger_accounts SET balance_cents=balance_cents-1
          WHERE id=(SELECT ledger_account_id FROM ledger.accounts WHERE id=$1)`, [a]);
      }
    } finally {
      await api.close();
    }
  });
});

test('generated deposits, transfers and reversals agree with an independent balance model', async () => {
  const seed = process.env.PAYMENT_TEST_SEED ? Number(process.env.PAYMENT_TEST_SEED) : undefined;
  const path = process.env.PAYMENT_TEST_PATH;
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    action: fc.constantFrom('deposit', 'transfer', 'reverse'),
    amount: fc.integer({ min: 1, max: 18000 }),
    direction: fc.boolean(),
    reference: fc.nat({ max: 20 }),
  }), { minLength: 8, maxLength: 20 }), async operations => {
    await runtime.query('BEGIN');
    const model = [10000, 0];
    const accounts = [a, b];
    const users = [alice, bob];
    const posted: { id: string; source: number; amount: number; reversed: boolean }[] = [];
    try {
      for (const operation of operations) {
        const source = operation.direction ? 0 : 1;
        const destination = 1 - source;
        const amount = operation.amount;
        if (operation.action === 'deposit') {
          const result = await command(runtime, { actor: admin, type: 'deposit', destination: accounts[destination], amount: String(amount) });
          expect(result.outcome).toBe('posted');
          model[destination] += amount;
        } else if (operation.action === 'transfer') {
          const result = await command(runtime, { actor: users[source], type: 'transfer', source: accounts[source],
            destination: accounts[destination], amount: String(amount) });
          if (model[source] < amount) {
            expect(result.rejection_code).toBe('insufficient_funds');
          } else {
            expect(result.outcome).toBe('posted');
            model[source] -= amount;
            model[destination] += amount;
            posted.push({ id: result.id, source, amount, reversed: false });
          }
        } else {
          const original = posted[operation.reference % posted.length];
          if (!original) continue;
          const recipient = 1 - original.source;
          const result = await command(runtime, { actor: admin, type: 'reversal', original: original.id, reason: 'model test' });
          if (original.reversed) {
            expect(result.rejection_code).toBe('already_reversed');
          } else if (model[recipient] < original.amount) {
            expect(result.rejection_code).toBe('insufficient_funds');
          } else {
            expect(result.outcome).toBe('posted');
            original.reversed = true;
            model[recipient] -= original.amount;
            model[original.source] += original.amount;
          }
        }
        const { rows } = await runtime.query('SELECT (ledger.read_account($1,$2)).balance_cents AS balance', [admin, a]);
        const second = await runtime.query('SELECT (ledger.read_account($1,$2)).balance_cents AS balance', [admin, b]);
        expect([rows[0].balance, second.rows[0].balance]).toEqual(model.map(String));
      }
      // Check the deferred financial constraints before discarding this generated example.
      await runtime.query('SET CONSTRAINTS ALL IMMEDIATE');
      expect((await runtime.query('SELECT ledger.reconciliation_count() AS count')).rows[0].count).toBe(0);
    } finally {
      await runtime.query('ROLLBACK');
    }
  }), { numRuns: 30, seed, path });
}, 15000);

describe('receipt recovery', () => {
  let pool: pg.Pool;
  beforeEach(async () => {
    // Other tests share this disposable database. Make only this case's new events eligible.
    await owner.query("UPDATE ledger.receipt_outbox SET available_at='infinity' WHERE completed_at IS NULL");
    pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
  });
  afterEach(async () => { await pool.end(); });

  async function expire(eventId: string) {
    await owner.query('UPDATE ledger.receipt_outbox SET available_at=now() WHERE event_id=$1', [eventId]);
  }

  test('rollback and rejection create no jobs, replaying a payment queues one receipt', async () => {
    const tx = await client(true);
    await tx.query('BEGIN');
    const cancelled = await transfer('3000', randomUUID(), tx);
    await tx.query('ROLLBACK');
    const denied = await transfer('10001');
    const key = randomUUID();
    const payment = await transfer('3000', key);
    expect(await transfer('3000', key)).toEqual(payment);
    const ids = [cancelled.id, denied.id, payment.id];
    const events = await owner.query('SELECT operation_id FROM ledger.receipt_outbox WHERE operation_id=ANY($1)', [ids]);
    expect(events.rows).toEqual([{ operation_id: payment.id }]);
    expect((await processReceipt(pool))?.outcome).toBe('completed');
    expect(await processReceipt(pool)).toBeNull();
    expect(await balances(a, b)).toEqual(['7000', '3000']);
  });

  test.each([false, true])('worker disconnects before acknowledgement (saved = %s), retry leaves one receipt', async saved => {
    const payment = await transfer();
    const worker = new Client({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    await worker.connect();
    const { rows: [job] } = await worker.query('SELECT * FROM ledger.claim_receipt()');
    const ids = [job.event_id, job.claim_id];
    if (saved) await worker.query('SELECT ledger.issue_receipt($1,$2)', ids);
    await worker.end();
    const snapshot = async () => (await owner.query(
      'SELECT event_id, issued_at::text FROM ledger.receipts WHERE event_id=$1', [job.event_id])).rows;
    const before = await snapshot();
    expect(before).toHaveLength(saved ? 1 : 0);
    expect(await processReceipt(pool)).toBeNull();
    await expire(job.event_id);
    expect(await processReceipt(pool)).toMatchObject({ outcome: 'completed', attempt: 2 });
    expect((await pool.query('SELECT ledger.finish_receipt($1,$2,NULL) AS ok', ids)).rows[0].ok).toBe(false);
    const after = await snapshot();
    expect(after).toHaveLength(1);
    if (saved) expect(after).toEqual(before);
    expect(await balances(a, b)).toEqual(['7000', '3000']);
    const entries = await owner.query(`SELECT e.side, e.amount_cents FROM ledger.journals j
      JOIN ledger.entries e ON e.journal_id=j.id WHERE j.operation_id=$1 ORDER BY e.side`, [payment.id]);
    expect(entries.rows).toEqual([{ side: 'credit', amount_cents: '3000' }, { side: 'debit', amount_cents: '3000' }]);
  });

  test('workers skip locked rows and admin can recover a failed receipt without repeating a payment', async () => {
    const first = await transfer();
    const second = await transfer();
    const lock = await client(true);
    await lock.query('BEGIN');
    const job = (await lock.query('SELECT * FROM ledger.claim_receipt()')).rows[0];
    const other = await processReceipt(pool);
    expect(other?.outcome).toBe('completed');
    expect(other?.eventId).not.toBe(job.event_id);
    await lock.query('ROLLBACK');
    const api = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'admin', id: admin }], false);
    const adminHeaders = { authorization: 'Bearer admin' };
    const customer = { authorization: 'Bearer alice' };
    try {
      await owner.query(`CREATE FUNCTION ledger.simulate_disk_error() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'test write failure'; END $$;
        CREATE TRIGGER simulate_failure BEFORE INSERT ON ledger.receipts FOR EACH ROW
          EXECUTE FUNCTION ledger.simulate_disk_error()`);
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          expect(await processReceipt(pool)).toMatchObject({ outcome: 'error', attempt });
          expect(await processReceipt(pool)).toBeNull();
          await expire(job.event_id);
        }
      } finally {
        await owner.query('DROP TRIGGER simulate_failure ON ledger.receipts; DROP FUNCTION ledger.simulate_disk_error()');
      }
      const url = '/admin/receipts/failed';
      expect((await api.inject({ url, headers: customer })).statusCode).toBe(403);
      const failed = (await api.inject({ url, headers: adminHeaders })).json().events;
      expect(failed).toMatchObject([{ operationId: first.id, attempts: 5, lastError: 'receipt_write_failed' }]);
      const retry = '/admin/receipts/' + job.event_id + '/retry';
      expect((await api.inject({ method: 'POST', url: retry, headers: customer })).statusCode).toBe(403);
      expect((await api.inject({ method: 'POST', url: retry, headers: adminHeaders })).statusCode).toBe(202);
      expect((await api.inject({ method: 'POST', url: retry, headers: adminHeaders })).statusCode).toBe(404);
      expect((await processReceipt(pool))?.outcome).toBe('completed');
      for (const id of [first.id, second.id]) {
        const receipt = await api.inject({ url: '/operations/' + id + '/receipt', headers: customer });
        expect(receipt.json()).toMatchObject({ operationId: id, amountCents: '3000' });
      }
      expect(await balances(a, b)).toEqual(['4000', '6000']);
    } finally { await api.close(); }
  });
});

describe('self-service identity', () => {
  test('one confirmation funds one wallet, reset revokes sessions and blocks stale login checks', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    const codes: string[] = [];
    const app = buildApp(pool, [], false, { sandbox: true, deliver: async (_, __, code) => { codes.push(code); } });
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const email = 'First@example.org';
    const username = 'first_customer';
    const password = randomUUID();
    try {
      await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ('system:sandbox-funding','admin')");
      const response = await post('/registrations', { email });
      expect(response.statusCode).toBe(202);
      expect(response.body).not.toContain(codes[0]);
      expect((await post('/sessions', { username, password })).statusCode).toBe(401);
      const body = { username, password, code: codes[0] };
      const signup = '/registrations/confirm';
      expect((await post(signup, { ...body, role: 'admin' })).statusCode).toBe(400);
      expect((await post(signup, { ...body, password: 'short' })).statusCode).toBe(400);
      expect((await post('/password-resets/confirm', { password, code: body.code })).statusCode).toBe(400);
      await owner.query("INSERT INTO ledger.credentials VALUES ($1,'reserved_login',$2,$3)", [bob, Buffer.alloc(16), Buffer.alloc(64)]);
      expect((await post(signup, { ...body, username: 'reserved_login' })).statusCode).toBe(409);
      const results = await Promise.all([post(signup, body), post(signup, body)]);
      expect(results.map(r => r.statusCode).sort()).toEqual([201, 400]);
      const wallet = results.find(r => r.statusCode === 201)!.json().accountId;
      expect(await balances(wallet)).toEqual(['10000']);
      expect((await owner.query('SELECT FROM ledger.operations WHERE destination_account_id=$1', [wallet])).rowCount).toBe(1);
      expect((await post('/registrations', { email: email.toLowerCase() })).body).toBe(response.body);
      expect(codes).toHaveLength(1);
      const login = await post('/sessions', { username, password });
      const headers = { authorization: 'Bearer ' + login.json().token };
      const current = () => app.inject({ url: '/sessions/current', headers });
      expect((await app.inject({ method: 'PATCH', url: '/profile', headers,
        payload: { displayName: 'A', role: 'admin' } })).statusCode).toBe(400);
      const user = (await current()).json();
      expect(user).toMatchObject({ username, role: 'customer', email: email.toLowerCase() });
      const old = (await runtime.query('SELECT * FROM ledger.lookup_login($1)', [username])).rows[0];
      const missing = await post('/password-resets', { email: 'absent@example.org' });
      expect((await post('/password-resets', { email })).body).toBe(missing.body);
      expect(codes).toHaveLength(2);
      const reset = { code: codes[1], password: randomUUID() };
      expect((await post('/password-resets/confirm', reset)).statusCode).toBe(204);
      expect((await post('/password-resets/confirm', reset)).statusCode).toBe(400);
      expect((await current()).statusCode).toBe(401);
      expect((await runtime.query('SELECT ledger.checked_session($1,$2,$3) AS expiry',
        [user.id, Buffer.alloc(32), old.salt])).rows[0].expiry).toBeNull();
      expect((await post('/sessions', { username, password })).statusCode).toBe(401);
      expect((await post('/sessions', { username, password: reset.password })).statusCode).toBe(201);
    } finally { await app.close(); await pool.end(); }
  }, 15000);

  test('resend, expiry, throttling and registration without demo funding', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    const codes: string[] = [];
    const app = buildApp(pool, [], false, { deliver: async (_, __, code) => { codes.push(code); } });
    const email = 'second@example.org';
    const send = () => app.inject({ method: 'POST', url: '/registrations', payload: { email } });
    const confirm = (code: string) => app.inject({ method: 'POST', url: '/registrations/confirm',
      payload: { code, username: 'second_customer', password: randomUUID() } });
    try {
      await send(); await send();
      expect((await confirm(codes[0])).statusCode).toBe(400);
      await owner.query('UPDATE ledger.email_codes SET expires_at=now() WHERE email=$1', [email]);
      expect((await confirm(codes[1])).statusCode).toBe(400);
      await send();
      expect(await balances((await confirm(codes[2])).json().accountId)).toEqual(['0']);
      await send(); await send();
      expect((await send()).statusCode).toBe(429);
    } finally { await app.close(); await pool.end(); }
  }, 10000);
});

describe('customer dashboard', () => {
  test('reads a consistent snapshot during an uncommitted transfer and after commit', async () => {
    const writer = await client(true);
    const read = async () => (await runtime.query('SELECT ledger.customer_dashboard($1) AS data', [alice])).rows[0].data;
    await writer.query('BEGIN');
    await transfer('1234', randomUUID(), writer);
    const before = await read();
    expect(before.accounts[0].balanceCents).toBe('10000');
    expect(before.months.at(-1)).toMatchObject({ closingCents: '10000', outCents: '0' });
    await writer.query('COMMIT');
    const after = await read();
    expect(after.accounts[0].balanceCents).toBe('8766');
    expect(after.months.at(-1)).toMatchObject({ closingCents: '8766', outCents: '1234' });
  });

  test('isolates customers, excludes own transfers and rejections, and separates returned money', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    const api = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'bob', id: bob }, { token: 'admin', id: admin }], false);
    const view = (token: string, url = '/dashboard') => api.inject({ url, headers: { authorization: 'Bearer ' + token } });
    try {
      expect((await api.inject({ url: '/dashboard' })).statusCode).toBe(401);
      expect((await view('admin')).statusCode).toBe(403);
      expect((await view('alice', '/dashboard?actor=' + bob)).statusCode).toBe(400);
      const second = await open(alice);
      await command(runtime, { actor: alice, type: 'transfer', source: a, destination: second, amount: '4000' });
      await transfer('99000');
      const payment = await transfer();
      await transfer('1200');
      await command(runtime, { actor: admin, type: 'reversal', original: payment.id, reason: 'Correction' });
      const dashboard = (await view('alice')).json();
      expect(dashboard.accounts.map((account: { id: string }) => account.id).sort()).toEqual([a, second].sort());
      expect(dashboard.months).toHaveLength(6);
      expect(dashboard.months.at(-1)).toMatchObject({
        openingCents: '0', inCents: '13000', outCents: '4200', closingCents: '8800', payments: 2,
        returnedCents: '3000', reclaimedCents: '0', sentCents: '4200', largest: { id: payment.id, amountCents: '3000' },
      });
      expect((await view('bob')).json().months.at(-1)).toMatchObject({
        inCents: '4200', outCents: '3000', sentCents: '0', payments: 0, reclaimedCents: '3000', largest: null,
      });
    } finally { await api.close(); await pool.end(); }
  });

  test('carries older balances through quiet months and separates a reversal across UTC boundaries', async () => {
    // Set times only on insertion in this isolated test database. Posted rows remain immutable.
    await owner.query(`CREATE FUNCTION ledger.test_posting_time() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.posted_at := (date_trunc('month',now() AT TIME ZONE 'UTC')
          - current_setting('test.age')::interval) AT TIME ZONE 'UTC';
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_time BEFORE INSERT ON ledger.journals
        FOR EACH ROW EXECUTE FUNCTION ledger.test_posting_time()`);
    try {
      await runtime.query("SET TIME ZONE 'Asia/Tehran'; SET test.age='7 months'");
      const amount = '9007199254740993';
      await command(runtime, { actor: admin, type: 'deposit', destination: b, amount });
      await runtime.query("SET test.age='1 microsecond'");
      const payment = await command(runtime, { actor: bob, type: 'transfer', source: b, destination: a, amount: '17' });
      await runtime.query("SET test.age='0 seconds'");
      await command(runtime, { actor: admin, type: 'reversal', original: payment.id, reason: 'Cross-month' });
      const { months } = (await runtime.query('SELECT ledger.customer_dashboard($1) AS data', [bob])).rows[0].data;
      for (const month of months.slice(0, 4)) {
        expect(month).toMatchObject({ openingCents: amount, closingCents: amount, inCents: '0', outCents: '0' });
      }
      expect(months[4]).toMatchObject({ openingCents: amount, outCents: '17', closingCents: '9007199254740976' });
      expect(months[5]).toMatchObject({ openingCents: '9007199254740976', returnedCents: '17', closingCents: amount });
    } finally {
      await runtime.query('RESET TIME ZONE');
      await owner.query('DROP TRIGGER test_time ON ledger.journals; DROP FUNCTION ledger.test_posting_time()');
    }
  });
});

describe('recipients and payment requests', () => {
  function fixture() {
    const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    const api = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'bob', id: bob }, { token: 'admin', id: admin }], false);
    const call = (token: string, url: string, method: 'GET'|'POST'|'DELETE' = 'GET', payload?: object, key?: string) =>
      api.inject({ method, url, payload, headers: { authorization: 'Bearer ' + token, ...(key && { 'idempotency-key': key }) } });
    const close = async () => { await api.close(); await pool.end(); };
    return { call, close };
  }

  test('exact username pins the first wallet, keeps saved accounts private and never falls back on suspension', async () => {
    const { call, close } = fixture();
    try {
      await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)', [bob,'bob_wallet',Buffer.alloc(16),Buffer.alloc(64)]);
      const card = { accountId: b, username: 'bob_wallet' };
      const resolve = () => call('alice','/recipients/resolve','POST',{ username: 'bob_wallet' });
      expect((await resolve()).json()).toEqual(card);
      expect((await call('admin','/recipients/resolve','POST',{ accountId: b })).statusCode).toBe(403);
      expect((await call('alice','/recipients/resolve','POST',{ username: 'bob_w' })).statusCode).toBe(404);
      for (let i=0; i<2; i++) expect((await call('alice','/recipients','POST',{ accountId: b })).statusCode).toBe(204);
      expect((await call('bob','/recipients')).json()).toEqual([]);
      await call('bob','/recipients/' + b,'DELETE');
      expect((await call('alice','/recipients')).json()).toEqual([card]);
      await runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','test')",[admin,b]);
      expect((await resolve()).statusCode).toBe(404);
      await call('alice','/recipients/' + b,'DELETE');
      expect((await call('alice','/recipients')).json()).toEqual([]);
    } finally { await close(); }
  });

  test('request fixes payee and value, tolerates lost responses and rejects fresh or conflicting attempts', async () => {
    const { call, close } = fixture();
    try {
      const id = randomUUID();
      const body = { id, accountId: b, amountCents: '2500' };
      const path = '/payment-requests/' + id;
      expect((await call('alice','/payment-requests','POST',body)).statusCode).toBe(409);
      const created = await call('bob','/payment-requests','POST',body);
      expect(created.statusCode).toBe(201);
      expect((await call('bob','/payment-requests','POST',body)).body).toBe(created.body);
      expect((await call('bob','/payment-requests')).json()).toEqual([created.json()]);
      expect((await call('alice','/payment-requests')).json()).toEqual([]);
      expect((await call('alice',path)).json()).toMatchObject({ mine:false, status:'open', accountId:b, amountCents:'2500' });
      expect((await call('alice',path,'DELETE')).statusCode).toBe(409);
      const source = { sourceAccountId:a };
      const pay = (key: string) => call('alice',path+'/pay','POST',source,key);
      expect((await call('alice',path+'/pay','POST',{ ...source,amountCents:'1' },'alter')).statusCode).toBe(400);
      expect((await call('bob',path+'/pay','POST',{sourceAccountId:c},'self')).statusCode).toBe(409);
      expect((await call('alice',path+'/pay','POST',{sourceAccountId:c},'stolen')).statusCode).toBe(403);
      await runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','review')",[admin,b]);
      expect((await pay('paused')).json().rejectionCode).toBe('account_suspended');
      await runtime.query("SELECT ledger.set_account_status($1,$2,'active','clear')",[admin,b]);
      const paid = await pay('first');
      expect(paid.statusCode).toBe(201);
      expect((await pay('first')).body).toBe(paid.body);
      expect((await pay('again')).statusCode).toBe(409);
      expect((await call('bob',path,'DELETE')).statusCode).toBe(409);
      expect((await call('bob',path)).json().status).toBe('paid');
      expect((await call('alice','/transfers','POST',{...source,destinationAccountId:b,amountCents:'2500',currency:'USD'},'first')).statusCode).toBe(409);
      expect(await balances(a,b)).toEqual(['7500','2500']);
    } finally { await close(); }
  });

  test('two payers race for one request and only one journal is posted', async () => {
    const third = (await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ($1,'customer') RETURNING id",[randomUUID()])).rows[0].id;
    const wallet = await open(third);
    await command(runtime,{ actor:admin,type:'deposit',destination:wallet,amount:'10000' });
    const id = randomUUID();
    await runtime.query('SELECT ledger.create_request($1,$2,$3,500)',[bob,id,b]);
    const payer1 = await client(true);
    const payer2 = await client(true);
    await payer1.query('BEGIN');
    await payer1.query("SELECT ledger.pay_request($1,'one',$2,$3)",[alice,id,a]);
    const competing = payer2.query("SELECT ledger.pay_request($1,'two',$2,$3)",[third,id,wallet]);
    const lost = expect(competing).rejects.toMatchObject({code:'P1001'});
    await waitUntilBlocked(payer2,payer1);
    await payer1.query('COMMIT');
    await lost;
    expect(await balances(a,wallet,b)).toEqual(['9500','10000','500']);
    expect((await owner.query('SELECT FROM ledger.journals j JOIN ledger.operations o ON o.id=j.operation_id WHERE reason=$1',['request:'+id])).rowCount).toBe(1);
  });

  test('declines leave requests open, cancellation and expiry prevent further attempts', async () => {
    const { call, close } = fixture();
    try {
      for (const state of ['cancelled','expired']) {
        const id = randomUUID();
        const path = '/payment-requests/'+id;
        await call('bob','/payment-requests','POST',{id,accountId:b,amountCents:'10001'});
        const pay = (key:string) => call('alice',path+'/pay','POST',{sourceAccountId:a},key);
        const rejected = await pay(id);
        expect(rejected.statusCode).toBe(422);
        expect((await call('bob',path)).json().status).toBe('open');
        if (state==='cancelled') expect((await call('bob',path,'DELETE')).statusCode).toBe(204);
        else await owner.query('UPDATE ledger.payment_requests SET expires_at=now() WHERE id=$1',[id]);
        expect((await call('bob',path)).json().status).toBe(state);
        expect((await pay(id)).body).toBe(rejected.body);
        expect((await pay(randomUUID())).statusCode).toBe(409);
      }
      expect(await balances(a,b)).toEqual(['10000','0']);
    } finally { await close(); }
  });
});

describe('notifications and reports', () => {
  let pool: pg.Pool;
  beforeEach(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    await owner.query("UPDATE ledger.receipt_outbox SET available_at='infinity' WHERE completed_at IS NULL");
  });
  afterEach(async () => { await pool.end(); });
  const month = new Date().toISOString().slice(0,7);
  const queue = async (wallet: string, period = month) =>
    (await runtime.query('SELECT ledger.queue_document($1,$2,$3,NULL) AS id', [alice,wallet,period])).rows[0].id;
  const read = async (id: string, format = 'csv') =>
    (await runtime.query('SELECT ledger.download_document($1,$2,$3) AS data', [alice,id,format])).rows[0].data;

  test('receipt replay notifies each participant once and read state remains private', async () => {
    const payment = await transfer();
    const job = (await runtime.query('SELECT * FROM ledger.claim_receipt()')).rows[0];
    const ids = [job.event_id, job.claim_id];
    for (let i=0; i<2; i++) await runtime.query('SELECT ledger.issue_receipt($1,$2)', ids);
    const feed = async (actor: string) => (await runtime.query('SELECT ledger.inbox($1) AS result',[actor])).rows[0].result;
    expect(await feed(alice)).toMatchObject({ unread: 1, items: [{ operationId: payment.id, direction: 'outgoing' }] });
    expect(await feed(bob)).toMatchObject({ unread: 1, items: [{ direction: 'incoming' }] });
    await runtime.query('SELECT ledger.mark_notifications($1,$2)',[alice,payment.id]);
    expect((await feed(alice)).unread).toBe(0);
    expect((await feed(bob)).unread).toBe(1);
    const second = await open(alice);
    await command(runtime,{ actor:alice, type:'transfer', source:a, destination:second, amount:'300' });
    await processReceipt(pool);
    expect((await feed(alice)).items.map((item: {direction:string}) => item.direction)).toEqual(['internal','outgoing']);
    await runtime.query('SELECT ledger.mark_notifications($1,NULL)',[alice]);
    expect((await feed(alice)).unread).toBe(0);
  });

  test('fee receipt, monthly debit and partial refund agree with the customer balance', async () => {
    await command(runtime,{ actor:admin,type:'deposit',destination:a,amount:'20000' });
    await processReceipt(pool);
    const paid = await transfer('20000');
    await processReceipt(pool);
    const receipt = (await runtime.query('SELECT ledger.read_receipt($1,$2) AS data',[alice,paid.id])).rows[0].data;
    expect(receipt).toMatchObject({amountCents:'20000',feeCents:'100'});
    const pdf = (await runtime.query('SELECT ledger.queue_document($1,NULL,NULL,$2) AS id',[alice,paid.id])).rows[0].id;
    expect((await processDocument(pool))?.outcome).toBe('ready');
    expect((await read(pdf,'pdf')).subarray(0,5).toString()).toBe('%PDF-');
    await command(runtime,{actor:bob,type:'refund',original:paid.id,amount:'505',reason:'Adjustment'});
    const job = await queue(a);
    expect((await processDocument(pool))?.outcome).toBe('ready');
    const csv = (await read(job)).toString();
    expect(csv).toContain('transfer,,201.00,99.00');
    expect(csv).toContain('refund,5.05,,104.05');
    expect(await balances(a,b)).toEqual(['10405','19495']);
  });

  test('exports exact movements and reversals, omits rejections and protects files and receipts', async () => {
    const api = buildApp(pool,[{ token:'alice',id:alice },{ token:'bob',id:bob },{ token:'admin',id:admin }],false);
    const headers = { authorization:'Bearer alice' };
    const create = (payload: object) => api.inject({ method:'POST',url:'/documents',headers,payload });
    try {
      const paid = await transfer('1201');
      await transfer('90000');
      await command(runtime,{ actor:admin,type:'reversal',original:paid.id,reason:'Correction' });
      expect((await create({ operationId:paid.id })).statusCode).toBe(404);
      await processReceipt(pool);
      expect((await create({ accountId:b,month })).statusCode).toBe(404);
      expect((await create({ accountId:a,month:'2026-13' })).statusCode).toBe(400);
      const job = (await create({ accountId:a,month })).json().id;
      expect(await queue(a)).toBe(job);
      expect((await processDocument(pool))?.outcome).toBe('ready');
      const url = '/documents/'+job+'/pdf';
      expect((await api.inject({ url })).statusCode).toBe(401);
      for (const name of ['bob','admin']) {
        expect((await api.inject({ url,headers:{authorization:'Bearer '+name} })).statusCode).toBe(404);
      }
      const pdf = await api.inject({ url,headers });
      expect(pdf.headers['cache-control']).toBe('no-store');
      expect(pdf.rawPayload.subarray(0,5).toString()).toBe('%PDF-');
      const rows = (await read(job)).toString().trim().split('\r\n').map((line:string) => line.split(',').slice(4));
      expect(rows.slice(1)).toEqual([
        ['opening','','','0.00'],['deposit','100.00','','100.00'],['transfer','','12.01','87.99'],
        ['reversal','12.01','','100.00'],['closing','','','100.00'],
      ]);
      const receipt = (await create({ operationId:paid.id })).json().id;
      expect((await processDocument(pool))?.outcome).toBe('ready');
      expect((await read(receipt,'pdf')).subarray(0,5).toString()).toBe('%PDF-');
      expect(await read(receipt)).toBeNull();
      await owner.query('UPDATE ledger.documents SET expires_at=now() WHERE id=$1',[job]);
      expect(await read(job)).toBeNull();
    } finally { await api.close(); }
  }, 15000);

  test('stale worker cannot publish and a quiet month preserves cents above safe integer range', async () => {
    const wallet = await open(alice);
    await command(runtime,{actor:admin,type:'deposit',destination:wallet,amount:'9007199254740993'});
    const id = await queue(wallet);
    const claim = (await runtime.query('SELECT * FROM ledger.claim_document()')).rows[0];
    await owner.query('UPDATE ledger.documents SET available_at=now() WHERE id=$1',[id]);
    expect((await processDocument(pool))?.outcome).toBe('ready');
    const stale = await runtime.query("SELECT ledger.finish_document($1,$2,NULL,NULL,'render_failed') AS ok",[id,claim.token]);
    expect(stale.rows[0].ok).toBe(false);
    expect((await read(id)).toString()).toContain('closing,,,90071992547409.93');
    const empty = await queue(wallet,'2000-01');
    expect((await processDocument(pool))?.outcome).toBe('ready');
    expect((await read(empty)).toString().trim().split('\r\n')).toHaveLength(3);
  });
});

describe('scheduled transfers', () => {
  const create = async (cadence = 'once', amount = '1250') => {
    const id = randomUUID();
    await runtime.query("SELECT ledger.create_schedule($1,$2,$3,$4,$5,now()+interval '1 hour',$6)",
      [alice,id,a,b,amount,cadence]);
    return id;
  };
  const due = async (id: string, age = '1 second') => {
    await owner.query('UPDATE ledger.schedules SET first_at=now()-$2::interval,next_at=now()-$2::interval WHERE id=$1',[id,age]);
  };
  const run = async (db = runtime) => (await db.query('SELECT ledger.run_schedule() AS result')).rows[0].result;
  const view = async () => (await runtime.query('SELECT ledger.list_schedules($1) AS plans',[alice])).rows[0].plans[0];
  const control = async (id:string, action:string, version:number) =>
    (await runtime.query('SELECT ledger.control_schedule($1,$2,$3,$4) AS plan',[alice,id,action,version])).rows[0].plan;

  test('requires a customer, future UTC time, same immutable retry payload and owned source', async () => {
    const pool = new pg.Pool({connectionString:databaseUrl.href,options:'-c role=ledger_runtime'});
    const api = buildApp(pool,[{token:'a',id:alice},{token:'b',id:bob},{token:'admin',id:admin}],false);
    const body = {id:randomUUID(),sourceAccountId:a,destinationAccountId:b,amountCents:'1000',frequency:'daily',
      firstAt:new Date(Date.now()+3600000).toISOString()};
    const post = (token:string, payload:object = body) => api.inject({ method:'POST',url:'/schedules',
      headers:{authorization:'Bearer '+token},payload });
    try {
      expect((await post('admin')).statusCode).toBe(403);
      expect((await post('b')).statusCode).toBe(422);
      expect((await post('a',{...body,firstAt:'2000-01-01T00:00:00Z'})).statusCode).toBe(422);
      expect((await post('a',{...body,frequency:'hourly'})).statusCode).toBe(400);
      expect((await post('a',{...body,amountCents:'9223372036854775808'})).statusCode).toBe(400);
      const accepted = await post('a');
      expect(accepted.statusCode).toBe(201);
      expect((await post('a')).json()).toEqual(accepted.json());
      expect((await post('a',{...body,amountCents:'2'})).statusCode).toBe(409);
      const headers = {authorization:'Bearer b'};
      expect((await api.inject({url:'/schedules',headers})).json()).toEqual([]);
      expect((await api.inject({method:'PATCH',url:'/schedules/'+body.id,headers,payload:{action:'cancel',version:1}})).statusCode).toBe(409);
      expect(await run()).toBeNull();
      expect(await balances(a,b)).toEqual(['10000','0']);
    } finally { await api.close(); await pool.end(); }
  });

  test('uncommitted work is skipped, rollback retries, committed execution is unique', async () => {
    const id = await create();
    await due(id);
    const first = await client(true);
    const second = await client(true);
    await first.query('BEGIN');
    expect((await run(first)).outcome).toBe('posted');
    expect(await run(second)).toBeNull();
    await first.query('ROLLBACK');
    const results = await Promise.all([run(first),run(second)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await run()).toBeNull();
    expect(await view()).toMatchObject({state:'completed',nextAt:null,lastRun:{outcome:'posted'}});
    expect(await balances(a,b)).toEqual(['8750','1250']);
    expect((await owner.query('SELECT FROM ledger.operations WHERE reason=$1',['schedule:'+id])).rowCount).toBe(1);
  });

  test('competing cancellation sees a changed version after the due payment wins', async () => {
    const id = await create('weekly');
    await due(id);
    const worker = await client(true);
    const customer = await client(true);
    await worker.query('BEGIN');
    await run(worker);
    const stale = customer.query("SELECT ledger.control_schedule($1,$2,'cancel',1) AS plan",[alice,id]);
    await waitUntilBlocked(customer,worker);
    await worker.query('COMMIT');
    expect((await stale).rows[0].plan).toBeNull();
    expect((await control(id,'cancel',2)).state).toBe('cancelled');
    expect(await balances(a,b)).toEqual(['8750','1250']);
  });

  test('reminders follow controls and resume skips paused dates', async () => {
    const id = await create('daily');
    const reminders = async () => (await runtime.query('SELECT ledger.inbox($1) AS inbox',[alice])).rows[0].inbox.upcoming;
    expect(await reminders()).toHaveLength(1);
    expect((await control(id,'pause',1)).state).toBe('paused');
    expect(await reminders()).toEqual([]);
    await due(id,'3 days');
    expect(await run()).toBeNull();
    const resumed = await control(id,'resume',2);
    expect(Date.parse(resumed.nextAt)).toBeGreaterThan(Date.now());
    expect(await control(id,'pause',2)).toBeNull();
    expect((await control(id,'cancel',3)).state).toBe('cancelled');
    expect(await control(id,'resume',4)).toBeNull();
    expect(await balances(a,b)).toEqual(['10000','0']);
  });

  test('declines never debit, recur on the next date and alert only the sender', async () => {
    const id = await create('monthly','10001');
    await due(id);
    expect((await run()).outcome).toBe('rejected');
    expect(await run()).toBeNull();
    expect(await view()).toMatchObject({state:'active',lastRun:{reason:'insufficient_funds'}});
    expect((await runtime.query('SELECT ledger.inbox($1) AS feed',[alice])).rows[0].feed.items[0].status).toBe('rejected');
    expect((await runtime.query('SELECT ledger.inbox($1) AS feed',[bob])).rows[0].feed.items).toEqual([]);
    const once = await create();
    await due(once);
    await runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','review')",[admin,b]);
    expect((await run()).outcome).toBe('rejected');
    const rows = (await runtime.query('SELECT ledger.list_schedules($1) AS plans',[alice])).rows[0].plans;
    expect(rows[1]).toMatchObject({state:'failed',lastRun:{reason:'account_suspended'}});
    expect(await balances(a,b)).toEqual(['10000','0']);
  });

  test('downtime skips stale one-offs and runs only the latest eligible daily occurrence', async () => {
    const id = await create();
    await due(id,'2 days');
    expect((await run()).outcome).toBe('skipped');
    expect((await view()).state).toBe('expired');
    const daily = await create('daily');
    await due(daily,'10 days 1 hour');
    expect((await run()).outcome).toBe('skipped');
    expect((await run()).outcome).toBe('posted');
    expect(await run()).toBeNull();
    expect(await balances(a,b)).toEqual(['8750','1250']);
  });

  test('UTC recurrence preserves original month end and exact daily and weekly boundaries', async () => {
    const next = async (cadence:string, after:string) => (await owner.query(
      "SELECT ledger.next_due('2028-01-31T12:30:00Z',$1,$2) AS due",[cadence,after])).rows[0].due.toISOString();
    expect(await next('monthly','2028-01-31T12:30:00Z')).toBe('2028-02-29T12:30:00.000Z');
    expect(await next('monthly','2028-02-29T12:30:00Z')).toBe('2028-03-31T12:30:00.000Z');
    expect(await next('weekly','2028-01-31T12:30:00Z')).toBe('2028-02-07T12:30:00.000Z');
    expect(await next('daily','2028-01-31T12:30:00Z')).toBe('2028-02-01T12:30:00.000Z');
  });
});

describe('payment holds', () => {
  const reserve = async (amount='3000', id=randomUUID(), db=runtime) =>
    (await db.query('SELECT ledger.authorize_hold($1,$2,$3,$4,$5) AS h',[alice,id,a,b,amount])).rows[0].h;
  const finish = async (id:string, action='capture', actor=bob, key:string=randomUUID(), db=runtime) =>
    (await db.query('SELECT ledger.finish_hold($1,$2,$3,$4) AS h',[actor,id,action,key])).rows[0].h;
  const funds = async () => (await runtime.query('SELECT * FROM ledger.account_funds($1,$2)',[alice,a])).rows[0];
  const holds = async (actor:string) => (await runtime.query('SELECT ledger.list_holds($1) AS items',[actor])).rows[0].items;

  test('reserving is private and replayable, available funds protect every other debit', async () => {
    const id = randomUUID();
    const h = await reserve('3000',id);
    expect(h.state).toBe('authorized');
    expect(await reserve('3000',id)).toEqual(h);
    expect(await reserve('2999',id)).toBeNull();
    expect(await funds()).toMatchObject({balance_cents:'10000',held_cents:'3000',available_cents:'7000'});
    const dashboard = (await runtime.query('SELECT ledger.customer_dashboard($1) AS data',[alice])).rows[0].data;
    expect(dashboard.accounts[0]).toMatchObject({heldCents:'3000',availableCents:'7000',balanceCents:'10000'});
    expect(dashboard.months.at(-1).outCents).toBe('0');
    expect((await transfer('7001')).rejection_code).toBe('insufficient_funds');
    expect((await reserve('7001')).state).toBe('declined');
    expect(await holds(bob)).toHaveLength(1);
    expect((await transfer('7000')).outcome).toBe('posted');
    expect((await finish(id)).state).toBe('captured');
    expect(await balances(a,b)).toEqual(['0','10000']);
  });

  test('only payee can capture, no amount overrides, cancellation is terminal and private', async () => {
    const pool = new pg.Pool({connectionString:databaseUrl.href,options:'-c role=ledger_runtime'});
    const api = buildApp(pool,[{token:'a',id:alice},{token:'b',id:bob},{token:'admin',id:admin}],false);
    const post = (token:string,url:string,payload:object = {}) => api.inject({method:'POST',url,
      headers:{authorization:'Bearer '+token,'idempotency-key':'capture-test'},payload});
    const body = {id:randomUUID(),sourceAccountId:a,destinationAccountId:b,amountCents:'3000'};
    try {
      expect((await post('admin','/holds',body)).statusCode).toBe(403);
      expect((await post('b','/holds',body)).statusCode).toBe(422);
      expect((await post('a','/holds',body)).statusCode).toBe(201);
      const path = '/holds/'+body.id;
      expect((await post('a',path+'/capture')).statusCode).toBe(409);
      expect((await post('b',path+'/capture',{amountCents:'1'})).statusCode).toBe(400);
      expect((await post('a',path+'/cancel')).json().state).toBe('cancelled');
      expect((await post('a',path+'/cancel')).json().state).toBe('cancelled');
      expect((await post('b',path+'/capture')).statusCode).toBe(409);
      expect((await funds()).available_cents).toBe('10000');
      expect(await balances(a,b)).toEqual(['10000','0']);
      const outsider = (await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ($1,'customer') RETURNING id",[randomUUID()])).rows[0].id;
      expect(await holds(outsider)).toEqual([]);
      expect(await finish(body.id,'cancel',outsider)).toBeNull();
      await expect(runtime.query('SELECT ledger.reserved($1,now())',[a])).rejects.toMatchObject({code:'42501'});
      await expect(runtime.query("SELECT ledger.post_with_reservations($1,'bypass','transfer',$2,$3,1,NULL,NULL,'USD',$4)",
        [alice,a,b,body.id])).rejects.toMatchObject({code:'42501'});
    } finally { await api.close(); await pool.end(); }
  });

  test('parallel holds and a transfer cannot overcommit the same source', async () => {
    const x=await client(true), y=await client(true);
    await x.query('BEGIN');
    const h = await reserve('8000',randomUUID(),x);
    const pending = reserve('3000',randomUUID(),y);
    await waitUntilBlocked(y,x);
    await x.query('COMMIT');
    expect((await pending).state).toBe('declined');
    expect((await transfer('2001')).outcome).toBe('rejected');
    await finish(h.id,'cancel',bob);
    expect((await transfer('10000')).outcome).toBe('posted');
  });

  test('a transfer waiting on an authorization observes the newly reserved funds', async () => {
    const x=await client(true), y=await client(true);
    await x.query('BEGIN');
    await reserve('3000',randomUUID(),x);
    const pending=transfer('7001',randomUUID(),y);
    await waitUntilBlocked(y,x);
    await x.query('COMMIT');
    expect((await pending).rejection_code).toBe('insufficient_funds');
    expect((await funds()).available_cents).toBe('7000');
  });

  test('an interrupted capture rolls back posting and release, then simultaneous retries share one result', async () => {
    const h=await reserve();
    const x=await client(true), y=await client(true);
    await x.query('BEGIN');
    expect((await finish(h.id,'capture',bob,'lost',x)).state).toBe('captured');
    await x.query('ROLLBACK');
    expect(await funds()).toMatchObject({balance_cents:'10000',held_cents:'3000',available_cents:'7000'});
    const [left,right]=await Promise.all([finish(h.id,'capture',bob,'lost',x),finish(h.id,'capture',bob,'other',y)]);
    expect(left.operationId).toBe(right.operationId);
    expect(await balances(a,b)).toEqual(['7000','3000']);
    expect((await owner.query('SELECT FROM ledger.receipt_outbox WHERE operation_id=$1',[left.operationId])).rowCount).toBe(1);
  });

  test('capture retries and competing cancellation produce one posting, preserving a second hold', async () => {
    const first = await reserve();
    await reserve('6000');
    const x=await client(true), y=await client(true);
    await x.query('BEGIN');
    const paid=await finish(first.id,'capture',bob,'same',x);
    const cancel=finish(first.id,'cancel',alice,'cancel',y);
    await waitUntilBlocked(y,x);
    await x.query('COMMIT');
    expect(await cancel).toBeNull();
    expect(await finish(first.id,'capture',bob,'same')).toEqual(paid);
    expect(await finish(first.id)).toEqual(paid);
    expect(await funds()).toMatchObject({balance_cents:'7000',held_cents:'6000',available_cents:'1000'});
    expect((await owner.query('SELECT FROM ledger.operations WHERE reason=$1',['hold:'+first.id])).rowCount).toBe(1);
    expect((await command(runtime,{actor:admin,type:'reversal',original:paid.operationId,reason:'return'})).outcome).toBe('posted');
    expect((await finish(first.id)).operationId).toBe(paid.operationId);
    expect((await funds()).available_cents).toBe('4000');
  });

  test('expired funds are spendable before the worker sweeps and expiry is audited once', async () => {
    const h = await reserve();
    await owner.query('UPDATE ledger.holds SET expires_at=now() WHERE id=$1',[h.id]);
    expect((await funds()).available_cents).toBe('10000');
    expect((await holds(alice))[0].state).toBe('expired');
    expect((await transfer('10000')).outcome).toBe('posted');
    expect((await runtime.query('SELECT ledger.expire_holds() AS n')).rows[0].n).toBe(1);
    expect((await runtime.query('SELECT ledger.expire_holds() AS n')).rows[0].n).toBe(0);
    expect(await finish(h.id)).toBeNull();
    expect((await owner.query("SELECT FROM ledger.audit_events WHERE action='hold_expired' AND detail->>'holdId'=$1",[h.id])).rowCount).toBe(1);
  });

  test('suspension blocks capture, rejected intent is stable and a new attempt can succeed', async () => {
    const h=await reserve();
    await runtime.query("SELECT ledger.set_account_status($1,$2,'suspended','test')",[admin,a]);
    expect(await finish(h.id,'capture',bob,'original')).toEqual({error:'account_suspended'});
    expect(await funds()).toMatchObject({held_cents:'3000',available_cents:'0'});
    await runtime.query("SELECT ledger.set_account_status($1,$2,'active','test')",[admin,a]);
    expect(await finish(h.id,'capture',bob,'original')).toEqual({error:'account_suspended'});
    expect((await finish(h.id)).state).toBe('captured');
    expect(await balances(a,b)).toEqual(['7000','3000']);
  });

  test('requests, schedules and reversals respect reserved funds', async () => {
    const payment = await transfer('5000');
    await reserve('4000');
    await runtime.query('SELECT ledger.authorize_hold($1,$2,$3,$4,2000)',[bob,randomUUID(),b,a]);
    expect((await command(runtime,{actor:admin,type:'reversal',original:payment.id,reason:'blocked'})).rejection_code).toBe('insufficient_funds');
    const id=randomUUID();
    await runtime.query('SELECT ledger.create_request($1,$2,$3,1001)',[bob,id,b]);
    expect((await runtime.query("SELECT ledger.pay_request($1,'request',$2,$3) AS result",[alice,id,a])).rows[0].result.rejection_code).toBe('insufficient_funds');
    await runtime.query("SELECT ledger.create_schedule($1,$2,$3,$4,1001,now()+interval '1 hour','once')",[alice,id,a,b]);
    await owner.query("UPDATE ledger.schedules SET next_at=now()-interval '1 second' WHERE id=$1",[id]);
    expect((await runtime.query('SELECT ledger.run_schedule() AS run')).rows[0].run.outcome).toBe('rejected');
    expect(await balances(a,b)).toEqual(['5000','5000']);
  });
});

describe('Phase 2 financial controls', () => {
  const fund = (amount: string) => command(runtime, { actor: admin, type: 'deposit', destination: a, amount });
  const refund = (original: string, amount: string, db = runtime) =>
    command(db, { actor: bob, type: 'refund', original, amount, reason: 'Returned item' });
  const dashboard = async () =>
    (await runtime.query('SELECT ledger.customer_dashboard($1) AS data', [alice])).rows[0].data;

  test('only the recipient can return principal, with immutable retries and linked history', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    const app = buildApp(pool, [{ token: 'alice', id: alice }, { token: 'bob', id: bob }], false);
    try {
      const original = (await transfer()).id;
      const post = (token: string, amountCents: string, key = randomUUID(), reason = 'Return') =>
        app.inject({ method: 'POST', url: '/transfers/' + original + '/refunds',
          headers: { authorization: 'Bearer ' + token, 'idempotency-key': key }, payload: { amountCents, reason } });
      expect((await post('alice', '10')).statusCode).toBe(403);
      expect((await post('bob', '0')).statusCode).toBe(400);
      expect((await post('bob', '1', randomUUID(), ' ')).statusCode).toBe(400);
      const key = randomUUID();
      const first = await post('bob', '1099', key);
      expect(first.statusCode).toBe(201);
      expect((await post('bob', '1099', key)).json()).toEqual(first.json());
      expect((await post('bob', '1100', key)).statusCode).toBe(409);
      expect((await post('bob', '1902')).json().rejectionCode).toBe('refund_exceeds_remaining');
      expect((await post('bob', '1901')).statusCode).toBe(201);
      expect(await balances(a,b)).toEqual(['10000','0']);
      const history = await app.inject({ url: '/accounts/' + a + '/operations?type=refund', headers: { authorization: 'Bearer alice' } });
      expect(history.json().operations.filter((op: {originalId: string}) => op.originalId === original)).toHaveLength(2);
      expect((await dashboard()).months.at(-1).returnedCents).toBe('3000');
    } finally { await app.close(); await pool.end(); }
  });

  test('a waiting refund sees the committed amount even when extra funds exist', async () => {
    const original = (await transfer()).id;
    await transfer();
    const first = await client(true), second = await client(true);
    await first.query('BEGIN');
    expect((await refund(original, '2000', first)).outcome).toBe('posted');
    const waiting = refund(original, '2000', second);
    await waitUntilBlocked(second,first);
    await first.query('COMMIT');
    expect((await waiting).rejection_code).toBe('refund_exceeds_remaining');
    expect((await command(runtime,{actor:admin,type:'reversal',original,reason:'Correction'})).rejection_code).toBe('refund_exists');
    expect(await balances(a,b)).toEqual(['6000','4000']);
  });

  test('a concurrent reversal and refund cannot both post', async () => {
    const original = (await transfer()).id;
    await transfer();
    const db = await client(true);
    const results = await Promise.all([refund(original,'1500'),
      command(db,{actor:admin,type:'reversal',original,reason:'Correction'})]);
    expect(results.filter(x => x.outcome==='posted')).toHaveLength(1);
    expect(['refund_exists','already_reversed']).toContain(results.find(x => x.outcome==='rejected')?.rejection_code);
  });

  test('scheduled payments and requests use the same allowance and preserve previously agreed fees', async () => {
    await fund('600000');
    for (const legacy of [false,true]) {
      const id = randomUUID();
      const { rows } = await runtime.query(`SELECT ledger.create_schedule($1,$2,$3,$4,20000,
        now()+interval '1 hour','once') AS card`,[alice,id,a,b]);
      expect(rows[0].card.feeCents).toBe('100');
      await owner.query(`UPDATE ledger.schedules SET next_at=now()-interval '1 second',
        fee_cents=CASE WHEN $2 THEN 0 ELSE fee_cents END WHERE id=$1`,[id,legacy]);
      expect((await runtime.query('SELECT ledger.run_schedule() AS run')).rows[0].run.outcome).toBe('posted');
    }
    expect(await balances(a,b)).toEqual(['569900','40000']);
    const request = randomUUID();
    await runtime.query('SELECT ledger.create_request($1,$2,$3,20000)',[bob,request,b]);
    await runtime.query("SELECT ledger.pay_request($1,'paid',$2,$3)",[alice,request,a]);
    expect(await balances(a,b)).toEqual(['549800','60000']);
    expect((await dashboard()).accounts[0].dailyRemainingCents).toBe('440000');
    expect((await transfer('440001')).rejection_code).toBe('daily_limit_exceeded');
  });

  test('a rollback restores daily capacity and the runtime cannot supply its own fee', async () => {
    await fund('20000');
    const db = await client(true);
    await db.query('BEGIN');
    await transfer('20000',randomUUID(),db);
    await db.query('ROLLBACK');
    expect((await dashboard()).accounts[0].dailyRemainingCents).toBe('500000');
    expect(await balances(a,b)).toEqual(['30000','0']);
    await expect(runtime.query(`SELECT ledger.post_priced_operation($1,'override','transfer',$2,$3,
      20000,NULL,NULL,'USD',NULL,0)`,[alice,a,b])).rejects.toMatchObject({code:'42501'});
  });

  test('the fee threshold is inclusive and the three entries reconcile after replay and refund', async () => {
    await fund('29999');
    expect((await transfer('19999')).outcome).toBe('posted');
    expect((await transfer('20000')).rejection_code).toBe('insufficient_funds');
    await fund('100');
    const key = randomUUID();
    const paid = await transfer('20000',key);
    expect(await transfer('20000',key)).toEqual(paid);
    expect(await balances(a,b)).toEqual(['0','39999']);
    const entries = await owner.query(`SELECT e.side,e.amount_cents,l.kind FROM ledger.entries e
      JOIN ledger.journals j ON j.id=e.journal_id JOIN ledger.ledger_accounts l ON l.id=e.ledger_account_id
      WHERE j.operation_id=$1 ORDER BY e.amount_cents`,[paid.id]);
    expect(entries.rows).toEqual([
      {side:'credit',amount_cents:'100',kind:'fee_revenue'},
      {side:'credit',amount_cents:'20000',kind:'customer_liability'},
      {side:'debit',amount_cents:'20100',kind:'customer_liability'},
    ]);
    expect((await refund(paid.id,'20000')).outcome).toBe('posted');
    expect(await balances(a,b)).toEqual(['20000','19999']);
    expect((await dashboard()).accounts[0].dailyRemainingCents).toBe('460001');
  });

  test('holds reserve the fee once, capture uses the daily limit and rejected captures leave holds intact', async () => {
    await fund('600000');
    const reserve = async () => (await runtime.query('SELECT ledger.authorize_hold($1,$2,$3,$4,20000) AS h',
      [alice,randomUUID(),a,b])).rows[0].h;
    const capture = async (id: string) => (await runtime.query("SELECT ledger.finish_hold($1,$2,'capture',$3) AS h",
      [bob,id,randomUUID()])).rows[0].h;
    const hold = await reserve();
    expect(hold.feeCents).toBe('100');
    expect((await dashboard()).accounts[0].heldCents).toBe('20100');
    expect((await capture(hold.id)).state).toBe('captured');
    expect(await balances(a,b)).toEqual(['589900','20000']);
    expect((await transfer('480000')).outcome).toBe('posted');
    expect((await capture((await reserve()).id)).error).toBe('daily_limit_exceeded');
    expect((await dashboard()).accounts[0]).toMatchObject({heldCents:'20100',dailyRemainingCents:'0'});
  });

  test('concurrent transfers share one allowance, with a new UTC day at midnight', async () => {
    await fund('900000');
    const other = await client(true);
    const payments = await Promise.all([transfer('300000'),transfer('300000',randomUUID(),other)]);
    expect(payments.map(r=>r.rejection_code)).toContain('daily_limit_exceeded');
    expect((await transfer('200000')).outcome).toBe('posted');
    expect((await transfer('1')).rejection_code).toBe('daily_limit_exceeded');
    expect(await balances(a,b)).toEqual(['409800','500000']);
    const next = await owner.query(`SELECT ledger.daily_remaining($1,
      (date_trunc('day',now() AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC') AS remaining`,[a]);
    expect(next.rows[0].remaining).toBe('500000');
  });
});

describe('Phase 3 security and risk', () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let inbox = '';
  beforeEach(() => {
    pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c role=ledger_runtime' });
    app = buildApp(pool, [{id:alice,token:'a'},{id:bob,token:'b'},{id:admin,token:'admin'}],false,
      { sandbox:true, deliver:async (_,__,code) => { inbox=code; } });
  });
  afterEach(async () => { await app.close(); await pool.end(); });
  const post = (url:string, token:string, payload:object) => app.inject({
    method:'POST',url,headers:{authorization:'Bearer '+token},payload });
  const read = (url:string, token:string) => app.inject({url,headers:{authorization:'Bearer '+token}});
  async function enroll() {
    const username = 'case_'+alice.replaceAll('-','');
    const password = randomUUID();
    const { passwordHash } = await import('../src/auth.js');
    const salt = Buffer.from(randomUUID().replaceAll('-',''),'hex');
    await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)',[alice,username,salt,await passwordHash(password,salt)]);
    await owner.query('INSERT INTO ledger.customer_profiles(user_id,email,display_name) VALUES ($1,$2,$3)',
      [alice,username+'@example.org',username]);
    return (code?:string, secret:string=password) => post('/sessions','guest',{username,password:secret,code});
  }

  test('a pause survives another request, expires and keeps existing sessions visible', async () => {
    const login = await enroll();
    const token = (await login()).json().token;
    for (let i=0;i<5;i++) expect((await login(undefined,'wrong')).statusCode).toBe(401);
    expect((await login()).json()).toEqual({error:'invalid_credentials'});
    const view = (await read('/security',token)).json();
    expect(view.activity[0].action).toBe('sign_in_paused');
    expect(view.sessions).toHaveLength(1);
    await owner.query("UPDATE ledger.login_protection SET paused_until=now()-interval '1 minute' WHERE person=$1",[alice]);
    expect((await login()).statusCode).toBe(201);
  },15000);

  test('session controls isolate users and preserve the current login', async () => {
    const login = await enroll();
    const token = (await login()).json().token;
    const other = (await login()).json().token;
    const view = await read('/security',token);
    expect(view.body).not.toContain(other);
    expect(view.body).not.toContain('hash');
    const target = view.json().sessions.find((s:{current:boolean})=>!s.current);
    expect((await post('/security/revoke','b',{sessionId:target.id})).statusCode).toBe(401);
    expect((await post('/security/revoke',token,{sessionId:target.id})).json().count).toBe(1);
    expect((await read('/security',other)).statusCode).toBe(401);
    await login();
    expect((await post('/security/revoke',token,{})).json().count).toBe(1);
    expect((await read('/security',token)).json().sessions).toHaveLength(1);
  });

  test('mailbox confirmation is session bound and sign-in codes expire and work once', async () => {
    const login = await enroll();
    const one = (await login()).json().token;
    const two = (await login()).json().token;
    const path = '/security/email-check';
    expect((await post(path,one,{})).statusCode).toBe(202);
    const change = inbox;
    expect((await post(path,two,{code:change})).statusCode).toBe(400);
    expect((await post(path,one,{code:change})).json()).toEqual({enabled:true});
    expect((await post(path,one,{code:change})).statusCode).toBe(400);
    expect((await read('/security',two)).statusCode).toBe(401);
    expect((await login()).json()).toEqual({delivery:'local'});
    await owner.query('UPDATE ledger.login_protection SET login_expiry=now() WHERE person=$1',[alice]);
    expect((await login(inbox)).statusCode).toBe(401);
    await login();
    const challenge = inbox;
    const results = await Promise.all([login(challenge),login(challenge)]);
    expect(results.map(r=>r.statusCode).sort()).toEqual([201,401]);
    await post(path,one,{});
    expect((await post(path,one,{code:inbox})).json()).toEqual({enabled:false});
    expect((await login()).statusCode).toBe(201);
  },15000);

  test('four simultaneous large payments produce three postings and one replayable risk rejection', async () => {
    await command(runtime,{actor:admin,type:'deposit',destination:a,amount:'120000'});
    const clients = await Promise.all(Array.from({length:4},()=>client(true)));
    const keys = clients.map(()=>randomUUID());
    const results = await Promise.all(clients.map((db,i)=>transfer('20000',keys[i],db)));
    const index = results.findIndex(r=>r.rejection_code==='rapid_transfers');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(results.filter(r=>r.outcome==='posted')).toHaveLength(3);
    expect(await transfer('20000',keys[index])).toEqual(results[index]);
    expect(await balances(a,b)).toEqual(['69700','60000']);
    const blocked = results[index].id;
    expect((await owner.query('SELECT FROM ledger.journals WHERE operation_id=$1',[blocked])).rowCount).toBe(0);
    expect((await owner.query('SELECT signal FROM ledger.risk_cases WHERE operation_id=$1',[blocked])).rows)
      .toEqual([{signal:'rapid_transfers'}]);
    expect((await owner.query('SELECT principal FROM ledger.daily_spend WHERE wallet=$1',[a])).rows[0].principal).toBe('60000');
    await owner.query("UPDATE ledger.large_transfers SET posted_at=now()-interval '61 seconds' WHERE wallet=$1",[a]);
    expect((await transfer('20000')).outcome).toBe('posted');
  });

  test('high value alerts are atomic with posting and private to administrators', async () => {
    await command(runtime,{actor:admin,type:'deposit',destination:a,amount:'200000'});
    await runtime.query('BEGIN');
    const undone = await transfer('100000');
    await runtime.query('ROLLBACK');
    expect((await owner.query('SELECT FROM ledger.risk_cases WHERE operation_id=$1',[undone.id])).rowCount).toBe(0);
    const key = randomUUID();
    const paid = await transfer('100000',key);
    expect(await transfer('100000',key)).toEqual(paid);
    expect((await read('/admin/risk','a')).statusCode).toBe(403);
    const cases = (await read('/admin/risk','admin')).json();
    expect(cases.filter((item:{operationId:string})=>item.operationId===paid.id))
      .toMatchObject([{signal:'high_value',outcome:'posted'}]);
    await expect(runtime.query('SELECT * FROM ledger.risk_cases')).rejects.toMatchObject({code:'42501'});
  });

  test('only the sender reports, duplicate reports keep evidence, one reviewer can suspend once', async () => {
    const paid = await transfer();
    const path = '/transfers/'+paid.id+'/report';
    expect((await post(path,'b',{reason:'test'})).statusCode).toBe(404);
    expect((await post(path,'a',{reason:' '})).statusCode).toBe(400);
    const ticket = (await post(path,'a',{reason:'Unexpected'})).json().id;
    expect((await post(path,'a',{reason:'Second'})).json().id).toBe(ticket);
    const url = '/admin/risk/'+ticket+'/review';
    const body = {decision:'suspend',reason:'Verified with customer'};
    expect((await post(url,'a',body)).statusCode).toBe(403);
    const secondAdmin = (await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ($1,'admin') RETURNING id",[randomUUID()])).rows[0].id;
    const first = await client(true), second = await client(true);
    await first.query('BEGIN');
    await first.query("SELECT ledger.review_case($1,$2,'suspend',$3)",[admin,ticket,body.reason]);
    const competing = second.query("SELECT ledger.review_case($1,$2,'close','Confirmed') AS ok",[secondAdmin,ticket]);
    await waitUntilBlocked(second,first);
    await first.query('COMMIT');
    expect((await competing).rows[0].ok).toBe(false);
    expect((await post(url,'admin',body)).statusCode).toBe(200);
    expect((await post(url,'admin',{...body,decision:'close'})).statusCode).toBe(409);
    expect((await read('/admin/risk?state=reviewed','admin')).json()[0]).toMatchObject({report:'Unexpected',decision:'suspend'});
    expect((await owner.query("SELECT FROM ledger.audit_events WHERE account_id=$1 AND action='risk_reviewed'",[a])).rowCount).toBe(1);
    expect((await transfer('1')).rejection_code).toBe('account_suspended');
    expect(await balances(a,b)).toEqual(['7000','3000']);
  });
});
