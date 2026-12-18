# Ledger operations

## Recover a payment with an unknown result

1. Keep the original account IDs, amount, currency and idempotency key.
2. After a timeout or HTTP 503, repeat the original request with that key. The database may have committed before the client lost contact.
3. A 201 returns the operation ID. A recorded rejection replays with its original ID. A 409 means the same key belongs to different details.
4. Use GET /operations/{id} to inspect the payment. An administrator can use GET /admin/audit?operationId={id} to see the posting event.

The server retries an explicit PostgreSQL serialization failure or deadlock up to twice with exponential backoff and jitter. A connection failure during an attempted payment can leave the result uncertain. The API returns 503 and relies on the client to reuse the key.

## Investigate a balance mismatch

1. Sign in as an administrator and call GET /admin/reconciliation. Capture the account ID, stored cents, ledger cents and X-Request-Id.
2. Compare the account’s posted entries and audit records. Check the logs for a payment retry, failure, manual change or restore.
3. Preserve the evidence. Any repair needs a documented accounting decision. This release detects discrepancies and leaves balances unchanged.

The server checks at startup and every hour. Logs include the mismatch count and the number of API connections waiting for a PostgreSQL lock at that moment. Payment logs include request and operation IDs, duration, outcome and retry count. Load verification samples lock contention independently every 100 ms.

## Verify the release locally

Use a PostgreSQL administrator connection with permission to create temporary databases and roles. Install pg_dump and pg_restore alongside psql.

```sh
npm run demo:db:start
export TEST_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres"
npm test
npm run typecheck
npm run verify:release
```

The release check creates a fresh database, applies migrations, runs two HTTP workloads with ten clients each, replays some requests with the original key and checks that each unique payment posts once. It compares stored balances with ledger entries, checks journals and repeats the checks after restoring the backup to a fresh database. The temporary databases are dropped at the end. Use LOAD_SECONDS=30 for a shorter check. The default is 300 seconds per workload.

Fast-check prints the seed and path for a failing generated sequence. Set PAYMENT_TEST_SEED and PAYMENT_TEST_PATH to replay it.

## Local baseline

Measured on an Apple M2 with PostgreSQL 17.11, ten HTTP clients and 30 seconds per workload. The client and server ran on the same machine.

| Workload | Requests per second | p95 latency | Max sampled lock waiters | Errors |
|---|---:|---:|---:|---:|
| Independent accounts | 5,193 | 2.63 ms | 0 | 0 |
| Shared source account | 2,182 | 5.39 ms | 9 | 0 |

The backup restored 219,070 posted transfers with zero discrepancies. Use p95 below 15 ms as a provisional local regression target for both workloads under the same conditions. This is a short baseline. Run the five-minute profile before relying on it for sustained performance.

## Receipt delivery

Start the separate worker with `npm run worker`. It polls every 500 ms when idle. Stop it with Control-C. A payment and its outbox event commit together. While the worker is offline, payments can continue and unprocessed jobs accumulate.

1. Inspect a receipt by operation ID. For a missing receipt, confirm that the operation posted after migration 009 and that a worker is running. A 404 can also indicate insufficient access.
2. Check worker logs by event ID. An interrupted claim becomes eligible again after 30 seconds. Explicit write failures on the first four attempts wait 1, 2, 4 and 8 seconds. A write error on attempt five or later parks the event. Database outages and interrupted claims recover through lease expiry.
3. Inspect GET /admin/receipts/failed, resolve the underlying error, then POST /admin/receipts/{eventId}/retry. Requeue records an audit event and retains the original receipt ID. A duplicate retry receives 404 once the event leaves the failed state.
4. Read the original receipt and reconcile balances. Replaying the payment with a fresh key would create a new payment intent.

For an isolated failure exercise, run `npm test -- -t "receipt recovery"` with TEST_DATABASE_URL configured. The tests disconnect a worker at two commit boundaries, advance the lease in the test database, simulate a failed insert, and check recovery. The tests also hold a row lock while another worker processes a different event.
