BEGIN;

-- Actor IDs come from the trusted, authenticated server, never directly from a client.
CREATE FUNCTION ledger.open_account(p_actor uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE ledger_id uuid; account_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'unknown_actor' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ledger.ledger_accounts(kind) VALUES ('customer_liability') RETURNING id INTO ledger_id;
  INSERT INTO ledger.accounts(owner_id, ledger_account_id) VALUES (p_actor, ledger_id)
    RETURNING id INTO account_id;
  INSERT INTO ledger.audit_events(actor_id, account_id, action) VALUES (p_actor, account_id, 'account_opened');
  RETURN account_id;
END $$;

CREATE FUNCTION ledger.set_account_status(p_actor uuid, p_account uuid, p_status text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE previous_status text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id = p_actor AND role = 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('active', 'suspended')
    OR p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'invalid_status_request' USING ERRCODE = '22023';
  END IF;
  SELECT status INTO previous_status FROM ledger.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'account_not_found' USING ERRCODE = '22023'; END IF;
  UPDATE ledger.accounts SET status = p_status WHERE id = p_account;
  INSERT INTO ledger.audit_events(actor_id, account_id, action, detail)
    VALUES (p_actor, p_account, 'status_changed', jsonb_build_object(
      'previous', previous_status, 'next', p_status, 'reason', btrim(p_reason)));
END $$;

CREATE FUNCTION ledger.post_operation(
  p_actor uuid, p_key text, p_type text, p_source uuid, p_destination uuid,
  p_amount bigint, p_original uuid, p_reason text, p_currency text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE
  actor_role text;
  request_body jsonb;
  op ledger.operations%ROWTYPE;
  original ledger.operations%ROWTYPE;
  src ledger.accounts%ROWTYPE;
  dst ledger.accounts%ROWTYPE;
  source_id uuid := p_source;
  destination_id uuid := p_destination;
  amount bigint := p_amount;
  debit_id uuid;
  credit_id uuid;
  journal_id uuid;
  failure text;
  available bigint;
  capacity bigint;
BEGIN
  SELECT role INTO actor_role FROM ledger.users WHERE id = p_actor;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_actor' USING ERRCODE = '22023'; END IF;
  IF p_key IS NULL OR length(p_key) NOT BETWEEN 1 AND 200 OR p_type IS NULL
    OR p_type NOT IN ('deposit', 'transfer', 'reversal') OR p_currency IS DISTINCT FROM 'USD' THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;
  IF (p_type = 'deposit' AND (p_source IS NOT NULL OR p_destination IS NULL OR p_original IS NOT NULL))
    OR (p_type = 'transfer' AND (p_source IS NULL OR p_destination IS NULL OR p_original IS NOT NULL))
    OR (p_type IN ('deposit', 'transfer') AND (p_amount IS NULL OR p_amount <= 0))
    OR (p_type = 'reversal' AND (p_original IS NULL OR p_source IS NOT NULL
        OR p_destination IS NOT NULL OR p_amount IS NOT NULL
        OR p_reason IS NULL OR length(btrim(p_reason)) = 0)) THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;
  request_body := jsonb_build_object('type', p_type, 'source', p_source, 'destination', p_destination,
    'amount', p_amount, 'original', p_original, 'reason', btrim(p_reason), 'currency', p_currency);
  INSERT INTO ledger.operations(actor_id, idempotency_key, request, type, source_account_id,
    destination_account_id, amount_cents, currency, reason)
  VALUES (p_actor, p_key, request_body, p_type, p_source, p_destination, p_amount, p_currency, btrim(p_reason))
  ON CONFLICT (actor_id, idempotency_key) DO NOTHING RETURNING * INTO op;
  IF NOT FOUND THEN
    -- A separate statement sees the winner's commit at READ COMMITTED.
    SELECT * INTO STRICT op FROM ledger.operations WHERE actor_id = p_actor AND idempotency_key = p_key;
    IF op.request IS DISTINCT FROM request_body THEN
      RAISE EXCEPTION 'idempotency_conflict' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('id', op.id, 'outcome', op.outcome, 'rejection_code', op.rejection_code);
  END IF;

  IF p_type IN ('deposit', 'reversal') AND actor_role <> 'admin' THEN
    failure := 'forbidden';
  END IF;
  IF failure IS NULL AND p_type = 'reversal' THEN
    -- NO KEY UPDATE is compatible with FK key-share locks on the original.
    SELECT * INTO original FROM ledger.operations WHERE id = p_original FOR NO KEY UPDATE;
    IF NOT FOUND OR original.type <> 'transfer' OR original.outcome <> 'posted' THEN
      failure := 'invalid_original';
    ELSIF EXISTS (SELECT 1 FROM ledger.operations
                  WHERE original_id = p_original AND outcome = 'posted' AND type = 'reversal') THEN
      failure := 'already_reversed';
    ELSE
      source_id := original.destination_account_id;
      destination_id := original.source_account_id;
      amount := original.amount_cents;
      UPDATE ledger.operations SET original_id = original.id, source_account_id = source_id,
        destination_account_id = destination_id, amount_cents = amount WHERE id = op.id;
    END IF;
  END IF;

  IF failure IS NULL THEN
    -- All writers lock customer rows first, then ledger rows, each in ascending ID order.
    PERFORM 1 FROM ledger.accounts WHERE id IN (source_id, destination_id) ORDER BY id FOR UPDATE;
    SELECT * INTO src FROM ledger.accounts WHERE id = source_id;
    SELECT * INTO dst FROM ledger.accounts WHERE id = destination_id;
    IF dst.id IS NULL OR (p_type <> 'deposit' AND src.id IS NULL) THEN
      failure := 'account_not_found';
    ELSIF p_type = 'transfer' AND src.owner_id <> p_actor THEN
      failure := 'forbidden';
    ELSIF source_id = destination_id THEN
      failure := 'same_account';
    ELSIF dst.status <> 'active' OR (src.id IS NOT NULL AND src.status <> 'active') THEN
      failure := 'account_suspended';
    END IF;
  END IF;

  IF failure IS NULL THEN
    credit_id := dst.ledger_account_id;
    IF p_type = 'deposit' THEN
      SELECT id INTO STRICT debit_id FROM ledger.ledger_accounts WHERE kind = 'cash_asset';
    ELSE
      debit_id := src.ledger_account_id;
    END IF;
    PERFORM 1 FROM ledger.ledger_accounts WHERE id IN (debit_id, credit_id) ORDER BY id FOR UPDATE;
    SELECT balance_cents INTO available FROM ledger.ledger_accounts WHERE id = debit_id;
    SELECT 9223372036854775807::bigint - balance_cents INTO capacity
      FROM ledger.ledger_accounts WHERE id = credit_id;
    IF p_type <> 'deposit' AND available < amount THEN
      failure := 'insufficient_funds';
    ELSIF capacity < amount OR (p_type = 'deposit' AND 9223372036854775807::bigint - available < amount) THEN
      failure := 'balance_limit_exceeded';
    END IF;
  END IF;

  IF failure IS NOT NULL THEN
    UPDATE ledger.operations SET outcome = 'rejected', rejection_code = failure WHERE id = op.id;
    INSERT INTO ledger.audit_events(actor_id, operation_id, action, detail)
      VALUES (p_actor, op.id, 'rejected', jsonb_build_object('code', failure));
    RETURN jsonb_build_object('id', op.id, 'outcome', 'rejected', 'rejection_code', failure);
  END IF;
  INSERT INTO ledger.journals(operation_id, currency) VALUES (op.id, p_currency) RETURNING id INTO journal_id;
  INSERT INTO ledger.entries(journal_id, ledger_account_id, side, amount_cents)
    VALUES (journal_id, debit_id, 'debit', amount), (journal_id, credit_id, 'credit', amount);
  UPDATE ledger.operations SET outcome = 'posted' WHERE id = op.id;
  INSERT INTO ledger.audit_events(actor_id, operation_id, action) VALUES (p_actor, op.id, 'posted');
  RETURN jsonb_build_object('id', op.id, 'outcome', 'posted', 'rejection_code', NULL);
END $$;

-- Caller must commit before treating a returned result as final.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ledger FROM PUBLIC;
COMMIT;
