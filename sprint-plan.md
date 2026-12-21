# Financial ledger sprint plan

**Release goal** — Two customers can open accounts, move simulated USD, verify a payment and investigate a reversal. An administrator can control account status, trace each change and reconcile balances. A retry or crash must never apply the same payment twice.

**Planning assumption** — One learner working in one-week sprints. Sprints 1–5 deliver the API, sprint 6 completes the asynchronous reliability exercises in the brief. Sprint 7 is an optional web experience. Re-estimate after sprint 1 using the time spent on implementation, testing and learning. Carry unfinished tests forward with their feature.

## Starting point

The Desktop project already exposes POST /accounts, GET /accounts/{id} and POST /transfers using demo identities. PostgreSQL handles deposits, status changes and full reversals internally. A reconciliation view, audit records and 29 previously passing tests provide the baseline. The server still needs authenticated access to the remaining workflows.

Use system-design.md for the schema and ADR-01 through ADR-05. This plan orders the remaining work. The product brief sections 4–6 define functional and financial acceptance. Sections 8–10 define architecture, testing and learning goals.

| Sprint | Deliverable | Depends on | Review question |
|---|---|---|---|
| 1 | Sign-in and account access | Existing accounts | Which identity can the server trust? |
| 2 | Funding and status controls | 1 | Which request wins if suspension races a payment? |
| 3 | History, details and reversal | 2 | How can a posted payment also be reversed? |
| 4 | Failure recovery and concurrency | 3 | What can the client know after a timeout? |
| 5 | Reconciliation, monitoring and API release | 4 | Can a balanced ledger still be wrong? |
| 6 | Reliable background processing | 5 | What happens after a crash before acknowledgement? |
| 7 | Optional customer and admin screens | Stable API from 5 | How should a user recover from an uncertain result? |

## Sprint 1 · Implemented

**Story** — Alice signs in, opens an account, finds it again and sees her balance. Bob cannot inspect it. The administrator can inspect it and has no override to spend Alice’s funds.

- [x] Day 1 · Write ADR-06 for authentication, session expiry, revocation and role assignment. Document access rights and the API contract. Use seeded Alice, Bob and administrator identities for the first sign-in exercise.
- [x] Day 2 · Add a credential migration, password hashing and revocable sessions. Implement POST /sessions and DELETE /sessions/current. Keep demo tokens isolated to explicit demo mode. Exclude credentials and tokens from logs.
- [x] Day 3 · Apply shared authentication to all routes. Add GET /accounts with owner filtering. Enforce customer-only account creation at the command boundary. Verify old accounts still work after migration.
- [x] Day 4 · Test invalid credentials, expiration, logout, forged owner IDs, unauthorized transfers and cross-user reads. Verify an administrator can inspect an account and cannot transfer from it.
- [x] Day 5 · Provide a repeatable walkthrough with expected responses, review test failures and record the actual effort.

**Pass** — Alice opens one active USD account with zero cents and finds it in her list. Bob’s list excludes it. Bob receives the same 404 for Alice’s ID and an unknown ID. A valid administrator read returns 200. Expired and revoked sessions return 401. Denied spending creates zero ledger entries.

**Review** — Run `npm run demo:auth` after starting PostgreSQL. Check that an owner, another customer, an administrator and a signed-out user receive the expected responses for the same account. Implementation and review were combined in one working session.

## Sprint 2 · Funding and account status · Implemented

- [x] Add administrator-only POST /deposits and PATCH /accounts/{id}/status. Require a reason for status changes. Reuse the posting command for deposits and record actor, time and outcome.
- [x] Apply the agreed transfer suspension rule. Deposits and reversals require active accounts. Document retry keys and error responses for each operation.
- [x] Test both lock orders for suspension and transfer using separate connections. Test invalid IDs and customer attempts to fund or suspend accounts.

**Pass** — Deposit $100 twice with one key. Cash and Alice’s balance each increase by $100 in one journal. Suspend Alice and confirm incoming and outgoing transfers reject while reads work. Reactivate her and transfer $30 to Bob. Alice has $70, Bob has $30 and cash totals $100 in a clean fixture.

**Review** — Run `npm run demo:funding`. The two lock-order tests use separate PostgreSQL connections and check actual blocking.

## Sprint 3 · History, status and corrections · Implemented

- [x] Implement GET /accounts/{id}/operations and GET /operations/{id}. Support date range, status, type, amount range and stable pagination by timestamp and ID. Restrict rejected attempts to the authorized initiator and administrators. Scope accounting details to the caller.
- [x] Add POST /transfers/{id}/reversals. The policy allows one full administrator reversal with a reason, both accounts active and sufficient recipient funds. Link both records in history. Keep the original entry immutable.
- [x] Verify filters with equal timestamps, empty pages, private data and attempts to reverse a deposit, a rejection or an already reversed payment.

**Pass** — Reverse the $30 payment. Balances return to $100 and $0. Both original and reversal remain posted as separate journals. In a second fixture Bob spends the $30 first. A reversal rejects and creates zero entries. Two simultaneous reversal requests with enough funds for both produce one correction.

**Review** — Run `npm run demo:history` to inspect both journals and trigger a reversal with insufficient funds.

## Sprint 4 · Reliability under failure · Implemented

- [x] Define the client recovery contract. Validate positive USD cents as decimal strings. Scope keys by actor across money routes. Same request replays its outcome, changed details return 409. Record ADR-07 for retryable database errors, backoff and unknown results.
- [x] Test concurrent HTTP requests with controlled database blocking. Inject a failure after the debit, interrupt a connection before commit and drop a response after commit. Verify results from a fresh connection.
- [x] Add unit tests for validation and error mapping. Generate sequences of deposits, transfers, rejections and reversals with fast-check. Compare every balance with an independent model and record failing seeds.

**Pass** — Two distinct $80 requests from $100 produce one posting and $20 left. Concurrent identical requests produce one journal. A pre-commit abort leaves zero effects. A lost response followed by a retry returns the same ID. Each failing test can be reproduced.

## Sprint 5 · Reconciliation and release · Verified locally

- [x] Schedule the existing reconciliation query and expose administrator-only mismatch and audit inspection. Recompute balances in a consistent snapshot. Investigate mismatches before correcting them. Add a runbook for unknown results and drift.
- [x] Add request and operation IDs, structured logs, latency, lock waits, rejections, retries and mismatch counts. Exercise monitoring with a deliberate test failure.
- [x] Run a reproducible load test on independent accounts and one heavily used account. Verified 10 concurrent clients for 30 seconds per workload. The five-minute profile is available for a sustained test. See operations.md for the environment, metrics and provisional latency target.
- [x] Run migrations against empty and existing databases. Verify clean setup, API examples, automated tests and a database restore followed by reconciliation.

**Pass** — One deliberately introduced one-cent discrepancy is detected and attributed to the correct account. Both load runs finish with zero unexplained financial differences, duplicate postings or partial journals. Report unexpected errors and resolve release blockers before tagging the API.

**Review** — Run `npm run demo:recovery` to observe a lost response after commit and inspect the recovered operation. The release verifier also tests a backup restore.

## Sprint 6 · Asynchronous reliability · Implemented

- [x] Use a simulated receipt as the first background task. Write an outbox row in the same transaction as a successful posting. A worker claims pending events and saves a receipt with a unique event ID. Record ADR-08 for retries and when to introduce a broker.
- [x] Simulate worker termination before processing and after saving a receipt but before acknowledgement. Retry delivery and inspect failed events.

**Pass** — A rolled-back transfer produces zero receipt events. A committed transfer produces one stored receipt after recovery, including duplicate delivery. Worker retries produce zero extra financial entries.

**Review** — Run `npm run demo:receipts` and the receipt recovery tests. Engineering review is pending. See [the sprint prompts](sprint-prompts.md).

## Sprint 7 · Web interface and design system · Implemented

- [x] Define accessible color, spacing and typography tokens, exact USD formatting, account selector, amount input, confirmation, status labels, history table and error messages. Include focus, loading, empty and retry states. Use text alongside color.
- [x] Build customer account, transfer, history and detail views. Add administrator funding, suspension, reversal and reconciliation screens with reason capture.
- [x] Test keyboard and mobile flows. Simulate a lost response and reuse the original key when retrying. Verify permissions through the API.

**Pass** — A customer can send $30, recover from a timeout and find exactly one payment. An administrator can trace its journal and perform an eligible reversal. The customer sees the linked correction.

**Review** — Run `npm run demo:web` for interactive sign-ins and `npm run verify:ui` for the lost-response browser test. Independent review is pending.

## Architecture and release checks

Keep one Fastify application with separate identity, account, payment, ledger and history modules. PostgreSQL owns posting, locks, constraints and durable outcomes. The API validates requests, resolves identity and returns success after commit. A timeout represents uncertainty to the caller. A database operation ends posted or rejected. Background receipt delivery has its own lifecycle.

| Brief invariant | Evidence required |
|---|---|
| 1–2 · Complete and balanced postings | Missing, unequal, misdirected and wrong-currency entries fail. Check the intended accounts and amount even when totals balance. |
| 3 · Apply once | Parallel duplicates and lost responses yield one journal per intended payment. |
| 4 · Balance integrity | Independent model and reconciliation agree after every generated sequence and load run. |
| 5 · Immutability | Update and deletion attempts fail. Corrections append linked entries. |
| 6 · Safe concurrency | Races respect balances, suspension and reversal limits. |
| 7 · Atomic failure | Injected aborts leave zero partial ledger or balance changes. |
| 8 · Traceability | Trace creation, status, posting, rejection and reversal by actor, time, target, outcome and applicable reason. |

**Every sprint closes with** a working demo, passing relevant tests and type checks, updated API examples, and a short record of the decision, trade-off and failure case. For each exercise, predict the outcome before running it, inspect what PostgreSQL committed, and explain any difference.

**Scope decisions** — Model concurrent withdrawals as competing outgoing internal transfers. A separate cash withdrawal product would need its own cash accounting rules. USD, full reversals and simulated funding cover the planned release. Phase 2 adds partial refunds. FX, external payment rails, real custody and microservices are outside this release.

## Sprint 8 · Self-service customers

- POST /registrations and /password-resets with email. Return 202 for valid addresses regardless of membership.
- POST /registrations/confirm with code, username and password. Create one customer and wallet atomically. Demo mode adds a single $100 ledger deposit.
- POST /password-resets/confirm with code and password. Revoke prior sessions. Expired, reused or wrong-purpose codes fail.
- GET /sessions/current shows private profile. PATCH /profile changes only displayName.
- Acceptance requires a browser signup, profile edit and reset, a simultaneous signup race with one deposit, and existing payment tests passing.

## Sprint 9 · Financial overview

GET /dashboard takes only the signed-in customer identity. Return accounts plus six UTC
months in ascending order, including the current partial month. Every amount is a string
of USD cents. For each month, opening + in − out = closing. Internal moves and rejected
attempts must contribute zero. A $30 transfer followed by a reversal leaves $30 sent
and $30 returned visible. Users can inspect a month and open its largest outgoing transfer.

## Sprint 10 · Pay a person

Customer-only POST /recipients/resolve accepts username or accountId. GET and POST
/recipients list and save private destinations. DELETE /recipients/:id forgets one.
POST /payment-requests creates a request using a client UUID, accountId and amountCents.
GET /payment-requests lists recent requests. GET /payment-requests/:id previews a shared
request. DELETE cancels it. POST /payment-requests/:id/pay requires a sourceAccountId
and Idempotency-Key. One successful transfer closes a request permanently.

## Sprint 11 · Notifications, receipts and monthly reports

GET /notifications lists the latest 50 customer alerts. POST /notifications/read accepts
an operationId or an empty object for all. POST /documents accepts either operationId for
an issued receipt, or accountId and month (YYYY-MM) for both statement formats.
GET /documents lists recent jobs. GET /documents/:id/:format retrieves a ready PDF or CSV.
Only the customer who requested a job can access it. Monthly statements show posted ledger
movements, opening balance, credits, debits and closing balance. No silent truncation.

## Sprint 12 · Customer payment schedules

POST /schedules takes id (client UUID v4), sourceAccountId, destinationAccountId,
amountCents, firstAt (UTC) and frequency (once, daily, weekly, monthly).
GET /schedules returns all live schedules and the latest 50 terminal schedules, including
the last outcome. PATCH /schedules/:id takes action (pause, resume, cancel) and version.
Upcoming active payments appear in Notifications within 24 hours. A posting, rejection
or skipped date advances the schedule atomically. Controls and outcomes must be auditable.

## Sprint 13 · Holds

POST /holds accepts id (client UUID v4), sourceAccountId, destinationAccountId and
amountCents. GET /holds lists participant holds. POST /holds/:id/capture and
POST /holds/:id/cancel accept an empty JSON object. A 24-hour authorization reserves
funds without a journal. Only the recipient can capture once in full. Either party may
release a pending hold. Expiry and cancellation produce no financial entries. Verify
that $100 posted with a $30 hold allows $70 in other debits and exactly one $30 capture.

## Sprint 14 · Complete Phase 2

Allow the receiving customer to refund any remaining principal with a reason.
Serialize refunds and administrative reversals on the original transfer. Charge
the sender $1 for transfers of $200 or more. Limit posted principal to $5,000 per
source account per UTC day across direct transfers, requests, captures and schedules.
Refunds and reversals return principal only and never restore daily capacity.

POST /transfers/:id/refunds requires an Idempotency-Key, amountCents as a positive
decimal integer string and a nonblank reason of at most 500 characters. No destination
override. A replay returns the same operation. Changing the payload returns 409.
GET /operations/:id includes feeCents and refundedCents. Filter history with type=refund.
GET /dashboard provides dailyRemainingCents, dailyLimitCents, feeThresholdCents
and transferFeeCents on each account. Verify the dashboard again after midnight UTC.

## Sprint 15 · Phase 3 security, risk management and fraud prevention

Protect sign-ins with an account cooldown, optional verified email codes and remote
sign-out. Provide a personal security history. Monitor posted transfers of $1,000
or more. Block a fourth transfer of at least $200 from one account in a rolling
minute after three qualifying postings. Accept one sender report per posted
transfer. Give administrators a review queue and a choice to close a case or
suspend the source account with a reason. No decision moves money.

GET /security lists current password sessions and 15 recent security events.
POST /security/revoke takes sessionId or an empty object for all other sessions.
POST /security/email-check takes an empty object to request a mailbox confirmation,
then code to toggle the setting and end other sessions. POST /sessions may return
202 with delivery. Repeat the username and password with the newest code for 201.
Five failures within ten minutes pause password sign-in for ten minutes.

POST /transfers/:id/report accepts reason, a nonblank string up to 500 characters.
GET /admin/risk?state=open lists the oldest 50 unresolved cases. Use state=reviewed
for the last 50 decisions. POST /admin/risk/:id/review requires decision (close or
suspend) and reason. An identical retry is safe. A conflicting decision returns 409.

## Sprint 16 · Portfolio release

The v1 simulator includes a Compose stack, a Linux CI workflow, an architecture
diagram, a separate browser-only demo and a one-minute video. Acceptance covers
a fresh database, migration checksums, same-key replay after restart, worker PDF
generation, desktop and mobile navigation, and publication without shared credentials.
Production deployment and real funds remain outside this release.
