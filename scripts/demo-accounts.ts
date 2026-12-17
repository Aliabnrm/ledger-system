import { randomUUID } from 'node:crypto';

const base = `http://127.0.0.1:${process.env.PORT ?? 3000}`;
const source = process.env.DEMO_ALICE;
const otherCustomer = process.env.DEMO_BOB;
const token = process.env.DEMO_TOKEN;
if (!source || !otherCustomer || !token) throw new Error('Run demo:setup to configure the demo.');

async function step(label: string, path: string, expectedStatus: number, body?: object, key?: string) {
  const method = body ? 'POST' : 'GET';
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  console.log(`\n${label}\n${method} ${path}`);
  if (body) console.log(JSON.stringify(body));
  if (key) console.log(`Idempotency-Key: ${key}`);
  const response = await fetch(base + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  console.log(`HTTP ${response.status} ${JSON.stringify(result)}`);
  if (response.status !== expectedStatus) throw new Error(`Expected HTTP ${expectedStatus}.`);
  return result;
}

const initial = await step('1. Read Alice’s funded account.', `/accounts/${source}`, 200);
if (BigInt(initial.balanceCents) < 100n) throw new Error('Alice needs at least $1 for the walkthrough.');
const account = await step('2. Open a second account for Alice.', '/accounts', 201, {});
const path = `/accounts/${account.id}`;
const before = await step('3. Check that the new account starts at zero.', path, 200);
if (before.balanceCents !== '0') throw new Error('Expected a new account with a zero balance.');
const payment = { sourceAccountId: source, destinationAccountId: account.id, amountCents: '100', currency: 'USD' };
const key = randomUUID();
const transfer = await step('4. Move $1 between Alice’s accounts.', '/transfers', 201, payment, key);
const retry = await step('5. Retry the same transfer.', '/transfers', 201, payment, key);
if (retry.id !== transfer.id) throw new Error('Expected the original transfer ID.');
const after = await step('6. Read the new balance after the retry.', path, 200);
if (after.balanceCents !== '100') throw new Error('Expected the new account to contain exactly $1.');
await step('7. Try to read Bob’s balance as Alice.', `/accounts/${otherCustomer}`, 404);
