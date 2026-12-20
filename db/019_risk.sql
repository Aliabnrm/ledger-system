BEGIN;
CREATE TABLE ledger.risk_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES ledger.operations(id),
  signal text NOT NULL CHECK (signal IN ('high_value','rapid_transfers','customer_report')),
  report text CHECK (length(btrim(report)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decision text CHECK (decision IN ('close','suspend')),
  reviewer uuid REFERENCES ledger.users(id),
  reason text CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reviewed_at timestamptz,
  UNIQUE (operation_id,signal),
  CHECK ((signal='customer_report')=(report IS NOT NULL)),
  CHECK (num_nonnulls(decision,reviewer,reason,reviewed_at) IN (0,4))
);
CREATE INDEX pending_risk ON ledger.risk_cases(created_at,id) WHERE decision IS NULL;
CREATE INDEX reviewed_risk ON ledger.risk_cases(reviewed_at DESC) WHERE decision IS NOT NULL;

-- Only qualifying postings enter the rolling window. The source account lock
-- serializes all payment paths and the insert rolls back with the journal.
CREATE TABLE ledger.large_transfers (
  operation_id uuid PRIMARY KEY REFERENCES ledger.operations(id),
  wallet uuid NOT NULL REFERENCES ledger.accounts(id),
  posted_at timestamptz NOT NULL
);
CREATE INDEX recent_large_transfers ON ledger.large_transfers(wallet,posted_at DESC);
INSERT INTO ledger.large_transfers
  SELECT o.id,o.source_account_id,j.posted_at FROM ledger.operations o
  JOIN ledger.journals j ON j.operation_id=o.id
  WHERE o.type='transfer' AND o.outcome='posted' AND o.amount_cents>=20000
    AND j.posted_at>clock_timestamp()-interval '1 minute';

CREATE FUNCTION ledger.screen_transfer() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,ledger AS $$
BEGIN
  IF NEW.outcome='posted' THEN
    INSERT INTO ledger.large_transfers SELECT NEW.id,NEW.source_account_id,posted_at
      FROM ledger.journals WHERE operation_id=NEW.id;
    IF NEW.amount_cents>=100000 THEN
      INSERT INTO ledger.risk_cases(operation_id,signal) VALUES(NEW.id,'high_value');
    END IF;
  ELSIF NEW.rejection_code='rapid_transfers' THEN
    INSERT INTO ledger.risk_cases(operation_id,signal) VALUES(NEW.id,'rapid_transfers');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER screen_transfer AFTER UPDATE OF outcome ON ledger.operations
  FOR EACH ROW WHEN (NEW.type='transfer' AND NEW.amount_cents>=20000)
  EXECUTE FUNCTION ledger.screen_transfer();

CREATE OR REPLACE FUNCTION ledger.post_priced_operation(
  p_actor uuid, p_key text, p_type text, p_source uuid, p_destination uuid,
  p_amount bigint, p_original uuid, p_reason text, p_currency text, captured_hold uuid, scheduled_fee bigint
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
  charge bigint := 0;
  revenue uuid;
  posting_time timestamptz;
BEGIN
  SELECT role INTO actor_role FROM ledger.users WHERE id = p_actor;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_actor' USING ERRCODE = '22023'; END IF;
  IF p_key IS NULL OR length(p_key) NOT BETWEEN 1 AND 200 OR p_type IS NULL
    OR p_type NOT IN ('deposit', 'transfer', 'reversal','refund') OR p_currency IS DISTINCT FROM 'USD' THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;
  IF (p_type = 'deposit' AND (p_source IS NOT NULL OR p_destination IS NULL OR p_original IS NOT NULL))
    OR (p_type = 'transfer' AND (p_source IS NULL OR p_destination IS NULL OR p_original IS NOT NULL))
    OR (p_type IN ('deposit', 'transfer') AND (p_amount IS NULL OR p_amount <= 0))
    OR (p_type IN ('reversal','refund') AND (p_original IS NULL OR p_source IS NOT NULL
        OR p_destination IS NOT NULL OR (p_type = 'reversal' AND p_amount IS NOT NULL)
        OR (p_type = 'refund' AND (p_amount IS NULL OR p_amount<=0))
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
  IF failure IS NULL AND p_type IN ('reversal','refund') THEN
    -- NO KEY UPDATE is compatible with FK key-share locks on the original.
    SELECT * INTO original FROM ledger.operations WHERE id = p_original FOR NO KEY UPDATE;
    IF p_type='refund' AND (actor_role<>'customer' OR original.type IS DISTINCT FROM 'transfer'
        OR original.outcome IS DISTINCT FROM 'posted' OR NOT EXISTS (
          SELECT 1 FROM ledger.accounts WHERE id=original.destination_account_id AND owner_id=p_actor)) THEN
      failure := 'forbidden';
    ELSIF original.id IS NULL OR original.type <> 'transfer' OR original.outcome <> 'posted' THEN
      failure := 'invalid_original';
    ELSIF EXISTS (SELECT 1 FROM ledger.operations
                  WHERE original_id = p_original AND outcome = 'posted' AND type = 'reversal') THEN
      failure := 'already_reversed';
    ELSIF p_type='reversal' AND ledger.refunded(p_original)>0 THEN
      failure := 'refund_exists';
    ELSIF p_type='refund' AND ledger.refunded(p_original)+p_amount>original.amount_cents THEN
      failure := 'refund_exceeds_remaining';
    ELSE
      source_id := original.destination_account_id;
      destination_id := original.source_account_id;
      amount := coalesce(p_amount,original.amount_cents);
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
    IF p_type='transfer' THEN
      IF captured_hold IS NULL THEN
        charge := coalesce(scheduled_fee,ledger.transfer_fee(amount));
      ELSE
        -- Existing reservations keep the fee agreed at authorization.
        SELECT fee_cents INTO STRICT charge FROM ledger.holds WHERE id=captured_hold;
      END IF;
      IF charge>0 THEN
        SELECT id INTO STRICT revenue FROM ledger.ledger_accounts WHERE kind='fee_revenue';
      END IF;
    END IF;
    PERFORM 1 FROM ledger.ledger_accounts WHERE id IN (debit_id, credit_id, revenue) ORDER BY id FOR UPDATE;
    -- Choose the UTC day after lock waits, using the exact journal timestamp.
    posting_time := clock_timestamp();
    SELECT balance_cents INTO available FROM ledger.ledger_accounts WHERE id = debit_id;
    SELECT 9223372036854775807::bigint - balance_cents INTO capacity
      FROM ledger.ledger_accounts WHERE id = credit_id;
    IF p_type <> 'deposit' THEN
      available := available - ledger.reserved(source_id,clock_timestamp(),captured_hold);
    END IF;
    IF p_type <> 'deposit' AND available - charge < amount THEN
      failure := 'insufficient_funds';
    ELSIF p_type='transfer' AND amount>ledger.daily_remaining(src.id,posting_time) THEN
      failure := 'daily_limit_exceeded';
    ELSIF p_type='transfer' AND amount>=20000 AND EXISTS (
      SELECT FROM ledger.large_transfers WHERE wallet=src.id
        AND posted_at>posting_time-interval '1 minute' ORDER BY posted_at DESC OFFSET 2 LIMIT 1
    ) THEN
      failure := 'rapid_transfers';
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
  IF p_type='transfer' THEN
    INSERT INTO ledger.daily_spend AS spent(wallet,utc_day,principal)
      VALUES(src.id,(posting_time AT TIME ZONE 'UTC')::date,amount)
      ON CONFLICT (wallet,utc_day) DO UPDATE SET principal=spent.principal+excluded.principal;
  END IF;
  INSERT INTO ledger.journals(operation_id, currency, posted_at) VALUES (op.id, p_currency, posting_time) RETURNING id INTO journal_id;
  INSERT INTO ledger.entries(journal_id, ledger_account_id, side, amount_cents)
    VALUES (journal_id, debit_id, 'debit', amount+charge), (journal_id, credit_id, 'credit', amount);
  IF charge>0 THEN
    INSERT INTO ledger.entries(journal_id,ledger_account_id,side,amount_cents)
      VALUES(journal_id,revenue,'credit',charge);
  END IF;
  UPDATE ledger.operations SET fee_cents=charge, outcome = 'posted' WHERE id = op.id;
  INSERT INTO ledger.audit_events(actor_id, operation_id, action) VALUES (p_actor, op.id, 'posted');
  RETURN jsonb_build_object('id', op.id, 'outcome', 'posted', 'rejection_code', NULL);
END $$;

CREATE FUNCTION ledger.report_transfer(actor uuid, payment uuid, note text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE wallet_id uuid; ticket uuid;
BEGIN
  PERFORM ledger.require_customer(actor);
  SELECT o.source_account_id INTO wallet_id FROM ledger.operations o JOIN ledger.accounts a ON a.id=o.source_account_id
    WHERE o.id=payment AND a.owner_id=actor AND o.type='transfer' AND o.outcome='posted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO ledger.risk_cases(operation_id,signal,report) VALUES(payment,'customer_report',btrim(note))
    ON CONFLICT DO NOTHING RETURNING id INTO ticket;
  IF ticket IS NULL THEN
    SELECT id INTO ticket FROM ledger.risk_cases WHERE operation_id=payment AND signal='customer_report';
  ELSE
    INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
      VALUES(actor,wallet_id,'transfer_reported',jsonb_build_object('caseId',ticket,'operationId',payment));
  END IF;
  RETURN ticket;
END $$;

CREATE FUNCTION ledger.risk_queue(actor uuid, closed boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ledger.users WHERE id=actor AND role='admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',r.id,'operationId',r.operation_id,'signal',r.signal,'report',r.report,'createdAt',r.created_at,
    'accountId',o.source_account_id,'status',a.status,'amountCents',o.amount_cents::text,'outcome',o.outcome,
    'decision',r.decision,'reason',r.reason,'reviewedAt',r.reviewed_at,'reviewer',r.reviewer)
    ORDER BY CASE WHEN closed THEN r.reviewed_at END DESC,r.created_at,r.id),'[]')
    FROM (SELECT * FROM ledger.risk_cases WHERE (decision IS NOT NULL)=closed
      ORDER BY CASE WHEN closed THEN reviewed_at END DESC,created_at,id LIMIT 50) r
    JOIN ledger.operations o ON o.id=r.operation_id JOIN ledger.accounts a ON a.id=o.source_account_id);
END $$;

CREATE FUNCTION ledger.review_case(actor uuid, ticket uuid, choice text, note text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE item ledger.risk_cases; wallet_id uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM ledger.users WHERE id=actor AND role='admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  SELECT * INTO item FROM ledger.risk_cases WHERE id=ticket FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF item.decision IS NOT NULL THEN
    RETURN (item.reviewer,item.decision,item.reason) IS NOT DISTINCT FROM (actor,choice,btrim(note));
  END IF;
  SELECT source_account_id INTO STRICT wallet_id FROM ledger.operations WHERE id=item.operation_id;
  IF choice='suspend' THEN
    PERFORM ledger.set_account_status(actor,wallet_id,'suspended',note);
  END IF;
  UPDATE ledger.risk_cases SET reviewer=actor,decision=choice,reason=btrim(note),reviewed_at=clock_timestamp()
    WHERE id=ticket;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail) VALUES(actor,wallet_id,'risk_reviewed',
    jsonb_build_object('caseId',ticket,'operationId',item.operation_id,'decision',choice,'reason',btrim(note)));
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ledger.screen_transfer(),ledger.report_transfer(uuid,uuid,text),
  ledger.risk_queue(uuid,boolean),ledger.review_case(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.report_transfer(uuid,uuid,text),ledger.risk_queue(uuid,boolean),
  ledger.review_case(uuid,uuid,text,text) TO ledger_runtime;
COMMIT;
