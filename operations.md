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
