BEGIN;
CREATE TABLE IF NOT EXISTS ledger.credentials (
  user_id uuid PRIMARY KEY REFERENCES ledger.users(id),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_]{1,64}$'),
  salt bytea NOT NULL CHECK (length(salt) = 16),
  password_hash bytea NOT NULL CHECK (length(password_hash) = 64)
);
CREATE TABLE IF NOT EXISTS ledger.sessions (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id uuid NOT NULL REFERENCES ledger.users(id),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '1 hour'),
  revoked_at timestamptz
);

CREATE OR REPLACE FUNCTION ledger.lookup_login(p_name text)
RETURNS TABLE(user_id uuid, salt bytea, password_hash bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT user_id, salt, password_hash FROM ledger.credentials WHERE username = p_name;
$$;

CREATE OR REPLACE FUNCTION ledger.start_session(p_user uuid, p_hash bytea)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE expiry timestamptz;
BEGIN
  INSERT INTO ledger.sessions(user_id, token_hash) VALUES (p_user, p_hash) RETURNING expires_at INTO expiry;
  INSERT INTO ledger.audit_events(actor_id, action) VALUES (p_user, 'signed_in');
  RETURN expiry;
END $$;

CREATE OR REPLACE FUNCTION ledger.session_user(p_hash bytea)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT user_id FROM ledger.sessions
  WHERE token_hash = p_hash AND revoked_at IS NULL AND expires_at > now();
$$;

CREATE OR REPLACE FUNCTION ledger.end_session(p_hash bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE actor uuid;
BEGIN
  UPDATE ledger.sessions SET revoked_at = now()
    WHERE token_hash = p_hash AND revoked_at IS NULL AND expires_at > now() RETURNING user_id INTO actor;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO ledger.audit_events(actor_id, action) VALUES (actor, 'signed_out');
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION ledger.list_accounts(p_actor uuid)
RETURNS TABLE(id uuid, status text, currency text, balance_cents text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT a.id, a.status, l.currency, l.balance_cents::text
  FROM ledger.accounts a JOIN ledger.ledger_accounts l ON l.id = a.ledger_account_id
  JOIN ledger.users u ON u.id = p_actor
  WHERE a.owner_id = u.id OR u.role = 'admin'
  ORDER BY a.created_at, a.id;
$$;

CREATE OR REPLACE FUNCTION ledger.open_account(p_actor uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE ledger_id uuid; account_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger.users WHERE id = p_actor AND role = 'customer') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ledger.ledger_accounts(kind) VALUES ('customer_liability') RETURNING id INTO ledger_id;
  INSERT INTO ledger.accounts(owner_id, ledger_account_id) VALUES (p_actor, ledger_id)
    RETURNING id INTO account_id;
  INSERT INTO ledger.audit_events(actor_id, account_id, action) VALUES (p_actor, account_id, 'account_opened');
  RETURN account_id;
END $$;

REVOKE ALL ON FUNCTION ledger.lookup_login(text), ledger.start_session(uuid,bytea),
  ledger.session_user(bytea), ledger.end_session(bytea), ledger.list_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.lookup_login(text), ledger.start_session(uuid,bytea),
  ledger.session_user(bytea), ledger.end_session(bytea), ledger.list_accounts(uuid) TO ledger_runtime;
COMMIT;
