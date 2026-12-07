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
          AND (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_table_privilege(
              'cloudpilot_alerts',
              c.oid,
              'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
          )
                   ELSE false END)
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
          AND (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_column_privilege(
              'cloudpilot_alerts',
              c.oid,
              a.attnum,
              permission.kind
          )
                   ELSE false END)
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


    -- Compare effective column privileges with the approved allowlist.
    IF EXISTS (
        WITH expected(table_name, column_name, privilege) AS (
            VALUES
            ('alert_events', 'actorId', 'INSERT'),
            ('alert_events', 'actorId', 'SELECT'),
            ('alert_events', 'createdAt', 'INSERT'),
            ('alert_events', 'createdAt', 'SELECT'),
            ('alert_events', 'id', 'SELECT'),
            ('alert_events', 'incidentId', 'INSERT'),
            ('alert_events', 'incidentId', 'SELECT'),
            ('alert_events', 'type', 'INSERT'),
            ('alert_events', 'type', 'SELECT'),
            ('alert_incidents', 'acknowledgedAt', 'SELECT'),
            ('alert_incidents', 'acknowledgedAt', 'UPDATE'),
            ('alert_incidents', 'acknowledgedBy', 'SELECT'),
            ('alert_incidents', 'acknowledgedBy', 'UPDATE'),
            ('alert_incidents', 'createdAt', 'SELECT'),
            ('alert_incidents', 'deploymentId', 'SELECT'),
            ('alert_incidents', 'firstObservedAt', 'SELECT'),
            ('alert_incidents', 'id', 'SELECT'),
            ('alert_incidents', 'lastObservedAt', 'SELECT'),
            ('alert_incidents', 'latestUnit', 'SELECT'),
            ('alert_incidents', 'latestValue', 'SELECT'),
            ('alert_incidents', 'occurrenceCount', 'SELECT'),
            ('alert_incidents', 'projectId', 'SELECT'),
            ('alert_incidents', 'resolutionReason', 'SELECT'),
            ('alert_incidents', 'resolvedAt', 'SELECT'),
            ('alert_incidents', 'ruleId', 'SELECT'),
            ('alert_incidents', 'runtimeGeneration', 'SELECT'),
            ('alert_incidents', 'runtimeInstanceId', 'SELECT'),
            ('alert_incidents', 'scope', 'SELECT'),
            ('alert_incidents', 'severity', 'SELECT'),
            ('alert_incidents', 'state', 'SELECT'),
            ('alert_incidents', 'state', 'UPDATE'),
            ('alert_incidents', 'updatedAt', 'UPDATE'),
            ('alert_incidents', 'workspaceId', 'SELECT'),
            ('alert_rules', 'category', 'SELECT'),
            ('alert_rules', 'comparison', 'SELECT'),
            ('alert_rules', 'createdAt', 'SELECT'),
            ('alert_rules', 'description', 'SELECT'),
            ('alert_rules', 'enabled', 'SELECT'),
            ('alert_rules', 'id', 'SELECT'),
            ('alert_rules', 'name', 'SELECT'),
            ('alert_rules', 'projectId', 'SELECT'),
            ('alert_rules', 'recoveryObservations', 'SELECT'),
            ('alert_rules', 'recoveryThreshold', 'SELECT'),
            ('alert_rules', 'requiredObservations', 'SELECT'),
            ('alert_rules', 'scope', 'SELECT'),
            ('alert_rules', 'severity', 'SELECT'),
            ('alert_rules', 'threshold', 'SELECT'),
            ('alert_rules', 'thresholdUnit', 'SELECT'),
            ('alert_rules', 'unit', 'SELECT'),
            ('alert_rules', 'windowSeconds', 'SELECT'),
            ('alert_rules', 'workspaceId', 'SELECT'),
            ('deployments', 'id', 'SELECT'),
            ('deployments', 'projectId', 'SELECT'),
            ('deployments', 'workspaceId', 'SELECT'),
            ('projects', 'id', 'SELECT'),
            ('projects', 'workspaceId', 'SELECT'),
            ('sessions', 'activeWorkspaceId', 'SELECT'),
            ('sessions', 'csrfHash', 'SELECT'),
            ('sessions', 'expiresAt', 'SELECT'),
            ('sessions', 'id', 'SELECT'),
            ('sessions', 'revokedAt', 'SELECT'),
            ('sessions', 'tokenHash', 'SELECT'),
            ('sessions', 'userId', 'SELECT'),
            ('workspace_members', 'role', 'SELECT'),
            ('workspace_members', 'userId', 'SELECT'),
            ('workspace_members', 'workspaceId', 'SELECT')
        ),
        actual AS (
            SELECT c.relname::text AS table_name,
                   a.attname::text AS column_name,
                   permission.kind AS privilege
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN (
                VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')
            ) AS permission(kind)
            WHERE n.nspname = 'public'
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND a.attnum > 0
              AND NOT a.attisdropped
              AND (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_column_privilege(
                  'cloudpilot_alerts',
                  c.oid,
                  a.attnum,
                  permission.kind
              )
                   ELSE false END)
        )
        SELECT 1 FROM (
            (SELECT * FROM actual EXCEPT SELECT * FROM expected)
            UNION ALL
            (SELECT * FROM expected EXCEPT SELECT * FROM actual)
        ) AS differences
    ) THEN
        RAISE EXCEPTION 'Dedicated Alerts privilege allowlist mismatch';
    END IF;

    RAISE NOTICE 'PASS: Exact public column privilege allowlist';

    -- Require database connectivity and approved schema access.
    IF NOT has_database_privilege(
        'cloudpilot_alerts', current_database(), 'CONNECT'
    ) OR NOT has_schema_privilege(
        'cloudpilot_alerts', 'public', 'USAGE'
    ) OR NOT has_schema_privilege(
        'cloudpilot_alerts', 'cloudpilot_alerts_private', 'USAGE'
    ) THEN
        RAISE EXCEPTION 'Required database or schema access missing';
    END IF;

    IF has_database_privilege(
        'cloudpilot_alerts', current_database(), 'CREATE'
    ) THEN
        RAISE EXCEPTION 'Unauthorized database CREATE privilege';
    END IF;

    -- Reject creation rights in persistent schemas.
    IF EXISTS (
        SELECT 1
        FROM pg_namespace n
        WHERE n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND has_schema_privilege(
              'cloudpilot_alerts', n.oid, 'CREATE'
          )
    ) THEN
        RAISE EXCEPTION 'Unauthorized schema CREATE privilege';
    END IF;

    -- Dedicated Alerts does not require application sequences.
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'S'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND (CASE WHEN c.relkind = 'S'
                   THEN has_sequence_privilege(
              'cloudpilot_alerts',
              c.oid,
              'USAGE,SELECT,UPDATE'
          )
                   ELSE false END)
    ) THEN
        RAISE EXCEPTION 'Unexpected sequence privileges';
    END IF;

    -- Reject additional accessible application security-definer functions.
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_schema_privilege(
              'cloudpilot_alerts', n.oid, 'USAGE'
          )
          AND has_function_privilege(
              'cloudpilot_alerts', p.oid, 'EXECUTE'
          )
          AND NOT (
              n.nspname = 'cloudpilot_alerts_private'
              AND p.proname IN ('lock_session', 'lock_membership')
              AND p.proargtypes = '2950 2950'::oidvector
          )
    ) THEN
        RAISE EXCEPTION 'Unexpected security-definer function access';
    END IF;

    RAISE NOTICE 'PASS: Database and schema privilege boundaries';
    RAISE NOTICE 'PASS: Sequence privilege restrictions';
    RAISE NOTICE 'PASS: Security-definer execution restrictions';

    -- Reject access to relations outside the approved application schema.
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN (
            'public', 'pg_catalog', 'information_schema'
        )
          AND n.nspname NOT LIKE 'pg_toast%'
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (
              (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_table_privilege(
                  'cloudpilot_alerts', c.oid,
                  'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
              )
                   ELSE false END)
              OR (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_any_column_privilege(
                  'cloudpilot_alerts', c.oid,
                  'SELECT,INSERT,UPDATE,REFERENCES'
              )
                   ELSE false END)
          )
    ) THEN
        RAISE EXCEPTION 'Unexpected non-public relation privileges';
    END IF;

    -- Reject table-wide SELECT, even on approved tables.
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   THEN has_table_privilege(
              'cloudpilot_alerts', c.oid, 'SELECT'
          )
                   ELSE false END)
    ) THEN
        RAISE EXCEPTION 'Unexpected table-wide SELECT privilege';
    END IF;

    RAISE NOTICE 'PASS: Non-public relation restrictions';
    RAISE NOTICE 'PASS: Column-only SELECT restrictions';


    IF NOT EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_language l ON l.oid = p.prolang
        WHERE n.nspname = 'cloudpilot_alerts_private'
          AND p.proname = 'lock_membership'
          AND l.lanname = 'sql'
          AND p.prokind = 'f'
          AND p.prosecdef
          AND p.proretset
          AND p.provolatile = 'v'
          AND NOT p.proisstrict
          AND NOT p.proleakproof
          AND p.proparallel = 'u'
          AND pg_get_function_identity_arguments(p.oid) = 'p_workspace_id uuid, p_user_id uuid'
          AND pg_get_function_result(p.oid) = 'TABLE(role text)'
          AND p.prosrc = $expected_body$
    SELECT m.role::text
    FROM public.workspace_members AS m
    WHERE m."workspaceId" = p_workspace_id
      AND m."userId" = p_user_id
    FOR SHARE OF m;
$expected_body$
    ) THEN
        RAISE EXCEPTION 'Authorization function integrity mismatch: lock_membership';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_language l ON l.oid = p.prolang
        WHERE n.nspname = 'cloudpilot_alerts_private'
          AND p.proname = 'lock_session'
          AND l.lanname = 'sql'
          AND p.prokind = 'f'
          AND p.prosecdef
          AND p.proretset
          AND p.provolatile = 'v'
          AND NOT p.proisstrict
          AND NOT p.proleakproof
          AND p.proparallel = 'u'
          AND pg_get_function_identity_arguments(p.oid) = 'p_session_id uuid, p_user_id uuid'
          AND pg_get_function_result(p.oid) = 'TABLE("activeWorkspaceId" uuid)'
          AND p.prosrc = $expected_body$
    SELECT s."activeWorkspaceId"
    FROM public.sessions AS s
    WHERE s.id = p_session_id
      AND s."userId" = p_user_id
      AND s."revokedAt" IS NULL
      AND s."expiresAt" >
          (clock_timestamp() AT TIME ZONE 'UTC')
    FOR SHARE OF s;
$expected_body$
    ) THEN
        RAISE EXCEPTION 'Authorization function integrity mismatch: lock_session';
    END IF;

    RAISE NOTICE 'PASS: Authorization function integrity';

    RAISE NOTICE 'PASS: Authorization function ownership';
    RAISE NOTICE 'PASS: Public schema mutation privilege restrictions';

    RAISE NOTICE 'PASS: Dedicated Alerts role identity';
END;
$verify$;

ROLLBACK;
