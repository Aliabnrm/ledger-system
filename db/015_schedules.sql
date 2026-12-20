BEGIN;
CREATE TABLE ledger.schedules (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES ledger.users(id),
  source_id uuid NOT NULL REFERENCES ledger.accounts(id),
  destination_id uuid NOT NULL REFERENCES ledger.accounts(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  frequency text NOT NULL CHECK (frequency IN ('once','daily','weekly','monthly')),
  first_at timestamptz NOT NULL,
  next_at timestamptz,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','cancelled','completed','failed','expired')),
  version integer NOT NULL DEFAULT 1,
  key_seed uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (source_id <> destination_id),
  CHECK ((state IN ('active','paused')) = (next_at IS NOT NULL))
);
CREATE INDEX schedules_due ON ledger.schedules(next_at,id) WHERE state='active';
CREATE INDEX schedules_owner ON ledger.schedules(owner_id,updated_at DESC);
CREATE TABLE ledger.schedule_runs (
  schedule_id uuid NOT NULL REFERENCES ledger.schedules(id),
  due_at timestamptz NOT NULL,
  operation_id uuid UNIQUE REFERENCES ledger.operations(id),
  outcome text NOT NULL CHECK (outcome IN ('posted','rejected','skipped')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (schedule_id,due_at),
  CHECK ((outcome='skipped') = (operation_id IS NULL))
);

-- Always calculate from the original date. February must not shift March's anchor.
CREATE FUNCTION ledger.next_due(anchor timestamptz, cadence text, after_time timestamptz)
RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
DECLARE
  origin timestamp := anchor AT TIME ZONE 'UTC';
  cutoff timestamp := after_time AT TIME ZONE 'UTC';
  months int;
  seconds int;
BEGIN
  IF after_time<anchor THEN RETURN anchor; END IF;
  IF cadence='once' THEN RETURN NULL; END IF;
  IF cadence='monthly' THEN
    months := 12*(extract(year FROM cutoff)-extract(year FROM origin))
      + extract(month FROM cutoff)-extract(month FROM origin);
    IF origin+make_interval(months=>months)<=cutoff THEN months := months+1; END IF;
    RETURN (origin+make_interval(months=>months)) AT TIME ZONE 'UTC';
  END IF;
  seconds := CASE cadence WHEN 'daily' THEN 86400 WHEN 'weekly' THEN 604800 END;
  RETURN (origin+make_interval(secs=>seconds*(floor(extract(epoch FROM cutoff-origin)/seconds)+1))) AT TIME ZONE 'UTC';
END $$;

CREATE FUNCTION ledger.schedule_card(s ledger.schedules) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object('id',s.id,'sourceAccountId',s.source_id,'recipient',ledger.recipient_card(s.destination_id),
    'amountCents',s.amount_cents::text,'frequency',s.frequency,'firstAt',s.first_at,'nextAt',s.next_at,
    'state',s.state,'version',s.version,'lastRun',(
      SELECT jsonb_build_object('dueAt',r.due_at,'outcome',r.outcome,'operationId',r.operation_id,
        'reason',o.rejection_code) FROM ledger.schedule_runs r LEFT JOIN ledger.operations o ON o.id=r.operation_id
      WHERE r.schedule_id=s.id ORDER BY r.due_at DESC LIMIT 1));
$$;

CREATE FUNCTION ledger.create_schedule(actor uuid, target uuid, src uuid, dst uuid, amount bigint,
  start_at timestamptz, cadence text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE s ledger.schedules;
BEGIN
  PERFORM ledger.require_customer(actor);
  PERFORM 1 FROM ledger.users WHERE id=actor FOR NO KEY UPDATE;
  SELECT * INTO s FROM ledger.schedules WHERE id=target;
  IF FOUND THEN
    IF (s.owner_id,s.source_id,s.destination_id,s.amount_cents,s.first_at,s.frequency)
       IS DISTINCT FROM (actor,src,dst,amount,start_at,cadence) THEN RETURN NULL; END IF;
    RETURN ledger.schedule_card(s);
  END IF;
  IF start_at<=clock_timestamp() THEN RAISE EXCEPTION 'past' USING ERRCODE='P1012'; END IF;
  IF src=dst OR NOT EXISTS (SELECT FROM ledger.accounts WHERE owner_id=actor AND id=src AND status='active')
    OR NOT EXISTS (SELECT FROM ledger.accounts WHERE id=dst AND status='active') THEN
    RAISE EXCEPTION 'invalid_accounts' USING ERRCODE='P1013';
  END IF;
  IF (SELECT count(*) FROM ledger.schedules WHERE owner_id=actor AND next_at IS NOT NULL)>=100
    THEN RAISE EXCEPTION 'too_many' USING ERRCODE='P1014'; END IF;
  INSERT INTO ledger.schedules(id,owner_id,source_id,destination_id,amount_cents,first_at,next_at,frequency)
    VALUES(target,actor,src,dst,amount,start_at,start_at,cadence) ON CONFLICT DO NOTHING RETURNING * INTO s;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(actor,src,'schedule_created',jsonb_build_object('scheduleId',target,'firstAt',start_at,
      'amountCents',amount::text,'destination',dst,'frequency',cadence));
  RETURN ledger.schedule_card(s);
END $$;

CREATE FUNCTION ledger.list_schedules(actor uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
BEGIN
  PERFORM ledger.require_customer(actor);
  RETURN (SELECT coalesce(jsonb_agg(ledger.schedule_card(item.s) ORDER BY item.due,item.changed DESC),'[]')
    FROM (SELECT s, s.next_at AS due,s.updated_at AS changed FROM ledger.schedules s
          WHERE owner_id=actor AND next_at IS NOT NULL
          UNION ALL
          (SELECT s,s.next_at,s.updated_at FROM ledger.schedules s WHERE owner_id=actor AND next_at IS NULL
           ORDER BY updated_at DESC LIMIT 50)) item);
END $$;

CREATE FUNCTION ledger.control_schedule(actor uuid, target uuid, command text, expected integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE s ledger.schedules; new_state text; due timestamptz;
BEGIN
  PERFORM ledger.require_customer(actor);
  SELECT * INTO s FROM ledger.schedules WHERE id=target AND owner_id=actor FOR UPDATE;
  IF NOT FOUND OR s.version<>expected OR s.next_at IS NULL THEN RETURN NULL; END IF;
  IF command='pause' AND s.state='active' THEN
    new_state := 'paused'; due := s.next_at;
  ELSIF command='resume' AND s.state='paused' THEN
    new_state := 'active'; due := ledger.next_due(s.first_at,s.frequency,clock_timestamp());
    IF due IS NULL THEN RETURN NULL; END IF;
  ELSIF command='cancel' THEN new_state := 'cancelled';
  ELSE RETURN NULL; END IF;
  UPDATE ledger.schedules SET state=new_state,next_at=due,version=version+1,updated_at=clock_timestamp()
    WHERE id=target RETURNING * INTO s;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(actor,s.source_id,'schedule_'||command,jsonb_build_object('scheduleId',target,'nextAt',due,'version',s.version));
  RETURN ledger.schedule_card(s);
END $$;

CREATE FUNCTION ledger.run_schedule() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
DECLARE s ledger.schedules; result jsonb; status text; payment uuid; following_date timestamptz; run_time timestamptz;
BEGIN
  SELECT * INTO s FROM ledger.schedules WHERE state='active' AND next_at<=statement_timestamp()
    ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  run_time := clock_timestamp();
  IF s.next_at<=run_time-interval '24 hours' THEN
    status := 'skipped';
    -- Jump over missed dates, retaining a recent occurrence inside the grace window.
    following_date := ledger.next_due(s.first_at,s.frequency,run_time-interval '24 hours');
  ELSE
    result := ledger.post_operation(s.owner_id,'schedule:'||s.key_seed||':'||extract(epoch FROM s.next_at),
      'transfer',s.source_id,s.destination_id,s.amount_cents,NULL,'schedule:'||s.id,'USD');
    payment := (result->>'id')::uuid;
    status := result->>'outcome';
    following_date := ledger.next_due(s.first_at,s.frequency,run_time);
    IF status='rejected' THEN
      INSERT INTO ledger.notifications(owner_id,operation_id) VALUES(s.owner_id,payment);
    END IF;
  END IF;
  INSERT INTO ledger.schedule_runs(schedule_id,due_at,operation_id,outcome) VALUES(s.id,s.next_at,payment,status);
  UPDATE ledger.schedules SET next_at=following_date, state=CASE WHEN following_date IS NOT NULL THEN 'active'
    WHEN status='posted' THEN 'completed' WHEN status='rejected' THEN 'failed' ELSE 'expired' END,
    version=version+1,updated_at=clock_timestamp() WHERE id=s.id;
  INSERT INTO ledger.audit_events(actor_id,account_id,action,detail)
    VALUES(s.owner_id,s.source_id,'schedule_'||status,jsonb_build_object('scheduleId',s.id,
      'dueAt',s.next_at,'nextAt',following_date,'operationId',payment));
  RETURN jsonb_build_object('scheduleId',s.id,'outcome',status,'operationId',payment);
END $$;

CREATE FUNCTION ledger.upcoming(actor uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ledger AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'recipient',ledger.recipient_card(destination_id),
    'amountCents',amount_cents::text,'dueAt',next_at) ORDER BY next_at),'[]')
  FROM ledger.schedules WHERE owner_id=actor AND state='active'
    AND next_at>statement_timestamp() AND next_at<=statement_timestamp()+interval '24 hours';
$$;
REVOKE ALL ON FUNCTION ledger.next_due(timestamptz,text,timestamptz),ledger.schedule_card(ledger.schedules),
 ledger.create_schedule(uuid,uuid,uuid,uuid,bigint,timestamptz,text),ledger.list_schedules(uuid),
 ledger.control_schedule(uuid,uuid,text,integer),ledger.run_schedule(),ledger.upcoming(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.create_schedule(uuid,uuid,uuid,uuid,bigint,timestamptz,text),
 ledger.list_schedules(uuid),ledger.control_schedule(uuid,uuid,text,integer),ledger.run_schedule(),
 ledger.upcoming(uuid) TO ledger_runtime;
CREATE OR REPLACE FUNCTION ledger.inbox(actor uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,ledger AS $$
  SELECT jsonb_build_object(
    'upcoming',ledger.upcoming(actor),'unread',(SELECT count(*) FROM ledger.notifications WHERE owner_id=actor AND read_at IS NULL),
    'items',coalesce(jsonb_agg(jsonb_build_object('operationId',o.id,'type',o.type,'status',o.outcome,
      'createdAt',n.created_at,'read',n.read_at IS NOT NULL,'amountCents',o.amount_cents::text,
      'direction',CASE WHEN src.owner_id=actor AND dst.owner_id=actor THEN 'internal'
                       WHEN src.owner_id=actor THEN 'outgoing' ELSE 'incoming' END)
      ORDER BY n.created_at DESC,o.id),'[]'))
  FROM (SELECT * FROM ledger.notifications WHERE owner_id=actor ORDER BY created_at DESC,operation_id LIMIT 50) n
  JOIN ledger.operations o ON o.id=n.operation_id
  LEFT JOIN ledger.accounts src ON src.id=o.source_account_id
  JOIN ledger.accounts dst ON dst.id=o.destination_account_id;
$$;
COMMIT;
