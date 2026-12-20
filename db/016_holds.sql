BEGIN;
CREATE TABLE ledger.holds (
  id uuid PRIMARY KEY,
  payer uuid NOT NULL REFERENCES ledger.users(id),
  payee uuid NOT NULL REFERENCES ledger.users(id),
  source_id uuid NOT NULL REFERENCES ledger.accounts(id),
  destination_id uuid NOT NULL REFERENCES ledger.accounts(id),
  amount_cents bigint NOT NULL CHECK (amount_cents>0),
  state text NOT NULL CHECK (state IN ('authorized','captured','cancelled','expired','declined')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  operation_id uuid UNIQUE REFERENCES ledger.operations(id),
  CHECK (payer<>payee),
  CHECK ((state='captured')=(operation_id IS NOT NULL))
);
CREATE INDEX hold_reservations ON ledger.holds(source_id,expires_at) WHERE state='authorized';
CREATE INDEX hold_expiry ON ledger.holds(expires_at) WHERE state='authorized';
CREATE INDEX payer_holds ON ledger.holds(payer,created_at DESC);
CREATE INDEX payee_holds ON ledger.holds(payee,created_at DESC);

CREATE FUNCTION ledger.reserved(wallet uuid, as_of timestamptz, exclude_id uuid DEFAULT NULL)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT coalesce(sum(amount_cents),0)::bigint FROM ledger.holds
    WHERE source_id=wallet AND state='authorized' AND expires_at>as_of AND id IS DISTINCT FROM exclude_id;
$$;

-- Return posted, reserved and spendable amounts from the same snapshot.
CREATE FUNCTION ledger.account_funds(actor uuid, wallet uuid)
RETURNS TABLE(id uuid,status text,currency text,balance_cents text,owner_name text,held_cents text,available_cents text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  WITH balances AS MATERIALIZED (
    SELECT a.id,a.status,l.currency,l.balance_cents,coalesce(c.username,u.identity_subject) AS owner_name,
      ledger.reserved(a.id,statement_timestamp()) AS held
    FROM ledger.accounts a JOIN ledger.ledger_accounts l ON l.id=a.ledger_account_id
    JOIN ledger.users u ON u.id=a.owner_id LEFT JOIN ledger.credentials c ON c.user_id=u.id
    JOIN ledger.users viewer ON viewer.id=actor
    WHERE (wallet IS NULL OR a.id=wallet) AND (viewer.role='admin' OR a.owner_id=actor)
    ORDER BY a.created_at,a.id
  )
  SELECT id,status,currency,balance_cents::text,owner_name,held::text,
    CASE WHEN status='active' THEN (balance_cents-held)::text ELSE '0' END FROM balances;
$$;

ALTER FUNCTION ledger.customer_dashboard(uuid) RENAME TO posted_dashboard;
REVOKE EXECUTE ON FUNCTION ledger.posted_dashboard(uuid) FROM ledger_runtime;
CREATE FUNCTION ledger.customer_dashboard(actor uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT ledger.posted_dashboard(actor) || jsonb_build_object('accounts',coalesce(jsonb_agg(
    jsonb_build_object('id',id,'ownerName',owner_name,'currency',currency,'status',status,
      'balanceCents',balance_cents,'heldCents',held_cents,'availableCents',available_cents)),'[]'))
  FROM ledger.account_funds(actor,NULL);
$$;

-- Keep the existing nine-argument interface for every ordinary debit. Only the
-- owner-only implementation may exempt a locked hold during its own capture.
CREATE FUNCTION ledger.post_with_reservations(
  p_actor uuid, p_key text, p_type text, p_source uuid, p_destination uuid,
  p_amount bigint, p_original uuid, p_reason text, p_currency text, captured_hold uuid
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
    IF p_type <> 'deposit' THEN
      available := available - ledger.reserved(source_id,clock_timestamp(),captured_hold);
    END IF;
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

CREATE OR REPLACE FUNCTION ledger.post_operation(
  p_actor uuid, p_key text, p_type text, p_source uuid, p_destination uuid,
  p_amount bigint, p_original uuid, p_reason text, p_currency text
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT ledger.post_with_reservations(p_actor,p_key,p_type,p_source,p_destination,p_amount,
    p_original,p_reason,p_currency,NULL);
$$;

CREATE FUNCTION ledger.hold_card(actor uuid, h ledger.holds) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object('id',h.id,'amountCents',h.amount_cents::text,
    'state',CASE WHEN h.state='authorized' AND h.expires_at<=statement_timestamp() THEN 'expired' ELSE h.state END,
    'direction',CASE WHEN actor=h.payer THEN 'outgoing' ELSE 'incoming' END,
    'source',ledger.recipient_card(h.source_id),'destination',ledger.recipient_card(h.destination_id),
    'createdAt',h.created_at,'expiresAt',h.expires_at,'operationId',h.operation_id);
$$;

CREATE FUNCTION ledger.list_holds(actor uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  RETURN (SELECT coalesce(jsonb_agg(ledger.hold_card(actor,item.h) ORDER BY item.live DESC,item.created DESC),'[]')
    FROM (SELECT h,true AS live,h.created_at AS created FROM ledger.holds h
          WHERE actor IN (payer,payee) AND state='authorized' AND expires_at>statement_timestamp()
          UNION ALL
          (SELECT h,false,h.created_at FROM ledger.holds h
           WHERE (payer=actor OR (payee=actor AND state<>'declined'))
             AND (state<>'authorized' OR expires_at<=statement_timestamp())
           ORDER BY created_at DESC LIMIT 50)) item);
END $$;

CREATE FUNCTION ledger.audit_hold(actor uuid,h ledger.holds) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,ledger AS $$
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
  VALUES(actor,h.source_id,'hold_'||h.state,jsonb_build_object('holdId',h.id,'amountCents',h.amount_cents::text,
    'expiresAt',h.expires_at,'destination',h.destination_id,'operationId',h.operation_id));
$$;

CREATE FUNCTION ledger.authorize_hold(actor uuid,target uuid,src uuid,dst uuid,amount bigint)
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
  INSERT INTO ledger.holds(id,payer,payee,source_id,destination_id,amount_cents,state)
    VALUES(target,actor,receiver,src,dst,amount,
      CASE WHEN funds-ledger.reserved(src,clock_timestamp())>=amount THEN 'authorized' ELSE 'declined' END)
    RETURNING * INTO h;
  PERFORM ledger.audit_hold(actor,h);
  RETURN ledger.hold_card(actor,h);
END $$;

-- A rejected capture can be attempted again only under a fresh client intent.
CREATE TABLE ledger.capture_attempts (
  payee uuid NOT NULL REFERENCES ledger.users(id),
  client_key text NOT NULL CHECK (length(client_key) BETWEEN 1 AND 200),
  hold_id uuid NOT NULL REFERENCES ledger.holds(id),
  result jsonb NOT NULL,
  PRIMARY KEY (payee,client_key)
);

CREATE FUNCTION ledger.finish_hold(actor uuid,target uuid,command text,client_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE h ledger.holds; payment jsonb; prior ledger.capture_attempts;
BEGIN
  PERFORM ledger.require_customer(actor);
  IF command IS NULL THEN RETURN NULL; END IF;
  IF command='capture' THEN
    IF client_key IS NULL OR length(client_key) NOT BETWEEN 1 AND 200 THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(actor::text||client_key,14));
    SELECT * INTO prior FROM ledger.capture_attempts t WHERE t.payee=actor AND t.client_key=finish_hold.client_key;
    IF FOUND THEN
      IF prior.hold_id<>target THEN RETURN NULL; END IF;
      RETURN prior.result;
    END IF;
  END IF;
  SELECT * INTO h FROM ledger.holds WHERE id=target AND actor IN (payer,payee) FOR UPDATE;
  IF NOT FOUND OR (command='capture' AND h.payee<>actor) OR command NOT IN ('capture','cancel') THEN RETURN NULL; END IF;
  IF h.state<>'authorized' THEN
    IF (command='capture' AND h.state='captured') OR (command='cancel' AND h.state='cancelled')
      THEN RETURN ledger.hold_card(actor,h); END IF;
    RETURN NULL;
  END IF;
  IF command='capture' THEN
    PERFORM 1 FROM ledger.accounts WHERE id IN (h.source_id,h.destination_id) ORDER BY id FOR UPDATE;
  END IF;
  IF h.expires_at<=clock_timestamp() THEN
    UPDATE ledger.holds SET state='expired' WHERE id=target RETURNING * INTO h;
  ELSIF command='cancel' THEN
    UPDATE ledger.holds SET state='cancelled' WHERE id=target RETURNING * INTO h;
  ELSE
    payment := ledger.post_with_reservations(h.payer,'capture:'||gen_random_uuid(),'transfer',
      h.source_id,h.destination_id,h.amount_cents,NULL,'hold:'||h.id,'USD',h.id);
    IF payment->>'outcome'<>'posted' THEN
      INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
        VALUES(actor,h.source_id,'hold_capture_rejected',jsonb_build_object('holdId',target,'operationId',payment->>'id'));
      INSERT INTO ledger.capture_attempts VALUES(actor,client_key,target,jsonb_build_object('error',payment->>'rejection_code'));
      RETURN jsonb_build_object('error',payment->>'rejection_code');
    END IF;
    UPDATE ledger.holds SET state='captured',operation_id=(payment->>'id')::uuid WHERE id=target RETURNING * INTO h;
    INSERT INTO ledger.capture_attempts VALUES(actor,client_key,target,ledger.hold_card(actor,h));
  END IF;
  PERFORM ledger.audit_hold(actor,h);
  RETURN ledger.hold_card(actor,h);
END $$;

CREATE FUNCTION ledger.expire_holds() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE h ledger.holds; count_expired int := 0;
BEGIN
  FOR h IN WITH due AS (
    SELECT id FROM ledger.holds WHERE state='authorized' AND expires_at<=statement_timestamp()
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ) UPDATE ledger.holds SET state='expired' WHERE id IN (SELECT id FROM due) RETURNING *
  LOOP
    PERFORM ledger.audit_hold(h.payer,h);
    count_expired := count_expired+1;
  END LOOP;
  RETURN count_expired;
END $$;

REVOKE ALL ON FUNCTION ledger.reserved(uuid,timestamptz,uuid),ledger.account_funds(uuid,uuid),
 ledger.customer_dashboard(uuid),ledger.post_with_reservations(uuid,text,text,uuid,uuid,bigint,uuid,text,text,uuid),
 ledger.hold_card(uuid,ledger.holds),ledger.audit_hold(uuid,ledger.holds),ledger.list_holds(uuid),
 ledger.authorize_hold(uuid,uuid,uuid,uuid,bigint),ledger.finish_hold(uuid,uuid,text,text),ledger.expire_holds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.account_funds(uuid,uuid),ledger.customer_dashboard(uuid),
 ledger.list_holds(uuid),ledger.authorize_hold(uuid,uuid,uuid,uuid,bigint),
 ledger.finish_hold(uuid,uuid,text,text),ledger.expire_holds() TO ledger_runtime;
COMMIT;
