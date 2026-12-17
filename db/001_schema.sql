BEGIN;
CREATE SCHEMA ledger;
REVOKE ALL ON SCHEMA ledger FROM PUBLIC;

CREATE TABLE ledger.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_subject text NOT NULL UNIQUE CHECK (length(identity_subject) > 0),
  role text NOT NULL CHECK (role IN ('customer', 'admin')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE ledger.ledger_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('customer_liability', 'cash_asset')),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0)
);
CREATE UNIQUE INDEX one_cash_asset ON ledger.ledger_accounts (kind)
  WHERE kind = 'cash_asset';
INSERT INTO ledger.ledger_accounts (kind) VALUES ('cash_asset');

CREATE TABLE ledger.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES ledger.users(id),
  ledger_account_id uuid NOT NULL UNIQUE REFERENCES ledger.ledger_accounts(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE ledger.operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES ledger.users(id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request jsonb NOT NULL,
  type text NOT NULL CHECK (type IN ('deposit', 'transfer', 'reversal')),
  outcome text NOT NULL DEFAULT 'building' CHECK (outcome IN ('building', 'posted', 'rejected')),
  -- Requested IDs may name missing accounts. Posted operations resolve them below.
  source_account_id uuid,
  destination_account_id uuid,
  amount_cents bigint CHECK (amount_cents > 0),
  currency text NOT NULL CHECK (currency = 'USD'),
  original_id uuid REFERENCES ledger.operations(id),
  reason text,
  rejection_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (actor_id, idempotency_key),
  CHECK ((outcome = 'rejected') = (rejection_code IS NOT NULL)),
  CHECK (outcome <> 'posted' OR amount_cents IS NOT NULL)
);
CREATE UNIQUE INDEX one_posted_reversal ON ledger.operations(original_id)
  WHERE type = 'reversal' AND outcome = 'posted';
CREATE INDEX account_history_source ON ledger.operations(source_account_id, created_at, id);
CREATE INDEX account_history_destination ON ledger.operations(destination_account_id, created_at, id);

CREATE TABLE ledger.journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE REFERENCES ledger.operations(id),
  currency text NOT NULL CHECK (currency = 'USD'),
  posted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE ledger.entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL REFERENCES ledger.journals(id),
  ledger_account_id uuid NOT NULL REFERENCES ledger.ledger_accounts(id),
  side text NOT NULL CHECK (side IN ('debit', 'credit')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  UNIQUE (journal_id, side)
);
CREATE INDEX entries_account ON ledger.entries(ledger_account_id);

CREATE TABLE ledger.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES ledger.users(id),
  operation_id uuid REFERENCES ledger.operations(id),
  account_id uuid REFERENCES ledger.accounts(id),
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- One SQL statement observes one consistent snapshot of ledger and stored balances.
CREATE VIEW ledger.balance_reconciliation AS
SELECT a.id AS ledger_account_id, a.balance_cents AS stored_cents,
       COALESCE(sum(CASE WHEN (a.kind = 'cash_asset' AND e.side = 'debit')
                             OR (a.kind = 'customer_liability' AND e.side = 'credit')
                         THEN e.amount_cents::numeric ELSE -e.amount_cents::numeric END)
                FILTER (WHERE e.id IS NOT NULL), 0) AS ledger_cents
FROM ledger.ledger_accounts a LEFT JOIN ledger.entries e ON e.ledger_account_id = a.id
GROUP BY a.id;

REVOKE ALL ON ALL TABLES IN SCHEMA ledger FROM PUBLIC;
COMMIT;
