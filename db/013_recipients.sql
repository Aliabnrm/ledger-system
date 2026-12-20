BEGIN;

CREATE TABLE ledger.saved_recipients (
  actor_id uuid NOT NULL REFERENCES ledger.users(id),
  account_id uuid NOT NULL REFERENCES ledger.accounts(id),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (actor_id, account_id)
);
CREATE TABLE ledger.payment_requests (
  id uuid PRIMARY KEY,
  requester uuid NOT NULL REFERENCES ledger.users(id),
  account_id uuid NOT NULL REFERENCES ledger.accounts(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '24 hours',
  cancelled_at timestamptz,
  operation_id uuid UNIQUE REFERENCES ledger.operations(id),
  CHECK (operation_id IS NULL OR cancelled_at IS NULL)
);
CREATE INDEX requests_by_owner ON ledger.payment_requests(requester, created_at DESC);

-- Internal helpers are only executable by the migration owner.
CREATE FUNCTION ledger.require_customer(actor uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ledger.users WHERE id=actor AND role='customer') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
END $$;

CREATE FUNCTION ledger.recipient_card(wallet uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, ledger AS $$
  SELECT jsonb_build_object('accountId',a.id,'username',c.username)
  FROM ledger.accounts a LEFT JOIN ledger.credentials c ON c.user_id=a.owner_id WHERE a.id=wallet;
$$;

CREATE FUNCTION ledger.resolve_recipient(actor uuid, handle text, wallet uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  IF handle IS NOT NULL THEN
    SELECT a.id INTO wallet FROM ledger.credentials c JOIN ledger.accounts a ON a.owner_id=c.user_id
      WHERE c.username=handle ORDER BY a.created_at,a.id LIMIT 1;
  END IF;
  IF EXISTS (SELECT FROM ledger.accounts WHERE id=wallet AND status='active') THEN
    RETURN ledger.recipient_card(wallet);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION ledger.recipient_list(actor uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  RETURN (SELECT coalesce(jsonb_agg(ledger.recipient_card(account_id) ORDER BY saved_at DESC),'[]')
    FROM ledger.saved_recipients WHERE actor_id=actor);
END $$;

CREATE FUNCTION ledger.change_recipient(actor uuid, wallet uuid, saving boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  IF saving THEN
    PERFORM 1 FROM ledger.users WHERE id=actor FOR NO KEY UPDATE;
    IF EXISTS (SELECT FROM ledger.saved_recipients WHERE actor_id=actor AND account_id=wallet) THEN RETURN true; END IF;
    IF ledger.resolve_recipient(actor,NULL,wallet) IS NULL OR
       (SELECT count(*) FROM ledger.saved_recipients WHERE actor_id=actor) >= 100 THEN RETURN false; END IF;
    INSERT INTO ledger.saved_recipients(actor_id,account_id) VALUES (actor,wallet);
  ELSE
    DELETE FROM ledger.saved_recipients WHERE actor_id=actor AND account_id=wallet;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  INSERT INTO ledger.audit_events(actor_id,account_id,action)
    VALUES (actor,wallet,CASE WHEN saving THEN 'recipient_saved' ELSE 'recipient_removed' END);
  RETURN true;
END $$;

CREATE FUNCTION ledger.request_card(actor uuid, r ledger.payment_requests) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, ledger AS $$
  SELECT ledger.recipient_card(r.account_id) || jsonb_build_object(
    'id',r.id,'amountCents',r.amount_cents::text,'expiresAt',r.expires_at,'mine',r.requester=actor,
    'status',CASE WHEN r.operation_id IS NOT NULL THEN 'paid' WHEN r.cancelled_at IS NOT NULL THEN 'cancelled'
                  WHEN r.expires_at<=statement_timestamp() THEN 'expired' ELSE 'open' END);
$$;

CREATE FUNCTION ledger.read_requests(actor uuid, target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  IF target IS NOT NULL THEN
    RETURN (SELECT ledger.request_card(actor,r) FROM ledger.payment_requests r WHERE id=target);
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(ledger.request_card(actor,item.r) ORDER BY item.created DESC),'[]')
    FROM (SELECT r, r.created_at AS created FROM ledger.payment_requests r
          WHERE requester=actor ORDER BY created_at DESC LIMIT 50) item);
END $$;

CREATE FUNCTION ledger.create_request(actor uuid, target uuid, wallet uuid, amount bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE r ledger.payment_requests;
BEGIN
  PERFORM ledger.require_customer(actor);
  IF NOT EXISTS (SELECT FROM ledger.accounts WHERE id=wallet AND owner_id=actor AND status='active')
    THEN RETURN NULL; END IF;
  INSERT INTO ledger.payment_requests(id,requester,account_id,amount_cents) VALUES(target,actor,wallet,amount)
    ON CONFLICT DO NOTHING RETURNING * INTO r;
  IF FOUND THEN
    INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
      VALUES(actor,wallet,'request_created',jsonb_build_object('requestId',target,'amountCents',amount::text));
  ELSE
    SELECT * INTO r FROM ledger.payment_requests
      WHERE id=target AND requester=actor AND account_id=wallet AND amount_cents=amount;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN ledger.request_card(actor,r);
END $$;

CREATE FUNCTION ledger.cancel_request(actor uuid, target uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE wallet uuid;
BEGIN
  PERFORM ledger.require_customer(actor);
  UPDATE ledger.payment_requests SET cancelled_at=clock_timestamp()
    WHERE id=target AND requester=actor AND operation_id IS NULL AND cancelled_at IS NULL
      AND expires_at>clock_timestamp() RETURNING account_id INTO wallet;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(actor,wallet,'request_cancelled',jsonb_build_object('requestId',target));
  RETURN true;
END $$;

CREATE FUNCTION ledger.pay_request(actor uuid, client_key text, target uuid, source_wallet uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE r ledger.payment_requests; result jsonb; reference text := 'request:' || target;
BEGIN
  PERFORM ledger.require_customer(actor);
  SELECT * INTO r FROM ledger.payment_requests WHERE id=target FOR UPDATE;
  IF NOT FOUND OR r.requester=actor THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
  -- The poster compares the entire prior intent, including the request reference.
  IF EXISTS (SELECT FROM ledger.operations WHERE actor_id=actor AND idempotency_key=client_key) THEN
    RETURN ledger.post_operation(actor,client_key,'transfer',source_wallet,r.account_id,r.amount_cents,NULL,reference,'USD');
  END IF;
  IF r.operation_id IS NOT NULL OR r.cancelled_at IS NOT NULL OR r.expires_at<=clock_timestamp()
    THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
  result := ledger.post_operation(actor,client_key,'transfer',source_wallet,r.account_id,r.amount_cents,NULL,reference,'USD');
  IF result->>'outcome'='posted' THEN
    UPDATE ledger.payment_requests SET operation_id=(result->>'id')::uuid WHERE id=target;
    INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
      VALUES(actor,r.account_id,'request_paid',jsonb_build_object('requestId',target,'operationId',result->>'id'));
  END IF;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION ledger.require_customer(uuid),ledger.recipient_card(uuid),
 ledger.request_card(uuid,ledger.payment_requests),ledger.resolve_recipient(uuid,text,uuid),
 ledger.recipient_list(uuid),ledger.change_recipient(uuid,uuid,boolean),ledger.read_requests(uuid,uuid),
 ledger.create_request(uuid,uuid,uuid,bigint),ledger.cancel_request(uuid,uuid),ledger.pay_request(uuid,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.resolve_recipient(uuid,text,uuid),ledger.recipient_list(uuid),
 ledger.change_recipient(uuid,uuid,boolean),ledger.read_requests(uuid,uuid),
 ledger.create_request(uuid,uuid,uuid,bigint),ledger.cancel_request(uuid,uuid),
 ledger.pay_request(uuid,text,uuid,uuid) TO ledger_runtime;
COMMIT;
