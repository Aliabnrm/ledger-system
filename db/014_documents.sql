BEGIN;
CREATE TABLE ledger.notifications (
  owner_id uuid NOT NULL REFERENCES ledger.users(id),
  operation_id uuid NOT NULL REFERENCES ledger.operations(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  PRIMARY KEY (owner_id,operation_id)
);
CREATE INDEX notification_feed ON ledger.notifications(owner_id,created_at DESC);
CREATE INDEX unread_feed ON ledger.notifications(owner_id) WHERE read_at IS NULL;

CREATE FUNCTION ledger.notify_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,ledger AS $$
BEGIN
  INSERT INTO ledger.notifications(owner_id,operation_id)
    SELECT DISTINCT a.owner_id,o.id FROM ledger.receipt_outbox q
    JOIN ledger.operations o ON o.id=q.operation_id
    JOIN ledger.accounts a ON a.id IN (o.source_account_id,o.destination_account_id)
    WHERE q.event_id=NEW.event_id ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER notify_participants AFTER INSERT ON ledger.receipts
FOR EACH ROW EXECUTE FUNCTION ledger.notify_receipt();

CREATE FUNCTION ledger.inbox(actor uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object(
    'unread',(SELECT count(*) FROM ledger.notifications WHERE owner_id=actor AND read_at IS NULL),
    'items',coalesce(jsonb_agg(jsonb_build_object('operationId',o.id,'type',o.type,
      'createdAt',n.created_at,'read',n.read_at IS NOT NULL,'amountCents',o.amount_cents::text,
      'direction',CASE WHEN src.owner_id=actor AND dst.owner_id=actor THEN 'internal'
                       WHEN src.owner_id=actor THEN 'outgoing' ELSE 'incoming' END)
      ORDER BY n.created_at DESC,o.id),'[]'))
  FROM (SELECT * FROM ledger.notifications WHERE owner_id=actor ORDER BY created_at DESC,operation_id LIMIT 50) n
  JOIN ledger.operations o ON o.id=n.operation_id
  LEFT JOIN ledger.accounts src ON src.id=o.source_account_id
  JOIN ledger.accounts dst ON dst.id=o.destination_account_id;
$$;
CREATE FUNCTION ledger.mark_notifications(actor uuid, target uuid) RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,ledger AS $$
  UPDATE ledger.notifications SET read_at=statement_timestamp()
  WHERE owner_id=actor AND read_at IS NULL AND (target IS NULL OR operation_id=target);
$$;

CREATE TABLE ledger.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES ledger.users(id),
  operation_id uuid REFERENCES ledger.operations(id),
  account_id uuid REFERENCES ledger.accounts(id),
  period date,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts int NOT NULL DEFAULT 0,
  claim_id uuid,
  failure text,
  pdf bytea,
  csv bytea,
  CHECK ((operation_id IS NOT NULL AND account_id IS NULL AND period IS NULL) OR
         (operation_id IS NULL AND account_id IS NOT NULL AND period IS NOT NULL)),
  CHECK (pdf IS NULL OR operation_id IS NOT NULL OR csv IS NOT NULL)
);
CREATE INDEX document_owner ON ledger.documents(owner_id,created_at DESC);
CREATE INDEX document_queue ON ledger.documents(available_at) WHERE pdf IS NULL AND failure IS NULL;
CREATE INDEX document_expiry ON ledger.documents(expires_at);

CREATE FUNCTION ledger.queue_document(actor uuid, wallet uuid, month_key text, payment uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE job uuid; period_start date;
BEGIN
  PERFORM ledger.require_customer(actor);
  IF payment IS NOT NULL THEN
    IF ledger.read_receipt(actor,payment) IS NULL THEN RETURN NULL; END IF;
  ELSE
    period_start := (month_key || '-01')::date;
    IF period_start > (now() AT TIME ZONE 'UTC')::date OR
       NOT EXISTS (SELECT FROM ledger.accounts WHERE id=wallet AND owner_id=actor) THEN RETURN NULL; END IF;
  END IF;
  PERFORM 1 FROM ledger.users WHERE id=actor FOR NO KEY UPDATE;
  SELECT id INTO job FROM ledger.documents WHERE owner_id=actor AND expires_at>clock_timestamp()
    AND failure IS NULL AND (operation_id=payment OR (account_id=wallet AND period=period_start AND pdf IS NULL))
    ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN RETURN job; END IF;
  IF (SELECT count(*) FROM ledger.documents WHERE owner_id=actor AND expires_at>now()) >= 100
    THEN RAISE EXCEPTION 'document_limit' USING ERRCODE='P1011'; END IF;
  INSERT INTO ledger.documents(owner_id,operation_id,account_id,period)
    VALUES(actor,payment,wallet,period_start) RETURNING id INTO job;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(actor,wallet,'document_requested',jsonb_build_object('documentId',job,'operationId',payment,'month',month_key));
  RETURN job;
END $$;

CREATE FUNCTION ledger.list_documents(actor uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,ledger AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'accountId',account_id,'operationId',operation_id,
    'month',to_char(period,'YYYY-MM'),'createdAt',created_at,'expiresAt',expires_at,'failure',failure,
    'status',CASE WHEN failure IS NOT NULL THEN 'failed' WHEN pdf IS NOT NULL THEN 'ready' ELSE 'pending' END)
    ORDER BY created_at DESC),'[]') FROM ledger.documents WHERE owner_id=actor AND expires_at>now();
$$;

CREATE FUNCTION ledger.download_document(actor uuid, job uuid, extension text) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT CASE extension WHEN 'pdf' THEN pdf WHEN 'csv' THEN csv END
  FROM ledger.documents WHERE id=job AND owner_id=actor AND expires_at>now();
$$;

CREATE FUNCTION ledger.claim_document() RETURNS TABLE(job_id uuid, token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  DELETE FROM ledger.documents WHERE id IN
    (SELECT id FROM ledger.documents WHERE expires_at<=now() LIMIT 50 FOR UPDATE SKIP LOCKED);
  UPDATE ledger.documents SET failure='worker_timeout',claim_id=NULL
    WHERE pdf IS NULL AND failure IS NULL AND attempts>=3 AND available_at<=now();
  RETURN QUERY WITH next_job AS (
    SELECT id FROM ledger.documents WHERE available_at<=now() AND expires_at>now()
      AND pdf IS NULL AND failure IS NULL
    ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE ledger.documents d SET attempts=attempts+1,claim_id=gen_random_uuid(),
    available_at=clock_timestamp()+interval '60 seconds' FROM next_job n WHERE d.id=n.id
    RETURNING d.id,d.claim_id;
END $$;

CREATE FUNCTION ledger.document_data(job uuid, token uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE d ledger.documents; start_time timestamptz; end_time timestamptz; wallet uuid; result jsonb;
BEGIN
  SELECT * INTO d FROM ledger.documents WHERE id=job AND claim_id=token AND available_at>now() AND expires_at>now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF d.operation_id IS NOT NULL THEN
    RETURN ledger.read_receipt(d.owner_id,d.operation_id) ||
      (SELECT jsonb_build_object('postedAt',j.posted_at,'source',o.source_account_id,
        'destination',o.destination_account_id,'journalId',j.id,'originalId',o.original_id)
       FROM ledger.operations o JOIN ledger.journals j ON j.operation_id=o.id WHERE o.id=d.operation_id);
  END IF;
  SELECT ledger_account_id INTO STRICT wallet FROM ledger.accounts WHERE id=d.account_id AND owner_id=d.owner_id;
  start_time := d.period::timestamp AT TIME ZONE 'UTC';
  end_time := (d.period+interval '1 month') AT TIME ZONE 'UTC';
  -- Both formats use this single snapshot. One extra row signals overflow to the worker.
  SELECT jsonb_build_object('accountId',d.account_id,'month',to_char(d.period,'YYYY-MM'),
    'asOf',statement_timestamp(),'opening',(
      SELECT coalesce(sum(CASE e.side WHEN 'credit' THEN e.amount_cents ELSE -e.amount_cents END),0)::text
      FROM ledger.entries e JOIN ledger.journals j ON j.id=e.journal_id
      WHERE e.ledger_account_id=wallet AND j.posted_at<start_time),
    'rows',coalesce(jsonb_agg(jsonb_build_object('id',r.operation_id,'postedAt',r.posted_at,'type',r.type,
      'side',r.side,'amount',r.amount_cents::text) ORDER BY r.posted_at,r.operation_id),'[]'))
  INTO result FROM (
    SELECT j.operation_id,j.posted_at,o.type,e.side,e.amount_cents FROM ledger.entries e
    JOIN ledger.journals j ON e.journal_id=j.id JOIN ledger.operations o ON o.id=j.operation_id
    WHERE e.ledger_account_id=wallet AND j.posted_at>=start_time AND j.posted_at<end_time
    ORDER BY j.posted_at,j.operation_id LIMIT 5001
  ) r;
  RETURN result;
END $$;

CREATE FUNCTION ledger.finish_document(job uuid, token uuid, rendered bytea, spreadsheet bytea, error_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  UPDATE ledger.documents SET claim_id=NULL,pdf=rendered,csv=spreadsheet,
    failure=CASE WHEN attempts>=3 OR error_code='too_many_rows' THEN error_code END,
    available_at=clock_timestamp()+interval '5 seconds'
  WHERE id=job AND claim_id=token AND available_at>clock_timestamp() AND expires_at>clock_timestamp();
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION ledger.notify_receipt(),ledger.inbox(uuid),ledger.mark_notifications(uuid,uuid),
  ledger.queue_document(uuid,uuid,text,uuid),ledger.list_documents(uuid),ledger.download_document(uuid,uuid,text),
  ledger.claim_document(),ledger.document_data(uuid,uuid),ledger.finish_document(uuid,uuid,bytea,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.inbox(uuid),ledger.mark_notifications(uuid,uuid),
  ledger.queue_document(uuid,uuid,text,uuid),ledger.list_documents(uuid),ledger.download_document(uuid,uuid,text),
  ledger.claim_document(),ledger.document_data(uuid,uuid),ledger.finish_document(uuid,uuid,bytea,bytea,text) TO ledger_runtime;
COMMIT;
