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

## Identity and mail

Upgrade through migration 010 first. Stop the old API before applying 011 as the owner
because it retires direct runtime access to start_session. Run npm install, build and restart.
In the local demo, npm run demo:web applies missing 010 and 011 and provisions a dedicated
funding identity without login credentials. Existing accounts keep their balances.

Keep DEMO_MODE=true strictly on a private local machine. Anyone who can read the latest
.local-mail.txt can use that code. This simulates mailbox access. For actual mail set
DEMO_MODE=false, RESEND_API_KEY and MAIL_FROM (verified sender) in the environment.
The API uses the [Resend send endpoint](https://resend.com/docs/api-reference/emails/send-email).
Non-demo wallets start at zero. Without mail configuration requests return 503.
No live provider delivery has been tested.

A 202 means the request was accepted. Ineligible requests receive the same response.
Delivery runs in process. A crash or provider failure can lose mail. Check for
"Identity mail delivery failed" and request a replacement code. The previous code expires
immediately upon replacement. Expired rows are removed on subsequent requests.
The Fastify limiter bounds per-IP requests per process each minute (5 sends, 12 confirmations
per flow, 15 logins). Review shared limits, trusted proxy configuration, TLS and durable
delivery before public deployment.

For rollback stop the new API, restore EXECUTE on ledger.start_session(uuid,bytea) to
ledger_runtime as owner, and deploy the previous API and UI together. Keep the new tables
and all posted journals. Revoke that grant before re-enabling the new API.
Review pending. Trace simultaneous confirmations through src/identity.ts and db/011_identity.sql
and check that the losing request never creates a second posting.

## Dashboard upgrade

Apply db/012_dashboard.sql as the migration owner after 011, then rebuild and restart
the API and UI. Local demo:web applies the migration automatically. The migration adds
two indexes and one read-only function. Index creation may block writes, so plan a
maintenance window for a large database. Revert the API and UI together if needed.
Indexes and function can remain in place. No ledger rows need to be restored.

Check GET /dashboard as a customer. Sum of account balances should equal the newest
closingCents. In every period openingCents + inCents − outCents must equal closingCents.
If unexpected, check reconciliation and UTC journal posting dates before changing anything.
Review pending. Trace a reversal across two months using tests/database.test.ts and
db/012_dashboard.sql. The dashboard has not been benchmarked under production load.

## Payment requests

Upgrade through 012 then apply 013_recipients.sql once as database owner. The Desktop
demo:web command upgrades from 012. Install locked dependencies, rebuild and restart.
To roll back, restore the previous API and UI together. Retain request rows, saved
recipients, audits and journals. No posting function was replaced.

Resolve an exact username with POST /recipients/resolve and {"username":"taylor"}.
Create a request with POST /payment-requests and {"id":"<random UUID v4>","accountId":"<owned UUID>","amountCents":"1234"}.
Retry creation using identical values after a timeout. The browser retains the creation
key while the form remains mounted. After a reload check recent requests before creating another.
A signed-in customer can read a shared request. Only the requester can cancel.
POST /payment-requests/:id/pay accepts {"sourceAccountId":"<owned UUID>"} and an Idempotency-Key.
The server selects the amount and destination. An unavailable request returns 409.
Retry an uncertain payment with its exact key and source. Rejected payments keep their
original outcome. A new attempt requires a fresh key. Reversing a paid transfer leaves the
request closed. Inspect the request_paid audit detail to find the operation ID.

Review pending. Inspect the competing payer test and confirm that the row lock, payment,
receipt event and terminal request state share one database transaction. Username lookup
is exact and throttled, but lets signed-in customers discover active accounts. Before a
public rollout review discoverability preferences, proxy log redaction, shared limits and
the public HTTPS origin. Local links cannot reach a different device.

## Notification and document worker

Apply db/014_documents.sql once after 013 as the owner. For the Desktop demo, demo:web
applies it. Use Python 3.11+ and npm run setup:documents in each checkout before tests,
browser checks or running the worker. DOCUMENT_PYTHON can point to an equivalent Python
executable with the pinned requirements. Rebuild the UI and restart API and worker.
The existing worker now alternates receipt and document processing. A stopped worker
delays both. Existing issued receipts do not produce a notification on migration.

POST /documents with {"accountId":"<owned UUID>","month":"2026-12"} or
{"operationId":"<posted UUID>"} returns 202 and a job ID. GET /documents shows
pending, ready or failed. GET /documents/<id>/pdf and /csv require the requesting
customer session. CSV is available for statements only. No bearer tokens in URLs.
Use POST /notifications/read with {} to mark the entire inbox read, including
older items outside the latest 50.

Each customer may have 100 nonexpired jobs. Output expires 24 hours after request.
The worker deletes expired records in batches. Expiration cannot retract files already
downloaded or remove backups. A 60-second lease protects each attempt. Rendering is
limited to 30 seconds and 12 MiB of encoded output. Check the Python installation on
render_failed. Explicit errors retry after five seconds up to three attempts. Crashes
recover on lease expiry. After a terminal failure, request a new file. A too_many_rows
failure means the selected period exceeds 5,000 entries. No partial export is served.
The CSV uses decimal USD with separate debit and credit fields. Preserve numeric text on
import into spreadsheets with limited decimal precision. The PDF includes a snapshot
timestamp and repeats overall totals on each page.

For rollback restore the previous worker, API and UI together. Keep the tables and
receipt trigger to preserve events. Pending jobs resume after redeploying this version.
Monitor storage during rollback since expiry cleanup pauses. Independent review pending.
Trace a stale worker token through finish_document and verify owner checks on downloads.

## Scheduled payments

Apply db/015_schedules.sql once after 014 as owner. demo:web upgrades the local database.
Rebuild and restart API and worker. The worker polls for due dates every second when idle
in a separate loop from document rendering. Execution can be delayed by contention or downtime.
The customer can close the browser. This is a local simulation and requires a running worker.

POST /schedules with a customer session and a new UUID v4 as id. For example, replace
the placeholder IDs and use a future instant.

```json
{
  "id":"<new uuid>",
  "sourceAccountId":"<owned wallet>",
  "destinationAccountId":"<recipient wallet>",
  "amountCents":"100",
  "firstAt":"2027-01-31T09:00:00Z",
  "frequency":"monthly"
}
```

Reuse the identical body after a timeout. Never recreate an uncertain schedule under
a fresh ID. GET /schedules shows active and paused plans (100 maximum combined) and
the latest 50 terminal plans. PATCH /schedules/:id with {"action":"pause","version":1}
uses the current version. Refresh after a conflict. Cancellation cannot recall a posted
payment. Resuming skips elapsed dates. Cancel an overdue paused one-time plan.

Daily and weekly repeats use fixed UTC time. Monthly repeats clamp to the last day
where necessary, then return to the original UTC day. Local times can shift with
daylight saving. The worker checks account status and funds at execution. Declines
notify the owner and do not retry that occurrence. On restart, occurrences at least
24 hours late are skipped as a group, with one skipped record at the first missed
date. At most one more recent occurrence is due. A stale one-time plan expires.

Inspect schedule_runs and the schedule audit events by scheduleId. Database errors
roll back the claim and posting together. Persistent errors warrant investigation
as a repeatedly failing oldest row can delay other plans. Do not manually post a
replacement transfer. If rolling back, stop all new worker instances before restoring
the prior app and worker. Preserve schedule rows. Review overdue active plans before
restarting scheduling. Independent review pending. Inspect the cancellation race test
and the single transaction in ledger.run_schedule().

## Payment holds

Apply db/016_holds.sql once as the owner after 015. The local demo:web command upgrades
the existing database. This migration replaces the posting function body with a wrapper
that delegates to a private implementation. Keep the new database functions in place if
rolling the API, UI and worker back. Removing the availability check while holds exist
would allow the same funds to be spent twice. The older UI only shows posted balances.
Restore the new UI to let customers manage holds, or allow the reservations to expire.

Use POST /holds with a new UUID v4 as id, two account UUIDs as sourceAccountId and
destinationAccountId and a positive amountCents string. A repeated UUID with matching
fields returns the same hold in its current state. A changed payload returns 409.
Insufficient funds returns 422 and leaves a durable declined outcome. Each source
account supports 100 live holds. GET /holds returns active and the 50 newest terminal
holds for the signed-in participant. Declines are private to the payer.

The payee sends POST /holds/:id/capture with {} and an Idempotency-Key. Retry with
the same key after uncertainty. The capture key is scoped to the payee's capture
attempts. A fresh key after success still returns the original operation. An account
suspension leaves the reservation in place. Repeated rejected attempts under the same
key replay their rejection. After reactivation, use a new key. The source owner or
payee may send POST /holds/:id/cancel with {}. No partial capture or increase is allowed.

Use GET /accounts/:id to compare balanceCents, heldCents and availableCents. Available
equals posted less active holds for active accounts. Suspended accounts have zero
available. Expiry is evaluated at read and debit time even without a worker. The worker
also finalizes up to 100 expired rows every 15 seconds. Audit records use the payer as
the expiry subject. Capture has a separate payee audit event linking the transfer ID.
Review pending. Inspect the private function grants and the concurrent authorization,
capture, cancellation and interrupted capture tests before public deployment.

## Phase 2 upgrade

Stop the worker and API and back up the database. Apply db/017_finance.sql after
016 as the database owner. This migration changes entry uniqueness, creates the fee
account, and backfills daily spend from journals. Allow time for table locks and
the initial history scan. Old holds and schedules retain a zero fee.

In the local demo, run npm run demo:web to migrate, then npm run build. Restart
the API and worker. Refresh open browser tabs. Verify the dashboard limits, existing
balances and reconciliation before sending simulated funds. For an incompatible
rollback restore the backup and the matching application together in isolation.
Never remove the fee credits from posted journals.

Run npm run verify:release with TEST_DATABASE_URL pointing to a local administrator
connection. The isolated backup and restore exercise checks the daily spend cache
against journal totals. Independent engineering review remains pending.

## Phase 3 upgrade

Stop the API and worker. Back up PostgreSQL and apply db/018_security.sql then
db/019_risk.sql as owner. The local demo runs these migrations with npm run demo:web.
Build the UI with npm run build and restart the API and worker. Reload open tabs.
Older sessions retain their expiry and use a start time inferred from the one-hour
lifetime. The risk window includes qualifying transfers from the preceding minute.
Historical transfers do not generate retroactive alerts. Restore the backup with
the previous release in isolation if migration recovery is necessary.

Keep demo mode and its local mailbox restricted to local tests. Verify mail delivery
before enabling email checks. Keep mailbox files, codes and session tokens private.
Review open cases in Operations. Confirm account identity independently before
suspension. Use account status controls with a reason for reinstatement. Monitor
queue age and storage growth of the large transfer index and security audit events.
Before any real customer deployment, review retention, authentication, fraud thresholds
and incident handling with qualified reviewers. Independent review is pending.

## Docker Compose

Use `sh scripts/compose.sh` for every Compose command from the project root.
It creates .env.compose once with independent random database passwords. Standard
Compose interpolation still gives exported shell variables precedence. Keep the
file private and paired with the volumes. A missing file will generate different
passwords, so restore the original before reconnecting to an existing volume.
Do not share service logs without reviewing them for identifying details.

- Use `LEDGER_PORT=3100 sh scripts/compose.sh up --build --wait` if port 3001 is busy.
  Only the HTTP port is published, on loopback. PostgreSQL stays on the Compose network.
- Inspect `sh scripts/compose.sh ps -a`. A successful init container exits with code 0.
  The API readiness endpoint at /health/ready checks database connectivity and function
  access. It does not guarantee worker health. Request a statement to verify the worker.
- The initialization job takes an advisory lock, applies numbered migrations and records
  checksums in public.schema_versions. Append a migration instead of editing applied SQL.
  Only the database and init job receive database owner credentials. The API and worker
  use ledger_app with ledger_runtime privileges. No static CLI token is provisioned.
- `sh scripts/compose.sh down` retains both volumes. Adding -v permanently deletes the
  database and demo credentials. Back up both before any destructive operation.
- The check-container script posts a test payment. Use it only in a disposable project
  with the initial balances. CI runs it twice across a shutdown to verify replay and storage.

## Public portfolio

The static site lives in site/. It has no API endpoint or connection to the local
database. Verify it with `node scripts/verify-site.mjs` after npm ci with Chrome installed.
To check the deployed site set PREVIEW_URL to its HTTPS URL. After review, publish
only the site directory using `git subtree push --prefix=site origin gh-pages`.
Keep GitHub Pages configured for the root of that branch. Never upload .env files,
local mail, credentials, PostgreSQL data or backups.
