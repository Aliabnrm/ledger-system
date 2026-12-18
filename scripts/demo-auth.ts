import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import pg from 'pg';
import { passwordHash } from '../src/auth.js';
import { processReceipt } from '../src/receipts.js';
import { buildApp } from '../src/app.js';

if (process.env.DEMO_MODE !== 'true' || !process.env.DEMO_ADMIN_DATABASE_URL || !process.env.DATABASE_URL) {
  throw new Error('Run this walkthrough in the local demo.');
}
const owner = new pg.Client({ connectionString: process.env.DEMO_ADMIN_DATABASE_URL });
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const app = buildApp(pool, [], false);
const scenario = process.argv[2];
let committedOperationId: string | undefined;
if (scenario === 'recovery') {
  app.addHook('onSend', async (request, reply, body) => {
    if (reply.statusCode === 201 && request.headers['idempotency-key'] === 'lost-response' && !committedOperationId) {
      committedOperationId = JSON.parse(String(body)).id;
      reply.hijack();
      reply.raw.destroy();
    }
    return body;
  });
}
const passwords = new Map<string, string>();
const run = randomBytes(6).toString('hex');
await owner.connect();
try {
  const installed = await owner.query("SELECT to_regclass('ledger.sessions') AS sessions");
  if (!installed.rows[0].sessions) {
    await owner.query(await readFile(new URL('../db/006_sessions.sql', import.meta.url), 'utf8'));
  }
  if (scenario === 'history' || scenario === 'recovery' || scenario === 'receipts') {
    await owner.query(await readFile(new URL('../db/007_history.sql', import.meta.url), 'utf8'));
  }
  if (scenario === 'recovery') {
    await owner.query(await readFile(new URL('../db/008_operations.sql', import.meta.url), 'utf8'));
  }
  if (scenario === 'receipts') {
    await owner.query(await readFile(new URL('../db/009_receipts.sql', import.meta.url), 'utf8'));
  }
  await owner.query('BEGIN');
  for (const name of ['alice', 'bob', 'admin']) {
    const role = name === 'admin' ? 'admin' : 'customer';
    const username = name + '_' + run;
    const password = randomBytes(24).toString('hex');
    passwords.set(name, password);
    const salt = randomBytes(16);
    const hash = await passwordHash(password, salt);
    const { rows: [user] } = await owner.query(
      'INSERT INTO ledger.users(identity_subject,role) VALUES ($1,$2) RETURNING id', [username, role]);
    await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)', [user.id, username, salt, hash]);
  }
  await owner.query('COMMIT');
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  async function call(method: string, path: string, expected: number, token?: string, payload?: object, key?: string) {
    const headers: Record<string, string> = {};
    if (key) headers['idempotency-key'] = key;
    if (token) headers.authorization = 'Bearer ' + token;
    if (payload) headers['content-type'] = 'application/json';
    const responsePromise = fetch(base + path, { method, headers, body: JSON.stringify(payload) });
    if (expected === 0) {
      await assert.rejects(responsePromise);
      console.log(method, path, '→ no HTTP response');
      return;
    }
    const response = await responsePromise;
    console.log(method, path, '→', response.status);
    assert.equal(response.status, expected);
    if (response.status !== 204) return response.json();
  }
  async function login(name: string) {
    const result = await call('POST', '/sessions', 201, undefined,
      { username: name + '_' + run, password: passwords.get(name) });
    return result.token as string;
  }
  if (scenario === 'receipts') {
    const alice = await login('alice');
    const bob = await login('bob');
    const admin = await login('admin');
    const source = (await call('POST', '/accounts', 201, alice, {})).id;
    const destination = (await call('POST', '/accounts', 201, bob, {})).id;
    console.log('1. Fund Alice and send Bob $30. Retry the same payment.');
    await call('POST', '/deposits', 201, admin, { destinationAccountId: source, amountCents: '10000', currency: 'USD' }, 'fund');
    const payment = { sourceAccountId: source, destinationAccountId: destination, amountCents: '3000', currency: 'USD' };
    const posted = await call('POST', '/transfers', 201, alice, payment, 'one-payment');
    assert.deepEqual(await call('POST', '/transfers', 201, alice, payment, 'one-payment'), posted);
    console.log('2. The payment committed. Process pending receipt jobs.');
    const path = '/operations/' + posted.id + '/receipt';
    const deadline = Date.now() + 35000;
    while (Date.now() < deadline) {
      const { rows } = await owner.query(`SELECT 1 FROM ledger.receipts JOIN ledger.receipt_outbox USING(event_id)
        WHERE operation_id=$1`, [posted.id]);
      if (rows.length) break;
      const result = await processReceipt(pool);
      if (!result) await new Promise(resolve => setTimeout(resolve, 100));
    }
    const receipt = await call('GET', path, 200, alice);
    const recipient = await call('GET', path, 200, bob);
    assert.equal(receipt.receiptId, recipient.receiptId);
    assert.equal(receipt.amountCents, '3000');
    console.log('3. Both users see the same receipt', receipt.receiptId);
    assert.equal((await call('GET', '/accounts/' + source, 200, alice)).balanceCents, '7000');
    assert.equal((await call('GET', '/accounts/' + destination, 200, bob)).balanceCents, '3000');
    console.log('One transfer receipt. Alice has $70 and Bob has $30.');
  } else if (scenario === 'recovery') {
    const alice = await login('alice');
    const bob = await login('bob');
    const admin = await login('admin');
    const source = (await call('POST', '/accounts', 201, alice, {})).id;
    const destination = (await call('POST', '/accounts', 201, bob, {})).id;
    await call('POST', '/deposits', 201, admin, { destinationAccountId: source, amountCents: '10000', currency: 'USD' }, 'fund');
    const transfer = { sourceAccountId: source, destinationAccountId: destination, amountCents: '3000', currency: 'USD' };

    console.log('1. Send $30 and lose the HTTP response after PostgreSQL commits.');
    await call('POST', '/transfers', 0, alice, transfer, 'lost-response');
    console.log('2. Repeat the same request with the same key.');
    const replay = await call('POST', '/transfers', 201, alice, transfer, 'lost-response');
    assert.equal(replay.id, committedOperationId);
    const sender = await call('GET', '/accounts/' + source, 200, alice);
    const receiver = await call('GET', '/accounts/' + destination, 200, bob);
    assert.equal(sender.balanceCents, '7000');
    assert.equal(receiver.balanceCents, '3000');
    console.log('One transfer posted. Alice has $70 and Bob has $30.');
    console.log('3. Inspect the financial audit and compare the balances to the ledger.');
    const audit = await call('GET', '/admin/audit?operationId=' + replay.id, 200, admin);
    assert.equal(audit.events.length, 1);
    const report = await call('GET', '/admin/reconciliation', 200, admin);
    assert.equal(report.mismatchCount, 0);
    console.log('One posting event. No balance differences.');
  } else if (scenario === 'history') {
    const alice = await login('alice');
    const bob = await login('bob');
    const admin = await login('admin');
    const source = (await call('POST', '/accounts', 201, alice, {})).id;
    const destination = (await call('POST', '/accounts', 201, bob, {})).id;
    const payload = { sourceAccountId: source, destinationAccountId: destination, amountCents: '3000', currency: 'USD' };

    console.log('1. Fund Alice with $100 and send $30 to Bob.');
    await call('POST', '/deposits', 201, admin, { destinationAccountId: source, amountCents: '10000', currency: 'USD' }, 'fund');
    const payment = await call('POST', '/transfers', 201, alice, payload, 'transfer');
    const path = '/operations/' + payment.id;
    console.log('2. Filter Alice’s history to posted transfers. View the same journal as Alice and as an admin.');
    const history = await call('GET', '/accounts/' + source + '/operations?type=transfer&status=posted', 200, alice);
    assert.deepEqual(history.operations.map((item: { id: string }) => item.id), [payment.id]);
    const herView = await call('GET', path, 200, alice);
    const fullView = await call('GET', path, 200, admin);
    assert.equal(herView.entries.length, 1);
    assert.equal(fullView.entries.length, 2);
    console.log('Alice sees her debit. The administrator sees Alice’s debit and Bob’s credit.');
    console.log('3. Reverse the transfer and retry using the same key.');
    const url = '/transfers/' + payment.id + '/reversals';
    const reason = { reason: 'Correct test payment' };
    const reversal = await call('POST', url, 201, admin, reason, 'reverse');
    assert.deepEqual(await call('POST', url, 201, admin, reason, 'reverse'), reversal);
    const original = await call('GET', path, 200, alice);
    const correction = await call('GET', '/operations/' + reversal.id, 200, admin);
    assert.equal(original.reversalId, reversal.id);
    assert.equal(correction.originalId, payment.id);
    assert.equal(original.status, 'posted');
    assert.notEqual(original.journalId, correction.journalId);
    assert.equal((await call('GET', '/accounts/' + source, 200, alice)).balanceCents, '10000');
    assert.equal((await call('GET', '/accounts/' + destination, 200, bob)).balanceCents, '0');
    console.log('Two linked journals. Alice is back at $100 and Bob is at $0.');
    console.log('4. Bob spends the money from a second transfer before the admin reverses it.');
    const second = await call('POST', '/transfers', 201, alice, payload, 'second-transfer');
    const thirdAccount = (await call('POST', '/accounts', 201, bob, {})).id;
    await call('POST', '/transfers', 201, bob, { ...payload, sourceAccountId: destination, destinationAccountId: thirdAccount }, 'spend');
    const rejected = await call('POST', '/transfers/' + second.id + '/reversals', 422, admin, reason, 'try-reverse');
    assert.equal(rejected.rejectionCode, 'insufficient_funds');
    const detail = await call('GET', '/operations/' + rejected.id, 200, admin);
    assert.equal(detail.journalId, null);
    console.log('Reversal rejected. No correction journal was created.');
  } else if (scenario === 'funding') {
    const alice = await login('alice');
    const bob = await login('bob');
    const admin = await login('admin');
    const source = (await call('POST', '/accounts', 201, alice, {})).id;
    const destination = (await call('POST', '/accounts', 201, bob, {})).id;
    const path = '/accounts/' + source;
    const deposit = { destinationAccountId: source, amountCents: '10000', currency: 'USD' };
    const transfer = { sourceAccountId: source, destinationAccountId: destination, amountCents: '3000', currency: 'USD' };

    console.log('1. Alice tries to fund herself. Only an administrator can deposit.');
    await call('POST', '/deposits', 403, alice, deposit, 'customer-attempt');
    console.log('2. Admin deposits $100 twice with the same key.');
    const first = await call('POST', '/deposits', 201, admin, deposit, 'fund');
    const retry = await call('POST', '/deposits', 201, admin, deposit, 'fund');
    assert.equal(first.id, retry.id);
    console.log('Both replies refer to one deposit', first.id);
    assert.equal((await call('GET', path, 200, alice)).balanceCents, '10000');

    console.log('3. Suspend Alice. She can read her $100 balance but cannot send $30.');
    await call('PATCH', path + '/status', 200, admin, { status: 'suspended', reason: 'Review' });
    const blocked = await call('POST', '/transfers', 422, alice, transfer, 'first-payment');
    assert.equal(blocked.rejectionCode, 'account_suspended');
    const suspended = await call('GET', path, 200, alice);
    assert.equal(suspended.balanceCents, '10000');
    assert.equal(suspended.status, 'suspended');

    console.log('4. Reactivate Alice. The old key still returns the recorded rejection.');
    await call('PATCH', path + '/status', 200, admin, { status: 'active', reason: 'Review complete' });
    const replay = await call('POST', '/transfers', 422, alice, transfer, 'first-payment');
    assert.deepEqual(replay, blocked);
    console.log('5. Alice authorizes a new $30 payment with a fresh key.');
    await call('POST', '/transfers', 201, alice, transfer, 'new-payment');
    const sender = await call('GET', path, 200, alice);
    const receiver = await call('GET', '/accounts/' + destination, 200, bob);
    assert.equal(sender.balanceCents, '7000');
    assert.equal(receiver.balanceCents, '3000');
    console.log('Verified balances: Alice $70, Bob $30. Total $100.');
  } else {
    console.log('1. Alice signs in and opens an account.');
    const alice = await login('alice');
    const account = await call('POST', '/accounts', 201, alice, {});
    const path = '/accounts/' + account.id;
    const list = await call('GET', '/accounts', 200, alice);
    assert.equal(list.accounts[0].id, account.id);
    assert.equal(list.accounts[0].balanceCents, '0');
    console.log('Alice sees her new account at $0.00.');
    console.log('2. Bob signs in. Predict whether knowing the ID lets him read Alice’s account.');
    const bob = await login('bob');
    await call('GET', path, 404, bob);
    console.log('Bob receives the same response as for an unknown account.');
    console.log('3. An administrator may inspect the account.');
    const admin = await login('admin');
    await call('GET', path, 200, admin);
    console.log('4. Alice signs out. Try her old token again.');
    await call('DELETE', '/sessions/current', 204, alice);
    await call('GET', path, 401, alice);
    console.log('The session was revoked. The account still exists.');
  }
} finally {
  await owner.query('ROLLBACK');
  await owner.query("UPDATE ledger.sessions SET revoked_at=now() WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM ledger.credentials WHERE username = ANY($1::text[]))",
    [Array.from(passwords.keys(), name => name + '_' + run)]);
  await app.close();
  await pool.end();
  await owner.end();
}
