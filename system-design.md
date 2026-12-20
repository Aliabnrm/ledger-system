# Financial ledger • MVP system design

Design for review | API simulation | PostgreSQL

**Core guarantee.** One authorized transfer moves the requested amount between the intended accounts exactly once when it posts. A rejection moves nothing. A retry with the same key returns the recorded outcome.

## 1. Scope and authority

The agreed rules allow customers to open accounts, read their own history and balances, and send from accounts they own. Administrators can inspect all accounts, simulate deposits and change account status. Suspension blocks transfers in both directions. History stays visible. Nobody can edit posted entries.

Proposed defaults for review

- Accounts open active with zero balance. USD only. Use integer cents and prohibit negative customer balances.
- Suspension also blocks deposits and reversals. Reactivation restores access to these operations.
- Administrators can request a full reversal of an internal transfer with a recorded reason. Both accounts must be active and the original recipient must still have sufficient funds. Reject otherwise. Allow one successful reversal per transfer. Exclude partial refunds and deposit corrections from v1.

## 2. Architecture decisions

| Record | Proposed decision | Reason and cost |
|---|---|---|
| ADR-01 | One Node.js and TypeScript application with Fastify and PostgreSQL | One database transaction covers each operation. Independent services would need more coordination. |
| ADR-02 | One controlled PostgreSQL posting function for all money movement | Database permissions protect every write path. Changes to posting rules require SQL migrations and integration tests. |
| ADR-03 | Immutable ledger plus stored balances | Fast balance checks require reconciliation to detect drift. |
| ADR-04 | Synchronous posting at READ COMMITTED with ordered row locks | Requests sharing an account queue behind each other. Measure lock waits, especially on the shared cash account. |
| ADR-05 | Persist final business outcomes under a unique request key | Safe retries require storage. Keep keys for the lifetime of this simulation. |

The API authenticates the actor and validates inputs. Accounts owns access and status changes. Payments coordinates deposits, transfers, reversals and retries. Ledger owns posting and reconciliation. History reads committed records. All steps of a write use one PostgreSQL connection and transaction. Defer queues, Redis and a frontend.

## 3. Data model

| Table | Essential fields and constraints |
|---|---|
| users | id, unique authenticated identity, role |
| accounts | id, owner_id, status, unique ledger_account_id. Owner and ledger mapping are fixed. |
| ledger_accounts | id, kind, currency, balance_cents. One liability per customer account and one simulated cash asset, plus a fee revenue account. |
| operations | id, actor_id, key, type, source, destination, amount_cents, currency, original_id, reason, outcome, rejection_code, created_at. Unique actor_id plus key. |
| journals | id, unique operation_id, currency, posted_at |
| entries | journal_id, ledger_account_id, side, amount_cents. Positive amounts. Unique journal_id plus side for this two-entry MVP. |
| audit_events | id, actor_id, operation or account reference, action, previous state, new state, reason, time. Append only. |

Use foreign keys, positive BIGINT amounts, nonnegative customer balances and distinct transfer endpoints. Exchange cents as decimal strings over JSON and use TypeScript bigint. Reject amounts outside the supported range. Use a partial unique index on original_id for posted reversals. Store request fields independently of resolved ledger IDs so invalid account references can be rejected and replayed safely.

**Accounting rules**

| Operation | Debit | Credit |
|---|---|---|
| Simulated deposit | Platform cash asset | Customer liability |
| Transfer | Sender liability for principal plus fee | Recipient liability for principal, plus fee revenue when charged |
| Refund or reversal | Original recipient liability | Original sender liability |

Customer balance equals credits minus debits. Cash balance equals debits minus credits. In this closed simulation, cash equals total customer balances.

Restrict the application role to approved functions for financial writes. Derive balance changes from the same entry amounts. Deferred constraint triggers on operations, journals and entries must check the final state at commit. A posted operation has exactly one journal with one debit and one or two credits of equal combined value. Verify currency, amount, direction and intended accounts against the operation. A rejected operation has zero journals. Prevent changes to finalized operations and additions or edits to finalized journals. Keep the original transfer posted after reversal.

## 4. API contract

Use authenticated identity for actor and role. Require Idempotency-Key on every money request. Scope keys to the actor across all money endpoints. Compare the normalized type, accounts, amount, currency, original reference and reason on replay.

| Endpoint | Purpose |
|---|---|
| POST /accounts | Open an account for the caller |
| PATCH /accounts/{id}/status | Admin sets active or suspended and provides a reason |
| GET /accounts/{id} | Read status and balance |
| POST /deposits | Admin supplies destination, amount and currency |
| POST /transfers | Customer supplies source, destination, amount and currency |
| POST /transfers/{id}/reversals | Admin supplies a reason. Derive accounts and amount from the original. |
| GET /accounts/{id}/operations | Cursor pagination with date, outcome, type and amount filters |
| GET /operations/{id} | Read outcome and related entries subject to access rules |

Return 201 with operation ID and posted outcome on success. Use 422 for business rejections, 409 for conflicting key reuse, 400 for malformed input, 401 for missing authentication and 403 for denied access. Replay the original terminal status and result. Expose rejected requests only to their authorized initiator and administrators. Customers see only their own accounting details. Audit denied access without disclosing third-party balances.

## 5. Transfer walkthrough

Alice sends Bob 3,000 cents from a balance of 10,000. Bob starts at zero.

1. Authenticate Alice and validate request shape. Begin a database transaction. Claim the actor and key using a unique insert with ON CONFLICT DO NOTHING. On conflict, read the existing result in a fresh statement. Replay matching input or return 409.
2. Lock both customer account rows in ascending ID order with SELECT FOR UPDATE. Lock linked ledger accounts in ascending ID order next. Every money path follows this order. Suspension updates the same customer row.
3. Check ownership, distinct accounts, active status, currency and available balance under the locks. On a business rejection, save the rejection and audit event, then commit without a journal.
4. Debit Alice 3,000 and credit Bob 3,000. Apply both balance changes, record posted outcome and audit event. Commit before responding. Alice now has 7,000 and Bob has 3,000.
5. On database failure, roll back if possible. Retry known transient aborts with the same key and bounded backoff. If commit is uncertain, retry with the same key to resolve the result. Never report a definite rejection based on a timeout.

The operation starts uncommitted and ends posted or rejected. No intermediate state may commit. A rejected request stays rejected under its key even after new funding. A new intent needs a new key.

## 6. Verification and milestones

| Build order | Acceptance test using real PostgreSQL |
|---|---|
| 1. Accounts and deposits | A $100 deposit creates one balanced journal. Cash and customer balance each rise by $100. A customer cannot initiate it. |
| 2. Transfers | A $30 transfer produces $70 and $30. Cash remains $100. Sending from another owner's account creates no entries. |
| 3. Contention | Run two distinct $80 transfers concurrently from $100. Exactly one posts and $20 remains. Race suspension against a transfer and check that the first lock holder determines the order. |
| 4. Failures and retries | Abort after the debit and verify zero partial effects. Drop the response after commit and retry. Concurrent identical requests must also produce one operation and one journal. Changed amount under the same key returns 409. |
| 5. Integrity | Attempt a missing journal, unequal sides, a balanced credit to the wrong recipient and an edit to a posted entry. Each must fail. |
| 6. Reversal and reconciliation | Race two full reversals with sufficient funds for both. Exactly one posts. Insufficient funds leave the original untouched. Detect a deliberately corrupted test balance. |

Use Vitest with separate database connections and explicit synchronization for races. Use fast-check to generate operation sequences and verify balances against an independent reference model. Reconcile all balances in one consistent snapshot after test runs and daily in the simulation. Report discrepancies for investigation without automatically changing records.

Track posting latency, lock wait time, retries, rejection reasons and mismatch counts. Establish throughput and latency targets after choosing a workload and test environment. No performance claims have been measured.

## ADR-06 · Password sessions and account access

Implemented in Sprint 1. The simulation uses one-hour opaque sessions. The server checks PostgreSQL on every authenticated request so logout takes effect on the next request, at the cost of a database lookup. An already authorized request may finish. The API stores only a SHA-256 digest of each random 32-byte token. Passwords use scrypt with a random 16-byte salt, N 32768, r 8 and p 3. Setup assigns roles. Clients cannot choose their owner ID or privileges.

A customer may open accounts, list and read their own accounts, and spend from an owned active account. Administrators can inspect every account. Account creation is customer-only. Denied transfer attempts create no journal. Audit events record successful sign-in and logout. The original static demo identity is available only with explicit demo configuration and has no session expiry. Run the session walkthrough with static identities disabled.

## ADR-07 · Retry explicit transaction aborts

Retry PostgreSQL serialization failures and deadlocks up to twice after releasing the connection. Use the original actor, key and payment details with a short delay and jitter. These errors guarantee the transaction aborted. If a connection fails after a payment is attempted, return an uncertain outcome and let the client replay its request. The unique key and committed outcome make the replay safe even after a lost HTTP response.

## ADR-08 · Transactional outbox for simulated receipts

A payment must remain usable while receipt delivery is down. Synchronous issuance would add receipt failures to the payment path. Enqueuing after commit would risk losing the event if the server stopped between those two writes. The posting transaction therefore creates one outbox row per newly posted operation. The migration starts with new postings and leaves historical operations alone.

The worker atomically claims one available row with an ordered SKIP LOCKED query, following the [River claim pattern](https://github.com/riverqueue/river/blob/8c5872cab9e69f7832eac75f58e87ec551a51cd6/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L203-L240). The claim expires after 30 seconds. Each claim gets a fresh token so a delayed worker cannot complete a newer attempt. The receipt records issuance time and the stable event ID. Its amount and currency come from the immutable operation. Receipt storage and acknowledgement commit separately. Redelivery encounters a unique event ID and retains the original receipt.

Use one job per worker at a time. Add workers only when queue age and database capacity justify it. Consider a broker if multiple independent consumers need distribution or measured polling overhead becomes material. External email delivery would need provider-side deduplication or another recovery strategy. Database uniqueness alone guarantees one stored receipt.

The local worker uses the trusted runtime login and calls only receipt functions. A separately deployed worker should have a dedicated login restricted to claim, issue and finish. Migration rollback consists of stopping workers and disabling the queue trigger in a controlled migration. Preserve outbox and receipt rows for recovery and account for postings made while disabled.

## ADR-09 · Same-origin React interface and durable client intent

Customers need an interactive review step and a recoverable uncertain payment. A React application built by Vite supplies local form and view state while reusing all existing endpoints. Serving its static files from Fastify keeps the browser on one origin. A separate Next.js server would add deployment and request coordination to this simulation. Revisit that choice if server rendering or a separate frontend deployment becomes a requirement.

Follow the [Vite React template entry-point structure](https://github.com/vitejs/vite/blob/main/packages/create-vite/template-react-ts/src/main.tsx) and the [React state guidance](https://react.dev/learn/choosing-the-state-structure). No external application source was copied. The client handles selection, confirmation and persisted request intent. PostgreSQL remains authoritative for completed operations. Session lookup supplies the role from a server-owned record.

Store the same body and key before posting and retain them across timeouts and reloads. A server-side draft model could support recovery across devices, at the cost of new storage and lifecycle rules. The current sessionStorage policy covers a tab and its reloads. A Content Security Policy restricts scripts, fonts and connections to the same origin. Token expiry and revocation are enforced on every authenticated request.

Migration 010 adds profile and account directory read functions. Existing account and financial records are preserved. Rollback can stop serving /ui/ while retaining the API and database functions. Independent engineering approval is pending.

## ADR-10 · Verify before enrollment

Keep unverified requests outside users. Creating a pending customer first would reserve names
and require an activation check on every login. Instead, email a random single-use code and
let its holder choose credentials. Store only a digest for 15 minutes of validity.
Follow [OWASP recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)
on generic responses, expiry and random tokens. A new request replaces the previous code.
PostgreSQL consumes the code and creates the identity, wallet and optional sandbox posting
in one transaction. A username conflict rolls back consumption. Reset and session creation
serialize on credentials so an old password check cannot start a session after reset.
Keep legacy logins unchanged. Only verified customers have email recovery.

## ADR-11 · Customer cash flow

GET /dashboard authenticates in Fastify. A single stable PostgreSQL query reads the
customer's accounts, posted journal entries and cached balances under one snapshot.
Grouping entries by journal cancels transfers between owned accounts before aggregation.
Use posting time in UTC, including reversals in their actual month. Cash flow includes
funding and corrections. Only outgoing transfers count toward the spending insight.
Do not infer merchants or categories from account IDs.

A browser calculation from paginated history risks missing rows. A summary table would
introduce another projection to reconcile. Start with six rows calculated on demand.
Follow [PostgreSQL window semantics](https://www.postgresql.org/docs/17/functions-window.html)
with an explicit frame excluding the current month to subtract later net changes from
today's balance. This assumes reconciliation holds. The response is bounded but reads
can still scale with a customer's historical entry count. Profile before adding rollups.

## ADR-12 · Resolve once and serialize request payment

Exact username lookup selects the first wallet by creation time and ID. Never redirect to
another wallet on suspension. Account ID lookup supports legacy users. Show username and
account ID without revealing email, balance or login metadata. Private saved recipients
pin the account ID. A shared link uses a random UUID in a fragment and requires login.
Any other customer with that link may pay the full amount within 24 hours.

An unsigned amount in a QR could be edited and paid twice. Instead use a database row and
[PostgreSQL row locking](https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS)
to serialize payment and cancellation. Call the existing poster with a server-only request
reference in the reason to distinguish retries from unrelated transfers. Replay the same
intent before checking terminal status. A rejection leaves the request open. Reversals do
not reopen it. This adds a database read to request payment and no extra financial writer.

## ADR-13 · Private notifications and document generation

An AFTER INSERT trigger on issued receipts selects distinct account owners. A primary key
on owner and operation prevents duplicate notifications on receipt retry. This avoids a
second fan-out queue but delays notifications if receipt processing stalls. Prior receipts
remain downloadable without retroactive alerts. The customer inbox polls and supports
persistent read state.

Generating a statement during payment would extend lock duration. Instead the existing
worker alternates between receipts and document jobs. Use [PostgreSQL SKIP LOCKED](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE)
only for claiming work. A short lease and per-attempt token fence stale workers. One
statement snapshot feeds both files. Store them together for 24 hours in PostgreSQL for
atomic access control and expiry. Bound work to 5,000 movements per month and fail
explicitly above that. Revisit object storage and streaming for larger workloads.

## ADR-14 · Commit a scheduled occurrence with its transfer

A process timer alone forgets due dates on restart. Store the original UTC anchor, next
due date and version in PostgreSQL. A dedicated loop in the existing worker claims one
due row with [FOR UPDATE SKIP LOCKED](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE).
Use this only for queue consumption. A control action waits for the same row and checks
the reviewed version. Posting, recording the run and advancing the schedule share a single
transaction. A crash rolls back all three or leaves all three committed. A private per-schedule
key and occurrence timestamp distinguish scheduled postings from ordinary HTTP retries.

Funds are checked at execution. A business rejection is final for that date. A database
abort leaves the occurrence due. Skip occurrences at least 24 hours late. Resume at the
next future date without charging paused dates. An elapsed one-time schedule can only be
cancelled when paused. Monthly dates use the original day clamped to each UTC month's end.
Reminders are derived from active rows, so pausing or cancelling removes them immediately.

## ADR-15 · Reserve funds before capture

Keep a small indexed set of active holds and sum it under the same account locks used
by the poster. A cached held balance would require synchronized expiry and reconciliation.
An authorization is a promise, separate from posted cash flow. Read balances and holds
in one snapshot. The availability calculation ignores expired reservations even when the
worker is offline. The worker records terminal expiry for audit. Use the original
[PostgreSQL lock order](https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS)
for account pairs. Capture locks the hold, then both accounts, checks expiry again and
consumes only that reservation inside the posting transaction. Rejected capture leaves
the reservation available for cancellation or a later retry. Normal postings, including
reversals and scheduled transfers, must observe all other unexpired reservations.

Until merchant identities exist the receiving customer acts as merchant. The owner of
the source authorizes a fixed amount for 24 hours. Both participants can cancel before
capture. Full capture only. Reversals compensate the posted transfer and never reopen
a hold. A UUID identifies one authorization and its terminal actions are replayable.

## ADR-16 · Fees, refunds and daily limits

In Phase 2, a transfer of $200 debits the sender $201, credits the recipient $200
and credits platform fee revenue $1. A single journal keeps every leg atomic. Deferred
validation checks each amount and destination. Reconciliation treats revenue as
credit-normal. The account statement shows the actual debit and the receipt separates
principal and fee. A shared revenue account can serialize fee-bearing transfers.
Measure contention before considering separate revenue accounts.

The database computes the fee. Save it on each hold and schedule at creation so
existing commitments stay at their agreed price. Reserve the fee with the hold.
Capture checks the daily allowance at posting time. Requests use the policy at payment.

Lock the original operation before checking refunds or full reversals. Only the
receiving customer can refund a positive amount up to the remaining principal.
A posted refund blocks full reversal and vice versa. The original stays immutable.
The refund is a separate auditable posting subject to suspension and reservations.

A per-account UTC day total avoids summing a growing history for every debit. Check
it under the source account lock, then update it in the same transaction as the
journal. Use the journal timestamp after lock acquisition for both. Count principal
only, including transfers between a customer's own accounts. Returning money never
restores the allowance. The release check compares this cache with posted journals.

## ADR-17 · Personal security

PostgreSQL serializes sign-in results on the credential row across API instances.
The application still checks passwords with scrypt and rate limits the endpoint.
Return the same failure for unknown users, invalid credentials and paused sign-ins.
A pause affects new sign-ins and expires after ten minutes. Password reset invalidates
codes, sessions and failed attempts while retaining the email preference.

The change challenge belongs to the initiating password session. Sign-in and change
codes are distinct, single-use, expire in 15 minutes and are stored as digests.
The API never returns a session until the required checks pass. Ending other sessions
uses separate public UUIDs and excludes the caller. Demo script tokens remain separate.
Email verification depends on mailbox security and shares the password recovery
channel. It cannot provide phishing-resistant authentication.

## ADR-18 · Payment screening and investigation

Apply screening inside the same locked posting path used by transfers, holds,
scheduled payments and requests. An indexed projection records qualifying outgoing
transfers of at least $200. The fourth in a rolling 60 seconds receives a durable
rejection before daily spend, fees and journals. Existing balance and daily limit
checks take precedence. Replaying the operation preserves the rejection. The
window counts posted principal even if later returned. Refunds and reversals are
separate compensation operations. Amounts below the threshold are outside this rule.

Create cases atomically with qualifying outcomes. A posted transfer of at least
$1,000 triggers human review. A sender report is independent of automatic flags.
One row per operation and signal preserves the first report. Only administrators
can read cases. Row locking ensures a single decision and atomic status change
with an audit event. A decision never changes the original journal. These rules
can miss fraud and can flag legitimate payments. Review thresholds before deployment.
