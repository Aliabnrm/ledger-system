# ledger-system

This learning project contains a PostgreSQL ledger and a Fastify API for opening accounts, reading balances, and transferring money. The API accepts password sessions and listens on 127.0.0.1. Explicit demo mode also supports Alice’s original demo token. Administrators can fund accounts and change their status.

[Engineering prompts for all fifteen sprints](sprint-prompts.md) · [Sprint plan](sprint-plan.md) · [Architecture decisions](system-design.md)

## Sprint 15 · Phase 3 security and fraud review

Use the [upgrade guide](operations.md#phase-3-upgrade) for an existing demo.

1. Open **Security** to check recent activity and active password sessions. Sign in
   separately in a second browser and end that session from the first browser.
   The second session loses access on its next request.
2. A newly registered customer with verified email can enable the optional email
   check. In local demo mode read the latest code from .local-mail.txt. Confirm
   the change, sign out and sign back in with the password and a fresh code.
   Seeded demo users have no verified mailbox.
3. As Alice, send Bob $10. Open **Activity → View → Report a transfer** and add a
   brief reason. Keep passwords, codes and other sensitive data out of the report.
4. As admin, open **Operations → Risk review**, inspect the payment and choose
   **Review case → Close without changes**. Record a reason and check Reviewed cases.
   The payment remains posted. Suspension blocks both credits and debits until an
   administrator restores the account in Overview.
5. In a funded test account, send $200 four times within a minute. The first three
   payments cost $603 in total. The fourth is rejected with no additional debit.
   A single posted payment of $1,000 or more creates a review case automatically.

These are simulation defaults. See [the sprint contract](sprint-plan.md) and
[design decisions](system-design.md) for the exact boundaries.

## Sprint 14 · Phase 2 financial features

For the existing local demo, follow the [upgrade guide](operations.md#phase-2-upgrade).
Use simulated USD only.

1. Send $30 from Alice to Bob. With $100 and $0 at the start, they now have $70 and $30.
2. As Bob, open **Activity → View** on the incoming transfer. Choose **Issue refund**,
   enter $10 and a reason, then review and confirm. Follow **View original payment**.
   The original remains $30 with $20 refundable. Alice has $80 and Bob has $20.
3. Try to refund $20.01. Both the form and the database enforce the remaining amount.
4. As Alice, review a $200 transfer. The review shows $201 including a $1 sender fee.
   Close the review to avoid a debit. To post it, first use the admin demo to add funds.
5. Check **Overview → Your accounts**. Sending $30 consumes $30 of the $5,000 UTC
   daily limit, even after a refund. The allowance is separate from available cash.

See [ADR-16](system-design.md#adr-16--fees-refunds-and-daily-limits) for accounting rules.

## Sprint 13 · Authorize and capture a payment

Upgrade the existing Sprint 12 demo with `npm run demo:web`, `npm run build`, then
restart the API and worker. See [hold operations](operations.md#payment-holds).

1. Sign in as Alice. In **Holds**, enter Bob's exact username and $30. Review the
   destination account, then authorize. The authorization expires after 24 hours.
2. Check **Overview**. With $100 originally posted and no other holds, Alice still
   has $100 posted, $30 held and $70 available. A new $70.01 debit should fail.
3. Sign in as Bob. In **Holds**, choose **Capture payment** and confirm.
   Bob receives $30. Alice now has $70 posted, $0 held and $70 available.
4. Try a second hold and cancel it before capture. Check that available funds return
   without creating a posted transfer. Refresh Overview after the other customer acts.

The receiving customer plays the merchant in this simulation. The posted ledger, cash
flow chart and monthly statements change only on capture. The full [API contract](sprint-plan.md#sprint-13--holds)
and [architecture decision](system-design.md#adr-15--reserve-funds-before-capture) cover the rules.

## Sprint 12 · Schedule a payment

For a Sprint 11 Desktop upgrade run `npm run demo:web`, `npm run build`, then restart
`npm start` and `npm run worker` in separate terminals. Keep the database and worker running.

1. Sign in as Alice and choose **Schedules**. Enter Bob's full username, $1.00 and
   a local time two minutes ahead. Leave Repeat set to Once.
2. Review the destination account, local time and UTC time. Confirm. No money moves yet.
3. Check Notifications for the upcoming payment. Pause it, then resume before the due time.
4. Wait for the worker, then refresh Schedules. Choose **View transaction**. With active
   accounts and sufficient funds, Alice loses $1 and Bob receives $1 exactly once.
5. To try a recurring plan without another charge, schedule it for tomorrow and cancel it.

The worker uses UTC for repeat dates. No funds are held. A decline ends that occurrence.
A recurring schedule continues until cancelled. See [the schedule contract](sprint-plan.md#sprint-12--customer-payment-schedules)
and [timing and recovery rules](operations.md#scheduled-payments).

## Sprint 11 · Notifications and documents

The worker and integration tests need Python 3.11+ with ReportLab. After npm ci, run
`npm run setup:documents` once per checkout. For an existing Sprint 10 demo run
`npm run demo:web`, `npm run build`, then restart both `npm start` and `npm run worker`.
Use the [operations guide](operations.md#notification-and-document-worker) for other installations.

1. Send a simulated $10 as Alice. Open Notifications as Bob after receipt issuance.
   Click the incoming transfer to mark it read and inspect its ledger entries.
2. Choose **Prepare receipt PDF** and wait for **Download PDF**. Older issued receipts
   are available from transaction details even if they predate notifications.
3. Open **Activity**, select the same wallet and UTC month, and choose **Prepare statement**.
   Download PDF and CSV. Check that opening plus credits minus debits equals closing.
   Current-month reports are snapshots. Prepare a new statement to include later payments.

Files are private for 24 hours. Monthly statements include posted entries only, up to
5,000 per wallet per month. See [the API contract](sprint-plan.md#sprint-11--notifications-receipts-and-monthly-reports).

## Sprint 10 · Send and request money

Upgrade an existing Sprint 9 demo with `npm ci`, `npm run demo:web`, `npm run build`
and restart the API and worker. The existing Desktop copy keeps its accounts.

1. Sign in as Bob. Choose **Requests**, enter 12.34 and create a request. Download the QR or copy the link.
2. Sign out and sign in as Alice. Under **Requests**, upload the image or paste the link.
   Check Bob's username, the account and $12.34. Choose **Review request**, **Save recipient**
   and **Confirm payment**. Alice's balance should fall by $12.34.
3. Bob can refresh **Requests** to see Paid. Reopening the link cannot pay it again.
4. Under **Send money**, select the saved recipient or type Bob's full @username from
   `.demo-web.json`. Review the destination. Close the review to avoid a second transfer.

The QR contains a link to this server. A loopback URL works on the same computer.
Use a test account and share links privately. The latest 50 requests appear in the UI.
See the [API contract](sprint-plan.md#sprint-10--pay-a-person) and [recovery notes](operations.md#payment-requests).

## Sprint 9 · Explore the dashboard

Run the Desktop setup below to apply migration 012. Sign in as a customer, select
**Cash flow** or **Balance** and choose any of the six month columns. The dark card
always shows today's total across all wallets. The breakdown follows your selected UTC
month. Monthly totals use journal posting time. Activity lists individual account requests
in local time and includes rejected attempts.

1. Send $30 to another customer. Money out should rise by $30. Open **Largest transfer**
   to inspect the largest outgoing payment for the selected month.
2. Reverse the transfer as an administrator. Refresh the customer's Overview.
   Money in increases by $30 and the original outflow stays visible.
3. Move $5 between your own wallets. Both account balances change. Overall cash flow stays the same.

With a customer bearer token, try `curl -H "Authorization: Bearer $TOKEN" "$BASE/dashboard"`.
The endpoint returns accounts and six monthly records. Amounts are exact strings of cents.
See [ADR-11](system-design.md#adr-11--customer-cash-flow) and [upgrade notes](operations.md#dashboard-upgrade).

## Sprint 8 · Create a wallet

Run the Desktop setup below, including `npm run demo:web` to upgrade an existing Sprint 7 demo.
Choose **Create account** and use a test email like `taylor@example.org`. The demo writes the latest
eligible message to a private local file. To copy its code on macOS, run

```sh
sed -n '3p' ~/Desktop/ledger-system/.local-mail.txt | pbcopy
```

Paste the code, choose a unique username (3–32 lowercase letters, numbers or underscores)
and a password of 15–256 characters. Sign in and check the $100 simulated deposit in Activity.
Change your display name in **My profile**. Sign out and use **Forgot password?** with the same
email. Copy the new code and change the password. The old password should fail and the
new password should show the same wallet. Legacy demo users have no linked email.

For a first payment, send $30 to the account ID saved for Bob in `.demo-web.json`. Your
balance should fall to $70. The [identity contract](sprint-plan.md#sprint-8--self-service-customers)
and [mail setup](operations.md#identity-and-mail) describe configuration and recovery.

## Sprint 7 · Customer and administrator workspace

In the prepared Desktop copy, run:

```sh
cd ~/Desktop/ledger-system
npm run demo:db:start
npm run demo:web
npm run build
npm start
```

Open http://127.0.0.1:3000/ui/. If port 3000 is already occupied, start with `PORT=3001 npm start` and open http://127.0.0.1:3001/ui/. The web setup prints local usernames and passwords and saves them in the ignored .demo-web.json file. It creates new Alice and Bob accounts, seeds Alice with $100 and preserves these accounts on subsequent runs. Administrators can inspect all demo users, including accounts from prior walkthroughs. Run `npm run worker` in another terminal for receipts.

### Learn the flow

1. Sign in as Alice. Copy Bob's account ID from .demo-web.json. Choose Send money, enter that ID and 30.00 USD, then review and confirm.
2. Verify Alice has $70. Open Activity and select the payment to inspect its ID, status and visible ledger entries.
3. Sign out and sign in as the administrator. In Activity, select Alice's account, view the transfer and choose Reverse full transfer. Enter a reason and confirm.
4. Alice's balance returns to $100. The original payment links to its reversal. In Operations, run reconciliation and inspect the audit trail.
5. In an automated experiment, the browser loses the response after commit, reloads and retries. The same key produces one journal. Run the browser check below to reproduce it.

Use Change account status in Overview for suspension and reactivation. Add funds opens an administrator-only deposit form. The browser preserves a pending payment across reloads in that tab. It uses the same request and key when you choose Retry original request.

```sh
TEST_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres" npm run verify:ui
```

The browser check uses an installed Chrome by default. To use an installed Playwright Chromium, set UI_BROWSER_CHANNEL=chromium after `npx playwright install chromium`. Existing Sprint 6 installations need migrations 010 through 019 as the database owner. The local web setup applies it when needed. Fresh demo setup includes every migration.

See [the UI structure and design system](web/DESIGN.md) and [ADR-09](system-design.md#adr-09--same-origin-react-interface-and-durable-client-intent). Browser verification covers the tested paths. Independent human review remains pending.

## Sprint 6 · Receipt delivery

In the prepared Desktop demo, run `npm run demo:db:start` and `npm run demo:receipts`. This upgrades the local schema, creates fresh demo users, funds Alice with $100 and sends Bob $30 twice under one key. The walkthrough processes queued receipts and checks that both people see the same transfer receipt. It retains these simulated records. The funding deposit has its own receipt.

For an existing Sprint 5 installation apply db/009_receipts.sql as the migration owner. Fresh setup includes the migration. Run `npm start` and `npm run worker` in separate terminals. The walkthrough runs the same delivery function itself. See [receipt operations](operations.md#receipt-delivery) for failure recovery.

| Endpoint | Expected behavior |
|---|---|
| GET /operations/{id}/receipt | Participants and administrators receive the stored receipt. A private, unavailable or unknown receipt returns 404. |
| GET /admin/receipts/failed | Administrators can inspect the latest 100 failed jobs, including the operation ID and attempts. |
| POST /admin/receipts/{eventId}/retry | An administrator can requeue a failed job once per failure. Returns 202 or 404 if ineligible. |

## Sprints 4 and 5 · Payment recovery and reconciliation

Run `npm run demo:db:start` and `npm run demo:recovery` with the local demo configured. The walkthrough applies the operations migration and opens temporary accounts. It drops a response after the database commits, retries with the same key and checks the balances and audit trail.

Administrators can call `GET /admin/reconciliation` for balance differences and `GET /admin/audit` for recent events. Audit filters accept `accountId`, `operationId` and `limit`. See [operations.md](operations.md) for recovery, monitoring and the release check.

## Sprint 3 · History and reversals

With the local demo configured, run `npm run demo:db:start` and `npm run demo:history`. The walkthrough starts a temporary server and applies the history migration to that demo database. From a fresh Git checkout, run `npm ci` and use the fresh setup instructions below first.

| Request | Behavior |
|---|---|
| GET /accounts/{id}/operations | Returns newest first. Optional filters are from (inclusive), to (exclusive), status (posted or rejected), type (deposit, transfer or reversal), minCents and maxCents. Timestamps use RFC 3339 and amounts are integer cents. |
| GET /operations/{id} | Returns status, journal ID, visible entries and links between the original and its posted reversal. Customers see their entries. Administrators see the complete journal. |
| POST /transfers/{id}/reversals | Requires an administrator, a nonblank reason and Idempotency-Key. Returns 201 on success, 403 for a customer, 409 for changed details under the same key and 422 for an ineligible transfer. |

History pages default to 20 results and allow up to 100. Send the returned nextCursor as cursor with the same filters to fetch the next page. A null cursor means the page is the last. Unauthorized reads return 404. Rejected operations are visible only to the initiator and administrators.

A reversal creates a separate journal, leaves the original posted and moves the full amount back. Both accounts must be active, and the recipient must still have enough funds. The same key replays the recorded outcome. A second reversal with a new key rejects after the first one posts.

## Sprint 2 · Funding and suspension

Run `npm run demo:db:start` followed by `npm run demo:funding`. The script starts a temporary HTTP server and uses password sessions. Each run creates fresh users and accounts, adds $100 of simulated cash, and retains the financial records in the local demo database. The original demo accounts have separate balances.

| Administrator request | Input | Response |
|---|---|---|
| POST /deposits | Bearer session, Idempotency-Key, and JSON with destinationAccountId, amountCents as a positive string and currency USD | 201 with the operation ID, 409 for a conflicting key, 422 for a missing or suspended destination |
| PATCH /accounts/{id}/status | Bearer session and JSON with status active or suspended and a nonblank reason | 200 with ID and status, 404 for an unknown ID |

Both routes return 400 for invalid input, 401 for missing authentication and 403 for a customer attempting the command. The audit log records the administrator, timestamp, prior and new status, and reason for each successful status request.

Repeat a timed-out payment or deposit with the same key and details. A recorded rejection also replays. After reactivation, a newly authorized payment requires its own key. Status changes have no payment key. After a timeout, read the current status before deciding whether to submit another change. Repeating a status command can add another audit event.

Suspension blocks deposits, transfers in both directions and reversals. Reads remain available. Both status changes and payments lock the same account row. If suspension commits first the payment sees a suspended account. If a valid payment locks first, suspension waits for it to finish.

## Sprint 1 · Sign in and test permissions

From the project folder, run these in one terminal with the prepared demo environment.

```sh
npm run demo:db:start
npm run demo:auth
```

The walkthrough upgrades an existing demo database if needed and starts its own temporary HTTP server. Each run seeds three fresh users with random passwords, opens one empty account, and revokes the sessions on exit. The users, account and audit trail persist in the demo database. Existing demo balances are unaffected.

| Request | Contract |
|---|---|
| POST /sessions | Send username and password in JSON. A successful response contains token and expiresAt. Invalid credentials return 401. |
| GET /accounts | Send Authorization with Bearer and the session token. Customers see their accounts. Administrators see all accounts. |
| POST /accounts | Send an empty JSON object as a customer. The server derives ownership from the session. |
| GET /accounts/{id} | Returns the balance in cents. Private and missing accounts both return 404. |
| DELETE /sessions/current | Revokes the supplied session and returns 204. Reusing it returns 401. |

Upgrade an older installation through migration 019 before starting the updated server. Session-only mode uses DEMO_MODE=false. The walkthrough provisions local users for the exercise. Self-service enrollment always creates a customer.

## Walk through an account

Start the server as shown below. From a second terminal in this folder, run `npm run demo:accounts`. The script prints each HTTP request, status, and response without printing the token.

| Step | What to look for |
|---|---|
| Read Alice’s funded account | `GET /accounts/{id}` returns 200 and a balance in cents |
| Open a second account | `POST /accounts` with `{}` returns 201 and a new ID. The token determines the owner. |
| Read the new account | Its balance is `"0"`. |
| Transfer $1 and retry | Both responses have the same transfer ID. |
| Check the balance again | It is `"100"`, or exactly $1. |
| Read Bob’s account as Alice | The API returns 404, the same response it gives for an unknown account. |

Each run opens a new account and moves $1 from Alice’s funded demo account. Administrators can read any account. Opening an account creates an account record and a zero-balance ledger account without posting a journal. Only transfers in this walkthrough use an idempotency key.

## Try the transfer

Node.js 24 and PostgreSQL 17 command-line tools are required. The demo creates a separate local PostgreSQL cluster under this folder. It uses trust authentication and is for local experiments only.

The demo has already been prepared on this computer. Alice starts with $100 and Bob with $0. Open Terminal and run:

```sh
cd ~/Desktop/ledger-system
npm run demo:db:start
npm start
```

Leave that terminal open. In a second terminal run:

```sh
cd ~/Desktop/ledger-system
npm run demo:balances
npm run demo:transfer
npm run demo:transfer
npm run demo:balances
```

The transfer sends $30. The second call repeats the same idempotency key and returns the same operation ID. Alice has $70 and Bob has $30. Try a different key and amount in cents:

```sh
npm run demo:transfer -- another-transfer 1000
npm run demo:transfer -- another-transfer 2000
npm run demo:transfer -- too-large 999999
npm run demo:balances
```

The second command returns 409 because the key was used with a different amount. The third returns 422 if Alice has insufficient funds. A new intended payment needs a new key.

Stop the API with Control-C in its terminal. Stop the demo database with `npm run demo:db:stop`. Restart it with `npm run demo:db:start`; the existing sample accounts and balances remain.

For a new installation, install packages with `npm ci`, start the demo database, and create a fresh demo only if there is no existing .env file:

```sh
DEMO_ADMIN_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres" npm run demo:setup
```

Setup creates a new database, runtime login, and local .env file. It refuses to overwrite an existing .env. The demo balance script uses the local administrator connection solely to inspect the test data.

## Request flow

1. The client sends `POST /transfers` with a demo bearer token, source and destination UUIDs, a positive amount as a string of cents, USD, and an `Idempotency-Key` header.
2. Fastify authenticates the local token and validates the request. The API begins a PostgreSQL transaction at READ COMMITTED.
3. PostgreSQL claims the key, locks both accounts in a consistent order, and checks ownership, status and available funds.
4. For an accepted transfer, PostgreSQL records a debit and one or more credits and updates the balances. It verifies that the entries match the operation before committing. A rejected operation records its result without financial entries.
5. After commit the API returns the operation ID. Reusing a key with identical details returns the original result. Changing details with the same key returns 409. If a database error leaves the outcome uncertain, retry the same request with the same key.

HTTP responses use 201 for posted, 403 for forbidden, 422 for a business rejection, 409 for a changed request under the same key, and 400 for invalid input. HTTP 503 indicates a database problem. Retry the same request and key if the result is uncertain.

## Automated tests

The tests create and drop their own database. With the demo PostgreSQL running:

```sh
TEST_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:55440/postgres" npm test
npm run typecheck
```

See [the system design](system-design.md), [the API](src/app.ts), [the database commands](db/003_commands.sql), and [the tests](tests/database.test.ts).
