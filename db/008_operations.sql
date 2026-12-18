BEGIN;
CREATE OR REPLACE FUNCTION ledger.reconciliation_report(p_actor uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE result jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id = p_actor AND role = 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object('mismatchCount', count(*), 'mismatches', coalesce(jsonb_agg(jsonb_build_object(
    'ledgerAccountId', r.ledger_account_id, 'accountId', a.id,
    'storedCents', r.stored_cents::text, 'ledgerCents', r.ledger_cents::text)
    ORDER BY r.ledger_account_id), '[]'))
  INTO result
  FROM ledger.balance_reconciliation r LEFT JOIN ledger.accounts a ON r.ledger_account_id = a.ledger_account_id
  WHERE r.stored_cents <> r.ledger_cents;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION ledger.audit_report(p_actor uuid, p_account uuid, p_operation uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE result jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id = p_actor AND role = 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid_limit' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'actorId', e.actor_id,
    'operationId', e.operation_id, 'accountId', e.account_id, 'action', e.action,
    'detail', e.detail, 'createdAt', e.created_at) ORDER BY e.created_at DESC, e.id DESC), '[]')
  INTO result FROM (
    SELECT * FROM ledger.audit_events
    WHERE (p_account IS NULL OR account_id = p_account)
      AND (p_operation IS NULL OR operation_id = p_operation)
    ORDER BY created_at DESC, id DESC LIMIT p_limit
  ) e;
  RETURN result;
END $$;
-- The scheduler only needs aggregate counts. Detailed rows require an administrator.
CREATE OR REPLACE FUNCTION ledger.reconciliation_count() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT count(*)::integer FROM ledger.balance_reconciliation WHERE stored_cents <> ledger_cents;
$$;
REVOKE ALL ON FUNCTION ledger.reconciliation_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.reconciliation_count() TO ledger_runtime;
REVOKE ALL ON FUNCTION ledger.reconciliation_report(uuid), ledger.audit_report(uuid,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.reconciliation_report(uuid), ledger.audit_report(uuid,uuid,uuid,integer) TO ledger_runtime;
COMMIT;
