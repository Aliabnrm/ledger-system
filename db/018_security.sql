BEGIN;
-- Keep the public session identifier independent from the bearer token.
ALTER TABLE ledger.sessions ADD COLUMN session_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  ADD COLUMN started_at timestamptz;
UPDATE ledger.sessions SET started_at=expires_at-interval '1 hour';
ALTER TABLE ledger.sessions ALTER COLUMN started_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN started_at SET NOT NULL;
CREATE INDEX personal_activity ON ledger.audit_events(actor_id,created_at DESC)
  WHERE action IN ('signed_in','signed_out','sign_in_failed','sign_in_paused','password_reset',
    'sessions_revoked','email_check_enabled','email_check_disabled','sign_in_code_sent');

CREATE TABLE ledger.login_protection (
  person uuid PRIMARY KEY REFERENCES ledger.users(id),
  failures integer NOT NULL DEFAULT 0,
  window_start timestamptz,
  paused_until timestamptz,
  email_check boolean NOT NULL DEFAULT false,
  login_code bytea, login_expiry timestamptz,
  change_code bytea, change_expiry timestamptz, change_session uuid
);
CREATE FUNCTION ledger.clear_login_attempts() RETURNS trigger LANGUAGE plpgsql
  SET search_path=pg_catalog,ledger AS $$
BEGIN
  UPDATE ledger.login_protection SET failures=0,window_start=NULL,paused_until=NULL,
    login_code=NULL,change_code=NULL WHERE person=NEW.user_id;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_login_attempts AFTER UPDATE OF salt ON ledger.credentials
  FOR EACH ROW EXECUTE FUNCTION ledger.clear_login_attempts();

-- Serialize password checks, resets and email challenge consumption on the credential row.
CREATE FUNCTION ledger.sign_in(person_id uuid, checked_salt bytea, valid_password boolean,
  new_session bytea, supplied_code bytea, fresh_code bytea) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE protection ledger.login_protection; moment timestamptz; address text; attempts integer;
BEGIN
  PERFORM 1 FROM ledger.credentials WHERE user_id=person_id AND salt=checked_salt FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO ledger.login_protection(person) VALUES(person_id) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT protection FROM ledger.login_protection WHERE person=person_id FOR UPDATE;
  moment := clock_timestamp();
  IF protection.paused_until>moment THEN RETURN NULL; END IF;
  IF valid_password IS TRUE AND protection.email_check AND supplied_code IS NULL THEN
    SELECT email INTO STRICT address FROM ledger.customer_profiles WHERE user_id=person_id;
    UPDATE ledger.login_protection SET login_code=fresh_code,login_expiry=moment+interval '15 minutes'
      WHERE person=person_id;
    INSERT INTO ledger.audit_events(actor_id,action) VALUES(person_id,'sign_in_code_sent');
    RETURN jsonb_build_object('address',address);
  END IF;
  IF valid_password IS NOT TRUE OR (protection.email_check AND
      (supplied_code IS DISTINCT FROM protection.login_code OR protection.login_expiry<=moment)) THEN
    attempts := CASE WHEN protection.window_start>moment-interval '10 minutes'
      AND protection.paused_until IS NULL THEN protection.failures+1 ELSE 1 END;
    UPDATE ledger.login_protection SET failures=attempts,
      window_start=CASE WHEN attempts=1 THEN moment ELSE window_start END,
      paused_until=CASE WHEN attempts>=5 THEN moment+interval '10 minutes' END
      WHERE person=person_id;
    INSERT INTO ledger.audit_events(actor_id,action) VALUES(person_id,
      CASE WHEN attempts>=5 THEN 'sign_in_paused' ELSE 'sign_in_failed' END);
    RETURN NULL;
  END IF;
  UPDATE ledger.login_protection SET failures=0,paused_until=NULL,window_start=NULL,login_code=NULL
    WHERE person=person_id;
  RETURN jsonb_build_object('expiry',ledger.start_session(person_id,new_session));
END $$;

-- Preserve the original API for existing server clients without bypassing protection.
CREATE OR REPLACE FUNCTION ledger.checked_session(customer uuid, token bytea, checked_salt bytea)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  PERFORM 1 FROM ledger.credentials WHERE user_id=customer AND salt=checked_salt FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT FROM ledger.login_protection WHERE person=customer
    AND (email_check OR paused_until>clock_timestamp())) THEN RETURN NULL; END IF;
  RETURN ledger.start_session(customer,token);
END $$;

CREATE FUNCTION ledger.security_overview(session_hash bytea) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object(
    'emailCheck',coalesce((SELECT email_check FROM ledger.login_protection WHERE person=u.id),false),
    'sessions',(SELECT jsonb_agg(jsonb_build_object('id',s.session_id,'current',s.token_hash=session_hash,
      'startedAt',s.started_at,'expiresAt',s.expires_at) ORDER BY s.started_at DESC)
      FROM ledger.sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>now()),
    'activity',coalesce((SELECT jsonb_agg(jsonb_build_object('action',a.action,'at',a.created_at)
      ORDER BY a.created_at DESC) FROM (SELECT action,created_at FROM ledger.audit_events
       WHERE actor_id=u.id AND action IN ('signed_in','signed_out','sign_in_failed','sign_in_paused',
        'password_reset','sessions_revoked','email_check_enabled','email_check_disabled','sign_in_code_sent')
       ORDER BY created_at DESC LIMIT 15) a),'[]'))
  FROM ledger.users u WHERE u.id=ledger.session_user(session_hash);
$$;

CREATE FUNCTION ledger.revoke_sessions(session_hash bytea, target uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE actor uuid; total integer;
BEGIN
  actor:=ledger.session_user(session_hash);
  PERFORM 1 FROM ledger.credentials WHERE user_id=actor FOR UPDATE;
  IF actor IS NULL OR ledger.session_user(session_hash) IS DISTINCT FROM actor THEN RETURN NULL; END IF;
  UPDATE ledger.sessions SET revoked_at=clock_timestamp() WHERE user_id=actor AND token_hash<>session_hash
    AND (target IS NULL OR session_id=target) AND revoked_at IS NULL AND expires_at>now();
  GET DIAGNOSTICS total=ROW_COUNT;
  IF total>0 THEN
    INSERT INTO ledger.audit_events(actor_id,action,detail)
      VALUES(actor,'sessions_revoked',jsonb_build_object('count',total));
  END IF;
  RETURN total;
END $$;

-- A change requires access to the verified mailbox and the initiating session.
CREATE FUNCTION ledger.email_check_change(session_hash bytea, code_hash bytea, confirm_change boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE actor uuid; address text; sid uuid; enabled boolean;
BEGIN
  actor:=ledger.session_user(session_hash);
  PERFORM 1 FROM ledger.credentials WHERE user_id=actor FOR UPDATE;
  SELECT p.email,s.session_id INTO address,sid FROM ledger.customer_profiles p
    JOIN ledger.sessions s ON s.user_id=p.user_id WHERE s.token_hash=session_hash AND p.user_id=actor
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR UPDATE OF s;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT confirm_change THEN
    INSERT INTO ledger.login_protection(person,change_session,change_code,change_expiry)
      VALUES(actor,sid,code_hash,clock_timestamp()+interval '15 minutes')
      ON CONFLICT(person) DO UPDATE SET change_session=sid,change_code=excluded.change_code,
        change_expiry=excluded.change_expiry;
    RETURN address;
  END IF;
  UPDATE ledger.login_protection SET email_check=NOT email_check,change_code=NULL,login_code=NULL
    WHERE person=actor AND change_session=sid AND change_code=code_hash AND change_expiry>clock_timestamp()
    RETURNING email_check INTO enabled;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM ledger.revoke_sessions(session_hash,NULL);
  INSERT INTO ledger.audit_events(actor_id,action)
    VALUES(actor,CASE WHEN enabled THEN 'email_check_enabled' ELSE 'email_check_disabled' END);
  RETURN enabled::text;
END $$;

REVOKE ALL ON FUNCTION ledger.clear_login_attempts(),ledger.sign_in(uuid,bytea,boolean,bytea,bytea,bytea),
  ledger.security_overview(bytea),ledger.revoke_sessions(bytea,uuid),ledger.email_check_change(bytea,bytea,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.sign_in(uuid,bytea,boolean,bytea,bytea,bytea),
  ledger.security_overview(bytea),ledger.revoke_sessions(bytea,uuid),ledger.email_check_change(bytea,bytea,boolean) TO ledger_runtime;
COMMIT;
