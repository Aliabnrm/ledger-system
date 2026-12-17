-- Provision ledger_runtime as a non-owner NOLOGIN role before applying this file.
-- Grant it to the trusted API login separately. Clients never receive database credentials.
BEGIN;
GRANT USAGE ON SCHEMA ledger TO ledger_runtime;
GRANT EXECUTE ON FUNCTION ledger.open_account(uuid) TO ledger_runtime;
GRANT EXECUTE ON FUNCTION ledger.set_account_status(uuid, uuid, text, text) TO ledger_runtime;
GRANT EXECUTE ON FUNCTION ledger.post_operation(uuid, text, text, uuid, uuid, bigint, uuid, text, text)
  TO ledger_runtime;
COMMIT;
