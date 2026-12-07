-- Read-only dedicated Alerts identity verification.
-- Execute using an approved database administrator.

BEGIN READ ONLY;

SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;

DO $verify$
DECLARE
    role_name text;
BEGIN
    IF current_database() <> 'cloudpilot' THEN
        RAISE EXCEPTION 'Unexpected database';
    END IF;

    IF pg_is_in_recovery() THEN
        RAISE EXCEPTION 'Unexpected standby database';
    END IF;

    FOREACH role_name IN ARRAY ARRAY[
        'cloudpilot_alerts',
        'cloudpilot_alerts_lock_owner'
    ]
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_roles
            WHERE rolname = role_name
              AND NOT rolsuper
              AND NOT rolcreatedb
              AND NOT rolcreaterole
              AND NOT rolinherit
              AND NOT rolreplication
              AND NOT rolbypassrls
        ) THEN
            RAISE EXCEPTION 'Unsafe role attributes: %', role_name;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_auth_members m
            JOIN pg_roles r
              ON r.oid = m.member
              OR r.oid = m.roleid
            WHERE r.rolname = role_name
        ) THEN
            RAISE EXCEPTION 'Unexpected role membership: %', role_name;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_roles
        WHERE rolname = 'cloudpilot_alerts_lock_owner'
          AND NOT rolcanlogin
    ) THEN
        RAISE EXCEPTION 'Unsafe locking owner';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_roles
        WHERE rolname = 'cloudpilot_alerts'
          AND rolconnlimit = 12
    ) THEN
        RAISE EXCEPTION 'Unexpected connection limit';
    END IF;

    IF has_any_column_privilege(
        'cloudpilot_alerts',
        'public.sessions',
        'UPDATE'
    ) OR has_any_column_privilege(
        'cloudpilot_alerts',
        'public.workspace_members',
        'UPDATE'
    ) THEN
        RAISE EXCEPTION 'Unauthorized authorization-table updates';
    END IF;

    IF has_schema_privilege(
        'cloudpilot_alerts',
        'public',
        'CREATE'
    ) OR has_schema_privilege(
        'cloudpilot_alerts',
        'cloudpilot_alerts_private',
        'CREATE'
    ) THEN
        RAISE EXCEPTION 'Unauthorized schema creation';
    END IF;

    -- Verify restricted authorization functions.
    IF (
        SELECT count(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'cloudpilot_alerts_private'
          AND p.proname IN ('lock_session', 'lock_membership')
          AND p.pronargs = 2
          AND p.proargtypes = '2950 2950'::oidvector
          AND p.prosecdef
          AND r.rolname = 'cloudpilot_alerts_lock_owner'
          AND p.proconfig = ARRAY['search_path=pg_catalog']
          AND has_function_privilege(
              'cloudpilot_alerts', p.oid, 'EXECUTE'
          )
          AND NOT EXISTS (
              SELECT 1
              FROM aclexplode(
                  coalesce(p.proacl, acldefault('f', p.proowner))
              ) a
              WHERE a.grantee = 0
                AND a.privilege_type = 'EXECUTE'
          )
    ) <> 2 THEN
        RAISE EXCEPTION 'Unsafe authorization functions';
    END IF;

    -- Reject unexpected table-level mutation permissions.
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_table_privilege(
              'cloudpilot_alerts',
              c.oid,
              'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
          )
    ) THEN
        RAISE EXCEPTION 'Unexpected table-level privileges';
    END IF;

    -- Reject unexpected column-level mutation permissions.
    IF EXISTS (
        SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (
            VALUES ('INSERT'), ('UPDATE'), ('REFERENCES')
        ) AS permission(kind)
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND has_column_privilege(
              'cloudpilot_alerts',
              c.oid,
              a.attnum,
              permission.kind
          )
          AND NOT (
              (
                  c.relname = 'alert_incidents'
                  AND permission.kind = 'UPDATE'
                  AND a.attname IN (
                      'state', 'acknowledgedAt',
                      'acknowledgedBy', 'updatedAt'
                  )
              )
              OR (
                  c.relname = 'alert_events'
                  AND permission.kind = 'INSERT'
                  AND a.attname IN (
                      'incidentId', 'type',
                      'actorId', 'createdAt'
                  )
              )
          )
    ) THEN
        RAISE EXCEPTION 'Unexpected column mutation privileges';
    END IF;

    RAISE NOTICE 'PASS: Authorization function ownership';
    RAISE NOTICE 'PASS: Public schema mutation privilege restrictions';

    RAISE NOTICE 'PASS: Dedicated Alerts role identity';
END;
$verify$;

ROLLBACK;
