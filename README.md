# Ledger System

A full-stack payment simulator built with TypeScript, Fastify, React and PostgreSQL.

**What happens if the network drops after a payment commits, but before the customer sees the result?**

![Alice’s dashboard after one simulated $30 transfer from a $100 balance](docs/overview.png)

## Follow one transfer

Alice sends Bob $30. PostgreSQL commits the payment, then the browser loses the response. Alice reloads the page and retries.

1. The browser keeps the original payment details and idempotency key in session storage.
2. The API authenticates Alice. PostgreSQL recognizes the same customer, key and payment details and returns the original operation ID. Reusing the key for a different amount returns HTTP 409.
3. Alice has $70 left and Bob has $30. The ledger contains one transfer journal. The worker can issue the receipt separately.

[See the browser test](scripts/verify-ui.ts) · [Explore the posting rules](db/019_risk.sql) · [Read the architecture decisions](system-design.md)

## What you can try

| Area | Examples |
| --- | --- |
| Payments | Send money, share QR requests, schedule transfers, reserve funds and capture a hold |
| Accounting | Inspect debits and credits, issue partial refunds, reconcile balances, export PDF and CSV statements |
| Risk and access | Review unusual transfers, report a payment, revoke sessions and enable email checks on verified profiles |

PostgreSQL locks accounts in a consistent order and checks each journal at commit. Money is stored in integer cents. For a $200 payment with a $1 fee, the sender is debited $201, the recipient is credited $200 and the platform records $1 in fee revenue.

## Run locally

Use a private development machine with Node.js 24, Python 3.11+ and PostgreSQL 17 tools including `initdb` and `pg_ctl` on your PATH. These commands use a macOS or Linux shell and a non-root user.

```sh
git clone --branch dev https://github.com/Aliabnrm/ledger-system.git
cd ledger-system
npm ci
npm run setup:documents
npm run demo:db:start
DEMO_ADMIN_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres" npm run demo:setup
npm run demo:web
npm run build
npm start
```

In a second terminal, run `npm run worker` from the project directory for schedules, receipts and exports. Open [the local app](http://127.0.0.1:3000/ui/). Find the generated Alice, Bob and admin logins in the private `.demo-web.json` file. Sign in as Alice, select **Send money** and enter Bob’s generated username and $30.

For later runs, start the database, API and worker again. Skip the initial setup. Stop the API and worker with Ctrl+C and run `npm run demo:db:stop` to stop PostgreSQL.

**Local simulation only.** The demo uses trust authentication on a loopback database and writes simulated mail to `.local-mail.txt`. Keep credentials, codes and backups private. Use fictional data. Independent security and production reviews are pending.

## Verify the behavior

With the demo database running, these checks use temporary databases. The browser suite uses installed Google Chrome. The restore check also needs `pg_dump` and `pg_restore`.

```sh
export TEST_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres"
npm run typecheck
npm test
npm run verify:ui
LOAD_SECONDS=5 npm run verify:release
```

The [database tests](tests/database.test.ts) exercise concurrent spending, rollback, duplicate requests and competing refunds. The [release check](scripts/verify-release.ts) runs two local workloads and verifies balances, journals and daily spending after restoring a backup. The short run is a smoke test. Throughput depends on the machine and workload.

## Project guide

- [Walkthroughs](walkthroughs.md) and [UI design](web/DESIGN.md)
- [Architecture and trade-offs](system-design.md) and [operations guide](operations.md)
- [Sprint plan and API contracts](sprint-plan.md) and [engineering prompts](sprint-prompts.md)
