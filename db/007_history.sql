BEGIN;
-- Only the database owner can use this helper. Both public reads share the same visibility rules.
CREATE OR REPLACE FUNCTION ledger.visible_operations(p_actor uuid, p_account uuid, p_id uuid)
RETURNS SETOF ledger.operations LANGUAGE sql STABLE AS $$
  SELECT o.* FROM ledger.operations o
  JOIN ledger.users u ON u.id = p_actor
  WHERE (p_id IS NULL OR o.id = p_id)
    AND (p_account IS NULL OR p_account IN (o.source_account_id, o.destination_account_id))
    AND (u.role = 'admin' OR
      (o.outcome = 'rejected' AND o.actor_id = p_actor) OR
      (o.outcome = 'posted' AND EXISTS (
        SELECT 1 FROM ledger.accounts a WHERE a.owner_id = p_actor
          AND a.id IN (o.source_account_id, o.destination_account_id)
      )));
$$;

CREATE OR REPLACE FUNCTION ledger.operation_summary(o ledger.operations)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', o.id, 'type', o.type, 'status', o.outcome, 'createdAt', o.created_at,
    'amountCents', o.amount_cents::text, 'currency', o.currency,
    'sourceAccountId', o.source_account_id, 'destinationAccountId', o.destination_account_id,
    'rejectionCode', o.rejection_code, 'originalId', o.original_id,
    'reversalId', (SELECT r.id FROM ledger.operations r
      WHERE r.original_id = o.id AND r.type = 'reversal' AND r.outcome = 'posted')
  );
$$;

CREATE OR REPLACE FUNCTION ledger.account_history(p_actor uuid, p_account uuid, filters jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE
  page_size integer := coalesce((filters->>'limit')::int, 20);
  cursor_id uuid := (filters->>'cursor')::uuid;
  cursor_time timestamptz;
  page jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.read_account(p_actor, p_account)) THEN RETURN NULL; END IF;
  IF page_size NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid_limit' USING ERRCODE='22023'; END IF;
  IF cursor_id IS NOT NULL THEN
    -- Resolve the exact microsecond timestamp on the server.
    SELECT created_at INTO cursor_time FROM ledger.visible_operations(p_actor, p_account, cursor_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_cursor' USING ERRCODE='22023'; END IF;
  END IF;
  IF (filters->>'from')::timestamptz >= (filters->>'to')::timestamptz THEN
    RAISE EXCEPTION 'invalid_interval' USING ERRCODE='22023';
  END IF;
  SELECT coalesce(jsonb_agg(ledger.operation_summary(item) ORDER BY (item).created_at DESC, (item).id DESC),'[]')
    INTO page FROM (
      SELECT o AS item FROM ledger.visible_operations(p_actor, p_account, NULL) o
      WHERE (cursor_id IS NULL OR (o.created_at, o.id) < (cursor_time, cursor_id))
        AND (NOT (filters ? 'from') OR o.created_at >= (filters->>'from')::timestamptz)
        AND (NOT (filters ? 'to') OR o.created_at < (filters->>'to')::timestamptz)
        AND (NOT (filters ? 'type') OR o.type = filters->>'type')
        AND (NOT (filters ? 'status') OR o.outcome = filters->>'status')
        AND (NOT (filters ? 'minCents') OR o.amount_cents >= (filters->>'minCents')::bigint)
        AND (NOT (filters ? 'maxCents') OR o.amount_cents <= (filters->>'maxCents')::bigint)
      ORDER BY o.created_at DESC, o.id DESC LIMIT page_size + 1
    ) records;
  IF jsonb_array_length(page) > page_size THEN
    RETURN jsonb_build_object('operations', page - page_size, 'nextCursor', page->(page_size-1)->>'id');
  END IF;
  RETURN jsonb_build_object('operations', page, 'nextCursor', NULL);
END $$;

CREATE OR REPLACE FUNCTION ledger.operation_detail(p_actor uuid, p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT ledger.operation_summary(o) || jsonb_build_object(
    'journalId', j.id, 'postedAt', j.posted_at,
    'entries', coalesce((
      SELECT jsonb_agg(jsonb_build_object('side', e.side, 'amountCents', e.amount_cents::text,
        'accountId', a.id, 'kind', l.kind) ORDER BY e.side DESC)
      FROM ledger.entries e JOIN ledger.ledger_accounts l ON l.id = e.ledger_account_id
      LEFT JOIN ledger.accounts a ON a.ledger_account_id = l.id
      WHERE e.journal_id = j.id AND (u.role = 'admin' OR a.owner_id = p_actor)
    ), '[]')
  ) || CASE WHEN u.role = 'admin' THEN jsonb_build_object('reason', o.reason, 'actorId', o.actor_id)
            ELSE '{}'::jsonb END
  FROM ledger.visible_operations(p_actor, NULL, p_id) o
  JOIN ledger.users u ON u.id = p_actor
  LEFT JOIN ledger.journals j ON j.operation_id = o.id WHERE o.id = p_id;
$$;

REVOKE ALL ON FUNCTION ledger.visible_operations(uuid,uuid,uuid), ledger.operation_summary(ledger.operations),
  ledger.account_history(uuid,uuid,jsonb), ledger.operation_detail(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.account_history(uuid,uuid,jsonb), ledger.operation_detail(uuid,uuid) TO ledger_runtime;
COMMIT;
