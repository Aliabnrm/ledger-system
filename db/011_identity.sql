BEGIN;
CREATE TABLE ledger.customer_profiles (
  user_id uuid PRIMARY KEY REFERENCES ledger.users(id),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 60),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE ledger.email_codes (
  email text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('register','reset')),
  digest bytea NOT NULL UNIQUE CHECK (length(digest) = 32),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (email, purpose)
);
CREATE INDEX email_codes_expiry ON ledger.email_codes(expires_at);
CREATE INDEX sessions_user ON ledger.sessions(user_id) WHERE revoked_at IS NULL;

CREATE FUNCTION ledger.issue_code(address text, intent text, token bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  DELETE FROM ledger.email_codes WHERE expires_at <= now();
  IF (intent = 'reset') <> EXISTS (SELECT FROM ledger.customer_profiles WHERE email = address)
    THEN RETURN false; END IF;
  INSERT INTO ledger.email_codes VALUES (address, intent, token, clock_timestamp() + interval '15 minutes')
    ON CONFLICT (email,purpose) DO UPDATE SET digest = excluded.digest, expires_at = excluded.expires_at;
  RETURN true;
END $$;

CREATE FUNCTION ledger.register_customer(token bytea, login_name text, salt_value bytea, secret bytea, sandbox boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE address text; customer uuid; wallet uuid; sponsor uuid; posting jsonb;
BEGIN
  DELETE FROM ledger.email_codes WHERE purpose='register' AND digest=token AND expires_at > clock_timestamp()
    RETURNING email INTO address;
  IF NOT FOUND OR EXISTS (SELECT FROM ledger.customer_profiles WHERE email=address) THEN RETURN NULL; END IF;
  INSERT INTO ledger.users(identity_subject,role) VALUES ('customer:' || gen_random_uuid(), 'customer') RETURNING id INTO customer;
  INSERT INTO ledger.credentials VALUES (customer, login_name, salt_value, secret);
  INSERT INTO ledger.customer_profiles(user_id,email,display_name) VALUES (customer,address,login_name);
  INSERT INTO ledger.audit_events(actor_id,action) VALUES (customer,'email_verified');
  wallet := ledger.open_account(customer);
  IF sandbox THEN
    SELECT id INTO STRICT sponsor FROM ledger.users WHERE identity_subject='system:sandbox-funding' AND role='admin';
    posting := ledger.post_operation(sponsor,'welcome-' || customer,'deposit',NULL,wallet,10000,NULL,NULL,'USD');
    IF posting->>'outcome' IS DISTINCT FROM 'posted' THEN RAISE EXCEPTION 'funding_failed'; END IF;
  END IF;
  RETURN wallet;
END $$;

CREATE FUNCTION ledger.reset_password(token bytea, salt_value bytea, secret bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
DECLARE address text; customer uuid;
BEGIN
  DELETE FROM ledger.email_codes WHERE purpose='reset' AND digest=token AND expires_at > clock_timestamp()
    RETURNING email INTO address;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT user_id INTO STRICT customer FROM ledger.customer_profiles WHERE email=address;
  UPDATE ledger.credentials SET salt=salt_value, password_hash=secret WHERE user_id=customer;
  UPDATE ledger.sessions SET revoked_at=clock_timestamp() WHERE user_id=customer AND revoked_at IS NULL;
  INSERT INTO ledger.audit_events(actor_id,action) VALUES (customer,'password_reset');
  RETURN true;
END $$;

-- Reject password checks which began before a concurrent reset committed.
CREATE FUNCTION ledger.checked_session(customer uuid, token bytea, checked_salt bytea)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  PERFORM 1 FROM ledger.credentials WHERE user_id=customer AND salt=checked_salt FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN ledger.start_session(customer,token);
END $$;
REVOKE EXECUTE ON FUNCTION ledger.start_session(uuid,bytea) FROM ledger_runtime;

CREATE OR REPLACE FUNCTION ledger.user_profile(p_actor uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('id',u.id,'role',u.role,'username',coalesce(c.username,u.identity_subject),
    'displayName',p.display_name,'email',p.email,'verifiedAt',p.verified_at))
  FROM ledger.users u LEFT JOIN ledger.credentials c ON c.user_id=u.id
  LEFT JOIN ledger.customer_profiles p ON p.user_id=u.id WHERE u.id=p_actor;
$$;
CREATE FUNCTION ledger.rename_profile(customer uuid, new_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
BEGIN
  UPDATE ledger.customer_profiles SET display_name=new_name WHERE user_id=customer;
  IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='42501'; END IF;
  INSERT INTO ledger.audit_events(actor_id,action) VALUES (customer,'profile_updated');
  RETURN ledger.user_profile(customer);
END $$;

REVOKE ALL ON FUNCTION ledger.issue_code(text,text,bytea), ledger.register_customer(bytea,text,bytea,bytea,boolean),
  ledger.reset_password(bytea,bytea,bytea), ledger.checked_session(uuid,bytea,bytea), ledger.rename_profile(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.issue_code(text,text,bytea), ledger.register_customer(bytea,text,bytea,bytea,boolean),
  ledger.reset_password(bytea,bytea,bytea), ledger.checked_session(uuid,bytea,bytea), ledger.rename_profile(uuid,text) TO ledger_runtime;
COMMIT;
