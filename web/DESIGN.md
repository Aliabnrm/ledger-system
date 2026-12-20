# Ledger interface

## Product outcome

Customers can inspect their own balances, send an exact USD amount and follow the accounting record. Administrators can fund, suspend, correct and investigate payments. A delayed response must leave the user a way to resolve the original payment intent.

## Structure

| File | Responsibility |
|---|---|
| src/api.ts | Same-origin requests, authentication headers, response and error handling |
| src/money.ts | Exact cents parsing and display without floating-point arithmetic |
| src/types.ts | API representations used by the views |
| src/App.tsx | Session and page state, account selection, payment confirmation and recovery |
| src/components.tsx | Account cards, accessible dialogs, payment forms, history and transaction details |
| src/Admin.tsx | Reconciliation, audit filters and failed receipt actions |
| src/styles.css | Shared tokens, component styles, responsive layouts and focus indicators |

The API resolves identity and enforces permissions independently of the visible navigation. PostgreSQL owns posting, journal validity, balances, locking and idempotency.

## Visual system

Use locally bundled Inter in 400, 500 and 600 weights. Background #f6f8f8, text #203334, secondary text #52685e and primary action #175d50 establish the main palette. Panels use 14 px corners and a #dce5e3 border. A 4 px spacing basis expands to 8, 12, 16, 24 and 40 px. Use status text alongside its color.

Currency is displayed with two decimal places after parsing to bigint cents. Account and operation IDs shorten visually, with complete values in details and account ID copy controls. Important actions have explicit labels. Dialogs use the browser's native modal focus behavior and restore focus to their opener. Tables scroll inside their panel on narrow screens.

## Payment states

1. Editing collects account IDs and dollars.
2. Review displays the amount, recipient and applicable reason.
3. Confirm stores the immutable request and a random idempotency key before sending.
4. A terminal result clears that saved intent and opens transaction details.
5. A network failure or server uncertainty preserves the saved intent. Retry sends the exact same body and key.
6. A reload restores the saved intent for the authenticated user. The UI blocks a fresh payment until the pending intent resolves.

The local interface stores the session token and pending intent in browser sessionStorage. Sessions expire on the server after one hour and can be revoked by sign-out. Stored intents are scoped by user ID. Tabs and browser sessions have their own storage lifetime. Reopen history before initiating a new payment if the original browser session is gone.

## Browser verification

Run npm run verify:ui with TEST_DATABASE_URL set. The test creates and drops an isolated database, opens three browser contexts, interrupts a transfer response after commit, reloads and retries. It checks journal uniqueness, a linked reversal, administrator controls, mobile overflow, keyboard focus and axe WCAG A/AA findings on the tested pages. Screenshots are saved under work/.

Independent engineering review remains pending.

## Customer analytics

Dashboard.tsx renders six month buttons over a decorative SVG. Its default view compares
incoming (green, left) and outgoing (copper, right) amounts. The line view shows closing
balances. Each button exposes the exact figures to assistive technology. The selected
month controls the breakdown and transfer insight. The current balance stays anchored.
At phone widths activity rows stack to keep amounts, statuses and detail actions visible.

## Recipients and payment requests

Recipients.tsx resolves one exact account before review. Requests.tsx handles fixed-value
links, on-device QR generation and status. qr.ts accepts only same-origin Ledger links,
decoding images locally with a lazy-loaded reader. qrcode.react renders a downloadable
canvas. See public/qr-licenses.txt for dependency licenses. A shared link selects a
request, never a source wallet or confirmation action. The existing intent recovery
component handles both direct and requested transfers.

## Notifications and downloads

Reports.tsx polls the customer inbox every 15 seconds and refreshes when opened.
Selecting an alert marks it read and opens the existing transaction details. Activity
shows monthly statement controls and recent jobs. Pending jobs poll every 1.5 seconds.
Downloads use an authenticated fetch and short-lived browser object URLs. The worker
renders the same USD values from a single account snapshot into both formats.

## Scheduling

Customers enter a local date and time. The review displays both local time and UTC,
the fixed destination account and repeat frequency. Confirmation saves a stable request
UUID in the existing pending-intent store. The page polls every ten seconds and presents
the latest result, linked operation and allowed controls. The inbox shows upcoming
payments for 24 hours. Declines are visible only to the schedule owner.

## Authorization and capture

The overview separates posted, held and available USD. Source selectors show spendable
balances. Holds uses the same recipient resolution and review dialog as transfers.
The page checks for changes every ten seconds. Both parties see cancellation controls.
Only the destination owner sees capture. The server independently enforces access.
A pending intent preserves the authorization UUID or capture key through a tab reload.

## Fees and refunds

Use the payment review dialog for the sender fee, total debit or reservation and
remaining daily limit. Read the pricing rules from the customer dashboard. Show
the sender's full debit in Activity and itemize the fee in transaction details.
Offer Issue refund on eligible incoming transfers. Show the remaining principal,
collect a reason, confirm the amount and link back to the original payment.

## Security and review

Security is available in the header for both roles. Distinguish the current session
from other active sessions. Show email controls only for verified profiles.
Outgoing posted transfers expose a report form inside the transaction detail.
Operations shows open and reviewed cases separately. Display payment outcome,
source status and amount before a decision. Require a deliberate choice and reason.
