-- Dedicated Alerts database identity.
-- Provision only through an approved database administrator.
-- Credentials and LOGIN activation are separate operator actions.

BEGIN;

CREATE ROLE cloudpilot_alerts
    NOLOGIN
    NOSUPERUSER
    NOCREATEDB
    NOCREATEROLE
    NOINHERIT
    NOREPLICATION
    NOBYPASSRLS
    CONNECTION LIMIT 12;

GRANT CONNECT ON DATABASE cloudpilot
TO cloudpilot_alerts;

ALTER ROLE cloudpilot_alerts
IN DATABASE cloudpilot
SET statement_timeout = '5s';

ALTER ROLE cloudpilot_alerts
IN DATABASE cloudpilot
SET lock_timeout = '3s';

ALTER ROLE cloudpilot_alerts
IN DATABASE cloudpilot
SET idle_in_transaction_session_timeout = '10s';

ALTER ROLE cloudpilot_alerts
IN DATABASE cloudpilot
SET search_path = pg_catalog, public;

COMMIT;
