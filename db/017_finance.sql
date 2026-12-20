BEGIN;
ALTER TABLE ledger.operations DROP CONSTRAINT operations_type_check,
  ADD CHECK (type IN ('deposit','transfer','refund','reversal')),
  ADD COLUMN fee_cents bigint NOT NULL DEFAULT 0 CHECK (fee_cents>=0 AND (fee_cents=0 OR type='transfer'));
ALTER TABLE ledger.holds ADD COLUMN fee_cents bigint NOT NULL DEFAULT 0 CHECK (fee_cents>=0);
CREATE INDEX posted_refunds ON ledger.operations(original_id) WHERE type='refund' AND outcome='posted';
ALTER TABLE ledger.ledger_accounts DROP CONSTRAINT ledger_accounts_kind_check,
  ADD CHECK (kind IN ('customer_liability','cash_asset','fee_revenue'));
CREATE UNIQUE INDEX one_fee_account ON ledger.ledger_accounts(kind) WHERE kind='fee_revenue';
INSERT INTO ledger.ledger_accounts(kind) VALUES ('fee_revenue');
ALTER TABLE ledger.entries DROP CONSTRAINT entries_journal_id_side_key,
  ADD UNIQUE(journal_id,ledger_account_id);

-- Revenue, like customer liabilities, has a normal credit balance.
CREATE OR REPLACE VIEW ledger.balance_reconciliation AS
SELECT a.id AS ledger_account_id, a.balance_cents AS stored_cents,
       COALESCE(sum(CASE WHEN (a.kind = 'cash_asset' AND e.side = 'debit')
                             OR (a.kind IN ('customer_liability','fee_revenue') AND e.side = 'credit')
                         THEN e.amount_cents::numeric ELSE -e.amount_cents::numeric END)
                FILTER (WHERE e.id IS NOT NULL), 0) AS ledger_cents
FROM ledger.ledger_accounts a LEFT JOIN ledger.entries e ON e.ledger_account_id = a.id
GROUP BY a.id;

CREATE OR REPLACE FUNCTION ledger.apply_entry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ledger AS $$
BEGIN
  UPDATE ledger.ledger_accounts
  SET balance_cents = balance_cents + CASE
    WHEN (kind = 'cash_asset' AND NEW.side = 'debit')
      OR (kind IN ('customer_liability','fee_revenue') AND NEW.side = 'credit')
    THEN NEW.amount_cents ELSE -NEW.amount_cents END
  WHERE id = NEW.ledger_account_id;
  RETURN NEW;
END $$;


CREATE FUNCTION ledger.transfer_policy(OUT threshold bigint, OUT fee bigint, OUT daily bigint)
LANGUAGE sql IMMUTABLE AS $$ SELECT 20000::bigint,100::bigint,500000::bigint $$;

CREATE FUNCTION ledger.transfer_fee(amount bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN amount>=threshold THEN fee ELSE 0 END FROM ledger.transfer_policy();
$$;

-- One row per active account/day. Existing transfers count on upgrade.
CREATE TABLE ledger.daily_spend (
  wallet uuid NOT NULL REFERENCES ledger.accounts(id),
  utc_day date NOT NULL,
  principal numeric NOT NULL CHECK (principal>0),
  PRIMARY KEY(wallet,utc_day)
);
INSERT INTO ledger.daily_spend
  SELECT o.source_account_id,(j.posted_at AT TIME ZONE 'UTC')::date,sum(o.amount_cents)
  FROM ledger.operations o JOIN ledger.journals j ON j.operation_id=o.id
  WHERE o.type='transfer' AND o.outcome='posted'
  GROUP BY 1,2;

CREATE FUNCTION ledger.daily_remaining(account_id uuid, instant timestamptz) RETURNS bigint
LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT greatest(0,daily-coalesce(principal,0))::bigint FROM ledger.transfer_policy()
    LEFT JOIN ledger.daily_spend ON wallet=account_id AND utc_day=(instant AT TIME ZONE 'UTC')::date;
$$;

CREATE FUNCTION ledger.refunded(payment uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(amount_cents),0) FROM ledger.operations
    WHERE original_id=payment AND type='refund' AND outcome='posted';
$$;
REVOKE ALL ON FUNCTION ledger.transfer_policy(),ledger.transfer_fee(bigint),
  ledger.daily_remaining(uuid,timestamptz),ledger.refunded(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ledger.validate_operation(p_id uuid) RETURNS void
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
    IF op.type IN ('reversal','refund') THEN
      SELECT * INTO original FROM ledger.operations WHERE id = op.original_id;
      IF original.id IS NULL OR original.type <> 'transfer' OR original.outcome <> 'posted'
        OR op.source_account_id IS DISTINCT FROM original.destination_account_id
        OR op.destination_account_id IS DISTINCT FROM original.source_account_id
        OR (op.type='reversal' AND (op.amount_cents IS DISTINCT FROM original.amount_cents
            OR ledger.refunded(original.id)>0))
        OR (op.type='refund' AND (ledger.refunded(original.id)>original.amount_cents OR EXISTS (
            SELECT 1 FROM ledger.operations WHERE original_id=original.id AND type='reversal' AND outcome='posted')))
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
  IF (op.fee_cents>0 AND NOT EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.ledger_accounts a ON a.id=e.ledger_account_id
    WHERE e.journal_id=j.id AND e.side='credit' AND a.kind='fee_revenue'
      AND e.amount_cents=op.fee_cents AND a.currency=op.currency
  )) OR entry_count <> 2+(op.fee_cents>0)::int OR NOT EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.ledger_accounts a ON a.id = e.ledger_account_id
    WHERE e.journal_id = j.id AND e.side = 'debit' AND e.ledger_account_id = expected_debit
      AND e.amount_cents = op.amount_cents+op.fee_cents AND a.currency = op.currency
  ) OR NOT EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.ledger_accounts a ON a.id = e.ledger_account_id
    WHERE e.journal_id = j.id AND e.side = 'credit' AND e.ledger_account_id = expected_credit
      AND e.amount_cents = op.amount_cents AND a.currency = op.currency
  ) THEN
    RAISE EXCEPTION 'entries_do_not_match_operation' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ledger.reserved(wallet uuid, as_of timestamptz, exclude_id uuid DEFAULT NULL)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT coalesce(sum(amount_cents::numeric+fee_cents),0)::bigint FROM ledger.holds
    WHERE source_id=wallet AND state='authorized' AND expires_at>as_of AND id IS DISTINCT FROM exclude_id;
$$;

CREATE OR REPLACE FUNCTION ledger.hold_card(actor uuid, h ledger.holds) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object('id',h.id,'feeCents',h.fee_cents::text,'amountCents',h.amount_cents::text,
    'state',CASE WHEN h.state='authorized' AND h.expires_at<=statement_timestamp() THEN 'expired' ELSE h.state END,
    'direction',CASE WHEN actor=h.payer THEN 'outgoing' ELSE 'incoming' END,
    'source',ledger.recipient_card(h.source_id),'destination',ledger.recipient_card(h.destination_id),
    'createdAt',h.created_at,'expiresAt',h.expires_at,'operationId',h.operation_id);
$$;

CREATE OR REPLACE FUNCTION ledger.authorize_hold(actor uuid,target uuid,src uuid,dst uuid,amount bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE h ledger.holds; receiver uuid; funds bigint;
BEGIN
  PERFORM ledger.require_customer(actor);
  -- Serialize retries even when their payloads name entirely different accounts.
  PERFORM pg_advisory_xact_lock(hashtextextended(target::text,13));
  SELECT * INTO h FROM ledger.holds WHERE id=target;
  IF FOUND THEN
    IF (h.payer,h.source_id,h.destination_id,h.amount_cents) IS DISTINCT FROM (actor,src,dst,amount)
      THEN RETURN NULL; END IF;
    RETURN ledger.hold_card(actor,h);
  END IF;
  PERFORM 1 FROM ledger.accounts WHERE id IN (src,dst) ORDER BY id FOR UPDATE;
  SELECT owner_id INTO receiver FROM ledger.accounts WHERE id=dst AND status='active';
  SELECT l.balance_cents INTO funds FROM ledger.accounts a JOIN ledger.ledger_accounts l ON l.id=a.ledger_account_id
    WHERE a.id=src AND a.owner_id=actor AND a.status='active';
  IF funds IS NULL OR receiver IS NULL OR receiver=actor OR amount<=0 THEN
    RAISE EXCEPTION 'invalid_accounts' USING ERRCODE='P1013';
  END IF;
  IF (SELECT count(*) FROM ledger.holds WHERE source_id=src AND state='authorized' AND expires_at>clock_timestamp())>=100
    THEN RAISE EXCEPTION 'hold_limit' USING ERRCODE='P1015'; END IF;
  INSERT INTO ledger.holds(id,payer,payee,source_id,destination_id,amount_cents,fee_cents,state)
    VALUES(target,actor,receiver,src,dst,amount,ledger.transfer_fee(amount),
      CASE WHEN funds-ledger.reserved(src,clock_timestamp())-ledger.transfer_fee(amount)>=amount THEN 'authorized' ELSE 'declined' END)
    RETURNING * INTO h;
  PERFORM ledger.audit_hold(actor,h);
  RETURN ledger.hold_card(actor,h);
END $$;

CREATE FUNCTION ledger.post_priced_operation(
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

REVOKE ALL ON FUNCTION ledger.post_priced_operation(uuid,text,text,uuid,uuid,bigint,uuid,text,text,uuid,bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ledger.post_with_reservations(
  p_actor uuid, p_key text, p_type text, p_source uuid, p_destination uuid,
  p_amount bigint, p_original uuid, p_reason text, p_currency text, captured_hold uuid
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT ledger.post_priced_operation(p_actor,p_key,p_type,p_source,p_destination,p_amount,
    p_original,p_reason,p_currency,captured_hold,NULL);
$$;

-- Preserve the fee agreed at creation, including zero for pre-migration plans.
ALTER TABLE ledger.schedules ADD COLUMN fee_cents bigint NOT NULL DEFAULT 0 CHECK (fee_cents>=0);
CREATE OR REPLACE FUNCTION ledger.schedule_card(s ledger.schedules) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object('id',s.id,'sourceAccountId',s.source_id,'recipient',ledger.recipient_card(s.destination_id),
    'amountCents',s.amount_cents::text,'feeCents',s.fee_cents::text,'frequency',s.frequency,'firstAt',s.first_at,'nextAt',s.next_at,
    'state',s.state,'version',s.version,'lastRun',(
      SELECT jsonb_build_object('dueAt',r.due_at,'outcome',r.outcome,'operationId',r.operation_id,
        'reason',o.rejection_code) FROM ledger.schedule_runs r LEFT JOIN ledger.operations o ON o.id=r.operation_id
      WHERE r.schedule_id=s.id ORDER BY r.due_at DESC LIMIT 1));
$$;

CREATE OR REPLACE FUNCTION ledger.create_schedule(actor uuid, target uuid, src uuid, dst uuid, amount bigint,
  start_at timestamptz, cadence text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE s ledger.schedules;
BEGIN
  PERFORM ledger.require_customer(actor);
  PERFORM 1 FROM ledger.users WHERE id=actor FOR NO KEY UPDATE;
  SELECT * INTO s FROM ledger.schedules WHERE id=target;
  IF FOUND THEN
    IF (s.owner_id,s.source_id,s.destination_id,s.amount_cents,s.first_at,s.frequency)
       IS DISTINCT FROM (actor,src,dst,amount,start_at,cadence) THEN RETURN NULL; END IF;
    RETURN ledger.schedule_card(s);
  END IF;
  IF start_at<=clock_timestamp() THEN RAISE EXCEPTION 'past' USING ERRCODE='P1012'; END IF;
  IF src=dst OR NOT EXISTS (SELECT FROM ledger.accounts WHERE owner_id=actor AND id=src AND status='active')
    OR NOT EXISTS (SELECT FROM ledger.accounts WHERE id=dst AND status='active') THEN
    RAISE EXCEPTION 'invalid_accounts' USING ERRCODE='P1013';
  END IF;
  IF (SELECT count(*) FROM ledger.schedules WHERE owner_id=actor AND next_at IS NOT NULL)>=100
    THEN RAISE EXCEPTION 'too_many' USING ERRCODE='P1014'; END IF;
  INSERT INTO ledger.schedules(id,owner_id,source_id,destination_id,amount_cents,first_at,next_at,frequency,fee_cents)
    VALUES(target,actor,src,dst,amount,start_at,start_at,cadence,ledger.transfer_fee(amount)) ON CONFLICT DO NOTHING RETURNING * INTO s;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(actor,src,'schedule_created',jsonb_build_object('scheduleId',target,'firstAt',start_at,
      'amountCents',amount::text,'destination',dst,'frequency',cadence));
  RETURN ledger.schedule_card(s);
END $$;

CREATE OR REPLACE FUNCTION ledger.run_schedule() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE s ledger.schedules; result jsonb; status text; payment uuid; following_date timestamptz; run_time timestamptz;
BEGIN
  SELECT * INTO s FROM ledger.schedules WHERE state='active' AND next_at<=statement_timestamp()
    ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  run_time := clock_timestamp();
  IF s.next_at<=run_time-interval '24 hours' THEN
    status := 'skipped';
    -- Jump over missed dates, retaining a recent occurrence inside the grace window.
    following_date := ledger.next_due(s.first_at,s.frequency,run_time-interval '24 hours');
  ELSE
    result := ledger.post_priced_operation(s.owner_id,'schedule:'||s.key_seed||':'||extract(epoch FROM s.next_at),
      'transfer',s.source_id,s.destination_id,s.amount_cents,NULL,'schedule:'||s.id,'USD',NULL,s.fee_cents);
    payment := (result->>'id')::uuid;
    status := result->>'outcome';
    following_date := ledger.next_due(s.first_at,s.frequency,run_time);
    IF status='rejected' THEN
      INSERT INTO ledger.notifications(owner_id,operation_id) VALUES(s.owner_id,payment);
    END IF;
  END IF;
  INSERT INTO ledger.schedule_runs(schedule_id,due_at,operation_id,outcome) VALUES(s.id,s.next_at,payment,status);
  UPDATE ledger.schedules SET next_at=following_date, state=CASE WHEN following_date IS NOT NULL THEN 'active'
    WHEN status='posted' THEN 'completed' WHEN status='rejected' THEN 'failed' ELSE 'expired' END,
    version=version+1,updated_at=clock_timestamp() WHERE id=s.id;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(s.owner_id,s.source_id,'schedule_'||status,jsonb_build_object('scheduleId',s.id,
      'dueAt',s.next_at,'nextAt',following_date,'operationId',payment));
  RETURN jsonb_build_object('scheduleId',s.id,'outcome',status,'operationId',payment);
END $$;

CREATE OR REPLACE FUNCTION ledger.operation_summary(o ledger.operations)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', o.id, 'type', o.type, 'status', o.outcome, 'createdAt', o.created_at,
    'feeCents',o.fee_cents::text,
    'refundedCents',CASE WHEN o.type='transfer' THEN ledger.refunded(o.id)::text ELSE '0' END,
    'amountCents', o.amount_cents::text, 'currency', o.currency,
    'sourceAccountId', o.source_account_id, 'destinationAccountId', o.destination_account_id,
    'rejectionCode', o.rejection_code, 'originalId', o.original_id,
    'reversalId', (SELECT r.id FROM ledger.operations r
      WHERE r.original_id = o.id AND r.type = 'reversal' AND r.outcome = 'posted')
  );
$$;

CREATE OR REPLACE FUNCTION ledger.read_receipt(p_actor uuid, p_operation uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT jsonb_build_object('receiptId', r.event_id, 'issuedAt', r.issued_at,
    'operationId', o.id, 'type', o.type, 'amountCents', o.amount_cents::text, 'feeCents',o.fee_cents::text,'currency', o.currency)
  FROM ledger.visible_operations(p_actor, NULL, p_operation) o
  JOIN ledger.receipt_outbox q ON q.operation_id=o.id
  JOIN ledger.receipts r ON r.event_id=q.event_id
  WHERE o.id=p_operation;
$$;

CREATE OR REPLACE FUNCTION ledger.posted_dashboard(actor uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  WITH owned AS (
    SELECT a.id, a.ledger_account_id, a.status, a.created_at, l.balance_cents,
           coalesce(c.username, u.identity_subject) AS owner_name
    FROM ledger.accounts a
    JOIN ledger.ledger_accounts l ON l.id=a.ledger_account_id
    JOIN ledger.users u ON u.id=a.owner_id
    LEFT JOIN ledger.credentials c ON c.user_id=u.id
    WHERE a.owner_id=actor
  ), snapshot AS (
    SELECT coalesce(sum(balance_cents),0) AS balance,
      coalesce(jsonb_agg(jsonb_build_object('id',id,'status',status,'currency','USD',
        'balanceCents',balance_cents::text,'ownerName',owner_name) ORDER BY created_at,id),'[]') AS accounts
    FROM owned
  ), bounds AS (
    SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') AS this_month
  ), movements AS (
    -- Both legs of an internal transfer belong to this customer net to the fee.
    SELECT j.id, j.operation_id, j.posted_at, o.type,
      date_trunc('month',j.posted_at AT TIME ZONE 'UTC') AS month,
      sum(CASE WHEN e.side='credit' THEN e.amount_cents ELSE -e.amount_cents END) AS delta
    FROM owned a JOIN ledger.entries e USING (ledger_account_id)
    JOIN ledger.journals j ON j.id=e.journal_id
    JOIN ledger.operations o ON o.id=j.operation_id
    CROSS JOIN bounds
    WHERE o.outcome='posted' AND j.posted_at >= (this_month - interval '5 months') AT TIME ZONE 'UTC'
    GROUP BY j.id, o.type
  ), totals AS (
    SELECT m.month,
      sum(greatest(delta,0)) AS incoming, sum(greatest(-delta,0)) AS outgoing,
      coalesce(sum(-delta) FILTER (WHERE type='transfer' AND delta<0),0) AS sent,
      count(*) FILTER (WHERE type='transfer' AND delta<0) AS payments,
      coalesce(sum(delta) FILTER (WHERE type IN ('refund','reversal') AND delta>0),0) AS returned,
      coalesce(sum(-delta) FILTER (WHERE type IN ('refund','reversal') AND delta<0),0) AS reclaimed
    FROM bounds CROSS JOIN LATERAL generate_series(this_month - interval '5 months',this_month,interval '1 month') m(month)
    LEFT JOIN movements USING (month)
    GROUP BY m.month
  ), largest AS (
    SELECT DISTINCT ON (month) month, operation_id, -delta AS amount
    FROM movements WHERE type='transfer' AND delta<0
    ORDER BY month, delta, posted_at DESC, operation_id
  ), monthly AS (
    SELECT t.*, l.operation_id, l.amount,
      s.balance - coalesce(sum(incoming-outgoing) OVER (
        ORDER BY t.month ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING),0) AS closing
    FROM totals t CROSS JOIN snapshot s LEFT JOIN largest l USING (month)
  )
  SELECT jsonb_build_object('accounts',s.accounts,'months',(
    SELECT jsonb_agg(jsonb_build_object(
      'month',to_char(month,'YYYY-MM'), 'inCents',incoming::text, 'outCents',outgoing::text,
      'openingCents',(closing-incoming+outgoing)::text,'closingCents',closing::text,
      'sentCents',sent::text,'payments',payments,'returnedCents',returned::text,'reclaimedCents',reclaimed::text,
      'largest',CASE WHEN operation_id IS NOT NULL THEN jsonb_build_object('id',operation_id,'amountCents',amount::text) END
    ) ORDER BY month) FROM monthly
  )) FROM snapshot s WHERE EXISTS (SELECT FROM ledger.users WHERE id=actor AND role='customer');
$$;

CREATE OR REPLACE FUNCTION ledger.customer_dashboard(actor uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT ledger.posted_dashboard(actor) || jsonb_build_object('accounts',coalesce(jsonb_agg(
    jsonb_build_object('id',id,'ownerName',owner_name,'currency',currency,'status',status,
      'dailyRemainingCents',ledger.daily_remaining(id,statement_timestamp())::text,
      'dailyLimitCents',p.daily::text,'feeThresholdCents',p.threshold::text,'transferFeeCents',p.fee::text,
      'balanceCents',balance_cents,'heldCents',held_cents,'availableCents',available_cents)),'[]'))
  FROM ledger.account_funds(actor,NULL) CROSS JOIN ledger.transfer_policy() p;
$$;

COMMIT;
