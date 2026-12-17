const key = process.argv[2] ?? 'alice-to-bob-1';
const amountCents = process.argv[3] ?? '3000';
const response = await fetch('http://127.0.0.1:3000/transfers', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${process.env.DEMO_TOKEN}`,
    'content-type': 'application/json',
    'idempotency-key': key,
  },
  body: JSON.stringify({
    sourceAccountId: process.env.DEMO_ALICE,
    destinationAccountId: process.env.DEMO_BOB,
    amountCents,
    currency: 'USD',
  }),
});
console.log(`HTTP ${response.status}`);
console.log(JSON.stringify(await response.json(), null, 2));
