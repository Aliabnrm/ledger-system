BEGIN;
CREATE OR REPLACE FUNCTION ledger.user_profile(p_actor uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT jsonb_build_object('id', u.id, 'role', u.role, 'username', coalesce(c.username, u.identity_subject))
  FROM ledger.users u LEFT JOIN ledger.credentials c ON c.user_id=u.id WHERE u.id=p_actor;
$$;
CREATE OR REPLACE FUNCTION ledger.browse_accounts(p_actor uuid)
RETURNS TABLE(id uuid, status text, currency text, balance_cents text, owner_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT a.id, a.status, l.currency, l.balance_cents::text, coalesce(c.username, owner.identity_subject)
  FROM ledger.accounts a JOIN ledger.ledger_accounts l ON l.id=a.ledger_account_id
  JOIN ledger.users owner ON owner.id=a.owner_id
  LEFT JOIN ledger.credentials c ON c.user_id=owner.id
  JOIN ledger.users viewer ON viewer.id=p_actor
  WHERE a.owner_id=p_actor OR viewer.role='admin'
  ORDER BY a.created_at, a.id;
$$;
REVOKE ALL ON FUNCTION ledger.user_profile(uuid), ledger.browse_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.user_profile(uuid), ledger.browse_accounts(uuid) TO ledger_runtime;
COMMIT;
