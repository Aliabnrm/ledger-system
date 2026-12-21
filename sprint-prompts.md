# Ledger engineering prompts

Use the shared instructions and the numbered prompt together. To start a sprint, say “Read sprint-prompts.md and execute sprint 6 using the shared instructions.” For completed work, use the same prompt to review the implementation and close verified gaps. Sprints 1–5 are retrospective prompts. Sprint 7 is optional.

## Shared instructions for every sprint

Act as the product engineer and principal architect for this financial simulation. Read sprint-plan.md, system-design.md, operations.md and the current code. Preserve existing contracts and data. Work on dev. Before editing, record a short design note in the conversation covering these questions.

1. Who needs this capability? Describe their current failure, the smallest useful outcome, an observable success measure and scope exclusions.
2. Trace a real request through the modules, trust boundaries, database transaction and response. Identify the financial invariant most at risk and a counterexample that would break it.
3. Compare two feasible designs on correctness, complexity, expected load, failure recovery and maintenance. Explain the choice and assumptions. Record material decisions in an ADR.
4. Inspect a relevant maintained upstream implementation or primary specification. Link the exact source and explain what transfers here, including limitations. Check licensing before reusing code. Distinguish upstream practices, local tests and actual human approval.
5. Define acceptance tests, migration and recovery steps, and the evidence that would disprove the design. Resolve consequential product ambiguity with the owner. Proceed with stated reversible defaults.

Implement the smallest complete flow. Keep HTTP parsing and access checks in Fastify, workflows in focused TypeScript functions, accounting and concurrency rules in PostgreSQL, startup in entry points and demonstrations in scripts. Prefer names from the business domain, explicit types, parameterized SQL, short functions and comments that explain why. Reuse existing code. Justify each new dependency, queue or abstraction. Review indexes, bounded work, backpressure and what happens when two processes run. Keep secrets and personal data out of logs.

Verify with real PostgreSQL, relevant negative and concurrency scenarios, type checking and a reproducible walkthrough. Exercise existing installations and clean setup for schema changes. Inspect the diff for unrelated churn, secret leakage and changes to public behavior. Update the contract and sprint checklist only when evidence supports them. Report results, unresolved risks, one exercise and its expected outcome in plain English.

Prepare a review handoff with the product impact, affected files, trade-offs, evidence, migration and rollback. Ask a reviewer to trace one failure from input to durable state. Mark review pending until an identifiable reviewer actually approves that revision. Record the review link, revision and outstanding findings when available.

## 1 · Identity and access

Implement sign-in, logout, owner-scoped account lists and administrator reads. Alice must find her account after signing in again. Bob must learn nothing about its balance. Compare opaque sessions with signed tokens on revocation and storage. Keep password hashing and token resolution in src/auth.ts, session persistence in db/ and role assignment in trusted setup. Exercise forged ownership, expiry, logout, administrator spending and private lookups. Show 401 after logout, 404 for Bob, 200 for authorized inspection and zero journal entries for denied spending. Explain why a valid identity can still lack permission.

## 2 · Funding and suspension

Let an administrator fund a customer once and suspend or reactivate access with a reason. Reuse the existing payment command and ordered row locks. Compare validating status before and after acquiring the lock. Document the audit fields and the treatment of incoming payments while suspended. Retry a $100 deposit, race suspension against a $30 payment in both orders, then reactivate. Prove one funding journal, readable balances, preserved rejection results and $70/$30 after a fresh authorized payment. Explain when a new key is appropriate.

## 3 · History and corrections

Give a customer a searchable payment history and an administrator a traceable full reversal. Compare offset and cursor pagination under concurrent writes. Separate read authorization, filters and journal projection from reversal posting. Cover equal timestamps, private rejections, date and amount bounds, missing records and concurrent corrections. A $30 reversal restores $100/$0 through a linked journal. Spending the funds first must leave the rejected correction without entries. Explain why the original payment still says posted.

## 4 · Failure recovery

Protect one payment intent during timeouts, replay and simultaneous spending. Compare retrying a confirmed abort with handling an ambiguous commit. Keep retry policy in src/payment.ts and use one PostgreSQL client per transaction. Inject an abort after debit, a response loss after commit and concurrent duplicate keys. Race two $80 payments against $100. Require one posting, $20 left, exact replay IDs and no partial effects. Generate operation sequences against an independent model. Report a reproducible seed for any failure and explain what the client can safely retry.

## 5 · Reconciliation and release

Help an operator detect and trace a one-cent discrepancy. Compare on-demand ledger sums with stored balances plus periodic reconciliation. Keep reports restricted, observe lock waits, bound queries and avoid automatic financial repairs. Measure independent and shared-source workloads under identical conditions. Report duration, hardware, throughput, p95, error counts and sampled waits. Restore a real backup into a disposable database. Verify journal counts, amounts and zero unexplained drift. Demonstrate the investigation of a mismatch and state which performance claims the run supports.

## 6 · Reliable receipts

Give each newly posted deposit, transfer and reversal one durable simulated receipt. The payment must survive a worker outage. Compare synchronous handling and a transactional PostgreSQL outbox. Put atomic event creation, uniqueness and claims in db/, delivery orchestration in src/receipts.ts and polling in a separate worker entry point. Specify historical cutoff, retry delays, abandoned claims, stale workers, failure inspection and recovery. Use the existing ledger as the only source of payment facts.

Simulate rollback, rejection, a duplicate API request, competing workers, termination after claiming, and termination after receipt persistence before acknowledgement. Prove zero events on rollback, one stored receipt per committed event after recovery and identical financial entries and balances before and after retries. Demonstrate a failed event and a safe retry. Explain what changes if delivery later calls an external email service.

## 7 · Optional customer and administrator interface

Design a responsive, accessible transfer and investigation flow for both roles. Map account selection, amount entry, confirmation, uncertain results, history and corrections. Compare server-owned and client-owned state for pending intent. Define reusable type, spacing, color, currency and focus styles. Separate API access, session state, form validation and presentation. Preserve exact cents and the same intent key across a timeout. Verify keyboard navigation, mobile layout, loading and empty states, role restrictions and a lost response. One $30 payment and its linked correction must be understandable from the UI and match the ledger.

## Review references

- [Google Engineering Practices](https://github.com/google/eng-practices/blob/master/review/reviewer/looking-for.md) covers design, functionality, complexity, tests and naming. Use it as a review checklist.
- [Fastify testing guide](https://github.com/fastify/fastify/blob/main/docs/Guides/Testing.md) separates application construction from listening on a socket. Use real connections for disconnect tests.
- [node-postgres transactions](https://github.com/brianc/node-postgres/blob/master/docs/pages/features/transactions.mdx) explains why all statements in one transaction use one client.
- [River job claiming SQL](https://github.com/riverqueue/river/blob/8c5872cab9e69f7832eac75f58e87ec551a51cd6/riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql#L203-L240) shows ordered selection with SKIP LOCKED. The ledger needs its own event identity and recovery rules.
- [PostgreSQL locking clauses](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE) explain why skipping locked rows fits a work queue and cannot provide a complete financial snapshot.

## Sprint 8 · Customer onboarding

Help a new visitor reach a funded simulation wallet without developer-created credentials.
Follow the shared prompt. Verify mailbox control before collecting a username and password.
Provide private profile editing and password recovery. Use OWASP recovery guidance, preserve
existing identities and keep registration customer-only. Test replay, expiry, concurrent
confirmation, session revocation and a real browser journey. Never expose secrets in responses
or logs. Document demo delivery, real delivery configuration and rollback.

## Sprint 9 · Customer dashboard

Apply the shared prompt. Help customers explain their balance and identify their largest
outgoing transfer without reading every history page. Compare six UTC months of posted
cash flow and closing balances across owned accounts. Explain corrections, self-transfers
and timing. Make exact values keyboard accessible and link the largest payment to its journal.
Test authorization, missing months, concurrent payment refresh, reversals, precision and mobile layout.

## Sprint 10 · Recipients and requests

Apply the shared engineering prompt. Let a customer resolve an exact username or account,
review the destination, save it privately and send again. Let a second customer create a
fixed USD request and share a link or QR. Require explicit confirmation and reuse existing
posting, recovery and audit paths. Test two competing payers, replay after a lost response,
unauthorized access, tampering, expiry, cancellation, suspended accounts and QR decoding.

## Sprint 11 · Notifications and financial documents

Apply the shared engineering prompt. Give each participant one private notification for
each newly issued receipt, including self-transfers. Make read state durable and link to
transaction details. Provide downloadable receipts and matched PDF/CSV statements per
wallet and UTC month. Keep rendering off the posting path, authorize every download,
and test duplicate delivery, stale jobs, privacy, exact cents, empty periods, reversals
and actual browser downloads. Inspect rendered PDFs before handoff.

## Sprint 12 · Scheduled payments

Apply the shared prompt. Let a customer review one-time, daily, weekly and monthly
transfers, see reminders and outcomes, pause, resume and cancel. Keep time and missed
payment policy explicit. Prove that retries, overlapping workers, conflicting controls
and a crash cannot duplicate a charge. Test authorization, late execution, month ends,
insufficient funds, suspension, ledger reconciliation and the complete browser flow.

## Sprint 13 · Payment authorization and capture

Apply the shared engineering prompt. Let customers reserve a fixed USD amount for a
recipient, who plays the merchant in the simulation. Show posted, held and available
balances. Protect all debit paths in PostgreSQL. Verify expiry, authorization replay,
concurrent capture and cancellation, other active holds, suspension, reversal and
statement integrity. Test both participants in a browser before handoff.

## Sprint 14 · Complete Phase 2 financial controls

Build recipient-initiated partial and full refunds, transparent transfer fees and daily
limits for the USD simulator. Keep PostgreSQL authoritative for pricing, ownership,
locking, replay and balanced posting. Use a new migration. Preserve prior activity.
Show fees before confirmation, remaining daily capacity and refundable principal.
Test competing refunds, reversals, spending at the limit, holds, retries, permissions,
statements and accessible browser flows. Verify the Desktop upgrade without moving funds.

## Sprint 15 · Phase 3 security, risk and fraud prevention

Protect password sign-in across API processes, let verified customers opt into email
confirmation at sign-in, and give every password user visibility and control over
active sessions. Detect high-value transfers, prevent rapid repeated large debits
under concurrent load, and let senders report a payment. Give admins a private
review queue with evidence, auditable decisions and atomic suspension. Preserve
replay, refunds, journal integrity and historical balances. Verify using temporary
databases, mobile and desktop browser checks and a reversible local upgrade.

## Sprint 16 · Portfolio release

Make the real simulator reproducible with Docker Compose, isolate database bootstrap
credentials, run CI on Linux and publish an interactive, browser-only demonstration
of a lost response. Verify retries, clean setup, restart, documentation, video and
release links. Keep public visitors away from database, mailbox and administrator access.
