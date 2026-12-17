BEGIN;

CREATE FUNCTION ledger.forbid_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  RAISE EXCEPTION 'immutable_record' USING ERRCODE = '23514';
END $$;

CREATE FUNCTION ledger.guard_operation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF OLD.outcome <> 'building' THEN
    RAISE EXCEPTION 'final_operation_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.id, NEW.actor_id, NEW.idempotency_key, NEW.request, NEW.type, NEW.currency,
         NEW.reason, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.actor_id, OLD.idempotency_key, OLD.request, OLD.type, OLD.currency,
         OLD.reason, OLD.created_at) THEN
    RAISE EXCEPTION 'request_is_immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_operation BEFORE UPDATE ON ledger.operations
FOR EACH ROW EXECUTE FUNCTION ledger.guard_operation();
CREATE TRIGGER preserve_operations BEFORE DELETE ON ledger.operations
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();

CREATE FUNCTION ledger.guard_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW.id, NEW.owner_id, NEW.ledger_account_id, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.owner_id, OLD.ledger_account_id, OLD.created_at) THEN
    RAISE EXCEPTION 'account_identity_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger.ledger_accounts
                 WHERE id = NEW.ledger_account_id AND kind = 'customer_liability') THEN
    RAISE EXCEPTION 'account_requires_customer_liability' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_account BEFORE INSERT OR UPDATE ON ledger.accounts
FOR EACH ROW EXECUTE FUNCTION ledger.guard_account();
CREATE TRIGGER preserve_accounts BEFORE DELETE ON ledger.accounts
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();

CREATE FUNCTION ledger.guard_ledger_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF ROW(NEW.id, NEW.kind, NEW.currency) IS DISTINCT FROM ROW(OLD.id, OLD.kind, OLD.currency) THEN
    RAISE EXCEPTION 'ledger_account_identity_is_immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_ledger_account BEFORE UPDATE ON ledger.ledger_accounts
FOR EACH ROW EXECUTE FUNCTION ledger.guard_ledger_account();
CREATE TRIGGER preserve_ledger_accounts BEFORE DELETE ON ledger.ledger_accounts
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();

CREATE FUNCTION ledger.require_building_operation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
DECLARE op_outcome text;
BEGIN
  IF TG_TABLE_NAME = 'journals' THEN
    SELECT outcome INTO op_outcome FROM ledger.operations WHERE id = NEW.operation_id;
  ELSE
    SELECT o.outcome INTO op_outcome FROM ledger.operations o
      JOIN ledger.journals j ON j.operation_id = o.id WHERE j.id = NEW.journal_id;
  END IF;
  IF op_outcome IS DISTINCT FROM 'building' THEN
    RAISE EXCEPTION 'journal_is_closed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_open BEFORE INSERT ON ledger.journals
FOR EACH ROW EXECUTE FUNCTION ledger.require_building_operation();
CREATE TRIGGER entry_open BEFORE INSERT ON ledger.entries
FOR EACH ROW EXECUTE FUNCTION ledger.require_building_operation();
CREATE TRIGGER preserve_journals BEFORE UPDATE OR DELETE ON ledger.journals
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();
CREATE TRIGGER preserve_entries BEFORE UPDATE OR DELETE ON ledger.entries
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();
CREATE TRIGGER preserve_audit BEFORE UPDATE OR DELETE ON ledger.audit_events
FOR EACH ROW EXECUTE FUNCTION ledger.forbid_change();
CREATE UNIQUE INDEX one_operation_audit ON ledger.audit_events(operation_id)
WHERE operation_id IS NOT NULL;

-- Every entry produces its own balance effect. Runtime cannot update balances directly.
CREATE FUNCTION ledger.apply_entry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  UPDATE ledger.ledger_accounts
  SET balance_cents = balance_cents + CASE
    WHEN (kind = 'cash_asset' AND NEW.side = 'debit')
      OR (kind = 'customer_liability' AND NEW.side = 'credit')
    THEN NEW.amount_cents ELSE -NEW.amount_cents END
  WHERE id = NEW.ledger_account_id;
  RETURN NEW;
END $$;
CREATE TRIGGER apply_entry AFTER INSERT ON ledger.entries
FOR EACH ROW EXECUTE FUNCTION ledger.apply_entry();

CREATE FUNCTION ledger.validate_operation(p_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
DECLARE
  op ledger.operations%ROWTYPE;
  original ledger.operations%ROWTYPE;
  j ledger.journals%ROWTYPE;
  expected_debit uuid;
  expected_credit uuid;
  entry_count integer;
BEGIN
  SELECT * INTO STRICT op FROM ledger.operations WHERE id = p_id;
  IF op.outcome = 'building' THEN
    RAISE EXCEPTION 'unfinished_operation' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger.audit_events
                 WHERE operation_id = op.id AND actor_id = op.actor_id AND action = op.outcome) THEN
    RAISE EXCEPTION 'missing_operation_audit' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO j FROM ledger.journals WHERE operation_id = op.id;
  IF op.outcome = 'rejected' THEN
    IF j.id IS NOT NULL THEN
      RAISE EXCEPTION 'rejected_operation_has_journal' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;
  IF j.id IS NULL OR j.currency <> op.currency THEN
    RAISE EXCEPTION 'missing_or_invalid_journal' USING ERRCODE = '23514';
  END IF;
  IF op.type = 'deposit' THEN
    IF op.source_account_id IS NOT NULL OR op.original_id IS NOT NULL THEN
      RAISE EXCEPTION 'invalid_deposit' USING ERRCODE = '23514';
    END IF;
    SELECT id INTO expected_debit FROM ledger.ledger_accounts WHERE kind = 'cash_asset';
  ELSE
    IF op.source_account_id IS NOT DISTINCT FROM op.destination_account_id THEN
      RAISE EXCEPTION 'invalid_transfer_endpoints' USING ERRCODE = '23514';
    END IF;
    SELECT ledger_account_id INTO expected_debit FROM ledger.accounts WHERE id = op.source_account_id;
    IF op.type = 'reversal' THEN
      SELECT * INTO original FROM ledger.operations WHERE id = op.original_id;
      IF original.id IS NULL OR original.type <> 'transfer' OR original.outcome <> 'posted'
        OR op.source_account_id IS DISTINCT FROM original.destination_account_id
        OR op.destination_account_id IS DISTINCT FROM original.source_account_id
        OR op.amount_cents IS DISTINCT FROM original.amount_cents
        OR op.currency IS DISTINCT FROM original.currency THEN
        RAISE EXCEPTION 'invalid_reversal' USING ERRCODE = '23514';
      END IF;
    ELSIF op.original_id IS NOT NULL THEN
      RAISE EXCEPTION 'invalid_original_reference' USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT ledger_account_id INTO expected_credit FROM ledger.accounts WHERE id = op.destination_account_id;
  IF expected_debit IS NULL OR expected_credit IS NULL OR expected_debit = expected_credit THEN
    RAISE EXCEPTION 'unresolved_accounts' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO entry_count FROM ledger.entries WHERE journal_id = j.id;
  IF entry_count <> 2 OR NOT EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.ledger_accounts a ON a.id = e.ledger_account_id
    WHERE e.journal_id = j.id AND e.side = 'debit' AND e.ledger_account_id = expected_debit
      AND e.amount_cents = op.amount_cents AND a.currency = op.currency
  ) OR NOT EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.ledger_accounts a ON a.id = e.ledger_account_id
    WHERE e.journal_id = j.id AND e.side = 'credit' AND e.ledger_account_id = expected_credit
      AND e.amount_cents = op.amount_cents AND a.currency = op.currency
  ) THEN
    RAISE EXCEPTION 'entries_do_not_match_operation' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE FUNCTION ledger.check_final_state() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE op_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'operations' THEN
    op_id := NEW.id;
  ELSIF TG_TABLE_NAME = 'journals' THEN
    op_id := NEW.operation_id;
  ELSE
    SELECT operation_id INTO op_id FROM ledger.journals WHERE id = NEW.journal_id;
  END IF;
  PERFORM ledger.validate_operation(op_id);
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER operation_final_state AFTER INSERT OR UPDATE ON ledger.operations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.check_final_state();
CREATE CONSTRAINT TRIGGER journal_final_state AFTER INSERT ON ledger.journals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.check_final_state();
CREATE CONSTRAINT TRIGGER entry_final_state AFTER INSERT ON ledger.entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.check_final_state();

-- TRUNCATE has statement semantics and does not run DELETE triggers.
CREATE TRIGGER no_truncate_operations BEFORE TRUNCATE ON ledger.operations
FOR EACH STATEMENT EXECUTE FUNCTION ledger.forbid_change();
CREATE TRIGGER no_truncate_journals BEFORE TRUNCATE ON ledger.journals
FOR EACH STATEMENT EXECUTE FUNCTION ledger.forbid_change();
CREATE TRIGGER no_truncate_entries BEFORE TRUNCATE ON ledger.entries
FOR EACH STATEMENT EXECUTE FUNCTION ledger.forbid_change();
CREATE TRIGGER no_truncate_audit BEFORE TRUNCATE ON ledger.audit_events
FOR EACH STATEMENT EXECUTE FUNCTION ledger.forbid_change();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ledger FROM PUBLIC;
COMMIT;
