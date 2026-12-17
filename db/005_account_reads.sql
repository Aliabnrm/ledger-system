BEGIN;

CREATE OR REPLACE FUNCTION ledger.read_account(p_actor uuid, p_account uuid)
RETURNS TABLE(id uuid, status text, currency text, balance_cents text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT a.id, a.status, l.currency, l.balance_cents::text
  FROM ledger.accounts a
  JOIN ledger.ledger_accounts l ON l.id = a.ledger_account_id
  JOIN ledger.users u ON u.id = p_actor
  WHERE a.id = p_account AND (a.owner_id = u.id OR u.role = 'admin');
$$;

REVOKE ALL ON FUNCTION ledger.read_account(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.read_account(uuid, uuid) TO ledger_runtime;
COMMIT;
