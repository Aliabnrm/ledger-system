BEGIN;
CREATE INDEX IF NOT EXISTS accounts_by_owner ON ledger.accounts(owner_id);
CREATE INDEX IF NOT EXISTS journals_by_posting_time ON ledger.journals(posted_at);

CREATE OR REPLACE FUNCTION ledger.customer_dashboard(actor uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger AS $$
  WITH owned AS (
    SELECT a.id, a.ledger_account_id, a.status, a.created_at, l.balance_cents,
           coalesce(c.username, u.identity_subject) AS owner_name
    FROM ledger.accounts a
    JOIN ledger.ledger_accounts l ON l.id=a.ledger_account_id
    JOIN ledger.users u ON u.id=a.owner_id
    LEFT JOIN ledger.credentials c ON c.user_id=u.id
    WHERE a.owner_id=actor
  ), snapshot AS (
    SELECT coalesce(sum(balance_cents),0) AS balance,
      coalesce(jsonb_agg(jsonb_build_object('id',id,'status',status,'currency','USD',
        'balanceCents',balance_cents::text,'ownerName',owner_name) ORDER BY created_at,id),'[]') AS accounts
    FROM owned
  ), bounds AS (
    SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') AS this_month
  ), movements AS (
    -- Both legs of an internal transfer belong to this customer and sum to zero.
    SELECT j.id, j.operation_id, j.posted_at, o.type,
      date_trunc('month',j.posted_at AT TIME ZONE 'UTC') AS month,
      sum(CASE WHEN e.side='credit' THEN e.amount_cents ELSE -e.amount_cents END) AS delta
    FROM owned a JOIN ledger.entries e USING (ledger_account_id)
    JOIN ledger.journals j ON j.id=e.journal_id
    JOIN ledger.operations o ON o.id=j.operation_id
    CROSS JOIN bounds
    WHERE o.outcome='posted' AND j.posted_at >= (this_month - interval '5 months') AT TIME ZONE 'UTC'
    GROUP BY j.id, o.type
  ), totals AS (
    SELECT m.month,
      sum(greatest(delta,0)) AS incoming, sum(greatest(-delta,0)) AS outgoing,
      coalesce(sum(-delta) FILTER (WHERE type='transfer' AND delta<0),0) AS sent,
      count(*) FILTER (WHERE type='transfer' AND delta<0) AS payments,
      coalesce(sum(delta) FILTER (WHERE type='reversal' AND delta>0),0) AS returned,
      coalesce(sum(-delta) FILTER (WHERE type='reversal' AND delta<0),0) AS reclaimed
    FROM bounds CROSS JOIN LATERAL generate_series(this_month - interval '5 months',this_month,interval '1 month') m(month)
    LEFT JOIN movements USING (month)
    GROUP BY m.month
  ), largest AS (
    SELECT DISTINCT ON (month) month, operation_id, -delta AS amount
    FROM movements WHERE type='transfer' AND delta<0
    ORDER BY month, delta, posted_at DESC, operation_id
  ), monthly AS (
    SELECT t.*, l.operation_id, l.amount,
      s.balance - coalesce(sum(incoming-outgoing) OVER (
        ORDER BY t.month ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING),0) AS closing
    FROM totals t CROSS JOIN snapshot s LEFT JOIN largest l USING (month)
  )
  SELECT jsonb_build_object('accounts',s.accounts,'months',(
    SELECT jsonb_agg(jsonb_build_object(
      'month',to_char(month,'YYYY-MM'), 'inCents',incoming::text, 'outCents',outgoing::text,
      'openingCents',(closing-incoming+outgoing)::text,'closingCents',closing::text,
      'sentCents',sent::text,'payments',payments,'returnedCents',returned::text,'reclaimedCents',reclaimed::text,
      'largest',CASE WHEN operation_id IS NOT NULL THEN jsonb_build_object('id',operation_id,'amountCents',amount::text) END
    ) ORDER BY month) FROM monthly
  )) FROM snapshot s WHERE EXISTS (SELECT FROM ledger.users WHERE id=actor AND role='customer');
$$;
REVOKE ALL ON FUNCTION ledger.customer_dashboard(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger.customer_dashboard(uuid) TO ledger_runtime;
COMMIT;
