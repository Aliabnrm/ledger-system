BEGIN;

CREATE TABLE IF NOT EXISTS ledger.receipt_outbox (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE REFERENCES ledger.operations(id),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claim_id uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  failed_at timestamptz,
  completed_at timestamptz,
  CHECK (failed_at IS NULL OR completed_at IS NULL)
);
CREATE INDEX IF NOT EXISTS pending_receipts ON ledger.receipt_outbox(available_at,event_id)
  WHERE completed_at IS NULL AND failed_at IS NULL;
CREATE INDEX IF NOT EXISTS failed_receipts ON ledger.receipt_outbox(failed_at DESC)
  WHERE failed_at IS NOT NULL;

-- The immutable operation holds the payment facts. The receipt records issuance.
CREATE TABLE IF NOT EXISTS ledger.receipts (
  event_id uuid PRIMARY KEY REFERENCES ledger.receipt_outbox(event_id),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION ledger.queue_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  INSERT INTO ledger.receipt_outbox(operation_id) VALUES (NEW.id);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER queue_posted_receipt AFTER INSERT OR UPDATE OF outcome ON ledger.operations
FOR EACH ROW WHEN (NEW.outcome = 'posted') EXECUTE FUNCTION ledger.queue_receipt();

-- available_at doubles as lease expiry so a crashed worker cannot strand a job.
CREATE OR REPLACE FUNCTION ledger.claim_receipt()
RETURNS TABLE(event_id uuid, claim_id uuid, attempts integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  WITH candidate AS (
    SELECT q.event_id FROM ledger.receipt_outbox q
    WHERE q.completed_at IS NULL AND q.failed_at IS NULL AND q.available_at <= statement_timestamp()
    ORDER BY q.available_at, q.event_id LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE ledger.receipt_outbox q
  SET claim_id = gen_random_uuid(), available_at = clock_timestamp() + interval '30 seconds',
      attempts = q.attempts + 1
  FROM candidate c WHERE q.event_id = c.event_id
  RETURNING q.event_id, q.claim_id, q.attempts;
$$;

CREATE OR REPLACE FUNCTION ledger.issue_receipt(p_event uuid, p_claim uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM 1 FROM ledger.receipt_outbox
    WHERE event_id = p_event AND claim_id = p_claim AND available_at > clock_timestamp()
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO ledger.receipts(event_id) VALUES (p_event) ON CONFLICT DO NOTHING;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION ledger.finish_receipt(p_event uuid, p_claim uuid, p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  UPDATE ledger.receipt_outbox q SET
    claim_id = NULL, last_error = left(p_error, 80),
    completed_at = CASE WHEN p_error IS NULL THEN clock_timestamp() END,
    failed_at = CASE WHEN p_error IS NOT NULL AND attempts >= 5 THEN clock_timestamp() END,
    available_at = clock_timestamp() + make_interval(secs => power(2, least(attempts - 1, 5)))
  WHERE q.event_id = p_event AND q.claim_id = p_claim AND available_at > clock_timestamp()
    AND (p_error IS NOT NULL OR EXISTS (SELECT 1 FROM ledger.receipts WHERE event_id = p_event));
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION ledger.failed_receipts(p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id=p_actor AND role='admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(f), '[]') FROM (
    SELECT event_id AS "eventId", operation_id AS "operationId", attempts, last_error AS "lastError",
      failed_at AS "failedAt" FROM ledger.receipt_outbox
    WHERE failed_at IS NOT NULL ORDER BY failed_at DESC, event_id LIMIT 100
  ) f);
END $$;

CREATE OR REPLACE FUNCTION ledger.retry_receipt(p_actor uuid, p_event uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id=p_actor AND role='admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  UPDATE ledger.receipt_outbox SET failed_at=NULL, attempts=0, available_at=clock_timestamp()
    WHERE event_id=p_event AND failed_at IS NOT NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO ledger.audit_events(actor_id, action, detail)
    VALUES(p_actor,'receipt_requeued',jsonb_build_object('eventId',p_event));
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION ledger.read_receipt(p_actor uuid, p_operation uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT jsonb_build_object('receiptId', r.event_id, 'issuedAt', r.issued_at,
    'operationId', o.id, 'type', o.type, 'amountCents', o.amount_cents::text, 'currency', o.currency)
  FROM ledger.visible_operations(p_actor, NULL, p_operation) o
  JOIN ledger.receipt_outbox q ON q.operation_id=o.id
  JOIN ledger.receipts r ON r.event_id=q.event_id
  WHERE o.id=p_operation;
$$;

REVOKE ALL ON FUNCTION ledger.queue_receipt(), ledger.claim_receipt(), ledger.issue_receipt(uuid,uuid),
  ledger.finish_receipt(uuid,uuid,text), ledger.failed_receipts(uuid), ledger.retry_receipt(uuid,uuid),
  ledger.read_receipt(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.claim_receipt(), ledger.issue_receipt(uuid,uuid),
  ledger.finish_receipt(uuid,uuid,text), ledger.failed_receipts(uuid), ledger.retry_receipt(uuid,uuid),
  ledger.read_receipt(uuid,uuid) TO ledger_runtime;
COMMIT;
